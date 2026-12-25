/* biome-ignore-all lint/style/noNonNullAssertion: NQL AST node access requires non-null assertions on validated parse tree */
/**
 * @module compiler/compile-query
 * Compiles NQL queries to QueryIntent (SELECT statements with clauses).
 */

import {
	type ExpressionIntent,
	type IncludeIntent,
	isParamIntent,
	type LockIntent,
	NQL_SELECT_AGGREGATE_FUNCTIONS,
	NQL_SELECT_VALUE_FUNCTIONS,
	type NqlBindingColumnLineage,
	type NqlBindingColumnTypeInfo,
	type NqlBindingColumnUntypeableReason,
	type NqlBindingOutputSchema,
	type NqlBindingRelationFilterMetadata,
	type NqlBindingVirtualRelation,
	type OrderByIntent,
	type OutputDescriptor,
	type OutputValueShape,
	type ParamIntent,
	type QueryIntent,
	type SelectIntent,
	type SetOperationIntent,
	type SetOperationType,
	toColumnList,
	type WhereIntent,
} from '@dbsp/types';
import {
	escapeDiagnosticText,
	getTrustedNqlRelationFilterFields,
	type Mutable,
} from '@dbsp/types/internal';
import { NqlErrorCodes, NqlSemanticException } from '../errors/types.js';
import type {
	NqlExpression,
	NqlGroupByClause,
	NqlLimitClause,
	NqlLockClause,
	NqlOffsetClause,
	NqlOrderByClause,
	NqlOrderItem,
	NqlQuery,
	NqlRelationFilterExpression,
	NqlSelectClause,
	NqlSetClause,
	NqlWhereClause,
} from '../parser/ast.js';
import {
	type BindingColumnTypeCandidate,
	buildBindingColumnTypes,
} from './binding-column-types.js';
import {
	DEFAULT_RELATION_TARGET_COLUMN,
	relationCardinality,
	scalarRelationJoinColumns,
} from './binding-relation-utils.js';
import { compileExpressionToIntent } from './compile-select.js';
import {
	assertNoBindingRelationConstruct,
	assertNoBindingRelationPath,
	conditionRows,
	expressionToField,
	getKnownBindingColumns,
	isBindingTable,
	namedQueryInList,
	refuseExpressionIn,
	resolveBindingRecursiveRelationColumn,
	resolveBindingRelationColumn,
	resolveBindingRelationFilter,
	resolveIntegerCount,
	validateColumnForTable,
} from './expression-utils.js';
import { applyIncludeLimit, buildNestedIncludes } from './include-builder.js';
import type {
	ColumnValidatorPseudoColumn,
	CompilerContext,
	CompilerFns,
} from './types.js';

const activeBindingScopes = new WeakMap<
	CompilerContext,
	ReadonlyMap<string, QueryIntent>
>();

const PORTABLE_BINDING_FINAL_FUNCTIONS: ReadonlySet<string> = new Set([
	...NQL_SELECT_AGGREGATE_FUNCTIONS,
	...NQL_SELECT_VALUE_FUNCTIONS,
]);

export class UnresolvedSelectAllOutputSchemaError extends NqlSemanticException {
	constructor(message: string) {
		super(NqlErrorCodes.SEM_INVALID_SYNTAX, message);
		this.name = 'UnresolvedSelectAllOutputSchemaError';
	}
}

/**
 * Compile a nested query without leaking the nested query's mutable context
 * back into the parent compiler scope.
 */
export function compileNestedQuery(
	query: NqlQuery,
	ctx: CompilerContext,
	fns: CompilerFns,
	bindings?: ReadonlyMap<string, QueryIntent>,
): QueryIntent | SetOperationIntent {
	const savedContext = {
		currentFromTable: ctx.currentFromTable,
		currentFromWritten: ctx.currentFromWritten,
		currentRelationTarget: ctx.currentRelationTarget,
		quantifiers: ctx.quantifiers,
		currentHavingAliases: ctx.currentHavingAliases,
	};

	// A sub-query starts from its own table, outside any quantifier and any
	// enclosing grouping (#1828).
	ctx.currentRelationTarget = undefined;
	ctx.quantifiers = undefined;
	ctx.currentHavingAliases = undefined;
	try {
		const nestedBindings = bindings ?? activeBindingScopes.get(ctx);
		if (nestedBindings) {
			return compileQuery(query, ctx, fns, nestedBindings);
		}
		return fns.compileQuery(query, ctx);
	} finally {
		ctx.currentFromTable = savedContext.currentFromTable;
		ctx.currentFromWritten = savedContext.currentFromWritten;
		ctx.currentRelationTarget = savedContext.currentRelationTarget;
		ctx.quantifiers = savedContext.quantifiers;
		ctx.currentHavingAliases = savedContext.currentHavingAliases;
	}
}

/** Compile a subquery of a condition or a SELECT list: it can name the rows around it. */
export function compileSubquery(
	query: NqlQuery,
	ctx: CompilerContext,
	fns: CompilerFns,
): QueryIntent {
	const enclosingRows = ctx.enclosingRows;
	ctx.enclosingRows = conditionRows(ctx);
	try {
		return compileNestedQuery(query, ctx, fns) as QueryIntent;
	} finally {
		ctx.enclosingRows = enclosingRows;
	}
}

/**
 * Compile a full NQL query to a QueryIntent or SetOperationIntent.
 * When the query contains a set clause (UNION/INTERSECT/EXCEPT),
 * the result is a SetOperationIntent wrapping the left and right queries.
 */
export function compileQuery(
	query: NqlQuery,
	ctx: CompilerContext,
	fns: CompilerFns,
	bindings?: ReadonlyMap<string, QueryIntent>,
): QueryIntent | SetOperationIntent {
	const hadPreviousBindingScope = activeBindingScopes.has(ctx);
	const previousBindingScope = activeBindingScopes.get(ctx);
	if (bindings) {
		activeBindingScopes.set(ctx, bindings);
	}

	try {
		return compileQueryInternal(query, ctx, fns, bindings);
	} finally {
		if (hadPreviousBindingScope && previousBindingScope) {
			activeBindingScopes.set(ctx, previousBindingScope);
		} else {
			activeBindingScopes.delete(ctx);
		}
	}
}

function collectSelectAliasesFromQuery(query: NqlQuery): ReadonlySet<string> {
	const aliases = new Set<string>();
	for (const clause of query.clauses) {
		if (clause.type !== 'select') continue;
		for (const item of (clause as NqlSelectClause).items) {
			if (item.type === 'expression' && item.alias) {
				aliases.add(item.alias);
			}
		}
	}
	return aliases;
}

function throwUnsupportedBindingFinal(
	bindingName: string,
	feature: string,
): never {
	throw new NqlSemanticException(
		NqlErrorCodes.SEM_INVALID_SYNTAX,
		`Query '${bindingName}' reads from an NQL binding and cannot use ${feature} in a binding-final query (#183). Binding-final queries are restricted to portable common-ground SQL over projected binding columns: SELECT (including plain DISTINCT), WHERE, GROUP BY, HAVING, ORDER BY, LIMIT, OFFSET, and UNION/INTERSECT/EXCEPT.`,
	);
}

function toSnakeCase(name: string): string {
	return name.replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`);
}

function columnsMatch(left: string, right: string): boolean {
	return left === right || toSnakeCase(left) === toSnakeCase(right);
}

const scalarOneShape: OutputValueShape = {
	kind: 'scalar',
	cardinality: 'one',
};

function unknownShape(reason: string): OutputValueShape {
	return { kind: 'unknown', reason };
}

function expressionIntentContainsAggregate(value: unknown): boolean {
	if (!value || typeof value !== 'object') return false;
	const record = value as Record<string, unknown>;
	if (record.kind === 'aggregate') return true;
	for (const child of Object.values(record)) {
		if (Array.isArray(child)) {
			if (child.some((item) => expressionIntentContainsAggregate(item))) {
				return true;
			}
		} else if (expressionIntentContainsAggregate(child)) {
			return true;
		}
	}
	return false;
}

function selectContainsAggregate(select: SelectIntent | undefined): boolean {
	if (!select) return false;
	if (select.type === 'aggregate') return true;
	if (select.type !== 'expressions') return false;
	return select.columns.some((column) =>
		expressionIntentContainsAggregate(column),
	);
}

function relationForeignKeysOnSource(
	relation: ReturnType<
		NonNullable<CompilerContext['validator']>['getRelation']
	>,
): readonly string[] | undefined {
	if (relation?.type !== 'belongsTo') return undefined;
	const fkColumns = toColumnList(relation.foreignKey);
	return fkColumns.length > 0 ? fkColumns : undefined;
}

type RecursiveDirection = 'up' | 'down';

function recursiveDirection(
	recursive: unknown,
): RecursiveDirection | undefined {
	if (recursive === null || typeof recursive !== 'object') return undefined;
	const direction = (recursive as { readonly direction?: unknown }).direction;
	if (direction === 'up' || direction === 'ancestors') return 'up';
	if (direction === 'down' || direction === 'descendants') return 'down';
	return undefined;
}

/**
 * The depth a select list writes on each recursive role, as in `reports[2].id`.
 * One role gives one list of rows, so every item that reads it writes the same.
 */
function selectedHierarchyDepths(
	clause: NqlSelectClause,
	ctx: CompilerContext,
	source: string,
): Map<string, number> {
	const read = new Map<string, number | undefined>();
	for (const item of clause.items) {
		// A longer path would nest a relation in the walk, which is refused later.
		const role =
			item.type === 'relationStar'
				? item.relation.length === 1
					? item.relation[0]
					: undefined
				: item.type === 'expression' &&
						item.expression.type === 'path' &&
						item.expression.segments.length === 2
					? item.expression.segments[0]
					: undefined;
		if (
			role === undefined ||
			!recursiveDirection(ctx.validator?.getRelation(source, role)?.recursive)
		)
			continue;
		const depth =
			item.type === 'expression' && item.expression.type === 'path'
				? item.expression.depthHint
				: undefined;
		if (
			depth !== undefined &&
			(!Number.isInteger(depth) || depth < 1 || depth > 100)
		) {
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`Invalid depth hint [${depth}]: must be an integer between 1 and 100.`,
			);
		}
		if (read.has(role) && read.get(role) !== depth) {
			const name = escapeDiagnosticText(role);
			const written = [read.get(role), depth].map((value) =>
				value === undefined ? `'${name}'` : `'${name}[${value}]'`,
			);
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`One select list reads ${written.join(' and ')}. They are the same rows, so write the same depth on each column; a star takes no depth.`,
			);
		}
		read.set(role, depth);
	}
	return new Map(
		[...read].filter(
			(entry): entry is [string, number] => entry[1] !== undefined,
		),
	);
}

function recursiveMaxDepth(recursive: unknown): number | undefined {
	if (recursive === null || typeof recursive !== 'object') return undefined;
	const maxDepth = (recursive as { readonly maxDepth?: unknown }).maxDepth;
	return typeof maxDepth === 'number' &&
		Number.isSafeInteger(maxDepth) &&
		maxDepth > 0
		? maxDepth
		: undefined;
}

function pseudoColumnKeyword(
	pseudoColumn: ColumnValidatorPseudoColumn,
	direction: RecursiveDirection,
): string | undefined {
	return (
		direction === 'up'
			? pseudoColumn.ascendantKeyword
			: pseudoColumn.descendantKeyword
	)?.toLowerCase();
}

function pseudoColumnMatchesSelfRef(
	pseudoColumn: ColumnValidatorPseudoColumn,
	sourceTable: string,
	selfRefColumn: string,
	targetKeyColumn: string,
): boolean {
	return (
		(pseudoColumn.table === undefined || pseudoColumn.table === sourceTable) &&
		(pseudoColumn.foreignKeyColumn === undefined ||
			columnsMatch(pseudoColumn.foreignKeyColumn, selfRefColumn)) &&
		(pseudoColumn.targetColumn === undefined ||
			columnsMatch(pseudoColumn.targetColumn, targetKeyColumn))
	);
}

function unsafeBindingRelationReason(
	intent: QueryIntent,
	ctx: CompilerContext,
	bindingDependencies: readonly string[],
): string | undefined {
	if (!ctx.validator) return 'model metadata is not available';
	if (!ctx.validator.hasQualifiedRelationLookup()) {
		return 'model.getRelation metadata is not available';
	}
	if (bindingDependencies.length > 0 || isBindingTable(ctx, intent.from)) {
		return 'the binding body reads from another NQL binding';
	}
	if (!ctx.validator.hasPhysicalTable(intent.from)) {
		return `the binding source '${intent.from}' is not a single real model table`;
	}
	if (intent.batchValuesSource) {
		return 'the binding body reads from a batch-values source';
	}
	if ((intent.joins?.length ?? 0) > 0) {
		return 'the binding body uses joins';
	}
	if ((intent.include?.length ?? 0) > 0) {
		return 'the binding body uses relation includes';
	}
	if ((intent.groupBy?.length ?? 0) > 0 || intent.having) {
		return 'the binding body uses GROUP BY or HAVING';
	}
	if (selectContainsAggregate(intent.select)) {
		return 'the binding body uses aggregate projections';
	}
	return undefined;
}

function findDirectSourceProjection(
	sourceTable: string,
	sourceColumn: string,
	directProjectionLineage: readonly NqlBindingColumnLineage[],
): NqlBindingColumnLineage | undefined {
	return directProjectionLineage.find(
		(projection) =>
			projection.sourceTable === sourceTable &&
			projection.sourceColumn === sourceColumn,
	);
}

function findDirectSourceProjections(
	sourceTable: string,
	sourceColumns: readonly string[],
	directProjectionLineage: readonly NqlBindingColumnLineage[],
): readonly NqlBindingColumnLineage[] | undefined {
	const projections: NqlBindingColumnLineage[] = [];
	for (const sourceColumn of sourceColumns) {
		const projection = findDirectSourceProjection(
			sourceTable,
			sourceColumn,
			directProjectionLineage,
		);
		if (!projection) return undefined;
		projections.push(projection);
	}
	return projections;
}

function virtualRelationForBinding(
	relation: ReturnType<
		NonNullable<CompilerContext['validator']>['getRelation']
	>,
	sourceTable: string,
	directProjectionLineage: readonly NqlBindingColumnLineage[],
): NqlBindingVirtualRelation | undefined {
	const fkColumns = relationForeignKeysOnSource(relation);
	if (!relation || !fkColumns) return undefined;
	const sourceProjections = findDirectSourceProjections(
		sourceTable,
		fkColumns,
		directProjectionLineage,
	);
	if (!sourceProjections) return undefined;
	const targetKey = toColumnList(relation.targetKey);
	const targetColumns =
		targetKey.length > 0 ? targetKey : [DEFAULT_RELATION_TARGET_COLUMN];
	if (targetColumns.length !== fkColumns.length) return undefined;
	return {
		relation: relation.name,
		sourceTable,
		targetTable: relation.target,
		sourceColumn: sourceProjections.map(
			(projection) => projection.outputColumn,
		),
		targetColumn: targetColumns,
		hops: [],
		cardinality: 'one',
	};
}

function singleResolvedColumn(columns: readonly string[]): string | undefined {
	return columns.length === 1 ? columns[0] : undefined;
}

function manyToManyVirtualRelationForBinding(
	relation: ReturnType<
		NonNullable<CompilerContext['validator']>['getRelation']
	>,
	sourceTable: string,
	directProjectionLineage: readonly NqlBindingColumnLineage[],
): NqlBindingVirtualRelation | undefined {
	if (relation?.type !== 'belongsToMany') return undefined;
	if (
		typeof relation.through !== 'string' ||
		relation.through.length === 0 ||
		relation.recursive !== undefined ||
		(relation.source !== undefined && relation.source === relation.target)
	) {
		return undefined;
	}
	const sourceKeys = toColumnList(relation.sourceKey);
	const sourceColumn = singleResolvedColumn(
		sourceKeys.length > 0 ? sourceKeys : [DEFAULT_RELATION_TARGET_COLUMN],
	);
	const targetKeys = toColumnList(relation.targetKey);
	const targetColumn = singleResolvedColumn(
		targetKeys.length > 0 ? targetKeys : [DEFAULT_RELATION_TARGET_COLUMN],
	);
	const throughSourceColumn = singleResolvedColumn(
		toColumnList(relation.foreignKey),
	);
	const throughTargetColumn = singleResolvedColumn(
		toColumnList(relation.otherKey),
	);
	if (
		!sourceColumn ||
		!targetColumn ||
		!throughSourceColumn ||
		!throughTargetColumn
	) {
		return undefined;
	}
	const sourceProjection = findDirectSourceProjection(
		sourceTable,
		sourceColumn,
		directProjectionLineage,
	);
	if (!sourceProjection) return undefined;
	return {
		relation: relation.name,
		sourceTable,
		targetTable: relation.target,
		sourceColumn: [sourceProjection.outputColumn],
		targetColumn: [targetColumn],
		hops: [],
		through: relation.through,
		throughSourceColumn,
		throughTargetColumn,
		cardinality: 'many',
		relationType: 'manyToMany',
	};
}

/**
 * One hierarchy of the binding's source table, under its own name and under
 * the generic keyword (`ascendant`, `descendant`).
 */
function recursiveVirtualRelationForBinding(
	relation: ReturnType<
		NonNullable<CompilerContext['validator']>['getRelation']
	>,
	sourceTable: string,
	directProjectionLineage: readonly NqlBindingColumnLineage[],
	pseudoColumns: readonly ColumnValidatorPseudoColumn[],
):
	| {
			readonly named: NqlBindingVirtualRelation;
			readonly generic: NqlBindingVirtualRelation | undefined;
	  }
	| undefined {
	const direction = recursiveDirection(relation?.recursive);
	if (!relation || !direction) return undefined;
	if (relation.source !== relation.target || relation.source !== sourceTable) {
		return undefined;
	}
	const fkColumns = toColumnList(relation.foreignKey);
	const targetKeys = toColumnList(relation.targetKey);
	const pseudoColumn = pseudoColumns.find((candidate) => {
		const candidateFkColumns =
			fkColumns.length > 0
				? fkColumns
				: toColumnList(candidate.foreignKeyColumn);
		const candidateTargetColumns =
			targetKeys.length > 0
				? targetKeys
				: candidate.targetColumn !== undefined
					? [candidate.targetColumn]
					: [DEFAULT_RELATION_TARGET_COLUMN];
		const candidateSelfRefColumn = singleResolvedColumn(candidateFkColumns);
		const candidateTargetKeyColumn = singleResolvedColumn(
			candidateTargetColumns,
		);
		return (
			candidateSelfRefColumn !== undefined &&
			candidateTargetKeyColumn !== undefined &&
			pseudoColumnMatchesSelfRef(
				candidate,
				sourceTable,
				candidateSelfRefColumn,
				candidateTargetKeyColumn,
			)
		);
	});
	if (!pseudoColumn) return undefined;
	const selfRefColumn = singleResolvedColumn(
		fkColumns.length > 0
			? fkColumns
			: toColumnList(pseudoColumn.foreignKeyColumn),
	);
	const targetKeyColumn = singleResolvedColumn(
		targetKeys.length > 0
			? targetKeys
			: pseudoColumn.targetColumn !== undefined
				? [pseudoColumn.targetColumn]
				: [DEFAULT_RELATION_TARGET_COLUMN],
	);
	if (!selfRefColumn || !targetKeyColumn) return undefined;
	const keyword = pseudoColumnKeyword(pseudoColumn, direction);
	const seedColumn = direction === 'up' ? selfRefColumn : targetKeyColumn;
	const sourceProjection = findDirectSourceProjection(
		sourceTable,
		seedColumn,
		directProjectionLineage,
	);
	if (!sourceProjection) return undefined;
	const named: NqlBindingVirtualRelation = {
		relation: relation.name,
		sourceTable,
		targetTable: relation.target,
		sourceColumn: [sourceProjection.outputColumn],
		targetColumn: [direction === 'up' ? targetKeyColumn : selfRefColumn],
		hops: [],
		cardinality: 'many',
		...(relation.type !== undefined ? { relationType: relation.type } : {}),
		recursive: {
			direction,
			maxDepth: recursiveMaxDepth(relation.recursive) ?? 10,
			selfRefColumn,
			targetKeyColumn,
		},
	};
	return {
		named,
		generic:
			keyword === undefined ? undefined : { ...named, relation: keyword },
	};
}

function scalarVirtualRelationForBinding(
	relation: ReturnType<
		NonNullable<CompilerContext['validator']>['getRelation']
	>,
	sourceTable: string,
	directProjectionLineage: readonly NqlBindingColumnLineage[],
): NqlBindingVirtualRelation | undefined {
	if (!relation) return undefined;
	if (relation.type === 'belongsToMany') {
		return manyToManyVirtualRelationForBinding(
			relation,
			sourceTable,
			directProjectionLineage,
		);
	}
	if (
		relation.recursive !== undefined ||
		(relation.source !== undefined && relation.source === relation.target)
	) {
		return undefined;
	}
	if (
		relation.type !== 'belongsTo' &&
		relation.type !== 'hasOne' &&
		relation.type !== 'hasMany'
	) {
		return undefined;
	}
	const joinColumns = scalarRelationJoinColumns(relation);
	if (!joinColumns) return undefined;
	if (
		joinColumns.sourceJoinColumn.length !== joinColumns.targetJoinColumn.length
	) {
		return undefined;
	}
	const sourceProjections = findDirectSourceProjections(
		sourceTable,
		joinColumns.sourceJoinColumn,
		directProjectionLineage,
	);
	if (!sourceProjections) return undefined;
	return {
		relation: relation.name,
		sourceTable,
		targetTable: relation.target,
		sourceColumn: sourceProjections.map(
			(projection) => projection.outputColumn,
		),
		targetColumn: joinColumns.targetJoinColumn,
		hops: [],
		cardinality: relationCardinality(relation),
		relationType: relation.type,
	};
}

function getBindingRelationFilterMetadata(
	intent: QueryIntent,
	ctx: CompilerContext,
	outputSchema: Pick<NqlBindingOutputSchema, 'columns'> & {
		readonly directProjectionLineage: readonly NqlBindingColumnLineage[];
	},
	bindingDependencies: readonly string[],
): NqlBindingRelationFilterMetadata {
	const unsafeReason = unsafeBindingRelationReason(
		intent,
		ctx,
		bindingDependencies,
	);
	if (unsafeReason) {
		return {
			unsafeReason,
			directProjectionLineage: outputSchema.directProjectionLineage,
			relations: [],
		};
	}
	const sourceTable = intent.from;
	const relations: NqlBindingVirtualRelation[] = [];
	const hierarchies: NqlBindingVirtualRelation[] = [];
	const genericHierarchies: NqlBindingVirtualRelation[] = [];
	const hierarchyNames = new Set<string>();
	const scalarRelations: NqlBindingVirtualRelation[] = [];
	const relationNames = new Set(
		ctx.validator
			?.getRelationsFrom(sourceTable)
			.map((relation) => relation.name),
	);
	for (const relationName of relationNames ?? []) {
		const relation = ctx.validator?.getRelation(sourceTable, relationName);
		if (recursiveDirection(relation?.recursive)) {
			hierarchyNames.add(relationName);
		}
		const recursiveRelation = recursiveVirtualRelationForBinding(
			relation,
			sourceTable,
			outputSchema.directProjectionLineage ?? [],
			ctx.validator?.getPseudoColumns(sourceTable) ?? [],
		);
		if (recursiveRelation) {
			hierarchies.push(recursiveRelation.named);
			if (recursiveRelation.generic) {
				genericHierarchies.push(recursiveRelation.generic);
			}
		}
		const virtualRelation = virtualRelationForBinding(
			relation,
			sourceTable,
			outputSchema.directProjectionLineage ?? [],
		);
		if (virtualRelation) relations.push(virtualRelation);
		const scalarRelation = scalarVirtualRelationForBinding(
			relation,
			sourceTable,
			outputSchema.directProjectionLineage ?? [],
		);
		if (scalarRelation) scalarRelations.push(scalarRelation);
	}
	return {
		sourceTable,
		directProjectionLineage: outputSchema.directProjectionLineage,
		relations,
		// The first match answers: a generic keyword follows the first hierarchy.
		scalarRelations: [
			...hierarchies,
			// A hierarchy that has the name of the keyword never gives way to another.
			...genericHierarchies.filter(
				({ relation }) => !hierarchyNames.has(relation),
			),
			...scalarRelations,
		],
	};
}

function validateBindingFinalPath(
	expr: Extract<NqlExpression, { type: 'path' }>,
	ctx: CompilerContext,
	bindingName: string,
): void {
	const { segments } = expr;
	if (segments.length === 1) {
		if (ctx.currentHavingAliases?.has(segments[0]!)) {
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`HAVING cannot reference SELECT alias '${segments[0]!}'. PostgreSQL does not allow SELECT aliases in HAVING; repeat the aggregate expression or filter the result in an outer query.`,
			);
		}
		validateColumnForTable(ctx, bindingName, segments[0]!);
		return;
	}

	const firstSegment = segments[0]!;
	if (ctx.pseudoColumnKeywords.has(firstSegment.toLowerCase())) {
		assertNoBindingRelationConstruct(
			ctx,
			bindingName,
			'use pseudo-column traversals',
			firstSegment,
		);
		return;
	}

	assertNoBindingRelationPath(ctx, bindingName, segments.join('.'));
}

function resolveBindingRelationInclude(
	ctx: CompilerContext,
	bindingName: string | undefined,
	relationPath: readonly string[],
): NqlBindingVirtualRelation | undefined {
	if (!isBindingTable(ctx, bindingName)) return undefined;
	if (!bindingName || !ctx.validator) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`Query '${bindingName ?? '<unknown>'}' reads from an NQL binding and cannot use relation include '${relationPath.join('.')}' (ref-#192): model metadata is not available.`,
		);
	}
	return ctx.validator.resolveVirtualBindingScalarRelationForInclude(
		bindingName,
		relationPath,
	);
}

function validateBindingFinalFunction(
	expr: Extract<NqlExpression, { type: 'function' }>,
	ctx: CompilerContext,
	bindingName: string,
	allowRelationFilters: boolean,
): void {
	const fn = expr.name.toLowerCase();
	if (!PORTABLE_BINDING_FINAL_FUNCTIONS.has(fn)) {
		throwUnsupportedBindingFinal(bindingName, `function ${expr.name}()`);
	}
	for (const arg of expr.args) {
		validateBindingFinalExpression(arg, ctx, bindingName, allowRelationFilters);
	}
}

function validateBindingFinalExpression(
	expr: NqlExpression,
	ctx: CompilerContext,
	bindingName: string,
	allowRelationFilters = false,
): void {
	switch (expr.type) {
		case 'path':
			validateBindingFinalPath(expr, ctx, bindingName);
			break;
		case 'binary':
			validateBindingFinalExpression(
				expr.left,
				ctx,
				bindingName,
				allowRelationFilters,
			);
			validateBindingFinalExpression(
				expr.right,
				ctx,
				bindingName,
				allowRelationFilters,
			);
			break;
		case 'unary':
			validateBindingFinalExpression(
				expr.operand,
				ctx,
				bindingName,
				allowRelationFilters,
			);
			break;
		case 'comparison':
			validateBindingFinalExpression(
				expr.left,
				ctx,
				bindingName,
				allowRelationFilters,
			);
			validateBindingFinalExpression(
				expr.right,
				ctx,
				bindingName,
				allowRelationFilters,
			);
			break;
		case 'in':
			validateBindingFinalExpression(
				expr.expression,
				ctx,
				bindingName,
				allowRelationFilters,
			);
			if (Array.isArray(expr.values)) {
				if (namedQueryInList(expr.values, ctx) !== undefined) break;
				for (const value of expr.values) {
					validateBindingFinalExpression(
						value,
						ctx,
						bindingName,
						allowRelationFilters,
					);
				}
			} else if (expr.values.type === 'dateRange') {
				// Date-range values compile to ordinary comparison predicates.
			} else {
				// IN subqueries keep their own source context; binding-sourced nested
				// queries are validated when compileNestedQuery compiles that query.
			}
			break;
		case 'between':
			validateBindingFinalExpression(
				expr.expression,
				ctx,
				bindingName,
				allowRelationFilters,
			);
			validateBindingFinalExpression(
				expr.low,
				ctx,
				bindingName,
				allowRelationFilters,
			);
			validateBindingFinalExpression(
				expr.high,
				ctx,
				bindingName,
				allowRelationFilters,
			);
			break;
		case 'isNull':
			validateBindingFinalExpression(
				expr.expression,
				ctx,
				bindingName,
				allowRelationFilters,
			);
			break;
		case 'function':
			validateBindingFinalFunction(
				expr,
				ctx,
				bindingName,
				allowRelationFilters,
			);
			break;
		case 'case':
			if (expr.subject) {
				validateBindingFinalExpression(
					expr.subject,
					ctx,
					bindingName,
					allowRelationFilters,
				);
			}
			for (const when of expr.whenClauses) {
				validateBindingFinalExpression(
					when.condition,
					ctx,
					bindingName,
					allowRelationFilters,
				);
				validateBindingFinalExpression(
					when.result,
					ctx,
					bindingName,
					allowRelationFilters,
				);
			}
			if (expr.elseClause) {
				validateBindingFinalExpression(
					expr.elseClause,
					ctx,
					bindingName,
					allowRelationFilters,
				);
			}
			break;
		case 'relationFilter':
			if (allowRelationFilters) {
				resolveBindingRelationFilter(
					ctx,
					bindingName,
					(expr as NqlRelationFilterExpression).relation,
				);
				break;
			}
			assertNoBindingRelationConstruct(
				ctx,
				bindingName,
				'use relation filters',
				expr.relation.join('.'),
			);
			break;
		case 'any':
			throwUnsupportedBindingFinal(bindingName, 'ANY(:param)');
			break;
		case 'rangeOp':
		case 'rangeLiteral':
			throwUnsupportedBindingFinal(bindingName, 'PostgreSQL range operators');
			break;
		case 'jsonAccess':
		case 'jsonComparison':
			throwUnsupportedBindingFinal(bindingName, 'PostgreSQL JSON operators');
			break;
		case 'window':
			throwUnsupportedBindingFinal(bindingName, 'window functions');
			break;
		case 'exists':
			throwUnsupportedBindingFinal(bindingName, 'EXISTS subqueries');
			break;
		case 'subquery':
			throwUnsupportedBindingFinal(bindingName, 'scalar subqueries');
			break;
		case 'variable':
			throwUnsupportedBindingFinal(bindingName, `variable '${expr.name}'`);
			break;
		case 'namedParam':
		case 'string':
		case 'number':
		case 'boolean':
		case 'null':
		case 'dateRange':
			break;
		/* v8 ignore next — defensive: default-reject future expression shapes in binding-final queries -- @preserve */
		default:
			throwUnsupportedBindingFinal(
				bindingName,
				`expression type '${(expr as { type?: unknown }).type ?? 'unknown'}'`,
			);
	}
}

function validateBindingFinalSelectClause(
	clause: NqlSelectClause,
	ctx: CompilerContext,
	bindingName: string,
): void {
	const distinctOn = (clause as NqlSelectClause & { distinctOn?: unknown })
		.distinctOn;
	if (distinctOn !== undefined) {
		throwUnsupportedBindingFinal(bindingName, 'DISTINCT ON');
	}

	for (const item of clause.items) {
		switch (item.type) {
			case 'star':
				break;
			case 'relationStar':
				resolveBindingRelationInclude(ctx, bindingName, item.relation);
				break;
			case 'expression':
				if (
					item.expression.type === 'path' &&
					item.expression.segments.length > 1
				) {
					const segments = item.expression.segments;
					const firstSegment = segments[0]!;
					if (ctx.pseudoColumnKeywords.has(firstSegment.toLowerCase())) {
						if (
							segments.length !== 2 ||
							!resolveBindingRecursiveRelationColumn(
								ctx,
								bindingName,
								firstSegment,
								segments[1]!,
								item.expression.depthHint,
							)
						) {
							assertNoBindingRelationConstruct(
								ctx,
								bindingName,
								'use pseudo-column traversals',
								firstSegment,
							);
						}
					} else {
						resolveBindingRelationColumn(
							ctx,
							bindingName,
							segments.slice(0, -1),
							segments.at(-1)!,
							item.expression.depthHint,
						);
					}
				} else {
					validateBindingFinalExpression(item.expression, ctx, bindingName);
				}
				break;
			/* v8 ignore next — defensive: default-reject future select item shapes in binding-final queries -- @preserve */
			default:
				throwUnsupportedBindingFinal(
					bindingName,
					`SELECT item type '${(item as { type?: unknown }).type ?? 'unknown'}'`,
				);
		}
	}
}

function validateBindingFinalQuery(
	query: NqlQuery,
	ctx: CompilerContext,
): void {
	const groupByIndex = query.clauses.findIndex((c) => c.type === 'groupBy');
	const havingAliases = collectSelectAliasesFromQuery(query);

	for (let i = 0; i < query.clauses.length; i++) {
		const clause = query.clauses[i]!;
		switch (clause.type) {
			case 'where': {
				if (groupByIndex >= 0 && i > groupByIndex) {
					const previousHavingAliases = ctx.currentHavingAliases;
					ctx.currentHavingAliases = havingAliases;
					try {
						validateBindingFinalExpression(clause.condition, ctx, query.table);
					} finally {
						ctx.currentHavingAliases = previousHavingAliases;
					}
				} else {
					validateBindingFinalExpression(
						clause.condition,
						ctx,
						query.table,
						true,
					);
				}
				break;
			}
			case 'select':
				validateBindingFinalSelectClause(clause, ctx, query.table);
				break;
			case 'groupBy':
				for (const expr of clause.expressions) {
					validateBindingFinalExpression(expr, ctx, query.table);
				}
				break;
			case 'orderBy':
				for (const item of clause.items) {
					validateBindingFinalExpression(item.expression, ctx, query.table);
				}
				break;
			case 'limit':
				if (clause.relation) {
					assertNoBindingRelationConstruct(
						ctx,
						query.table,
						'use relation include limits',
						clause.relation,
					);
				}
				break;
			case 'offset':
			case 'bind':
			case 'setOperation':
				break;
			case 'flat':
				throwUnsupportedBindingFinal(query.table, 'flat relation include mode');
				break;
			case 'lock':
				throwUnsupportedBindingFinal(
					query.table,
					'row-level locks (FOR UPDATE / SKIP LOCKED), because locks over a CTE binding are silently ineffective',
				);
				break;
			/* v8 ignore next — defensive: default-reject future clauses in binding-final queries -- @preserve */
			default:
				throwUnsupportedBindingFinal(
					query.table,
					`clause '${(clause as { type?: unknown }).type ?? 'unknown'}'`,
				);
		}
	}
}

function compileQueryInternal(
	query: NqlQuery,
	ctx: CompilerContext,
	fns: CompilerFns,
	bindings?: ReadonlyMap<string, QueryIntent>,
): QueryIntent | SetOperationIntent {
	const bindingSource = bindings?.get(query.table);
	const isBindingSource =
		bindingSource !== undefined || isBindingTable(ctx, query.table);
	ctx.currentFromTable = query.table;
	ctx.currentFromWritten = false;
	ctx.validator?.validateTable(query.table);
	if (isBindingSource) {
		validateBindingFinalQuery(query, ctx);
	}

	// Check for set operation clause
	const setClauseIndex = query.clauses.findIndex(
		(c) => c.type === 'setOperation',
	);
	if (setClauseIndex >= 0) {
		return compileSetOperation(query, setClauseIndex, ctx, fns, bindings);
	}

	// Track if we've seen groupBy (for WHERE vs HAVING)
	let groupByIndex = -1;
	for (let i = 0; i < query.clauses.length; i++) {
		if (query.clauses[i]?.type === 'groupBy') {
			groupByIndex = i;
			break;
		}
	}
	const havingAliases = collectSelectAliasesFromQuery(query);

	// Process clauses and collect results
	const whereConditions: WhereIntent[] = [];
	const havingConditions: WhereIntent[] = [];
	let select: SelectIntent | undefined;
	let selectClause: NqlSelectClause | undefined;
	let distinct: boolean | undefined;
	const allIncludes: IncludeIntent[] = [];
	let currentIncludeBatch: IncludeIntent[] | undefined;
	let groupBy: readonly string[] | undefined;
	let orderBy: readonly OrderByIntent[] | undefined;
	let limit: number | ParamIntent | undefined;
	let offset: number | ParamIntent | undefined;
	let flatMode = false;
	let lock: LockIntent | undefined;
	const includeLimits = new Map<string, number>();

	for (let i = 0; i < query.clauses.length; i++) {
		const clause = query.clauses[i]!;

		switch (clause.type) {
			case 'where': {
				if (groupByIndex >= 0 && i > groupByIndex) {
					const previousHavingAliases = ctx.currentHavingAliases;
					ctx.currentHavingAliases = havingAliases;
					const condition = (() => {
						try {
							return fns.compileExpression(
								(clause as NqlWhereClause).condition,
								ctx,
								fns,
							);
						} finally {
							ctx.currentHavingAliases = previousHavingAliases;
						}
					})();
					havingConditions.push(condition);
				} /* v8 ignore start — not yet reachable: include-batch WHERE merging requires WITH clause (not yet in grammar) -- @preserve */ else if (
					currentIncludeBatch &&
					currentIncludeBatch.length > 0
				) {
					const condition = fns.compileExpression(
						(clause as NqlWhereClause).condition,
						ctx,
						fns,
					);
					const targetInclude =
						currentIncludeBatch[currentIncludeBatch.length - 1]!;
					const mutableInclude = targetInclude as Mutable<IncludeIntent>;
					if (targetInclude.where) {
						mutableInclude.where = {
							kind: 'and',
							conditions: [targetInclude.where, condition],
						};
					} else {
						mutableInclude.where = condition;
					}
				} /* v8 ignore stop -- @preserve */ else {
					const condition = fns.compileExpression(
						(clause as NqlWhereClause).condition,
						ctx,
						fns,
					);
					whereConditions.push(condition);
				}
				break;
			}
			case 'select':
				selectClause = clause as NqlSelectClause;
				select = fns.compileSelectClause(selectClause, ctx, fns);
				distinct = selectClause.distinct || undefined;
				break;
			case 'flat':
				flatMode = true;
				break;
			case 'groupBy':
				groupBy = compileGroupByClause(clause as NqlGroupByClause, ctx);
				currentIncludeBatch = undefined;
				break;
			case 'orderBy':
				orderBy = compileOrderByClause(clause as NqlOrderByClause, ctx, fns);
				break;
			case 'limit': {
				const lc = clause as NqlLimitClause;
				const count = resolveIntegerCount(
					lc.count,
					ctx,
					lc.relation ? 'per-include limit' : 'limit',
				);
				if (lc.relation) {
					const includeLimit = isParamIntent(count) ? count.value : count;
					includeLimits.set(lc.relation, includeLimit);
				} else {
					limit = count;
				}
				break;
			}
			case 'offset':
				offset = resolveIntegerCount(
					(clause as NqlOffsetClause).count,
					ctx,
					'offset',
				);
				break;
			case 'lock': {
				const lc = clause as NqlLockClause;
				lock = { strength: lc.strength, waitPolicy: lc.waitPolicy };
				break;
			}
			case 'bind':
				// Bind is a metadata marker — extracted by extractBindName(), no compilation needed
				break;
		}
	}

	// A later select replaces an earlier one: the last list gives the columns.
	const hierarchyDepths =
		selectClause && !isBindingSource
			? selectedHierarchyDepths(selectClause, ctx, query.table)
			: undefined;

	// Hierarchy projections request their flat transport explicitly.
	const hierarchyIncludes = (
		includes: IncludeIntent[],
		source: string,
		depths?: ReadonlyMap<string, number>,
	): IncludeIntent[] =>
		includes.map((include) => {
			const relation = ctx.validator?.getRelation(source, include.relation);
			const direction = recursiveDirection(relation?.recursive);
			const maxDepth = depths?.get(include.relation);
			return {
				...include,
				...(direction && {
					recursive: {
						direction:
							direction === 'up'
								? ('ancestors' as const)
								: ('descendants' as const),
						flat: true,
						omitSelf: true,
						track: { depth: true },
						...(maxDepth !== undefined && { maxDepth }),
					},
				}),
				...(include.include &&
					relation && {
						include: hierarchyIncludes([...include.include], relation.target),
					}),
			};
		});
	// Auto-generate includes from relation paths in SELECT
	if (select && select.type === 'expressions') {
		const relationPaths = new Set<string>();
		for (const expr of select.columns) {
			if (expr.kind === 'relationColumn') {
				if (!isBindingSource || expr.column === '*') {
					relationPaths.add(expr.relation);
				}
			}
		}
		if (relationPaths.size > 0) {
			if (isBindingSource) {
				for (const relation of relationPaths) {
					resolveBindingRelationInclude(ctx, query.table, relation.split('.'));
				}
				const nestedIncludes = hierarchyIncludes(
					buildNestedIncludes(relationPaths, flatMode),
					query.table,
				);
				for (const inc of nestedIncludes) {
					const exists = allIncludes.some(
						(existing) => existing.relation === inc.relation,
					);
					if (!exists) {
						allIncludes.push(inc);
					}
				}
			} else {
				const nestedIncludes = hierarchyIncludes(
					buildNestedIncludes(relationPaths, flatMode),
					query.table,
					hierarchyDepths,
				);
				for (const inc of nestedIncludes) {
					const exists = allIncludes.some(
						(existing) => existing.relation === inc.relation,
					);
					if (!exists) {
						allIncludes.push(inc);
					}
				}
			}
		}
	}

	// Apply flat mode strategy to pre-existing includes
	/* v8 ignore next — not yet reachable: flat + pre-existing includes requires WITH clause -- @preserve */
	if (flatMode && allIncludes.length > 0) {
		for (let i = 0; i < allIncludes.length; i++) {
			const inc = allIncludes[i]!;
			if (!inc.strategy) {
				allIncludes[i] = { ...inc, strategy: 'flat' } as IncludeIntent;
			}
		}
	}

	// Apply per-include limits
	if (includeLimits.size > 0) {
		if (isBindingSource) {
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`Query '${query.table}' reads from an NQL binding and cannot use relation include limits (${[...includeLimits.keys()].join(', ')}). Relation includes require a physical model table, not a CTE binding.`,
			);
		}
		for (const [relation, limitCount] of includeLimits) {
			let level: readonly IncludeIntent[] = allIncludes;
			for (const segment of relation.split('.')) {
				const included = level.find((inc) => inc.relation === segment);
				if (!included)
					throw new Error(
						`limit for relation '${relation}' specified but '${segment}' is not included in the query`,
					);
				level = included.include ?? [];
			}
			applyIncludeLimit(allIncludes, relation, limitCount);
		}
	}

	const include: readonly IncludeIntent[] | undefined =
		allIncludes.length > 0 ? allIncludes : undefined;

	// Combine WHERE conditions
	let where: WhereIntent | undefined;
	if (whereConditions.length === 1) {
		where = whereConditions[0];
	} else if (whereConditions.length > 1) {
		where = { kind: 'and', conditions: whereConditions };
	}

	// Combine HAVING conditions
	let having: WhereIntent | undefined;
	if (havingConditions.length === 1) {
		having = havingConditions[0];
	} else if (havingConditions.length > 1) {
		having = { kind: 'and', conditions: havingConditions };
	}

	const compiledQuery: QueryIntent = {
		type: 'select',
		from: query.table,
		...(select !== undefined && { select }),
		...(where !== undefined && { where }),
		...(include !== undefined && { include }),
		...(orderBy !== undefined && { orderBy }),
		...(groupBy !== undefined && { groupBy }),
		...(having !== undefined && { having }),
		...(distinct !== undefined && { distinct }),
		...(limit !== undefined && { limit }),
		...(offset !== undefined && { offset }),
		...(lock !== undefined && { lock }),
	};

	return compiledQuery;
}

/**
 * Compile a set operation (UNION/INTERSECT/EXCEPT).
 * Splits clauses at the set clause: before = left query, set operand = right query.
 */

/**
 * Count the explicit output columns from a QueryIntent's select clause.
 * Returns undefined when the count is indeterminate (SELECT * / no select).
 */
function getExplicitColumnCount(
	intent: QueryIntent | SetOperationIntent,
): number | undefined {
	if ('kind' in intent && intent.kind === 'setOperation') {
		// For nested set ops, the output width matches the left branch
		return getExplicitColumnCount(intent.left);
	}
	const q = intent as QueryIntent;
	if (!q.select) return undefined;
	switch (q.select.type) {
		case 'all':
			return undefined;
		/* v8 ignore next — NQL compiler never produces 'fields' in set operations (always expressions or all) -- @preserve */
		case 'fields':
			return q.select.fields.length;
		/* v8 ignore next — NQL compiler never produces 'aggregate' SelectIntent directly -- @preserve */
		case 'aggregate':
			return (q.select.fields?.length ?? 0) + q.select.aggregates.length;
		case 'expressions':
			return q.select.columns.length;
		/* v8 ignore next — defensive: exhaustive switch -- @preserve */
		default:
			return undefined;
	}
}

function expressionOutputColumn(expr: ExpressionIntent): string | undefined {
	switch (expr.kind) {
		case 'column':
			if (expr.column === '*') return undefined;
			return expr.as ?? expr.column;
		case 'columnAlias':
			return expr.alias;
		case 'relationColumn':
			if (expr.column === '*') return undefined;
			return expr.as;
		case 'aggregate':
		case 'function':
		case 'subquery':
		case 'arithmetic':
		case 'literal':
		case 'case':
		case 'jsonExtract':
		case 'jsonPathExtract':
		case 'customOp':
		case 'customFn':
		case 'array':
		case 'unary':
		case 'param':
			return expr.as;
		case 'coalesce':
		case 'raw':
		case 'pseudoColumn':
			return expr.as;
		case 'window':
			return expr.alias;
		case 'comparison':
		case 'jsonContains':
		case 'jsonExists':
		case 'ref':
		case 'cast':
		case 'namedArg':
		case 'star':
			return undefined;
		/* v8 ignore next — defensive: exhaustive switch -- @preserve */
		default:
			return undefined;
	}
}

function addUnique(
	columns: string[],
	seen: Set<string>,
	column: string,
): boolean {
	if (seen.has(column)) return false;
	seen.add(column);
	columns.push(column);
	return true;
}

function resolveSourceOutputColumns(
	intent: QueryIntent,
	ctx: CompilerContext,
	bindingName: string,
): readonly string[] {
	const bindingColumns = getKnownBindingColumns(ctx, intent.from);
	if (bindingColumns !== undefined) return bindingColumns;
	const columns = ctx.validator?.getTableColumns(intent.from);
	if (columns !== undefined) return columns;
	throw new UnresolvedSelectAllOutputSchemaError(
		`Cannot compute output schema for NQL binding '${bindingName}' from SELECT * on '${intent.from}' without a concrete table schema.`,
	);
}

export function getQueryOutputSchema(
	intent: QueryIntent,
	ctx: CompilerContext,
	bindingName: string,
	bindingDependencies: readonly string[] = [],
	sourceBindingSchemas?: ReadonlyMap<string, NqlBindingOutputSchema>,
): NqlBindingOutputSchema {
	const columns: string[] = [];
	const seen = new Set<string>();
	const directProjectionLineage: NqlBindingColumnLineage[] = [];
	const declaredOutputCandidates = new Map<string, OutputDescriptor[]>();
	const typeCandidates: BindingColumnTypeCandidate[] = [];
	const sourceIsPhysicalTable =
		ctx.validator?.hasPhysicalTable(intent.from) ?? false;
	// #213 B2: when `from` is itself a binding (transitive chain), resolve
	// its REGISTERED output schema (fed by `registerQueryBindingOutputSchema`
	// in program-statement order, so a later binding always sees an earlier
	// one) — chain per-column types through it rather than re-deriving from
	// the ultimate source table.
	const sourceBindingSchema = sourceIsPhysicalTable
		? undefined
		: sourceBindingSchemas?.get(intent.from);
	const addColumn = (column: string) => addUnique(columns, seen, column);
	const resolveSourceColumn = (column: string) =>
		ctx.validator?.resolveColumnName(intent.from, column) ?? column;
	const addDeclaredOutputCandidate = (
		outputKey: string,
		descriptor: OutputDescriptor,
	) => {
		const candidates = declaredOutputCandidates.get(outputKey) ?? [];
		candidates.push(descriptor);
		declaredOutputCandidates.set(outputKey, candidates);
	};
	const unresolvedOutput = (
		outputKey: string,
		reason: string,
	): OutputDescriptor => ({
		outputKey,
		source: { kind: 'unresolved', reason },
		shape: unknownShape(reason),
	});
	const modelColumnOutput = (
		outputKey: string,
		table: string,
		column: string,
		shape: OutputValueShape = scalarOneShape,
	): OutputDescriptor => {
		const js = ctx.validator?.getTableColumnJsReadType(table, column);
		return {
			outputKey,
			source: {
				kind: 'modelColumn',
				table,
				column,
				...(js !== undefined ? { js } : {}),
			},
			shape,
		};
	};
	const withOutputKey = (
		descriptor: OutputDescriptor,
		outputKey: string,
	): OutputDescriptor => ({
		outputKey,
		source: descriptor.source,
		shape: descriptor.shape,
	});
	const resolveDirectProjectionOutput = (
		outputKey: string,
		resolvedSourceColumn: string,
	): OutputDescriptor => {
		if (sourceIsPhysicalTable) {
			return modelColumnOutput(outputKey, intent.from, resolvedSourceColumn);
		}
		const sourceDescriptors = sourceBindingSchema?.declaredOutputs?.filter(
			(descriptor) => columnsMatch(descriptor.outputKey, resolvedSourceColumn),
		);
		if (sourceDescriptors?.length === 1) {
			const [descriptor] = sourceDescriptors;
			if (descriptor !== undefined) return withOutputKey(descriptor, outputKey);
		}
		return unresolvedOutput(
			outputKey,
			`binding output '${outputKey}' did not resolve to a declared source column`,
		);
	};
	const resolvePhysicalRelationColumnOutput = (
		outputKey: string,
		expr: Extract<ExpressionIntent, { readonly kind: 'relationColumn' }>,
	): OutputDescriptor | undefined => {
		if (!sourceIsPhysicalTable || !ctx.validator) return undefined;
		const relationPath = expr.relation.split('.');
		if (relationPath.length === 0 || relationPath.some((part) => part === '')) {
			return undefined;
		}
		const path = ctx.validator.resolveDeclaredPath(intent.from, relationPath);
		if (!path.ok) return undefined;
		for (const relation of path.relations) {
			if (
				(relation.type !== 'belongsTo' && relation.type !== 'hasOne') ||
				relation.recursive !== undefined
			)
				return undefined;
		}
		const targetTable = path.targetTable;
		const resolvedColumn = ctx.validator.resolvePhysicalColumnName(
			targetTable,
			expr.column,
		);
		if (resolvedColumn === undefined) return undefined;
		return modelColumnOutput(outputKey, targetTable, resolvedColumn);
	};
	const addDirectProjection = (outputColumn: string, sourceColumn: string) => {
		const resolvedSourceColumn = resolveSourceColumn(sourceColumn);
		// Record the type-resolution attempt BEFORE the dedup check below so a
		// duplicate output name (second `addColumn` call returning false) is
		// still visible to buildBindingColumnTypes as a second candidate for
		// the same column — the existing dedup silently drops it otherwise.
		addDeclaredOutputCandidate(
			outputColumn,
			resolveDirectProjectionOutput(outputColumn, resolvedSourceColumn),
		);
		let typeInfo: NqlBindingColumnTypeInfo | undefined;
		let untypeableReason: NqlBindingColumnUntypeableReason =
			'unresolvable-source';
		if (sourceIsPhysicalTable) {
			typeInfo = ctx.validator?.getTableColumnType(
				intent.from,
				resolvedSourceColumn,
			);
		} else if (sourceBindingSchema?.columnTypes) {
			typeInfo = sourceBindingSchema.columnTypes[resolvedSourceColumn];
		} else if (sourceBindingSchema?.columnTypesUnavailable) {
			// Chain broke because the SOURCE binding is itself untypeable —
			// surface ITS reason (e.g. 'computed-expression', 'unresolvable-source')
			// rather than a generic wrapper, so the root cause stays visible.
			untypeableReason = sourceBindingSchema.columnTypesUnavailable.reason;
		}
		typeCandidates.push(
			typeInfo !== undefined
				? { column: outputColumn, typed: typeInfo }
				: { column: outputColumn, untypeable: untypeableReason },
		);
		if (!addColumn(outputColumn)) return;
		directProjectionLineage.push({
			kind: 'directProjection',
			sourceTable: intent.from,
			sourceColumn: resolvedSourceColumn,
			outputColumn,
		});
	};
	const addUntypedColumn = (
		outputColumn: string,
		reason: NqlBindingColumnUntypeableReason,
	) => {
		addDeclaredOutputCandidate(
			outputColumn,
			unresolvedOutput(
				outputColumn,
				`binding output '${outputColumn}' has no proven scalar model column source (${reason})`,
			),
		);
		typeCandidates.push({ column: outputColumn, untypeable: reason });
		addColumn(outputColumn);
	};
	const addRelationColumn = (outputColumn: string, expr: ExpressionIntent) => {
		const trusted = getTrustedNqlRelationFilterFields(expr);
		const targetTable = trusted?.hops.at(-1)?.target ?? trusted?.targetTable;
		const isScalarRelationColumn =
			trusted?.selectedColumn !== undefined &&
			trusted.cardinality === 'one' &&
			trusted.recursive === undefined &&
			(trusted.relationType === 'belongsTo' ||
				trusted.relationType === 'hasOne');
		const descriptor =
			targetTable !== undefined && isScalarRelationColumn
				? modelColumnOutput(outputColumn, targetTable, trusted.selectedColumn)
				: trusted !== undefined
					? targetTable !== undefined && trusted.selectedColumn !== undefined
						? modelColumnOutput(
								outputColumn,
								targetTable,
								trusted.selectedColumn,
								{
									kind: 'array',
									cardinality: 'many',
								},
							)
						: undefined
					: expr.kind === 'relationColumn'
						? resolvePhysicalRelationColumnOutput(outputColumn, expr)
						: undefined;
		addDeclaredOutputCandidate(
			outputColumn,
			descriptor ??
				unresolvedOutput(
					outputColumn,
					`relation output '${outputColumn}' has no proven scalar model column source`,
				),
		);
		typeCandidates.push({
			column: outputColumn,
			untypeable: 'relation-column',
		});
		addColumn(outputColumn);
	};
	// #213 B3: `count(*)` / `count(col)` is statically typeable — PostgreSQL
	// always returns bigint for COUNT regardless of the argument, so this is
	// the ONE aggregate the neutral `NqlBindingColumnTypeInfo` union can
	// represent without dialect-specific type-promotion knowledge (ARCH-001;
	// see `{kind:'aggregate', fn:'count'}` in packages/types/src/adapter.ts).
	const addCountAggregateColumn = (outputColumn: string) => {
		addDeclaredOutputCandidate(outputColumn, {
			outputKey: outputColumn,
			source: {
				kind: 'expression',
				reason: `aggregate output '${outputColumn}' has no scalar model column source`,
			},
			shape: { kind: 'aggregate-scalar', aggregate: 'count' },
		});
		typeCandidates.push({
			column: outputColumn,
			typed: { kind: 'aggregate', fn: 'count' },
		});
		addColumn(outputColumn);
	};
	const addSourceColumns = () => {
		for (const column of resolveSourceOutputColumns(intent, ctx, bindingName)) {
			addDirectProjection(column, column);
		}
	};
	const finalizeOutputSchema = (): NqlBindingOutputSchema => {
		const outputSchema = { columns, directProjectionLineage };
		const typesResult = buildBindingColumnTypes(columns, typeCandidates);
		const declaredOutputs = columns.map((column) => {
			const candidates = declaredOutputCandidates.get(column) ?? [];
			if (candidates.length !== 1) {
				return unresolvedOutput(
					column,
					`binding output '${column}' has ambiguous declared output sources`,
				);
			}
			return (
				candidates[0] ??
				unresolvedOutput(
					column,
					`binding output '${column}' has no declared output source`,
				)
			);
		});
		return {
			columns: outputSchema.columns,
			declaredOutputs,
			relationFilters: getBindingRelationFilterMetadata(
				intent,
				ctx,
				outputSchema,
				bindingDependencies,
			),
			...('columnTypes' in typesResult
				? { columnTypes: typesResult.columnTypes }
				: { columnTypesUnavailable: typesResult.untypeable }),
		};
	};

	const { select } = intent;
	if (!select || select.type === 'all') {
		addSourceColumns();
		return finalizeOutputSchema();
	}

	if (select.type === 'fields') {
		for (const field of select.fields) {
			if (field === '*') {
				addSourceColumns();
			} else {
				addDirectProjection(field, field);
			}
		}
		return finalizeOutputSchema();
	}

	if (select.type === 'aggregate') {
		for (const field of select.fields ?? []) {
			addDirectProjection(field, field);
		}
		for (const aggregate of select.aggregates) {
			if (!aggregate.as) {
				throw new NqlSemanticException(
					NqlErrorCodes.SEM_INVALID_SYNTAX,
					`Cannot compute output schema for NQL binding '${bindingName}': aggregate '${aggregate.function}' must use an alias.`,
				);
			}
			// #213 B3: `count` (count(*) / count(col)) is statically
			// typeable — every other aggregate stays fail-loud: sum/avg/
			// min/max type-promotion rules are dialect knowledge with no
			// neutral representation yet (deferred by design, not a scope
			// fence).
			if (aggregate.function === 'count') {
				addCountAggregateColumn(aggregate.as);
			} else {
				addUntypedColumn(aggregate.as, 'unsupported-aggregate');
			}
		}
		return finalizeOutputSchema();
	}

	for (const expr of select.columns) {
		if (expr.kind === 'column' && expr.column === '*') {
			addSourceColumns();
			continue;
		}
		if (expr.kind === 'relationColumn' && expr.column === '*') {
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`Cannot compute output schema for NQL binding '${bindingName}' from relation SELECT * '${expr.relation}.*'. Use explicit aliases for binding outputs.`,
			);
		}
		const outputColumn = expressionOutputColumn(expr);
		if (!outputColumn) {
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`Cannot compute output schema for NQL binding '${bindingName}': selected expression must use an alias.`,
			);
		}
		if (expr.kind === 'column') {
			addDirectProjection(outputColumn, expr.column);
		} else if (expr.kind === 'columnAlias') {
			addDirectProjection(outputColumn, expr.column);
		} else if (expr.kind === 'aggregate' && expr.function === 'count') {
			// #213 B3: `count(*) as n` / `count(col) as n` is statically
			// typeable regardless of which select-shape carries it.
			addCountAggregateColumn(outputColumn);
		} else if (expr.kind === 'relationColumn') {
			addRelationColumn(outputColumn, expr);
		} else {
			// #213 B3 scope fence: every OTHER aggregate expression stays
			// untypeable — unify on 'unsupported-aggregate' so the gate's
			// backward-compat message special-case (keyed on this reason)
			// covers both shapes.
			let reason: NqlBindingColumnUntypeableReason = 'computed-expression';
			if (expr.kind === 'aggregate') reason = 'unsupported-aggregate';
			addUntypedColumn(outputColumn, reason);
		}
	}
	return finalizeOutputSchema();
}

function validateNqlExpressionPaths(
	expr: NqlExpression,
	ctx: CompilerContext,
): void {
	switch (expr.type) {
		case 'path':
			if (expr.segments.length === 1) {
				if (ctx.currentFromTable && isBindingTable(ctx, ctx.currentFromTable)) {
					validateColumnForTable(ctx, ctx.currentFromTable, expr.segments[0]!);
				}
			} else if (
				ctx.currentFromTable &&
				isBindingTable(ctx, ctx.currentFromTable)
			) {
				assertNoBindingRelationPath(
					ctx,
					ctx.currentFromTable,
					expr.segments.join('.'),
				);
			}
			break;
		case 'binary':
			validateNqlExpressionPaths(expr.left, ctx);
			validateNqlExpressionPaths(expr.right, ctx);
			break;
		case 'unary':
			validateNqlExpressionPaths(expr.operand, ctx);
			break;
		case 'comparison':
		case 'jsonComparison':
			validateNqlExpressionPaths(expr.left, ctx);
			validateNqlExpressionPaths(expr.right, ctx);
			break;
		case 'rangeOp':
			validateNqlExpressionPaths(expr.left, ctx);
			if (expr.scalar) {
				validateNqlExpressionPaths(expr.scalar, ctx);
			}
			break;
		case 'in':
			validateNqlExpressionPaths(expr.expression, ctx);
			if (Array.isArray(expr.values)) {
				for (const value of expr.values) {
					validateNqlExpressionPaths(value, ctx);
				}
			}
			break;
		case 'any':
			validateNqlExpressionPaths(expr.column, ctx);
			break;
		case 'between':
			validateNqlExpressionPaths(expr.expression, ctx);
			validateNqlExpressionPaths(expr.low, ctx);
			validateNqlExpressionPaths(expr.high, ctx);
			break;
		case 'isNull':
			validateNqlExpressionPaths(expr.expression, ctx);
			break;
		case 'function':
			for (const arg of expr.args) {
				validateNqlExpressionPaths(arg, ctx);
			}
			break;
		case 'window':
			for (const arg of expr.args) {
				validateNqlExpressionPaths(arg, ctx);
			}
			for (const item of expr.orderBy) {
				validateNqlExpressionPaths(item.expression, ctx);
			}
			for (const partitionBy of expr.partitionBy) {
				validateNqlExpressionPaths(partitionBy, ctx);
			}
			break;
		case 'case':
			if (expr.subject) {
				validateNqlExpressionPaths(expr.subject, ctx);
			}
			for (const when of expr.whenClauses) {
				validateNqlExpressionPaths(when.condition, ctx);
				validateNqlExpressionPaths(when.result, ctx);
			}
			if (expr.elseClause) {
				validateNqlExpressionPaths(expr.elseClause, ctx);
			}
			break;
		case 'jsonAccess':
			validateNqlExpressionPaths(expr.base, ctx);
			break;
		case 'relationFilter':
			assertNoBindingRelationConstruct(
				ctx,
				ctx.currentFromTable,
				'use relation filters',
				expr.relation.join('.'),
			);
			break;
		case 'exists':
		case 'subquery':
			break;
		case 'variable':
		case 'namedParam':
		case 'string':
		case 'number':
		case 'boolean':
		case 'null':
		case 'dateRange':
		case 'rangeLiteral':
			break;
		/* v8 ignore next — defensive: exhaustive switch -- @preserve */
		default:
			break;
	}
}

function compileSetOperation(
	query: NqlQuery,
	setClauseIndex: number,
	ctx: CompilerContext,
	fns: CompilerFns,
	bindings?: ReadonlyMap<string, QueryIntent>,
): SetOperationIntent {
	const setClause = query.clauses[setClauseIndex] as NqlSetClause;

	// Detect clauses following the set operation clause and throw rather than silently drop them.
	// NQL syntax has no clause that applies to a set operation's result; the fluent
	// SetOperationBuilder orders, caps and offsets it. Fail-loud is safer than silent data loss.
	if (setClauseIndex < query.clauses.length - 1) {
		const trailingTypes = query.clauses
			.slice(setClauseIndex + 1)
			.map((c) => c.type)
			.join(', ');
		throw new Error(
			`Clauses after a set operation are not supported (found: ${trailingTypes}).`,
		);
	}

	// Left side: all clauses before the set operation
	const leftQuery: NqlQuery = {
		type: 'query',
		table: query.table,
		clauses: query.clauses.slice(0, setClauseIndex),
	};
	const left = compileQuery(leftQuery, ctx, fns, bindings) as QueryIntent;

	// Right side: inline sub-query or bound name reference.
	let right: QueryIntent | SetOperationIntent;
	if (setClause.right) {
		right = compileNestedQuery(setClause.right, ctx, fns, bindings);
	} else if (setClause.boundName) {
		const bound = bindings?.get(setClause.boundName);
		if (!bound) {
			throw new Error(
				`Set operation references unbound name '${setClause.boundName}'. Use | bind ${setClause.boundName} in a preceding statement.`,
			);
		}
		right = bound;
	} /* v8 ignore start — defensive: parser guarantees right or boundName -- @preserve */ else {
		throw new Error('Set operation missing right operand');
	}
	/* v8 ignore stop -- @preserve */

	// Validate column count compatibility when both sides are explicit
	const leftCount = getExplicitColumnCount(left);
	const rightCount = getExplicitColumnCount(right);
	if (
		leftCount !== undefined &&
		rightCount !== undefined &&
		leftCount !== rightCount
	) {
		throw new Error(
			`${setClause.op.toUpperCase()} requires both sides to have the same number of columns (left: ${leftCount}, right: ${rightCount})`,
		);
	}

	return {
		kind: 'setOperation',
		op: setClause.op as SetOperationType,
		all: setClause.all,
		left,
		right,
	};
}

/**
 * Compile a GROUP BY clause to field names.
 */
function compileGroupByClause(
	clause: NqlGroupByClause,
	ctx: CompilerContext,
): readonly string[] {
	return clause.expressions.map((expr) => {
		validateNqlExpressionPaths(expr, ctx);
		if (expr.type === 'path') {
			const field = expr.segments.join('.');
			if (ctx.currentFromTable && !field.includes('.')) {
				validateColumnForTable(ctx, ctx.currentFromTable, field);
			}
			return field;
		}
		return refuseExpressionIn('group by', expr);
	});
}

/**
 * The expression primitives an ORDER BY expression compiles from, for the
 * SELECT item intent of the same NQL expression (#2009): a column name is a
 * ref, arithmetic an operator, a function call a call.
 */
function sortExpression(
	value: unknown,
	table: string | undefined,
): ExpressionIntent | undefined {
	const column = (name: string): ExpressionIntent => ({
		kind: 'ref',
		column:
			table !== undefined && !name.includes('.') ? `${table}.${name}` : name,
	});
	if (typeof value === 'string') return column(value);
	if (typeof value === 'number' || value === null)
		return { kind: 'literal', value };
	const intent = value as ExpressionIntent;
	switch (intent.kind) {
		case 'arithmetic': {
			const left = sortExpression(intent.left, table);
			const right = sortExpression(intent.right, table);
			return left && right
				? { kind: 'customOp', operator: intent.operator, left, right }
				: undefined;
		}
		case 'function': {
			const args = intent.args.map((arg) => sortExpression(arg, table));
			return args.every((arg) => arg !== undefined)
				? { kind: 'customFn', name: intent.name, args }
				: undefined;
		}
		case 'jsonExtract':
			// Each key is bound; the last step gives text when the access does.
			return intent.path.reduce<ExpressionIntent>(
				(left, key, index) => ({
					kind: 'customOp',
					operator:
						index === intent.path.length - 1 && intent.mode === 'text'
							? '->>'
							: '->',
					left,
					right: typeof key === 'string' ? { kind: 'param', value: key } : key,
				}),
				column(intent.field),
			);
		case 'jsonPathExtract':
			return {
				kind: 'customOp',
				operator: intent.mode === 'text' ? '#>>' : '#>',
				left: column(intent.field),
				right: {
					kind: 'param',
					value: intent.path.map((key) =>
						typeof key === 'string' ? key : key.value,
					),
				},
			};
		case 'literal':
		case 'param':
		case 'case':
		case 'cast':
		case 'unary':
		case 'ref':
		case 'customOp':
		case 'customFn':
			return intent;
		default:
			return undefined;
	}
}

/**
 * Compile an ORDER BY clause to OrderByIntent[].
 */
function compileOrderByClause(
	clause: NqlOrderByClause,
	ctx: CompilerContext,
	fns: CompilerFns,
): readonly OrderByIntent[] {
	return clause.items.map((item) => compileOrderItem(item, ctx, fns));
}

/**
 * Compile a single ORDER BY item.
 */
function compileOrderItem(
	item: NqlOrderItem,
	ctx: CompilerContext,
	fns: CompilerFns,
): OrderByIntent {
	validateNqlExpressionPaths(item.expression, ctx);
	const field = expressionToField(item.expression);
	if (field) {
		if (
			ctx.currentFromTable &&
			field.includes('.') &&
			isBindingTable(ctx, ctx.currentFromTable)
		) {
			assertNoBindingRelationPath(ctx, ctx.currentFromTable, field);
		} else if (
			ctx.currentFromTable &&
			!field.includes('.') &&
			!field.includes('(')
		) {
			validateColumnForTable(ctx, ctx.currentFromTable, field);
		}
		return { field, direction: item.direction };
	}
	if (item.expression.type === 'namedParam') {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`Named parameter :${item.expression.name} cannot be used as an ORDER BY expression because ORDER BY is query structure, not a value`,
			undefined,
			'Choose a trusted structural path for dynamic ordering, such as nqlRaw("order by ...") or the query builder after validating the requested column and direction.',
		);
	}
	const expression = sortExpression(
		compileExpressionToIntent(item.expression, ctx, fns),
		ctx.currentFromTable,
	);
	if (expression === undefined)
		refuseExpressionIn(
			'order by',
			item.expression,
			'a column, arithmetic, a function call, a CASE or a JSON access',
		);
	return { expression, direction: item.direction };
}
