import { isDeepStrictEqual } from 'node:util';
import {
	type AdapterCompilerDeps,
	type CompilerDialect,
	type CursorOrder,
	compileCteDefinitions,
	compileCteQueryEnvelope,
	compileSelect,
	createPlanReportForCteQuery,
	deduplicateRootProjection,
	defaultFkDerivation,
	deparseSqlite,
	finalizeEnvelope,
	funcCall,
	queryLocal,
	shiftParameters,
	sqlColumnRef,
	sqlResTarget,
	unwrapIssuedParamIntent,
} from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import {
	getRelationalReadPolicy,
	includeStrategyOf,
	isRewrittenSubqueryPredicate,
	planInScope,
	resolveFromlessExpression,
	resolveReadWhereColumn,
	SQLITE_CAPABILITIES,
} from '@dbsp/core/internal';
import {
	type Adapter,
	type BatchValuesJoinPayload,
	type ColumnIR,
	type CompiledQuery,
	type CompileOptions,
	type CteQueryIntent,
	type ExpressionIntent,
	type IncludePayloadShape,
	isParamIntent,
	type ModelIR,
	NotYetSupportedError,
	type NqlBindingOutputSchema,
	type PlanReport,
	type QueryIntent,
	type RawCteIntent,
	type ResolvedColumnOperand,
	type ResolvedCondition,
	type ResolvedExpression,
	type ResolvedNestedSelect,
	type ResolvedProjection,
	type ResolvedRange,
	type ResolvedRhs,
	type ResolvedSubqueryBody,
	type SelectExecution,
	toColumnList,
	type UnnestCteIntent,
	type WindowIntent,
} from '@dbsp/types';
import { compiledQueryFromProjection } from '@dbsp/types/adapter-sdk';
import {
	type CursorRead,
	cursorReadRequested,
	type ResolvedIncludeNode,
	type ResolvedRelationPath,
	recordCursorSlots,
} from '@dbsp/types/internal';
import {
	type ColumnLookup,
	hasDirectAggregateInput,
	lowerSqliteAggregateCondition,
	outputName,
	qualifySqliteAggregateArgument,
	referenceFields,
	requireSqliteGrouping,
	rowIdentity,
	sqliteAggregate,
	sqliteAggregateName,
	sqliteDecimalAggregateName,
	sqliteKeyTargets,
	sqliteKeyValue,
} from './aggregate-read.js';
import {
	compileSqliteBatchRange,
	compileSqliteBatchSelect,
	sqliteBatchFields,
} from './batch.js';
import {
	calculatesFromAggregates,
	compareMixedNumbers,
	computedColumn,
	hasMixedNumbers,
	hasResolvedComputedValue,
	isAggregateIntent,
	isComputedReadFunction,
	isComputedReadIntent,
	isInt32CountCast,
	literalValue,
	sqliteComputedRead,
	sqliteProjectedLiteral,
} from './computed-read.js';
import {
	checkSqliteCursorKeys,
	checkSqliteCursorSource,
	lowerSqliteCursorPage,
	nameSqliteCursorOutputs,
} from './cursor-read.js';
import {
	exactDecimalOperand,
	orderSqliteDecimal,
	sqliteDecimalReadComparison,
} from './decimal-read.js';
import {
	sqliteCompilerDialect,
	sqliteJsonbFunctions,
	sqliteJsonbKey,
	sqliteJsonbOperand,
	sqliteJsonbTextKey,
} from './dialect.js';
import { compareSqliteEnum, sqliteEnumRank } from './enum-read.js';
import {
	type Fts5KeyResolver,
	fts5MatchFunction,
	fts5ScoreFunction,
	lowerFts5Match,
	lowerFts5Score,
} from './fts5.js';
import { jsonAssembly, lowerSqliteJsonAssembly } from './json-assembly.js';
import {
	admitJsonbLiteralKey,
	checkJsonExpressionCondition,
	checkJsonTextOperand,
	isJsonSqlNullTest,
	jsonExpressionType,
	jsonOperandType,
	refuseJsonDocumentComparison,
	refuseListPredicate,
} from './json-expressions.js';
import {
	foldSqliteIdentifier,
	requireSqliteNestedOutputName,
	sqliteDeclaredNames,
} from './names.js';
import { compileSqliteNqlRuntimeCte } from './nql-bindings.js';
import {
	materializeSqliteOrdering,
	type RankedColumnSlot,
	rankSqliteSelect,
} from './ranked-read.js';
import {
	resolveSqliteImplicitOutputs,
	type SqliteIncludedRows,
	type SqliteReadOutput,
	type SqliteReadProjection,
	sqliteIncludedRows,
	withSqliteReadOptions,
} from './read.js';
import {
	checkRecursiveIssuers,
	checkRecursiveStep,
	finishRecursiveArms,
	isRecursiveInt32,
	type RecursiveArm,
	refuseRecursiveRead,
} from './recursive-read.js';
import {
	checkSqliteCompileSchema,
	checkSqliteExpressions,
} from './refusals.js';
import { unsupportedCollation } from './schema/feature-admission.js';
import { typedJsonPredicates } from './typed-json-predicates.js';
import {
	classifySqliteColumn,
	type SqliteColumnType,
} from './values/column-type.js';
import { sqliteDecimalAggregates } from './values/decimal-aggregates.js';
import { encodeSqliteOperand } from './values/encode.js';
import {
	sourceSqliteModel,
	sqliteEnumModel,
	sqliteEnumType,
} from './values/enum.js';
import { isWellFormedText } from './values/json.js';
import {
	isVectorDistanceFunction,
	lowerVectorDistance,
	type VectorColumnResolver,
} from './vector-distance.js';
import { checkSqliteReadWindows, lowerSqliteWindow } from './window-read.js';

const sqlitePredicateComparison = {
	...sqliteCompilerDialect.encodeComparison,
	...sqliteDecimalReadComparison,
	predicate: ((comparison) =>
		compareSqliteEnum(comparison) ??
		compareMixedNumbers(comparison) ??
		sqliteDecimalReadComparison.predicate?.(comparison)) satisfies NonNullable<
		NonNullable<CompilerDialect['encodeComparison']>['predicate']
	>,
};

export function deferredRead(construct: string, rewrite?: string): never {
	const error = new NotYetSupportedError(construct, 'SQLite read', 2341);
	if (rewrite) error.message += ` ${rewrite}`;
	throw error;
}

/** Refuse an input that the caller has to correct, and say what to write instead. */
export function refusedRead(reason: string): never {
	throw new InvalidOperationError('SQLite read', reason);
}

export function deferredWrite(construct: string): never {
	throw new NotYetSupportedError(construct, 'SQLite operation', 2341);
}

function columnFromTable(
	field: string,
	source: SqliteReadProjection['table'],
): ColumnIR {
	const prefix = `${source.name}.`;
	const declaration =
		source.columns.find((entry) => entry.name === field) ??
		(field.startsWith(prefix)
			? source.columns.find(
					(entry) => entry.name === field.slice(prefix.length),
				)
			: undefined);
	return (
		declaration ??
		deferredRead(
			`Reference to "${field}" outside the declared columns of "${source.name}"`,
		)
	);
}

export function requireSqliteModel(
	options: CompileOptions | undefined,
): ModelIR {
	const model = options?.model;
	if (!model)
		throw new Error(
			'Compile SQLite queries through an ORM with a declared table.',
		);
	return model;
}

function compilerDeps(
	options: CompileOptions | undefined,
): AdapterCompilerDeps {
	const model = sqliteEnumModel(requireSqliteModel(options));
	return {
		model,
		declaredNames: sqliteDeclaredNames(model),
		...(options?.defaultFilters && { defaultFilters: options.defaultFilters }),
		schemaName: 'main',
		dbCasing: 'preserve',
		defaultPk: 'id',
		deriveFk: defaultFkDerivation,
		dialectCapabilities: SQLITE_CAPABILITIES,
		compilerDialect: sqliteCompilerDialect,
	};
}

/** The dependencies of a read that is planned here and can return an include. */
function includeCompilerDeps(
	options: CompileOptions | undefined,
	adapter: Adapter,
): AdapterCompilerDeps {
	const resolveIncludeStrategy = includeStrategyOf(adapter);
	return {
		...compilerDeps(options),
		...(resolveIncludeStrategy && { resolveIncludeStrategy }),
	};
}

type ResolveColumn = {
	(operand: ResolvedColumnOperand): ColumnIR;
	/** In a grouped read, resolves the columns that an aggregate reads. */
	readonly ungrouped?: ResolveColumn;
};

function resolvedColumnOrigins() {
	const columns = new WeakMap<SqlNode, ResolvedColumnOperand>();
	return {
		get: (node: SqlNode) => columns.get(node),
		record(node: SqlNode, operand: ResolvedColumnOperand) {
			columns.set(node, operand);
		},
	};
}

function lowerSqlitePredicateBody(
	range: ResolvedRange,
	predicate: SqlNode,
	parameters: unknown[],
	resolveColumn: ResolveColumn,
	isJsonText?: (node: SqlNode) => boolean,
): SqlNode {
	const computed = sqliteComputedRead(
		(field, qualifier) => {
			if (qualifier !== undefined && qualifier !== range.alias)
				deferredRead(
					'Computed operand from an enclosing read',
					'Use a column of the inner table in the computed expression and correlate using an ordinary column comparison.',
				);
			return {
				column: resolveColumn({ kind: 'column', range, column: field }),
			};
		},
		range.alias,
		parameters,
		undefined,
		{ localPredicate: true, ...(isJsonText && { isJsonText }) },
	);
	const lowered = computed.predicate(predicate);
	computed.bind();
	return lowered;
}

function computedPredicateValue(
	expression: ResolvedRhs | undefined,
	resolveColumn: ResolveColumn,
): boolean {
	return hasResolvedComputedValue(expression, (value) => {
		const operand = value.kind === 'ref' ? value.operand : value;
		if (operand.kind !== 'column' && operand.kind !== 'outerRef') return false;
		const type = classifySqliteColumn(resolveColumn(operand));
		return type.kind === 'integer' && type.bits === 32;
	});
}

export function checkComparison(
	column: ColumnIR,
	sorting: boolean,
): SqliteColumnType['kind'] {
	const { kind } = classifySqliteColumn(column);
	if (kind === 'json' || kind === 'jsonb') refuseJsonDocumentComparison();
	if (kind === 'list') refuseListPredicate();
	if (kind === 'vector')
		deferredRead(
			`Comparison or ordering of vector column "${column.name}"`,
			'Use a scalar column for comparison or a vector distance to order rows.',
		);
	if (kind === 'decimal') {
		deferredRead(
			`Comparison or ordering of decimal column "${column.name}"`,
			sorting
				? 'Project the decimal values and sort them in your application, or order by a different column.'
				: 'Project the decimal values and compare them in your application, or compare a different column.',
		);
	}
	return kind;
}

function checkColumnComparison(
	left: ColumnIR,
	right: ColumnIR,
	ordered: boolean,
): void {
	if (
		checkComparison(left, ordered) !== checkComparison(right, ordered) ||
		sqliteEnumType(left)?.name !== sqliteEnumType(right)?.name
	) {
		throw new InvalidOperationError(
			'SQLite comparison',
			`Columns "${left.name}" and "${right.name}" use different SQLite value types. Compare columns of the same declared type.`,
		);
	}
}

function addQualifier(
	ranges: Map<string, ResolvedRange>,
	range: ResolvedRange,
): void {
	const key = foldSqliteIdentifier(range.alias);
	const existing = ranges.get(key);
	if (existing && existing.id !== range.id) {
		throw new InvalidOperationError(
			'SQLite qualifier',
			`Qualifiers "${existing.alias}" and "${range.alias}" compare equal. Choose a different join alias.`,
		);
	}
	ranges.set(key, range);
}

function checkRelationKeys(
	pairs: ResolvedRelationPath['hops'][number]['pairs'],
	from: ResolvedRange,
	to: ResolvedRange,
	resolveColumn: ResolveColumn,
	recursiveRelation?: string,
): void {
	for (const { fromColumn, toColumn } of pairs) {
		const left = resolveColumn({
			kind: 'column',
			range: from,
			column: fromColumn,
		});
		const right = resolveColumn({
			kind: 'column',
			range: to,
			column: toColumn,
		});
		if (recursiveRelation === undefined)
			checkColumnComparison(left, right, false);
		else checkRecursiveIncludeKey(left, right, recursiveRelation);
	}
}

function requireJsonbColumn(column: ColumnIR | undefined): void {
	const kind = column && classifySqliteColumn(column).kind;
	if (kind === 'jsonb') return;
	if (kind === 'list') refuseListPredicate();
	throw new InvalidOperationError(
		'SQLite JSONB read',
		'Use a declared JSONB column or a -> extraction.',
	);
}

function jsonTextSourceColumn(
	left: SqlNode,
	rootQualifier: string,
): string | undefined {
	const fields = referenceFields(left);
	if (
		fields?.length !== 1 &&
		(fields?.length !== 2 || outputName(fields[0]) !== rootQualifier)
	)
		return;
	return outputName(fields.at(-1));
}

function admitsJsonScalarKey(
	right: SqlNode,
	parameters: unknown[],
	terminal: boolean,
): boolean {
	const bound = 'ParamRef' in right ? right.ParamRef.number : undefined;
	if (bound === undefined) return admitJsonbLiteralKey(literalValue(right));
	if (!terminal) return true;
	const key = parameters[bound - 1];
	return key === null || typeof key === 'string';
}

type SubqueryScope = {
	readonly typedJsonPredicates?: boolean;
	readonly fts5Read?: boolean;
	readonly decimalWhere?: boolean;
	readonly model: ModelIR;
	readonly depth: number;
	readonly scalar: boolean;
	readonly allowNestedPredicates?: boolean;
	readonly scalarFieldComparison?: boolean;
	readonly bindings?: ReadonlyMap<string, ReadBinding>;
	readonly decimalReads?: boolean;
	readonly upsertTarget?: string;
	readonly computedRange?: ResolvedRange;
	readonly recordComputedRange?: (range: ResolvedRange) => void;
};

function admitComputedFilter(
	allowComputed: boolean,
	scope?: SubqueryScope,
): void {
	if (!allowComputed || (scope?.computedRange && !scope.recordComputedRange))
		deferredRead(
			'Computed predicate in this filter',
			'Use a declared-column predicate here, or compute the predicate in a separate read.',
		);
	if (scope?.computedRange) scope.recordComputedRange?.(scope.computedRange);
}

function checkConflictRead(
	range: ResolvedRange,
	scope: SubqueryScope | undefined,
): void {
	if (range.source === 'declared' && range.table === scope?.upsertTarget)
		throw new InvalidOperationError(
			'upsert',
			'SQLite reads earlier changes when a multi-row conflict predicate reads the target table. Use one statement per row if later rows should see earlier changes.',
		);
}

function refuseScalarSubquery(
	kind:
		| NonNullable<QueryIntent['select']>['type']
		| ResolvedProjection['kind']
		| undefined,
): never {
	if (kind === 'aggregate')
		deferredRead('Aggregate scalar subquery', 'Run the aggregate separately.');
	if (kind === 'expressions' || kind === 'expression')
		deferredRead(
			'Scalar subquery with an expression projection',
			'Run the inner query separately.',
		);
	deferredRead(
		'Scalar subquery without a declared aggregate',
		'SQLite takes the first row if the body returns several. Run a separate read or compute the minimum or maximum of the matching rows.',
	);
}

function refuseScalarExpression(
	expression: Extract<ResolvedExpression, { kind: 'subquery' }>,
): never {
	return refuseScalarSubquery(
		'select' in expression
			? expression.select.intent.select?.type
			: expression.body.select.kind,
	);
}

function checkPredicateSubquery(
	body: Extract<ResolvedSubqueryBody, { use: 'exists' | 'in' }>,
	resolveColumn: ResolveColumn,
	ranges: ReadonlyMap<string, ResolvedRange>,
	rootId: string,
	scope: SubqueryScope | undefined,
): void {
	if (!scope || scope.allowNestedPredicates === false)
		deferredRead(
			'Predicate subquery in this filter',
			'Use the root WHERE, an IN or EXISTS body, or a separate read.',
		);
	if (scope.depth >= 3)
		deferredRead(
			'More than three nested predicate subqueries',
			'Run an inner query separately.',
		);
	const issued = getRelationalReadPolicy(body);
	if (
		issued &&
		sourceSqliteModel(issued.model) !== sourceSqliteModel(scope.model)
	)
		refusedRead(
			'Predicate subquery from a different declaring model is not supported. Build the body with the same ORM or use a detached subquery().',
		);
	const local =
		body.range.source === 'local' &&
		body.use === 'in' &&
		scope.bindings?.has(body.range.table);
	if (body.range.source !== 'declared' && !local)
		deferredRead(
			'Predicate subquery over a query-local range',
			'Read a declared table or use IN with a named read in the current statement.',
		);
	checkConflictRead(body.range, scope);
	if (!local && !scope.model.getTable(body.range.table))
		deferredRead(
			`Predicate subquery over undeclared table "${body.range.table}"`,
			'Declare the table in the ORM schema.',
		);
	if (body.use === 'in' && (body.orderBy.length || body.limit !== undefined))
		deferredRead(
			'Ordering or pagination in a membership subquery',
			'Remove the order and limit, or run the inner query separately.',
		);
	const inner = new Map(ranges);
	addQualifier(inner, body.range);
	const nested = {
		...scope,
		depth: scope.depth + 1,
		scalar: scope.scalar && body.use === 'exists',
		scalarFieldComparison: false,
		computedRange: body.range,
	};
	const predicateRoot =
		scope.typedJsonPredicates === false ? rootId : body.range.id;
	if (body.where)
		checkCondition(
			body.where,
			resolveColumn,
			inner,
			predicateRoot,
			true,
			nested,
			true,
		);
	if (body.defaultFilter)
		checkCondition(
			body.defaultFilter,
			resolveColumn,
			inner,
			predicateRoot,
			true,
			nested,
			true,
		);
}

type ScalarReadOutput = Pick<
	NamedReadOutput,
	'column' | 'js' | 'inlineJsonb' | 'aggregateScalar'
>;

function recursiveBindingColumn(column: ColumnIR, output: string): ColumnIR {
	if (
		classifySqliteColumn(column).kind !== 'text' ||
		unsupportedCollation(column.collation)
	)
		deferredRead(
			'Recursive relation read of a non-text column from an NQL binding',
			'Read the relation in a separate call.',
		);
	return {
		name: output,
		type: column.type,
		originalDbType: 'text[]',
		nullable: false,
	};
}

function scalarFieldOutput(
	intent: QueryIntent,
	range: ResolvedRange,
	resolveColumn: ResolveColumn,
	bindings: SubqueryScope['bindings'],
): ScalarReadOutput {
	const selection = deduplicateRootProjection(intent)?.select;
	const binding =
		range.source === 'local' ? bindings?.get(range.table) : undefined;
	const fields =
		selection?.type === 'fields'
			? selection.fields
			: selection?.type === 'expressions'
				? selection.columns.map((expression) => {
						if (expression.kind === 'star') return '*';
						if (
							expression.kind === 'ref' ||
							expression.kind === 'column' ||
							expression.kind === 'columnAlias'
						)
							return expression.column;
						return undefined;
					})
				: ['*'];
	const [selectedField] = fields.length ? fields : ['*'];
	const wildcard = selectedField === '*';
	if (fields.length > 1 || (wildcard && binding?.outputs.size !== 1))
		refusedRead(
			'Scalar subquery without one known output is not supported. Select one field explicitly.',
		);
	const field = wildcard ? binding?.outputs.keys().next().value : selectedField;
	if (field === undefined) return refuseScalarSubquery(selection?.type);
	// The shared SELECT compiler qualifies ref expressions. Fields and column
	// aliases already name one column of the inner range, including any dots.
	let name = field;
	if (
		!wildcard &&
		selection?.type === 'expressions' &&
		selection.columns[0]?.kind === 'ref' &&
		field.includes('.')
	) {
		const qualifier = [range.alias, range.table]
			.filter((candidate) => field.startsWith(`${candidate}.`))
			.sort((left, right) => right.length - left.length)[0];
		if (qualifier === undefined)
			deferredRead(
				'Scalar projection of an enclosing field',
				'Select a field from the inner read.',
			);
		name = field.slice(qualifier.length + 1);
	}
	const output = binding?.outputs.get(name);
	const column = resolveColumn({ kind: 'column', range, column: name });
	return {
		column: { ...column, nullable: true },
		...(output?.js && { js: output.js }),
		...(output?.inlineJsonb && { inlineJsonb: true }),
	};
}

function checkScalarRead(
	select: ResolvedNestedSelect,
	resolveColumn: ResolveColumn,
	scope: SubqueryScope | undefined,
	uncorrelated = false,
): ScalarReadOutput {
	if (!scope?.scalar)
		deferredRead(
			'Aggregate scalar subquery in this filter',
			'Use a direct comparison in the root WHERE or an EXISTS body.',
		);
	if (scope.depth >= 3)
		deferredRead(
			'More than three nested read bodies',
			'Run an inner read separately.',
		);
	const { intent, execution } = select;
	const policy = getRelationalReadPolicy(intent);
	if (
		policy &&
		sourceSqliteModel(policy.model) !== sourceSqliteModel(scope.model)
	)
		refusedRead(
			`${intent.select?.type === 'aggregate' ? 'Aggregate scalar' : 'Scalar field'} subquery from a different declaring model is not supported. Build the body with the same ORM or use a detached subquery().`,
		);
	const { rootRange, where } = execution;
	checkConflictRead(rootRange, scope);
	const selection = intent.select;
	const aggregate =
		selection?.type === 'aggregate' ? selection.aggregates[0] : undefined;
	if (
		selection?.type === 'aggregate' &&
		(!aggregate || !sqliteAggregateName(aggregate.function))
	)
		return refuseScalarSubquery(selection.type);
	if (
		intent.groupBy?.length ||
		intent.having ||
		intent.distinct ||
		intent.distinctOn?.length ||
		intent.lock ||
		intent.countWrap ||
		intent.existsWrap ||
		execution.joins.length ||
		execution.includes.length ||
		intent.orderBy?.some(
			({ expression }) =>
				expression !== undefined &&
				expression.kind !== 'ref' &&
				expression.kind !== 'column',
		) ||
		(selection?.type === 'aggregate' &&
			(selection.aggregates.length !== 1 ||
				selection.fields?.length ||
				aggregate?.filter ||
				intent.orderBy?.length ||
				intent.limit !== undefined ||
				intent.offset !== undefined))
	)
		deferredRead(
			aggregate
				? 'Aggregate scalar subquery with read modifiers'
				: 'Scalar field subquery with unsupported read modifiers',
			aggregate
				? 'Use one ungrouped aggregate without read modifiers, or run the body separately.'
				: 'Select one field from a simple read, or run the body separately.',
		);
	const qualifiers = new Map<string, ResolvedRange>();
	for (const enclosing of select.enclosing)
		for (const range of enclosing) addQualifier(qualifiers, range);
	addQualifier(qualifiers, rootRange);
	if (where) {
		checkCondition(
			where,
			(operand) => {
				if (uncorrelated && operand.range.id !== rootRange.id)
					deferredRead(
						'Correlated scalar projection in an aggregating read',
						'Use an independent scalar or run the correlated read separately.',
					);
				return resolveColumn(operand);
			},
			qualifiers,
			rootRange.id,
			false,
			undefined,
			false,
			scope.decimalWhere ?? scope.decimalReads,
		);
	}
	if (!aggregate)
		return scalarFieldOutput(intent, rootRange, resolveColumn, scope.bindings);
	const field = aggregate.field ?? '*';
	const qualifier = [rootRange.alias, rootRange.table].find((name) =>
		field.startsWith(`${name}.`),
	);
	if (qualifier === undefined && field.includes('.'))
		deferredRead(
			'Aggregate scalar argument from an enclosing read',
			'Qualify a column with the inner read’s table name or alias.',
		);
	const name =
		qualifier === undefined ? field : field.slice(qualifier.length + 1);
	const star = name === '*';
	const compiled = sqliteAggregate(
		funcCall(aggregate.function, star ? [] : [sqlColumnRef(queryLocal(name))], {
			star,
			...(aggregate.distinct !== undefined && { distinct: aggregate.distinct }),
		}),
		(column) => ({
			column: resolveColumn({ kind: 'column', range: rootRange, column }),
		}),
	);
	if (
		compiled &&
		!scope.decimalReads &&
		sqliteDecimalAggregateName(compiled.node)
	)
		deferredRead(
			'Decimal aggregate in a nested read',
			'Calculate the decimal aggregate in a separate read.',
		);
	if (!compiled) throw new Error('Missing SQLite scalar aggregate type.');
	return { column: compiled.result, aggregateScalar: true };
}

function checkCondition(
	condition: ResolvedCondition,
	resolveColumn: ResolveColumn,
	ranges: ReadonlyMap<string, ResolvedRange>,
	rootId: string,
	allowRelation = true,
	subqueries?: SubqueryScope,
	allowComputed = false,
	decimalWhere = subqueries?.decimalWhere ?? subqueries?.decimalReads ?? false,
): void {
	const typedPredicates = subqueries?.typedJsonPredicates !== false;
	switch (condition.kind) {
		case 'and':
		case 'or':
			for (const item of condition.conditions)
				checkCondition(
					item,
					resolveColumn,
					ranges,
					rootId,
					allowRelation,
					subqueries,
					allowComputed,
					decimalWhere,
				);
			return;
		case 'not':
			checkCondition(
				condition.condition,
				resolveColumn,
				ranges,
				rootId,
				allowRelation,
				subqueries,
				allowComputed,
				decimalWhere,
			);
			return;
		case 'expression': {
			if (
				checkJsonExpressionCondition(
					condition,
					rootId,
					(operand) => {
						if (operand.range.id !== rootId) return;
						return classifySqliteColumn(resolveColumn(operand));
					},
					typedPredicates,
				)
			)
				return;
			const { comparison, expression } = condition;
			if (
				expression.kind === 'call' &&
				isVectorDistanceFunction(expression.name)
			)
				deferredRead(
					'Vector distance in this filter',
					'Project or order by the distance in a standalone typed read.',
				);
			if (expression.kind === 'call' && expression.name === fts5MatchFunction) {
				if (!comparison && subqueries?.fts5Read && subqueries.depth === 0)
					return;
				deferredRead(
					'FTS5 match in this filter',
					'Use fts5Match() in the WHERE of a standalone typed read.',
				);
			}
			if (expression.kind === 'subquery') refuseScalarExpression(expression);
			const computed =
				computedPredicateValue(expression, resolveColumn) ||
				computedPredicateValue(comparison?.right, resolveColumn);
			if (computed) {
				admitComputedFilter(allowComputed, subqueries);
				if (
					comparison
						? ![
								'eq',
								'neq',
								'gt',
								'gte',
								'lt',
								'lte',
								'isDistinctFrom',
							].includes(comparison.operator)
						: expression.kind !== 'operator' ||
							!['=', '<>', '!=', '>', '>=', '<', '<='].includes(
								expression.operator,
							)
				)
					deferredRead(
						'Computed predicate',
						'Compare the computed value with a scalar value.',
					);
				const checkWhen = (
					predicate: ResolvedCondition,
					place: ConditionPlace,
				) =>
					checkCondition(
						predicate,
						resolveInPlace(resolveColumn, place),
						ranges,
						rootId,
						false,
						undefined,
						place !== 'aggregateFilter',
						decimalWhere,
					);
				checkComputedWhen(expression, checkWhen);
				checkComputedWhen(comparison?.right, checkWhen);
				return;
			}
			if (
				!comparison ||
				expression.kind !== 'ref' ||
				expression.operand.kind !== 'column'
			) {
				deferredRead(`${condition.kind} condition`);
			}
			checkCondition(
				{ kind: 'comparison', left: expression.operand, ...comparison },
				resolveColumn,
				ranges,
				rootId,
				allowRelation,
				subqueries,
				allowComputed,
				decimalWhere,
			);
			return;
		}
		case 'like': {
			const { left } = condition;
			if (condition.jsonPath?.length) {
				if (left.range.id !== rootId)
					deferredRead('JSONB path outside the root table');
				requireJsonbColumn(resolveColumn(left));
				for (const key of condition.jsonPath) sqliteJsonbKey(key.value);
				return;
			}
			if (classifySqliteColumn(resolveColumn(left)).kind !== 'text')
				deferredRead('LIKE on a non-text column');
			return;
		}
		case 'any':
		case 'in': {
			const { left } = condition;
			if (left.kind === 'aggregate') deferredRead('Membership of an aggregate');
			const declaration = resolveColumn(left);
			if (sqliteEnumType(declaration))
				deferredRead(
					'Enum membership',
					'Compare each declared label with equality.',
				);
			if (condition.kind === 'in' && condition.operand.kind === 'subquery') {
				const { body } = condition.operand;
				checkPredicateSubquery(body, resolveColumn, ranges, rootId, subqueries);
				if (
					body.select.range.id !== body.range.id ||
					body.select.column === '*'
				)
					deferredRead(
						'Membership subquery projection',
						'Select one declared column of the inner table.',
					);
				checkColumnComparison(
					resolveColumn(left),
					resolveColumn(body.select),
					false,
				);
				return;
			}
			if (decimalWhere && condition.kind === 'in') {
				const type = classifySqliteColumn(declaration);
				if (type.kind === 'decimal' && type.scale !== undefined) {
					checkDecimalCollation(declaration);
					return;
				}
			}
			checkComparison(declaration, false);
			return;
		}
		case 'subquery':
			if (condition.use === 'scalar')
				refuseScalarSubquery(condition.body.select.kind);
			checkPredicateSubquery(
				condition.body,
				resolveColumn,
				ranges,
				rootId,
				subqueries,
			);
			return;
		case 'null':
		case 'comparison': {
			const { left } = condition;
			if (left.kind === 'aggregate') deferredRead('Condition on an aggregate');
			const declaration = resolveColumn(left);
			if (condition.kind === 'null') return;
			const { right } = condition;
			const leftType = classifySqliteColumn(declaration).kind;
			if (leftType === 'enum') {
				const { operator } = condition;
				if (
					condition.jsonPath ||
					left.range.source !== 'declared' ||
					!['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'isDistinctFrom'].includes(
						operator,
					)
				)
					deferredRead(
						'Enum comparison',
						'Compare a declared enum column directly.',
					);
				if (right.kind === 'parameter' || right.kind === 'literal') {
					encodeSqliteOperand(declaration, right.value);
					return;
				}
				const operand = right.kind === 'ref' ? right.operand : right;
				if (
					(operand.kind !== 'column' && operand.kind !== 'outerRef') ||
					operand.range.source !== 'declared'
				)
					deferredRead(
						'Enum comparison with an expression or unnamed enum range',
						'Compare a label or a column of the same declared enum.',
					);
				checkColumnComparison(declaration, resolveColumn(operand), false);
				return;
			}
			if (
				!condition.jsonPath &&
				(leftType === 'json' || leftType === 'jsonb')
			) {
				if (
					checkJsonExpressionCondition(
						{
							kind: 'expression',
							expression: { kind: 'ref', operand: left },
							comparison: { operator: condition.operator, right },
						},
						rootId,
						(operand) =>
							operand.range.id === rootId
								? classifySqliteColumn(resolveColumn(operand))
								: undefined,
						typedPredicates,
					)
				)
					return;
			}
			const computed =
				!condition.jsonPath && computedPredicateValue(right, resolveColumn);
			if (computed) {
				admitComputedFilter(allowComputed, subqueries);
				if (
					!['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'isDistinctFrom'].includes(
						condition.operator,
					)
				)
					deferredRead(
						'Computed predicate',
						'Compare the computed value with a scalar value.',
					);
				checkComputedWhen(right, (predicate) =>
					checkCondition(
						predicate,
						resolveColumn,
						ranges,
						rootId,
						false,
						undefined,
						true,
						decimalWhere,
					),
				);
				return;
			}
			const operator = condition.operator as string;
			const ordered =
				operator !== 'eq' &&
				operator !== 'neq' &&
				operator !== 'isDistinctFrom';
			if (right.kind === 'subquery') {
				if (
					!('select' in right) ||
					condition.jsonPath ||
					operator === 'like' ||
					operator === 'ilike'
				)
					refuseScalarExpression(right);
				if (
					right.select.intent.select?.type !== 'aggregate' &&
					(!subqueries?.scalarFieldComparison ||
						(operator !== 'eq' && operator !== 'gt'))
				)
					deferredRead(
						'Scalar field subquery in this comparison',
						'Use an equality or greater-than comparison in a read’s root WHERE, or read the scalar separately.',
					);
				checkColumnComparison(
					declaration,
					checkScalarRead(right.select, resolveColumn, subqueries).column,
					ordered,
				);
				return;
			}
			if (condition.jsonPath?.length) {
				if (left.range.id !== rootId)
					deferredRead('JSONB path outside the root table');
				requireJsonbColumn(declaration);
				for (const key of condition.jsonPath) sqliteJsonbKey(key.value);
				if (condition.jsonMode === 'json') {
					if (isJsonSqlNullTest(operator, right)) return;
					if (
						typedPredicates &&
						(operator === 'eq' || operator === 'neq') &&
						jsonOperandType(right, rootId, (operand) =>
							operand.range.id === rootId
								? classifySqliteColumn(resolveColumn(operand))
								: undefined,
						) === 'jsonb'
					)
						return;
					refuseJsonDocumentComparison();
				}
				if (right.kind !== 'parameter' && right.kind !== 'literal')
					deferredRead('Expression in a JSONB path comparison');
				checkJsonTextOperand(right.value);
				return;
			}
			if (condition.jsonPath) deferredRead('Comparison on a JSON path');
			if (right.kind !== 'parameter') {
				const operand =
					right.kind === 'ref'
						? right.operand
						: right.kind === 'column' || right.kind === 'outerRef'
							? right
							: undefined;
				if (!operand || operator === 'like' || operator === 'ilike')
					deferredRead('Expression in a comparison');
				const other = resolveColumn(operand);
				if (
					decimalWhere &&
					operator !== 'isDistinctFrom' &&
					classifySqliteColumn(declaration).kind === 'decimal' &&
					classifySqliteColumn(other).kind === 'decimal'
				) {
					checkDecimalCollation(declaration);
					checkDecimalCollation(other);
					return;
				}
				if (
					decimalWhere &&
					operator !== 'isDistinctFrom' &&
					hasMixedNumbers(declaration, other)
				) {
					for (const column of [declaration, other])
						if (classifySqliteColumn(column).kind === 'decimal')
							checkDecimalCollation(column);
					return;
				}
				checkColumnComparison(declaration, other, ordered);
				return;
			}
			if (operator === 'like' || operator === 'ilike') {
				if (classifySqliteColumn(declaration).kind !== 'text')
					deferredRead('LIKE on a non-text column');
				return;
			}
			if (
				'bound' in right &&
				!right.bound &&
				right.value === null &&
				(operator === 'eq' || operator === 'neq')
			)
				return;
			if (
				decimalWhere &&
				classifySqliteColumn(declaration).kind === 'decimal' &&
				(operator !== 'isDistinctFrom' || right.value === null)
			) {
				checkDecimalCollation(declaration);
				return;
			}
			checkComparison(declaration, ordered);
			return;
		}
		case 'relation': {
			const hop = condition.hops[0];
			const path = condition.path.hops[0];
			if (
				!allowRelation ||
				condition.hops.length !== 1 ||
				!hop ||
				!path ||
				hop.recursion ||
				condition.joins.length
			) {
				throw new InvalidOperationError(
					'SQLite relation filter',
					'Use a direct relation predicate or filter explicitly joined columns.',
				);
			}
			checkConflictRead(hop.to, subqueries);
			checkRelationKeys(path.pairs, hop.from, hop.to, resolveColumn);
			const inner = new Map(ranges);
			addQualifier(inner, hop.to);
			// Rewritten inverse-FK IN keeps the predicate-body permissions of IN.
			const nested = subqueries && {
				...subqueries,
				depth: subqueries.depth + 1,
				scalar: false,
				scalarFieldComparison: false,
				allowNestedPredicates: isRewrittenSubqueryPredicate(condition),
				computedRange: hop.to,
			};
			const predicateRoot = typedPredicates ? hop.to.id : rootId;
			if (hop.defaultFilter)
				checkCondition(
					hop.defaultFilter,
					resolveColumn,
					inner,
					predicateRoot,
					false,
					nested,
					nested !== undefined,
					decimalWhere,
				);
			if (condition.predicate)
				checkCondition(
					condition.predicate,
					resolveColumn,
					inner,
					predicateRoot,
					false,
					nested,
					nested !== undefined,
					decimalWhere,
				);
			return;
		}
		case 'jsonContains':
			if (condition.left.range.id !== rootId)
				deferredRead('JSONB containment outside the root table');
			requireJsonbColumn(resolveColumn(condition.left));
			if (condition.reversed) {
				throw new InvalidOperationError(
					'SQLite JSONB read',
					'Put the JSONB column on the left of @> and bind the document on the right.',
				);
			}
			sqliteJsonbOperand(condition.value.value);
			return;
		case 'range': {
			if (condition.operator === 'between') {
				const value =
					condition.value.kind === 'parameter' && condition.value.value;
				if (
					!value ||
					typeof value !== 'object' ||
					!('lower' in value) ||
					unwrapIssuedParamIntent(value.lower) === undefined ||
					!('upper' in value) ||
					unwrapIssuedParamIntent(value.upper) === undefined
				) {
					throw new InvalidOperationError(
						'SQLite BETWEEN',
						'Supply both lower and upper bounds.',
					);
				}
				const declaration = resolveColumn(condition.left);
				if (sqliteEnumType(declaration))
					deferredRead(
						'Enum BETWEEN',
						'Use two ordered comparisons on the declared enum.',
					);
				if (unsupportedCollation(declaration.collation))
					deferredRead(
						`BETWEEN on "${declaration.name}" with a non-binary collation`,
						'Compare a binary-collated column or filter the values in your application.',
					);
				if (
					decimalWhere &&
					classifySqliteColumn(declaration).kind === 'decimal'
				)
					return;
				checkComparison(declaration, false);
				return;
			}
			const membershipColumn = resolveColumn(condition.left);
			const membershipType = classifySqliteColumn(membershipColumn).kind;
			if (membershipType === 'vector') checkComparison(membershipColumn, false);
			if (condition.left.range.id === rootId && membershipType === 'list') {
				if (
					typedPredicates &&
					condition.operandRole === 'array' &&
					condition.value.kind === 'parameter' &&
					Array.isArray(condition.value.value)
				)
					return;
				refuseListPredicate();
			}
			break;
		}
		case 'jsonExists':
			if (!typedPredicates)
				deferredRead('JSONB key existence in this mutation');
			if (condition.left.range.id !== rootId)
				deferredRead('JSONB key outside the root table');
			requireJsonbColumn(resolveColumn(condition.left));
			sqliteJsonbTextKey(condition.key.value);
			return;
	}
	deferredRead(`${condition.kind} condition`);
}

function checkDecimalCollation(column: ColumnIR): void {
	if (unsupportedCollation(column.collation))
		deferredRead(
			`Read of decimal column "${column.name}" with a non-binary collation`,
			'Declare a binary collation for exact decimals.',
		);
}

type ConditionPlace = 'group' | 'aggregateInput' | 'aggregateFilter';

function resolveInPlace(
	resolveColumn: ResolveColumn,
	place: ConditionPlace,
): ResolveColumn {
	return place === 'group'
		? resolveColumn
		: (resolveColumn.ungrouped ?? resolveColumn);
}

/** Whether a path of the intent, such as `columns[0].args[0].when[0]`, goes through an aggregate. */
function insideAggregate(intent: QueryIntent, path: string): boolean {
	let node: unknown = intent;
	for (const key of path.match(/[^.[\]]+/g) ?? []) {
		if (node === null || typeof node !== 'object') return false;
		if ('kind' in node && isAggregateIntent(node as ExpressionIntent))
			return true;
		node = Object.getOwnPropertyDescriptor(node, key)?.value;
	}
	return false;
}

function checkComputedWhen(
	expression: ResolvedRhs | undefined,
	check: (condition: ResolvedCondition, place: ConditionPlace) => void,
	place: ConditionPlace = 'group',
): void {
	if (expression?.kind === 'case') {
		for (const { condition, result } of expression.branches) {
			check(condition, place);
			checkComputedWhen(result, check, place);
		}
		checkComputedWhen(expression.fallback, check, place);
	} else if (expression?.kind === 'operator') {
		for (const operand of expression.operands)
			checkComputedWhen(operand, check, place);
	} else if (
		expression?.kind === 'call' &&
		isComputedReadFunction(expression.name)
	) {
		for (const argument of expression.args)
			checkComputedWhen(argument, check, place);
	} else if (
		expression?.kind === 'call' &&
		sqliteAggregateName(expression.name) !== undefined
	) {
		if (expression.filter) check(expression.filter, 'aggregateFilter');
		for (const argument of expression.args)
			checkComputedWhen(argument, check, 'aggregateInput');
	}
}

export function validateSqliteUpdateAssignment(
	expression: ResolvedRhs,
	root: ResolvedRange,
	table: SqliteReadProjection['table'],
): void {
	const ranges = new Map<string, ResolvedRange>();
	addQualifier(ranges, root);
	checkComputedWhen(expression, (condition) =>
		checkCondition(
			condition,
			({ column, range }) => {
				if (range.id !== root.id)
					return deferredWrite('An UPDATE condition outside its target table');
				return columnFromTable(column, table);
			},
			ranges,
			root.id,
			false,
			undefined,
			true,
			true,
		),
	);
}

function lowerSqliteIncludes(
	plan: PlanReport,
	execution: SelectExecution,
	grouped: boolean,
	model: ModelIR,
): Pick<PlanReport, 'execution' | 'decisions'> | undefined {
	const lowered = new Map<string, string>();
	const visit = (
		include: ResolvedIncludeNode,
		parentRange?: ResolvedRange,
		emptyParent = false,
	): ResolvedIncludeNode => {
		if (include.strategy !== 'lateral')
			return {
				...include,
				children: include.children.map((child) => visit(child)),
			};
		if (include.outputMode !== 'flat' && include.executionStrategy !== 'join')
			deferredRead(
				`LATERAL include "${include.relationPath}"`,
				'Use a to-one include or a strategy with equivalent output.',
			);
		if (grouped)
			deferredRead(
				`LATERAL include "${include.relationPath}" in a grouped read`,
				'Use a JSON include with grouped correlation columns.',
			);
		if (include.outputMode === 'flat') {
			const target = model.getTable(include.targetRange.table);
			const identity = toColumnList(target?.primaryKey);
			if (
				include.path.hops.length !== 1 ||
				identity.length === 0 ||
				!identity.every((field) =>
					target?.columns.some(
						({ name, nullable }) => name === field && !nullable,
					),
				)
			)
				deferredRead(
					`Limited flat include "${include.relationPath}" without a direct non-null primary-key target`,
					'Declare a non-null primary key on the direct target or use a separate typed SELECT for the related rows.',
				);
			lowered.set(
				include.intentPath,
				'SQLite LEFT JOIN selects the related target keys first.',
			);
			return {
				...include,
				children: include.children.map((child) => visit(child)),
			};
		}
		lowered.set(
			include.intentPath,
			'SQLite LEFT JOIN preserves this to-one LATERAL include.',
		);
		const sourceRange = parentRange ?? include.sourceRange;
		const emptyJoinRange = emptyParent || include.limit === 0;
		return {
			...include,
			strategy: 'join',
			joinType: 'left',
			sourceRange,
			hopRanges: include.hopRanges.map((hop, index) =>
				index === 0 ? { ...hop, from: sourceRange } : hop,
			),
			outputRange: include.targetRange,
			...(emptyJoinRange && { emptyJoinRange: true }),
			children: include.children.map((child) =>
				visit(child, include.targetRange, emptyJoinRange),
			),
		};
	};
	const includes = execution.includes.map((include) => visit(include));
	if (
		includes.some(({ recursion }) => recursion) &&
		includes.some(
			({ strategy }) => strategy === 'join' || strategy === 'lateral',
		)
	)
		deferredRead(
			'Recursive include with a sibling JOIN include',
			'Read the JOIN include in a separate typed SELECT.',
		);
	if (!lowered.size) return;
	return {
		execution: { ...execution, includes },
		decisions: plan.decisions.map((decision) => {
			if (
				decision.type !== 'include-strategy' ||
				decision.context.intentPath === undefined
			)
				return decision;
			const reasoning = lowered.get(decision.context.intentPath);
			return reasoning === undefined
				? decision
				: { ...decision, joinType: 'left', reasoning };
		}),
	};
}

function includedDocument(rows: SqliteIncludedRows): ColumnIR | undefined {
	for (const { column, type } of rows.fields.values())
		if (type.kind === 'json' || type.kind === 'jsonb') return column;
	for (const child of rows.children.values()) {
		const column = includedDocument(child);
		if (column) return column;
	}
}

/**
 * DISTINCT compares the JSON text of an include. One document has several texts,
 * so its rows are compared only where equal root rows read the same children.
 */
function checkDistinctIncludes(
	outputs: readonly SqliteReadOutput[],
	includes: readonly ResolvedIncludeNode[],
): void {
	const rootColumns = new Set<string>();
	let allRootColumns = false;
	for (const output of outputs) {
		if (output.kind === 'star') allRootColumns = true;
		else if (
			!output.computed &&
			!output.included &&
			output.sourceTable === undefined
		)
			rootColumns.add(output.column.name);
	}
	if (allRootColumns) return;
	for (const output of outputs) {
		const rows = output.kind === 'value' && output.included;
		const document = rows && includedDocument(rows);
		if (!document) continue;
		const keys = includes
			.find(({ publicKey }) => publicKey === rows.publicKey)
			?.path.hops[0]?.pairs.map(({ fromColumn }) => fromColumn);
		if (!keys?.every((key) => rootColumns.has(key)))
			deferredRead(
				`DISTINCT on document "${document.name}" of include "${rows.publicKey}"`,
				`Select the relation key${keys?.length ? ` (${keys.join(', ')})` : ''}${keys?.includes(output.output) ? ' under another name' : ''} beside the include, or leave the document out of it.`,
			);
	}
}

function checkRecursiveIncludeKey(
	left: ColumnIR,
	right: ColumnIR,
	relation: string,
): void {
	const leftStorage = classifySqliteColumn(left);
	const rightStorage = classifySqliteColumn(right);
	if (
		(leftStorage.kind === 'integer' &&
			rightStorage.kind === 'integer' &&
			leftStorage.bits === rightStorage.bits) ||
		// UUIDs are stored in one canonical spelling, whose text order is theirs.
		(leftStorage.kind === 'uuid' && rightStorage.kind === 'uuid') ||
		(leftStorage.kind === 'text' &&
			rightStorage.kind === 'text' &&
			!unsupportedCollation(left.collation) &&
			!unsupportedCollation(right.collation))
	)
		return;
	deferredRead(
		`Recursive include "${relation}" with these relation keys`,
		'Use matching signed integer keys, UUID keys or binary text keys.',
	);
}

function checkReadConditions(
	execution: SelectExecution | undefined,
	resolveColumn: ResolveColumn,
	model: ModelIR,
	recordComputedRange: (range: ResolvedRange) => void,
	decimalReads: boolean,
	decimalWhere: boolean,
	bindings: ReadonlyMap<string, ReadBinding> | undefined,
	fts5Read: boolean,
): ReadonlyMap<string, ResolvedRange> {
	const ranges = new Map<string, ResolvedRange>();
	if (!execution) return ranges;
	addQualifier(ranges, execution.rootRange);
	const rootId = execution.rootRange.id;
	const subqueries: SubqueryScope = {
		model,
		depth: 0,
		scalar: true,
		scalarFieldComparison: true,
		...(bindings && { bindings }),
		recordComputedRange,
		decimalReads,
		decimalWhere,
	};
	for (const join of execution.joins) {
		if (
			join.range.source !== 'declared' &&
			join.kind !== 'values' &&
			!bindings?.has(join.range.table)
		)
			deferredRead('Join on a query-local range');
		addQualifier(ranges, join.range);
		const path = join.path?.hops.at(-1);
		if (path)
			checkRelationKeys(
				path.pairs,
				join.sourceRange,
				join.range,
				resolveColumn,
			);
		if (join.on) checkCondition(join.on, resolveColumn, ranges, rootId);
		if (join.defaultFilter)
			checkCondition(join.defaultFilter, resolveColumn, ranges, rootId);
	}
	const addJoinedIncludes = (includes: readonly ResolvedIncludeNode[]) => {
		for (const include of includes) {
			if (include.strategy !== 'join') continue;
			addQualifier(ranges, include.targetRange);
			addJoinedIncludes(include.children);
		}
	};
	addJoinedIncludes(execution.includes);
	const checkIncludes = (
		includes: readonly ResolvedIncludeNode[],
		visible: Map<string, ResolvedRange>,
		flatParent?: ResolvedIncludeNode,
	) => {
		for (const include of includes) {
			const scope =
				include.strategy === 'json_agg' ? new Map(visible) : visible;
			if (!include.recursion) addQualifier(scope, include.targetRange);
			for (const [index, { pairs }] of include.path.hops.entries()) {
				const hop = include.hopRanges[index];
				if (hop)
					checkRelationKeys(
						pairs,
						flatParent?.outputRange.id === hop.from.id
							? flatParent.targetRange
							: hop.from,
						hop.to,
						resolveColumn,
						include.recursion ? include.relationPath : undefined,
					);
			}
			if (
				include.strategy === 'json_agg' ||
				include.recursion ||
				include.limit !== undefined
			) {
				const sort = new Set(
					include.recursion
						? toColumnList(
								model.getTable(include.targetRange.table)?.primaryKey,
							)
						: [
								...(include.ordering.authored ?? []).map(({ field }) => field),
								...include.ordering.fallback,
							],
				);
				for (const column of sort) {
					const declaration = resolveColumn({
						column,
						range: include.targetRange,
						kind: 'column',
					});
					if (
						decimalReads &&
						classifySqliteColumn(declaration).kind === 'decimal'
					)
						checkDecimalCollation(declaration);
					else checkComparison(declaration, true);
				}
			}
			const recursive = include.recursiveRanges;
			if (recursive) {
				for (const [range, condition] of [
					[include.targetRange, recursive.anchorDefaultFilter],
					[recursive.next, recursive.stepDefaultFilter],
				] as const) {
					if (!condition) continue;
					checkCondition(
						condition,
						resolveColumn,
						new Map([[foldSqliteIdentifier(range.alias), range]]),
						range.id,
						true,
						{ ...subqueries, computedRange: range },
						true,
					);
				}
			}
			if (include.defaultFilter)
				checkCondition(
					include.defaultFilter,
					resolveColumn,
					scope,
					include.targetRange.id,
					true,
					{ ...subqueries, computedRange: include.targetRange },
					true,
				);
			if (include.predicate)
				checkCondition(
					include.predicate.condition,
					resolveColumn,
					scope,
					include.targetRange.id,
					true,
					subqueries,
					true,
				);
			checkIncludes(
				include.children,
				scope,
				include.strategy === 'lateral' && include.outputMode === 'flat'
					? include
					: undefined,
			);
		}
	};
	checkIncludes(execution.includes, ranges);
	if (execution.where)
		checkCondition(
			execution.where,
			resolveColumn,
			ranges,
			rootId,
			true,
			{ ...subqueries, fts5Read },
			true,
		);
	return ranges;
}

type SqlNode = Parameters<CompilerDialect['render']>[0];
type SelectStatement = Extract<SqlNode, { SelectStmt: unknown }>['SelectStmt'];
type Sort = Extract<SqlNode, { SortBy: unknown }>['SortBy'];

export function readOrderKeys(
	sort: Sort,
	column: ColumnIR,
	decimalReads: boolean,
): SqlNode[] {
	const definition = sqliteEnumType(column);
	if (definition && sort.node)
		return [
			{ SortBy: { ...sort, node: sqliteEnumRank(sort.node, definition) } },
		];
	if (
		decimalReads &&
		classifySqliteColumn(column).kind === 'decimal' &&
		sort.node
	) {
		checkDecimalCollation(column);
		return orderSqliteDecimal(sort, sort.node);
	}
	checkComparison(column, true);
	return [{ SortBy: sort }];
}

type CheckGrouped = (field: string, qualifier?: string) => void;

function groupedColumns(
	keys: readonly SqlNode[],
	column: ColumnLookup,
	rootQualifier: string,
): CheckGrouped {
	const byRange = new Map<string, Set<ColumnIR>>();
	for (const node of keys) {
		const fields = referenceFields(node);
		const field = outputName(fields?.at(-1));
		if (!field) deferredRead('Expression grouping');
		const qualifier = outputName(fields?.at(-2));
		const { column: declaration } = column(field, qualifier);
		requireSqliteGrouping(declaration);
		const range = foldSqliteIdentifier(qualifier ?? rootQualifier);
		const grouped = byRange.get(range) ?? new Set();
		grouped.add(declaration);
		byRange.set(range, grouped);
	}
	return (field, qualifier) => {
		const { column: declaration } = column(field, qualifier);
		if (
			!byRange
				.get(foldSqliteIdentifier(qualifier ?? rootQualifier))
				?.has(declaration)
		)
			throw new InvalidOperationError(
				'SQLite aggregate',
				`Include "${field}" in groupBy() or select it through an aggregate.`,
			);
	};
}

function checkHaving(
	condition: ResolvedCondition,
	resolveColumn: ResolveColumn,
	ranges: ReadonlyMap<string, ResolvedRange>,
	rootId: string,
	checkGrouped: CheckGrouped,
	decimalReads: boolean,
): void {
	if (condition.kind === 'and' || condition.kind === 'or') {
		for (const item of condition.conditions)
			checkHaving(
				item,
				resolveColumn,
				ranges,
				rootId,
				checkGrouped,
				decimalReads,
			);
		return;
	}
	if (condition.kind === 'not') {
		checkHaving(
			condition.condition,
			resolveColumn,
			ranges,
			rootId,
			checkGrouped,
			decimalReads,
		);
		return;
	}
	const operands =
		condition.kind === 'comparison'
			? [condition.left, condition.right]
			: condition.kind === 'null'
				? [condition.left]
				: condition.kind === 'expression'
					? [condition.expression, condition.comparison?.right]
					: [];
	const resolveGroupedColumn: ResolveColumn = Object.assign(
		(operand: ResolvedColumnOperand) => {
			checkGrouped(operand.column, operand.range.alias);
			return resolveColumn(operand);
		},
		{ ungrouped: resolveColumn },
	);
	const checkWhen = (predicate: ResolvedCondition, place: ConditionPlace) =>
		checkCondition(
			predicate,
			resolveInPlace(resolveGroupedColumn, place),
			ranges,
			rootId,
			false,
			undefined,
			place !== 'aggregateFilter',
			decimalReads,
		);
	if (
		operands.some(
			(operand) =>
				operand?.kind === 'aggregate' ||
				(operand?.kind === 'call' &&
					sqliteAggregateName(operand.name) !== undefined),
		)
	) {
		if (condition.kind === 'expression' && !condition.comparison)
			deferredRead('Aggregate without a comparison in HAVING');
		for (const operand of operands) {
			if (
				!operand ||
				operand.kind === 'parameter' ||
				operand.kind === 'literal'
			)
				continue;
			if (
				operand.kind !== 'aggregate' &&
				computedPredicateValue(operand, resolveColumn)
			) {
				checkComputedWhen(operand, checkWhen);
				continue;
			}
			if (
				operand.kind === 'call' &&
				sqliteAggregateName(operand.name) &&
				operand.args.some((input) =>
					computedPredicateValue(input, resolveColumn),
				)
			) {
				checkComputedWhen(operand, checkWhen);
				continue;
			}
			if (operand.kind === 'call' || operand.kind === 'aggregate') {
				const name = sqliteAggregateName(
					operand.kind === 'aggregate' ? operand.function : operand.name,
				);
				if (
					!name ||
					(name === 'avg' && operand.kind === 'call' && !operand.aggregate)
				)
					deferredRead('Function in HAVING');
				if (operand.filter)
					checkCondition(
						operand.filter,
						resolveColumn,
						ranges,
						rootId,
						false,
						undefined,
						false,
						decimalReads,
					);
				continue;
			}
			const column = operand.kind === 'ref' ? operand.operand : operand;
			if (column.kind !== 'column' && column.kind !== 'outerRef')
				deferredRead('Comparison of an aggregate with an expression');
			checkGrouped(column.column, column.range.alias);
		}
		return;
	}
	checkCondition(
		condition,
		resolveGroupedColumn,
		ranges,
		rootId,
		false,
		undefined,
		true,
		decimalReads,
	);
}

function jsonOutputType(
	node: SqlNode | undefined,
): 'jsonb' | 'text' | 'boolean' | undefined {
	if (!node || !('FuncCall' in node)) return;
	switch (outputName(node.FuncCall.funcname?.[0])) {
		case sqliteJsonbFunctions.extract:
			return 'jsonb';
		case sqliteJsonbFunctions.text:
			return 'text';
		case sqliteJsonbFunctions.contains:
			return 'boolean';
	}
}

type SqliteScore = {
	readonly node: SqlNode;
	readonly kind: 'fts5' | 'vectorDistance';
	readonly defaultAlias: string;
};

function scoreLabel(
	kind: SqliteScore['kind'],
): 'FTS5 score' | 'vector distance' {
	return kind === 'fts5' ? 'FTS5 score' : 'vector distance';
}

function prepareReadTargets(
	statement: SelectStatement,
	column: ColumnLookup,
	rootQualifier: string,
	joined: boolean,
	computed: ReturnType<typeof sqliteComputedRead>,
	scalars: ReadonlyMap<string, ScalarReadOutput>,
	windows: ReadonlyMap<string, WindowIntent>,
	decimalReads: boolean,
	parameters: unknown[],
	extractionType: (node: SqlNode) => 'jsonb' | 'text' | undefined,
	checkGrouped?: CheckGrouped,
	includeOutputs?: ReadonlyMap<string, NamedReadOutput>,
	literalScope?: 'ordinary' | 'recursive',
	lowerScore?: (node: SqlNode | undefined) => SqliteScore | undefined,
) {
	const outputs: SqliteReadOutput[] = [];
	const targetList = (statement.targetList ?? []).map((target) => {
		if (!('ResTarget' in target)) return deferredRead('Computed projection');
		const item = target.ResTarget;
		const score = lowerScore?.(item.val);
		if (score) {
			const output = item.name ?? score.defaultAlias;
			outputs.push({
				kind: 'value',
				output,
				column: {
					name: output,
					type: 'number',
					originalDbType: 'double precision',
					nullable: true,
				},
				computed: score.kind,
			});
			return { ResTarget: { ...item, name: output, val: score.node } };
		}
		const includeOutput = item.name && includeOutputs?.get(item.name);
		if (includeOutput) {
			outputs.push(includeOutput);
			// Under DISTINCT the shared compiler gives the array a PostgreSQL type.
			const array =
				includeOutput.included &&
				item.val &&
				'TypeCast' in item.val &&
				item.val.TypeCast.arg;
			return array ? { ResTarget: { ...item, val: array } } : target;
		}
		if (
			literalScope === 'recursive' &&
			item.name &&
			isRecursiveInt32(literalValue(item.val))
		) {
			outputs.push({
				kind: 'value',
				output: item.name,
				column: { name: item.name, type: 'integer', nullable: false },
				computed: 'expression',
			});
			return target;
		}
		const literal =
			literalScope === 'ordinary' && sqliteProjectedLiteral(item.val);
		if (literal) {
			const output = item.name || '?column?';
			outputs.push({
				kind: 'value',
				output,
				column: {
					name: output,
					...computedColumn(literal.type),
					nullable: literal.type === 'null',
				},
				computed: 'expression',
			});
			return { ResTarget: { ...item, val: literal.node } };
		}
		const assembly = lowerSqliteJsonAssembly(
			item.val,
			column,
			rootQualifier,
			parameters,
			(sort, key) => readOrderKeys(sort, key, decimalReads),
			extractionType,
			checkGrouped,
		);
		if (assembly) {
			const output = item.name || assembly.output;
			outputs.push({
				kind: 'value',
				output,
				...(!item.name && { fallbackOutput: '?column?' }),
				column: {
					name: output,
					type: assembly.result,
					originalDbType: assembly.result,
					nullable: assembly.aggregate,
				},
				computed: assembly.aggregate ? 'aggregate' : 'json',
				...(!assembly.aggregate &&
					assembly.result === 'jsonb' && { inlineJsonb: true }),
			});
			return { ResTarget: { ...item, val: assembly.node } };
		}
		if (item.val && 'FuncCall' in item.val && item.val.FuncCall.over) {
			// The shared SELECT compiler can coalesce identical earlier targets.
			const window = item.name && windows.get(item.name);
			if (!window) throw new Error('Missing SQLite window output alias.');
			const lowered = lowerSqliteWindow(
				item.val,
				window,
				column,
				(sort, key) => readOrderKeys(sort, key, decimalReads),
				checkGrouped,
			);
			if (!decimalReads && sqliteDecimalAggregateName(lowered.node))
				deferredRead(
					'Decimal window in a mutation read',
					'Calculate the decimal window in a separate read before writing.',
				);
			outputs.push({
				kind: 'value',
				output: window.alias,
				column: { ...lowered.result, name: window.alias },
				js: lowered.js,
				computed: 'window',
			});
			return { ResTarget: { ...item, val: lowered.node } };
		}
		if (item.val && 'SubLink' in item.val && item.name) {
			const scalar = scalars.get(item.name);
			if (scalar) {
				outputs.push({
					kind: 'value',
					output: item.name,
					...scalar,
					computed: 'scalar',
				});
				return target;
			}
		}
		const aggregate =
			checkGrouped && sqliteAggregate(item.val, column, computed.calculate);
		if (
			aggregate &&
			!decimalReads &&
			sqliteDecimalAggregateName(aggregate.node)
		)
			deferredRead(
				'Decimal aggregate in a nested read',
				'Calculate the decimal aggregate in a separate read.',
			);
		if (aggregate) {
			const output = item.name || aggregate.result.name;
			outputs.push({
				kind: 'value',
				output,
				column: { ...aggregate.result, name: output },
				computed: 'aggregate',
			});
			return { ResTarget: { ...item, val: aggregate.node } };
		}
		const jsonType = jsonOutputType(item.val);
		if (jsonType) {
			if (checkGrouped) deferredRead('JSONB output in a grouped projection');
			const output = item.name || '?column?';
			outputs.push({
				kind: 'value',
				output,
				column: { name: output, type: jsonType, nullable: true },
				computed: 'json',
				...(jsonType === 'jsonb' && { inlineJsonb: true }),
			});
			return target;
		}
		const scalar = computed.output(item.val);
		if (scalar) {
			const output = item.name || scalar.name;
			if (!output)
				throw new InvalidOperationError(
					'SQLite computed read',
					'Name the cast with .as().',
				);
			const fields = referenceFields(scalar.node);
			const field = outputName(fields?.at(-1));
			const collation =
				field === undefined
					? undefined
					: column(field, outputName(fields?.at(-2))).column.collation;
			outputs.push({
				kind: 'value',
				output,
				column: {
					name: output,
					...scalar.column,
					nullable: true,
					...(collation !== undefined && { collation }),
				},
				computed: 'expression',
			});
			return { ResTarget: { ...item, val: scalar.node } };
		}
		const fields = referenceFields(item.val);
		const qualifier = outputName(fields?.at(-2));
		const field = fields?.at(-1);
		if (field && 'A_Star' in field) {
			if (checkGrouped)
				deferredRead(
					'Wildcard in a grouped projection',
					'List the grouped outputs explicitly with .columns(...).',
				);
			if (qualifier !== rootQualifier && (joined || qualifier !== undefined))
				deferredRead(
					'Wildcard across joined ranges',
					'Select the root wildcard explicitly with columns(["*"]).',
				);
			if (outputs.some(({ kind }) => kind === 'star'))
				throw new Error('More than one SQLite wildcard target. Select * once.');
			outputs.push({ kind: 'star' });
			return target;
		}
		const name = outputName(field);
		if (name === undefined) return deferredRead('Computed projection');
		checkGrouped?.(name, qualifier);
		const source = column(name, qualifier);
		outputs.push({
			kind: 'value',
			...source,
			output: item.name || source.column.name,
		});
		if (!joined || qualifier !== undefined) return target;
		return {
			ResTarget: {
				...item,
				val: sqlColumnRef(queryLocal(name), queryLocal(rootQualifier)),
			},
		};
	});
	const resolvedOutputs = resolveSqliteImplicitOutputs(outputs);
	if (windows.size) {
		const names = new Map<string, boolean>();
		for (const item of resolvedOutputs) {
			if (item.kind === 'star') continue;
			if (!isWellFormedText(item.output))
				throw new InvalidOperationError(
					'SQLite window',
					'Use well-formed Unicode output names without NUL.',
				);
			const name = foldSqliteIdentifier(item.output);
			const window = item.computed === 'window';
			const previous = names.get(name);
			if (previous !== undefined && (previous || window))
				throw new InvalidOperationError(
					'SQLite window',
					`Choose a distinct output name in place of "${item.output}".`,
				);
			names.set(name, window);
		}
	}
	if (checkGrouped || scalars.size) {
		const names = new Set<string>();
		for (const item of resolvedOutputs) {
			if (item.kind !== 'value') continue;
			if (names.has(item.output))
				throw new Error(
					`Duplicate SQLite output "${item.output}". Use a different column alias.`,
				);
			names.add(item.output);
		}
	}
	return { outputs: resolvedOutputs, targetList };
}

function resolveDistinctOnColumn(
	node: SqlNode | undefined,
	{ outputs }: SqliteReadProjection,
	column: ColumnLookup,
) {
	const fields = referenceFields(node);
	const name = outputName(fields?.at(-1));
	if (name === undefined)
		return deferredRead('Expression ordering or grouping');
	const alias =
		fields?.length === 1
			? outputs.find((item) => item.kind === 'value' && item.output === name)
			: undefined;
	if (alias?.kind === 'value' && alias.computed)
		deferredRead('Expression ordering or grouping');
	return alias?.kind === 'value'
		? alias.column
		: column(name, outputName(fields?.at(-2))).column;
}

function lowerReadOrdering(
	statement: SelectStatement,
	projection: SqliteReadProjection,
	column: ColumnLookup,
	rootQualifier: string,
	distinct: boolean,
	distinctOn: 'plain' | 'general' | undefined,
	computed: ReturnType<typeof sqliteComputedRead>,
	decimalReads: boolean,
	visibleNames: Iterable<string>,
	checkGrouped?: CheckGrouped,
	cursorOrder?: readonly CursorOrder[],
	rankSources?: RankedReadSources,
	lowerScore?: (node: SqlNode | undefined) => SqliteScore | undefined,
) {
	const { table, outputs } = projection;
	const knownOutputs = outputs.flatMap((item) =>
		item.kind === 'star'
			? table.columns.map((column) => ({ column, output: column.name }))
			: [item],
	);
	for (const item of knownOutputs) {
		const { kind } = classifySqliteColumn(item.column);
		if ('included' in item && item.included) continue;
		if (
			distinct &&
			(kind === 'decimal' ||
				kind === 'json' ||
				kind === 'jsonb' ||
				kind === 'list' ||
				kind === 'vector')
		) {
			deferredRead(`DISTINCT on ${kind} output "${item.output}"`);
		}
	}
	const hasStar = outputs.some(({ kind }) => kind === 'star');
	const generalRank = distinctOn === 'general';
	const rank =
		rankSources && rankedReadReferences(statement, projection, rankSources);
	const rankOrder: (RankedSource | undefined)[] = [];
	let materialize = generalRank;
	const expanded = new Map<SqlNode, SqlNode[]>();
	const outputPositions: number[] = [];
	const checkComputedOrdering = () => {
		if (statement.distinctClause?.length)
			deferredRead(
				'Computed ordering with DISTINCT ON',
				'Read the candidate rows and sort them in your application, then keep the first row for each group before applying pagination.',
			);
		if (distinct)
			deferredRead(
				'Computed ordering with DISTINCT',
				'Sort the output rows in your application before applying pagination.',
			);
	};
	const order = (sort: Sort, declaration: ColumnIR): SqlNode => {
		if (distinctOn && sqliteEnumType(declaration))
			deferredRead(
				'DISTINCT ON ordered by a declared enum',
				'Use a separate read ordered by the enum, or order the groups by another key.',
			);
		const keys = readOrderKeys(sort, declaration, decimalReads);
		const logical = { SortBy: sort };
		if (keys.length > 1) expanded.set(logical, keys);
		return keys.length === 1 ? (keys[0] ?? logical) : logical;
	};
	const sortClause = statement.sortClause?.map((node, index) => {
		if (!('SortBy' in node)) return deferredRead('Expression ordering');
		const sort = node.SortBy;
		const fields = referenceFields(sort.node);
		const label = outputName(fields?.at(-1));
		const reference = rank?.sort(sort);
		rankOrder.push(reference?.source);
		const aliasIndex =
			reference?.position ??
			(fields?.length === 1
				? outputs.findIndex(
						(item) => item.kind === 'value' && item.output === label,
					)
				: -1);
		outputPositions.push(aliasIndex);
		// Only a bare sort name can refer to an output. The target's AST retains
		// the specific range even when two ranges read the same declared table.
		const target = statement.targetList?.[aliasIndex];
		const sourceNode =
			target && 'ResTarget' in target ? target.ResTarget.val : sort.node;
		if (!sourceNode) return deferredRead('Expression ordering');
		const cursorKey = cursorOrder?.[index];
		if (cursorKey)
			checkSqliteCursorSource(sourceNode, cursorKey, rootQualifier);
		const output = outputs[aliasIndex];
		if (
			output?.kind === 'value' &&
			(output.computed === 'fts5' || output.computed === 'vectorDistance')
		) {
			checkComputedOrdering();
			return order(sort, output.column);
		}
		const score = lowerScore?.(sort.node);
		if (score) {
			checkComputedOrdering();
			return { SortBy: { ...sort, node: score.node } };
		}
		if (reference?.source) {
			const source = reference.source;
			checkGrouped?.(source.name, source.range);
			return order({ ...sort, node: source.value }, source.column);
		}
		if (output?.kind === 'value' && output.computed === 'window') {
			// A wildcard can expose a case-equivalent physical column before the alias.
			const expand = classifySqliteColumn(output.column).kind === 'decimal';
			// The rank must order by the selected window value outside its own window.
			materialize ||= expand && decimalReads;
			return order(
				generalRank || hasStar || expand ? { ...sort, node: sourceNode } : sort,
				output.column,
			);
		}
		const scalar =
			output?.kind === 'value' && output.computed === 'expression'
				? { node: sourceNode, column: output.column }
				: computed.output(sourceNode, false);
		if (scalar) {
			checkComputedOrdering();
			const column = {
				name: 'computed value',
				nullable: true,
				...scalar.column,
			};
			if (classifySqliteColumn(column).kind === 'decimal') {
				materialize ||= decimalReads;
				return order({ ...sort, node: scalar.node }, column);
			}
			const value = scalar.node;
			// SQLite renders Boolean literals as 0 or 1. In ORDER BY, a bare
			// integer means an output position even when it came from an expression.
			const ordinal =
				'Integer' in value ||
				('A_Const' in value &&
					(value.A_Const.ival !== undefined ||
						value.A_Const.boolval !== undefined));
			return {
				SortBy: {
					...sort,
					node: ordinal
						? funcCall('coalesce', [value, { A_Const: { isnull: true } }])
						: value,
				},
			};
		}
		if (output?.kind === 'value' && output.computed === 'scalar') {
			const folded = foldSqliteIdentifier(output.output);
			const ambiguous =
				knownOutputs.filter(
					({ output: name }) => foldSqliteIdentifier(name) === folded,
				).length > 1;
			const ranked = !distinct && statement.distinctClause?.length;
			const expand = classifySqliteColumn(output.column).kind === 'decimal';
			materialize ||= expand && decimalReads;
			return order(
				hasStar || ambiguous || ranked || expand
					? { ...sort, node: sourceNode }
					: sort,
				output.column,
			);
		}
		if (checkGrouped) {
			const aggregate =
				output?.kind === 'value' && output.computed === 'aggregate'
					? { result: output.column, node: sourceNode }
					: sqliteAggregate(sourceNode, column, computed.calculate);
			if (aggregate) {
				if (
					distinct &&
					aliasIndex === -1 &&
					!statement.targetList?.some(
						(target) =>
							'ResTarget' in target &&
							target.ResTarget.val !== undefined &&
							isDeepStrictEqual(
								qualifySqliteAggregateArgument(
									target.ResTarget.val,
									rootQualifier,
								),
								qualifySqliteAggregateArgument(aggregate.node, rootQualifier),
							),
					)
				)
					throw new Error(
						'Include the ORDER BY aggregate in the SELECT DISTINCT projection.',
					);
				return order({ ...sort, node: aggregate.node }, aggregate.result);
			}
		}
		const source = referenceFields(sourceNode);
		const name = outputName(source?.at(-1));
		if (name === undefined)
			return output?.kind === 'value' && distinctOn === undefined
				? order({ ...sort, node: sourceNode }, output.column)
				: deferredRead('Expression ordering');
		const sourceQualifier = outputName(source?.at(-2));
		const qualifier = sourceQualifier ?? rootQualifier;
		const wildcardColumn =
			aliasIndex === -1 && fields?.length === 1 && hasStar
				? table.columns.find((column) => column.name === name)
				: undefined;
		const declaration = wildcardColumn ?? column(name, sourceQualifier).column;
		checkGrouped?.(name, sourceQualifier);
		if (
			distinct &&
			aliasIndex === -1 &&
			!(hasStar && qualifier === rootQualifier) &&
			!statement.targetList?.some((target) => {
				const selected = referenceFields(
					'ResTarget' in target ? target.ResTarget.val : undefined,
				);
				return (
					outputName(selected?.at(-1)) === name &&
					(outputName(selected?.at(-2)) ?? rootQualifier) === qualifier
				);
			})
		) {
			throw new Error(
				'Include the ORDER BY column in the SELECT DISTINCT projection.',
			);
		}
		return order(
			{
				...sort,
				node: sqlColumnRef(queryLocal(declaration.name), queryLocal(qualifier)),
			},
			declaration,
		);
	});
	const logical = sortClause ? { ...statement, sortClause } : statement;
	const partition =
		distinctOn === 'plain'
			? distinctOnPartitions(logical, projection, column, rootQualifier)
			: undefined;
	if (materialize)
		return materializeSqliteOrdering(
			logical,
			projection,
			expanded,
			outputPositions,
			partition,
			visibleNames,
			rank && {
				root: rootQualifier,
				projections: rank.targets,
				order: rankOrder,
				partition: rank.partition(rankOrder, checkGrouped),
			},
		);
	return {
		ordered:
			expanded.size && sortClause
				? {
						...logical,
						sortClause: sortClause.flatMap(
							(sort) => expanded.get(sort) ?? [sort],
						),
					}
				: logical,
		partition,
		privatePrefix: 0,
	};
}

function requireSqliteDistinctOnKey(declaration: ColumnIR): void {
	const type = classifySqliteColumn(declaration);
	if (
		type.kind === 'json' ||
		type.kind === 'jsonb' ||
		type.kind === 'list' ||
		type.kind === 'vector' ||
		(type.kind === 'decimal' && type.scale === undefined)
	) {
		throw new InvalidOperationError(
			'distinctOn()',
			`Use a scalar grouping column with a supported SQLite equality in place of "${declaration.name}".`,
		);
	}
}

type RankedSource = RankedColumnSlot & { readonly column: ColumnIR };

type RankedReadSources = {
	readonly root: string;
	readonly lookup: (field: string, range?: string) => readonly RankedSource[];
};

function rankedReadReferences(
	statement: SelectStatement,
	{ outputs }: SqliteReadProjection,
	sources: RankedReadSources,
) {
	const targets = outputs.map((output, index) => {
		if (output.kind === 'star' || output.computed) return undefined;
		const target = statement.targetList?.[index];
		const fields = referenceFields(
			target && 'ResTarget' in target ? target.ResTarget.val : undefined,
		);
		const name = outputName(fields?.at(-1));
		if (name === undefined) return undefined;
		return sources.lookup(name, outputName(fields?.at(-2)) ?? sources.root)[0];
	});
	const labels = new Map<string, number[]>();
	for (const [index, output] of outputs.entries()) {
		if (output.kind === 'star') continue;
		const positions = labels.get(output.output);
		if (positions) positions.push(index);
		else labels.set(output.output, [index]);
	}
	const resolve = (node: SqlNode | undefined, key: boolean) => {
		const fields = referenceFields(node);
		const name = outputName(fields?.at(-1));
		if (name === undefined) return { position: -1 };
		const qualifier = outputName(fields?.at(-2));
		const bare = qualifier === undefined ? name : undefined;
		const positions = bare === undefined ? undefined : labels.get(bare);
		const position = positions?.[0] ?? -1;
		const selected = targets[position];
		const named = sources.lookup(name, qualifier);
		// A selected column of the root keeps its bare name beside a joined table with that name.
		const candidates =
			bare !== undefined &&
			selected?.range === sources.root &&
			selected.name === bare
				? [selected]
				: named;
		const dot = bare?.lastIndexOf('.') ?? -1;
		const qualified =
			bare !== undefined && dot >= 0
				? sources.lookup(bare.slice(dot + 1), bare.slice(0, dot))
				: [];
		const source = candidates[0] ?? qualified[0];
		if (
			candidates.length > 1 ||
			(candidates[0] &&
				qualified[0] &&
				candidates[0].key !== qualified[0].key) ||
			(positions && source && source.key !== selected?.key) ||
			positions?.some(
				(index) =>
					index !== position &&
					(!selected || targets[index]?.key !== selected.key),
			)
		) {
			throw new InvalidOperationError(
				'distinctOn()',
				key && positions
					? 'Qualify the DISTINCT ON key that shares an output name and use orderBy(exprRef(...)) for its matching source column.'
					: 'Qualify both the keys and the matching ORDER BY columns by their source. Use orderBy(exprRef(...)) to bypass an output alias.',
			);
		}
		return { position, source: key ? source : (selected ?? source) };
	};
	return {
		targets,
		sort(sort: Sort) {
			return resolve(sort.node, false);
		},
		partition(
			order: readonly (RankedSource | undefined)[],
			checkGrouped?: CheckGrouped,
		) {
			const groups = new Map<string, RankedSource>();
			for (const node of statement.distinctClause ?? []) {
				const { source } = resolve(node, true);
				if (!source) return deferredRead('Expression ordering or grouping');
				requireSqliteDistinctOnKey(source.column);
				checkGrouped?.(source.name, source.range);
				groups.set(source.key, source);
			}
			const remaining = new Set(groups.keys());
			for (const source of order) {
				if (remaining.size === 0) break;
				if (!source || !groups.has(source.key))
					throw new InvalidOperationError(
						'distinctOn()',
						'Place the DISTINCT ON columns first in ORDER BY.',
					);
				remaining.delete(source.key);
			}
			return [...groups.values()];
		},
	};
}

function distinctOnPartitions(
	statement: SelectStatement,
	projection: SqliteReadProjection,
	column: ColumnLookup,
	rootQualifier: string,
): SqlNode[] {
	const groups = new Set(
		(statement.distinctClause ?? []).map((node) => {
			const declaration = resolveDistinctOnColumn(node, projection, column);
			requireSqliteDistinctOnKey(declaration);
			return declaration;
		}),
	);
	const remaining = new Set(groups);
	for (const node of statement.sortClause ?? []) {
		if (remaining.size === 0) break;
		if (!('SortBy' in node)) return deferredRead('Expression ordering');
		const declaration = resolveDistinctOnColumn(
			node.SortBy.node,
			projection,
			column,
		);
		if (!groups.has(declaration)) {
			throw new InvalidOperationError(
				'distinctOn()',
				'Place the DISTINCT ON columns first in ORDER BY.',
			);
		}
		remaining.delete(declaration);
	}
	return Array.from(groups, (declaration) =>
		sqliteKeyValue(
			sqlColumnRef(queryLocal(declaration.name), queryLocal(rootQualifier)),
			declaration,
		),
	);
}

type NamedReadOutput = Extract<SqliteReadOutput, { kind: 'value' }>;
type ReadBinding = {
	readonly table: SqliteReadProjection['table'];
	readonly outputs: ReadonlyMap<string, NamedReadOutput>;
	readonly ordinal?: string;
};

function bindingFromColumns(
	name: string,
	columns: readonly ColumnIR[],
	ordinal?: string,
): ReadBinding {
	return {
		table: { name, columns },
		outputs: new Map(
			columns.map((column) => [
				column.name,
				{
					kind: 'value',
					column,
					output: column.name,
				},
			]),
		),
		...(ordinal && { ordinal }),
	};
}

function sqliteBatchBinding(batch: BatchValuesJoinPayload): ReadBinding {
	return bindingFromColumns(
		batch.alias,
		sqliteBatchFields(batch).map(({ column }) => column),
	);
}

function requireSqliteNamedColumn(name: string, operation = 'withCte'): void {
	if (!name || !isWellFormedText(name))
		throw new InvalidOperationError(
			operation,
			'Use nonempty, well-formed named columns without NUL characters.',
		);
}

function sqliteUnnestBatch(cte: UnnestCteIntent): BatchValuesJoinPayload {
	if (cte.indexColumn !== undefined) requireSqliteNamedColumn(cte.indexColumn);
	const columns = Object.keys(cte.columns);
	if (columns.length === 0)
		throw new InvalidOperationError(
			'withCte',
			`fromUnnest CTE "${cte.name}" has no columns.`,
		);
	const data = columns.map((column) => {
		requireSqliteNamedColumn(column);
		const cells = cte.columns[column];
		if (!Array.isArray(cells))
			throw new InvalidOperationError(
				'withCte',
				`Column "${column}" of fromUnnest CTE "${cte.name}" must be an array.`,
			);
		return cells;
	});
	if (data.some((cells) => cells.length !== data[0]?.length))
		throw new InvalidOperationError(
			'withCte',
			`fromUnnest CTE "${cte.name}" needs arrays of equal length.`,
		);
	const types = columns.map((column) => {
		const type =
			cte.types && Object.hasOwn(cte.types, column)
				? cte.types[column]
				: undefined;
		if (typeof type !== 'string' || !type.trim())
			throw new InvalidOperationError(
				'withCte',
				`Column "${column}" needs a declared source type.`,
			);
		return type.trim();
	});
	return { alias: cte.name, columns, data, types, ordinality: false };
}

function refuseRankedWildcard(): never {
	return deferredRead(
		'Wildcard in a composed ranked read',
		'List the named columns with .columns([...]).',
	);
}

function checkSqliteRankedProjection(intent: QueryIntent): void {
	const { select } = intent;
	if (
		!select ||
		select.type === 'all' ||
		(select.type === 'expressions' && !select.columns.length) ||
		(select.type === 'fields' && !select.fields.length)
	)
		refuseRankedWildcard();
	const projectionSize = (input: QueryIntent['select']) => {
		if (!input || input.type === 'all') return 0;
		if (input.type === 'expressions') return input.columns.length;
		return (
			(input.fields?.length ?? 0) +
			(input.type === 'aggregate' ? input.aggregates.length : 0)
		);
	};
	// The shared compiler coalesces repeated requests. The rendered projection
	// determines public labels, including unaliased references to qualified fields.
	if (
		projectionSize(select) !==
		projectionSize(deduplicateRootProjection(intent)?.select)
	)
		deferredRead(
			'Repeated projection in a composed ranked read',
			'List each output once.',
		);
}

function prepareSqliteRead(
	plan: PlanReport,
	deps: AdapterCompilerDeps,
	bindings: ReadonlyMap<string, ReadBinding> | undefined,
	statementRead: boolean,
	onProjection: (projection: SqliteReadProjection, statement: SqlNode) => void,
	enclosingDialect?: CompilerDialect,
	{
		decimalReads = true,
		decimalWhere = decimalReads,
		ordinaryRead = false,
		fts5Read = false,
		vectorRead = false,
		expandReceiverWildcard = false,
		includes,
		rankedComposition,
		recursiveArm,
		cursorRead,
	}: {
		readonly decimalReads?: boolean;
		readonly decimalWhere?: boolean;
		readonly ordinaryRead?: boolean;
		readonly fts5Read?: boolean;
		readonly vectorRead?: boolean;
		readonly expandReceiverWildcard?: boolean;
		/** The include output that this read can return. */
		readonly includes?: 'nested' | 'flat' | undefined;
		readonly rankedComposition?: 'withCte' | 'unionAll';
		readonly recursiveArm?: RecursiveArm;
		readonly cursorRead?: CursorRead;
	} = {},
): ReturnType<NonNullable<AdapterCompilerDeps['prepareRead']>> {
	const { intent, execution } = plan;
	const authoredWindows = checkSqliteReadWindows(
		intent,
		statementRead,
		fts5Read,
		vectorRead,
	);
	const targetIntent = plan.executableIntent ?? intent;
	const windows =
		targetIntent.select === intent.select
			? authoredWindows
			: checkSqliteReadWindows(
					targetIntent,
					statementRead,
					fts5Read,
					vectorRead,
				);
	// Execution includes predicates introduced by planning, such as default filters.
	const fts5Predicate = checkSqliteExpressions(
		execution,
		false,
		fts5Read,
		vectorRead,
	);
	const batchBindings = new Map<ResolvedRange['id'], ReadBinding>();
	for (const join of execution?.joins ?? []) {
		if (join.kind !== 'values') continue;
		const batch = targetIntent.joins?.[join.intentIndex]?.batchValues;
		if (!batch) throw new Error('Missing SQLite batch join source.');
		batchBindings.set(join.range.id, sqliteBatchBinding(batch));
	}
	if (execution && targetIntent.batchValuesSource) {
		batchBindings.set(
			execution.rootRange.id,
			sqliteBatchBinding(targetIntent.batchValuesSource),
		);
	}
	const local = execution?.rootRange.source === 'local';
	const provenBindingIncludes =
		local &&
		deps.nqlBindingOutputSchemas?.get(plan.rootTable)?.relationFilters !==
			undefined;
	const binding = local
		? (batchBindings.get(execution.rootRange.id) ??
			bindings?.get(plan.rootTable))
		: undefined;
	const table = local ? binding?.table : deps.model.getTable(plan.rootTable);
	if (!table) deferredRead(`Read of undeclared source "${plan.rootTable}"`);
	const bindingOutput = (range: ResolvedRange, field: string) =>
		(
			batchBindings.get(range.id) ??
			(range.source === 'local' ? bindings?.get(range.table) : undefined)
		)?.outputs.get(field);
	const localColumn: NonNullable<CompilerDialect['localColumn']> = (
		source,
		field,
		range,
	) =>
		bindingOutput(range, field)?.column ??
		enclosingDialect?.localColumn?.(source, field, range);
	const distinctOn = (intent.distinctOn?.length ?? 0) > 0;
	const rankOperation = distinctOn ? rankedComposition : undefined;
	const aggregateRead =
		!!intent.groupBy?.length ||
		intent.having !== undefined ||
		intent.select?.type === 'aggregate' ||
		(intent.select?.type === 'expressions' &&
			intent.select.columns.some(
				(expression) =>
					isAggregateIntent(expression) ||
					calculatesFromAggregates(expression) ||
					isInt32CountCast(expression) ||
					(expression.kind === 'customFn' &&
						jsonAssembly(expression.name)?.aggregate),
			));
	if (recursiveArm === 'step' && (aggregateRead || windows.size))
		refuseRecursiveRead(
			'Apply grouping, aggregates and windows in the receiver of the recursive query.',
		);
	const joinedRoot = Boolean(
		execution?.joins.length ||
			execution?.includes.some(
				({ strategy, outputMode }) =>
					strategy === 'join' ||
					(strategy === 'lateral' && outputMode === 'flat'),
			),
	);
	const generalDistinctOn =
		distinctOn && (windows.size > 0 || aggregateRead || joinedRoot);
	const requiresWriter = intent.lock !== undefined;
	if (windows.size && requiresWriter)
		throw new Error('Use forUpdate() without window outputs.');
	if (intent.lock && intent.lock.strength !== 'forUpdate')
		throw new Error('Use forUpdate() for locking reads on SQLite.');
	if (requiresWriter && (intent.distinct || intent.distinctOn))
		throw new Error('Use forUpdate() without DISTINCT or DISTINCT ON.');
	if (requiresWriter && aggregateRead)
		throw new Error('Use forUpdate() without grouping or aggregates.');
	if (requiresWriter && execution?.joins.length) deferredRead('Relation read');
	if (execution?.includes.length) {
		const admitted =
			includes === 'nested' ||
			(includes === 'flat' &&
				execution.includes.every(({ outputMode }) => outputMode === 'flat'));
		if ((!admitted || local) && !provenBindingIncludes)
			deferredRead(
				bindings ? 'Include in a named read' : 'Include in a composed read',
				'Read the relation in a separate typed SELECT.',
			);
	}
	if (intent.existsWrap || (intent.countWrap && !statementRead)) {
		deferredRead('Derived read');
	}
	if (intent.where && !execution?.where) deferredRead('Unresolved condition');
	const resolveColumn: ResolveColumn = ({ column: name, range }) => {
		if (range.source === 'local') {
			const column = localColumn(range.table, name, range);
			if (!column)
				deferredRead(
					`Reference to "${name}" outside the named outputs of "${range.table}"`,
				);
			return column;
		}
		const source =
			range.source === 'declared' && deps.model.getTable(range.table);
		if (!source) return deferredRead('Reference to a query-local range');
		return columnFromTable(name, source);
	};
	const includePlan = execution?.includes.length
		? lowerSqliteIncludes(plan, execution, aggregateRead, deps.model)
		: undefined;
	const computedRanges = new Set<ResolvedRange['id']>();
	const ranges = checkReadConditions(
		includePlan?.execution ?? execution,
		resolveColumn,
		deps.model,
		(range) => computedRanges.add(range.id),
		decimalReads,
		decimalWhere,
		bindings,
		fts5Read,
	);
	const scalars = new Map<string, ScalarReadOutput>();
	const selected = targetIntent.select;
	for (const { intentPath, select } of execution?.expressionSubqueries ?? []) {
		const index = /^select\.columns\[(\d+)\]$/.exec(intentPath)?.[1];
		const target =
			selected?.type === 'expressions' && index !== undefined
				? selected.columns[Number(index)]
				: undefined;
		if (target?.kind !== 'subquery' || !target.as)
			refuseScalarSubquery(select.intent.select?.type);
		scalars.set(
			target.as,
			checkScalarRead(
				select,
				resolveColumn,
				{
					model: deps.model,
					depth: 0,
					scalar: true,
					...(bindings && { bindings }),
					decimalReads,
					decimalWhere,
				},
				aggregateRead,
			),
		);
	}
	const rootQualifier = execution?.rootRange.alias ?? table.name;
	const resolveFts5Key: Fts5KeyResolver | undefined =
		fts5Read && execution
			? (key, helper) => {
					const operand = resolveReadWhereColumn(execution, deps.model, key);
					const column =
						operand?.range.source === 'declared'
							? deps.model
									.getTable(operand.range.table)
									?.columns.find(({ name }) => name === operand.column)
							: undefined;
					if (
						!operand ||
						!column ||
						classifySqliteColumn(column).kind !== 'integer'
					)
						throw new InvalidOperationError(
							helper,
							'Use a visible declared integer column as the FTS5 key.',
						);
					return { field: column.name, qualifier: operand.range.alias };
				}
			: undefined;
	const resolveVectorColumn: VectorColumnResolver | undefined = vectorRead
		? ({ field, qualifier, table }, helper) => {
				const range =
					table === null
						? ranges.get(foldSqliteIdentifier(qualifier ?? rootQualifier))
						: execution &&
							resolveReadWhereColumn(execution, deps.model, {
								table,
								column: field,
							})?.range;
				if (range?.source !== 'declared')
					throw new InvalidOperationError(
						helper,
						'Use a visible declared vector column.',
					);
				const column = resolveColumn({ kind: 'column', range, column: field });
				const type = classifySqliteColumn(column);
				if (type.kind !== 'vector')
					throw new InvalidOperationError(
						helper,
						'Use a visible declared vector column.',
					);
				return {
					field: column.name,
					qualifier: range.alias,
					dimensions: type.dimensions,
				};
			}
		: undefined;
	if (rankOperation) checkSqliteRankedProjection(intent);
	const rankSources: RankedReadSources | undefined = generalDistinctOn
		? {
				root: rootQualifier,
				lookup(field, qualifier) {
					const candidates =
						qualifier === undefined
							? [...ranges.values()]
							: [ranges.get(foldSqliteIdentifier(qualifier))];
					return candidates.flatMap((range) => {
						if (!range) return [];
						const column =
							bindingOutput(range, field)?.column ??
							(range.source === 'declared'
								? deps.model
										.getTable(range.table)
										?.columns.find(({ name }) => name === field)
								: undefined);
						if (!column) return [];
						return [
							{
								key: JSON.stringify([range.id, column.name]),
								range: range.alias,
								name: column.name,
								column,
								value: sqlColumnRef(
									queryLocal(column.name),
									queryLocal(range.alias),
								),
							},
						];
					});
				},
			}
		: undefined;
	const checkUnqualifiedOutput = (field: string) => {
		if (
			execution?.joins.some(
				({ range }) =>
					bindingOutput(range, field) !== undefined ||
					(range.source === 'declared' &&
						deps.declaredNames?.column(range.table, field) !== undefined),
			)
		)
			deferredRead(
				`Ambiguous column reference "${field}"`,
				'Qualify the column with its table or join alias.',
			);
	};
	const closedReceiverStar =
		expandReceiverWildcard && binding !== undefined && !execution?.joins.length;
	const rootRange = foldSqliteIdentifier(rootQualifier);
	const declaredRoot = local ? undefined : deps.model.getTable(plan.rootTable);
	const outputColumn: ColumnLookup = (field, qualifier) => {
		if (qualifier === undefined) checkUnqualifiedOutput(field);
		if (qualifier === undefined || qualifier === rootQualifier) {
			const output = binding?.outputs.get(field);
			if (output)
				return {
					column: output.column,
					...(output.js && { js: output.js }),
					...(output.inlineJsonb && { inlineJsonb: true }),
				};
			const column = columnFromTable(field, table);
			return {
				column,
				...(declaredRoot && { row: rowIdentity(rootRange, declaredRoot) }),
			};
		}
		const range = ranges.get(foldSqliteIdentifier(qualifier));
		if (!range)
			return deferredRead(`Reference to unknown qualifier "${qualifier}"`);
		const output = bindingOutput(range, field);
		const source =
			output?.column ?? resolveColumn({ kind: 'column', column: field, range });
		const declared =
			range.source === 'declared' && deps.model.getTable(range.table);
		return {
			column: source,
			sourceTable: range.table,
			...(declared && {
				row: rowIdentity(foldSqliteIdentifier(qualifier), declared),
			}),
			...(output?.js && { js: output.js }),
			...(output?.inlineJsonb && { inlineJsonb: true }),
		};
	};
	for (const value of [intent.limit, intent.offset]) {
		if (value === undefined) continue;
		const count = isParamIntent(value) ? value.value : value;
		if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
			deferredRead(
				'Pagination without a nonnegative integer',
				'Use a nonnegative safe integer as a literal or bound value.',
			);
	}
	if (
		intent.select?.type === 'expressions' &&
		intent.select.columns.some(
			(expression) =>
				expression.kind !== 'column' &&
				expression.kind !== 'columnAlias' &&
				expression.kind !== 'ref' &&
				expression.kind !== 'relationColumn' &&
				expression.kind !== 'window' &&
				!(closedReceiverStar && expression.kind === 'star') &&
				!(
					ordinaryRead &&
					(expression.kind === 'literal' || expression.kind === 'jsonExtract')
				) &&
				!(
					recursiveArm &&
					expression.kind === 'literal' &&
					expression.as &&
					isRecursiveInt32(expression.value)
				) &&
				!isComputedReadIntent(expression) &&
				expression.kind !== 'subquery' &&
				!isAggregateIntent(expression) &&
				!(
					expression.kind === 'customFn' &&
					(jsonAssembly(expression.name) ||
						(fts5Read && expression.name === fts5ScoreFunction) ||
						(vectorRead && isVectorDistanceFunction(expression.name)))
				) &&
				jsonExpressionType(expression) === undefined,
		)
	) {
		deferredRead('Computed projection');
	}
	let projection: SqliteReadProjection | undefined;
	let lowered: SqlNode | undefined;
	let cursorOrder: readonly CursorOrder[] | undefined;
	const jsonText = new WeakSet<SqlNode>();
	const jsonExtraction = new WeakMap<
		SqlNode,
		{
			readonly kind: 'jsonb' | 'text';
			readonly range?: ResolvedRange;
			readonly scalarTextSource: boolean;
		}
	>();
	const resolvedColumns = resolvedColumnOrigins();
	const jsonTextOperand = { isJsonText: (node: SqlNode) => jsonText.has(node) };
	const includeOutputs = new Map<string, NamedReadOutput>();
	const collectInclude = (shape: IncludePayloadShape) => {
		if (shape.strategy === 'json_agg' || shape.recursive) {
			includeOutputs.set(shape.outputLabel, {
				kind: 'value',
				output: shape.outputLabel,
				column: { name: shape.outputLabel, type: 'json', nullable: false },
				included: sqliteIncludedRows(shape, deps.model),
			});
			return;
		}
		const includeTable = deps.model.getTable(shape.table);
		if (!includeTable)
			deferredRead(`Include of undeclared table "${shape.table}"`);
		for (const column of shape.columns) {
			includeOutputs.set(column.outputLabel, {
				kind: 'value',
				output: column.outputLabel,
				column: columnFromTable(column.logicalName, includeTable),
				sourceTable: shape.table,
			});
		}
		if (shape.presence) {
			const { outputLabel, physicalName } = shape.presence;
			const declaration: ColumnIR = physicalName
				? columnFromTable(physicalName, includeTable)
				: { name: outputLabel, type: 'integer', nullable: true };
			const { js: _js, ...column } = declaration;
			includeOutputs.set(outputLabel, {
				kind: 'value',
				output: outputLabel,
				column,
				sourceTable: shape.table,
			});
		}
		shape.children.forEach(collectInclude);
	};
	const jsonPredicates = typedJsonPredicates(
		(field) =>
			binding?.outputs.get(field)?.column ??
			table.columns.find(({ name }) => name === field),
		rootQualifier,
		(field) => binding?.outputs.get(field)?.inlineJsonb === true,
		(node) => {
			const operand = resolvedColumns.get(node);
			if (!operand) return;
			return {
				column: resolveColumn(operand),
				inlineJsonb:
					operand.range.source === 'local' &&
					bindingOutput(operand.range, operand.column)?.inlineJsonb === true,
			};
		},
	);
	return {
		...(includePlan && { includePlan }),
		includePayloads(shapes) {
			shapes.forEach(collectInclude);
		},
		dialect: {
			...sqliteCompilerDialect,
			...((fts5Read || vectorRead) &&
				!aggregateRead &&
				!intent.distinct &&
				!distinctOn && {
					omitCountSortExpression: (expression) =>
						expression.kind === 'customFn' &&
						((fts5Read &&
							expression.name === fts5ScoreFunction &&
							expression.args.length === 4) ||
							(vectorRead &&
								isVectorDistanceFunction(expression.name) &&
								expression.args.length === 3)) &&
						expression.filter === undefined &&
						!expression.distinct &&
						!expression.aggOrderBy?.length,
				}),
			recordBindingRelationColumn(output, fields) {
				if (!fields.selectedColumn) return;
				const related = deps.model.getTable(
					fields.hops.at(-1)?.target ?? fields.targetTable,
				);
				if (!related) deferredRead('Scalar from an undeclared related table');
				const declaration = columnFromTable(fields.selectedColumn, related);
				if (fields.recursive)
					checkRecursiveIncludeKey(
						columnFromTable(fields.recursive.targetKeyColumn, related),
						columnFromTable(fields.recursive.selfRefColumn, related),
						typeof fields.relation === 'string'
							? fields.relation
							: fields.relation.join('.'),
					);
				scalars.set(
					output,
					fields.recursive
						? { column: recursiveBindingColumn(declaration, output) }
						: { column: { ...declaration, nullable: true } },
				);
			},
			...(generalDistinctOn && { compileDistinctOnAlias: () => undefined }),
			...(cursorRead && {
				cursor: {
					localDeclaration(qualifier, column) {
						const range = ranges.get(foldSqliteIdentifier(qualifier));
						return range?.source === 'local'
							? localColumn(range.table, column, range)
							: undefined;
					},
					transport(node, column) {
						const { kind } = classifySqliteColumn(column);
						if (kind === 'enum')
							deferredRead(
								'Cursor order by an enum',
								'Paginate using another declared key.',
							);
						if (kind === 'decimal' && decimalReads)
							checkDecimalCollation(column);
						else checkComparison(column, true);
						if (kind === 'bytes' || kind === 'vector') return;
						return {
							node,
							encoding: 'scalar',
							...(kind !== 'decimal' && { keepsDistinctness: true }),
						};
					},
					recordOrder(keys) {
						checkSqliteCursorKeys(keys);
						cursorOrder = keys;
					},
				},
			}),
			...(decimalWhere && { encodeComparison: sqlitePredicateComparison }),
			...jsonPredicates,
			compileBatchRange: compileSqliteBatchRange,
			localColumn,
			recordResolvedColumn: resolvedColumns.record,
			lowerPredicateBody(range, predicate, parameters) {
				if (!computedRanges.has(range.id)) return predicate;
				return lowerSqlitePredicateBody(
					range,
					predicate,
					parameters,
					resolveColumn,
					jsonTextOperand.isJsonText,
				);
			},
			encodeAggregateComparison(call, value, { literal, operator }) {
				// A calculated input types the comparison with the calculation.
				if (!hasDirectAggregateInput(call)) return;
				const aggregate = sqliteAggregate(call, outputColumn);
				if (!aggregate) return;
				if (value === null && operator === 'isDistinctFrom') return null;
				if (
					decimalReads &&
					value !== null &&
					operator !== 'isDistinctFrom' &&
					sqliteDecimalAggregateName(aggregate.node) ===
						sqliteDecimalAggregates.sum
				)
					return exactDecimalOperand(value);
				const kind = checkComparison(aggregate.result, false);
				// Explicit numeric literals have their own width in PostgreSQL.
				if (literal && kind === 'integer' && typeof value === 'number')
					return encodeSqliteOperand(
						{ ...aggregate.result, type: 'bigint', originalDbType: 'bigint' },
						value,
					);
				return encodeSqliteOperand(aggregate.result, value);
			},
			compileJsonOperator(operator, left, right, parameters) {
				const predicate = jsonPredicates.compileJsonOperator?.(
					operator,
					left,
					right,
					parameters,
				);
				if (predicate) return predicate;
				if (
					operator !== '->' &&
					operator !== '->>' &&
					operator !== '@>' &&
					operator !== '?'
				)
					return;
				const fields = referenceFields(left);
				const operand = resolvedColumns.get(left);
				const extraction = jsonExtraction.get(left);
				const range = operand?.range ?? extraction?.range;
				const fromRoot =
					range === undefined || range.id === execution?.rootRange.id;
				if (operator !== '?' && fromRoot && joinedRoot)
					deferredRead(
						'JSONB operators over joined ranges',
						'Select from one root table when using a JSONB operator.',
					);
				if (jsonOutputType(left) !== 'jsonb') {
					const name = outputName(fields?.at(-1));
					requireJsonbColumn(
						operand
							? resolveColumn(operand)
							: name === undefined
								? undefined
								: columnFromTable(name, table),
					);
				}
				// Check the terminal key before the native operator normalizes its bind.
				const scalarKey =
					(operator === '->' || operator === '->>') &&
					admitsJsonScalarKey(right, parameters, operator === '->>');
				const compiled = sqliteCompilerDialect.compileJsonOperator?.(
					operator,
					left,
					right,
					parameters,
				);
				if (!compiled || (operator !== '->' && operator !== '->>'))
					return compiled;
				const scalarTextSource =
					extraction?.scalarTextSource === true ||
					((fromRoot
						? !local || targetIntent.batchValuesSource !== undefined
						: operand?.range.source === 'declared' &&
							computedRanges.has(operand.range.id)) &&
						jsonTextSourceColumn(
							left,
							operand?.range.alias ?? rootQualifier,
						) !== undefined);
				jsonExtraction.set(compiled, {
					kind: operator === '->' ? 'jsonb' : 'text',
					...(range && { range }),
					scalarTextSource: operator === '->' && scalarKey && scalarTextSource,
				});
				if (operator === '->>' && scalarKey && scalarTextSource)
					jsonText.add(compiled);
				return compiled;
			},
			render(node, parameters = []) {
				if (!('SelectStmt' in node)) return deferredRead('Derived read');
				const counted = intent.countWrap
					? node.SelectStmt.fromClause?.[0]
					: undefined;
				const countSource =
					counted && 'RangeSubselect' in counted
						? counted.RangeSubselect
						: undefined;
				const inner = intent.countWrap ? countSource?.subquery : node;
				if (!inner || !('SelectStmt' in inner))
					throw new Error('Missing SQLite counted read source.');
				if (
					rankOperation &&
					inner.SelectStmt.targetList?.some((target) => {
						const field = referenceFields(
							'ResTarget' in target ? target.ResTarget.val : undefined,
						)?.at(-1);
						return field && 'A_Star' in field;
					})
				)
					refuseRankedWildcard();
				const statement =
					expandReceiverWildcard && binding && inner.SelectStmt.targetList
						? {
								...inner.SelectStmt,
								targetList: inner.SelectStmt.targetList.flatMap((target) => {
									const fields = referenceFields(
										'ResTarget' in target ? target.ResTarget.val : undefined,
									);
									const field = fields?.at(-1);
									const source = outputName(fields?.at(-2));
									if (
										!field ||
										!('A_Star' in field) ||
										(source !== rootQualifier &&
											(source !== undefined || !closedReceiverStar))
									)
										return [target];
									return Array.from(binding.outputs.keys(), (name) =>
										sqlResTarget(
											sqlColumnRef(queryLocal(name), queryLocal(rootQualifier)),
										),
									);
								}),
							}
						: inner.SelectStmt;
				const checkGrouped = aggregateRead
					? groupedColumns(
							statement.groupClause ?? [],
							outputColumn,
							rootQualifier,
						)
					: undefined;
				if (checkGrouped && execution?.includes.length) {
					const declaredKey = deps.model.getTable(plan.rootTable)?.primaryKey;
					const primary =
						typeof declaredKey === 'string' ? [declaredKey] : declaredKey;
					const rootKeys = new Set(
						(statement.groupClause ?? []).flatMap((key) => {
							const fields = referenceFields(key);
							const qualifier = outputName(fields?.at(-2));
							const name = outputName(fields?.at(-1));
							return name !== undefined &&
								(qualifier === undefined || qualifier === rootQualifier)
								? [name]
								: [];
						}),
					);
					if (!primary?.length || !primary.every((key) => rootKeys.has(key)))
						for (const include of execution.includes)
							for (const { fromColumn } of include.path.hops[0]?.pairs ?? [])
								checkGrouped(fromColumn, include.sourceRange.alias);
				}
				if (execution) {
					for (const {
						intentPath,
						condition,
					} of execution.expressionConditions ?? []) {
						if (intentPath === 'having' && checkGrouped)
							checkHaving(
								condition,
								resolveColumn,
								ranges,
								execution.rootRange.id,
								checkGrouped,
								decimalReads,
							);
						else if (
							intentPath.endsWith('.filter') ||
							/\.when\[\d+\]\.condition$/.test(intentPath)
						)
							checkCondition(
								condition,
								intentPath.endsWith('.filter') ||
									insideAggregate(targetIntent, intentPath)
									? resolveColumn
									: (operand) => {
											checkGrouped?.(operand.column, operand.range.alias);
											return resolveColumn(operand);
										},
								ranges,
								execution.rootRange.id,
								false,
								undefined,
								!intentPath.endsWith('.filter'),
								decimalReads,
							);
					}
				}
				const computed = sqliteComputedRead(
					outputColumn,
					rootQualifier,
					parameters,
					checkGrouped,
					aggregateRead ? { allowAggregateOperands: true } : jsonTextOperand,
				);
				// A scalar body was checked with its enclosing ranges. Its WHERE
				// uses ordinary predicates, whose compiled references are already scoped.
				const whereComputed = statementRead
					? checkGrouped
						? sqliteComputedRead(
								outputColumn,
								rootQualifier,
								parameters,
								undefined,
								jsonTextOperand,
							)
						: computed
					: undefined;
				const havingComputed =
					checkGrouped && statement.havingClause
						? sqliteComputedRead(
								outputColumn,
								rootQualifier,
								parameters,
								checkGrouped,
								{ allowAggregateOperands: true },
							)
						: undefined;
				const scoresUsed = { vectorDistances: false };
				const lowerScore = (
					node: SqlNode | undefined,
				): SqliteScore | undefined => {
					const fts5 =
						resolveFts5Key && lowerFts5Score(node, resolveFts5Key, parameters);
					if (fts5) {
						if (aggregateRead)
							deferredRead(
								'FTS5 score in a grouped or aggregate read',
								'Select or order FTS5 scores in an ungrouped read.',
							);
						return { node: fts5, kind: 'fts5', defaultAlias: 'score' };
					}
					const vector =
						resolveVectorColumn &&
						lowerVectorDistance(node, resolveVectorColumn, parameters);
					if (vector) {
						if (aggregateRead)
							deferredRead(
								'Vector distance in a grouped or aggregate read',
								'Select or order vector distances in an ungrouped read.',
							);
						scoresUsed.vectorDistances = true;
						return { ...vector, kind: 'vectorDistance' };
					}
				};
				const { outputs, targetList } = prepareReadTargets(
					statement,
					outputColumn,
					rootQualifier,
					ranges.size > 1,
					computed,
					scalars,
					windows,
					decimalReads,
					parameters,
					(node) => jsonExtraction.get(node)?.kind,
					checkGrouped,
					includeOutputs,
					ordinaryRead ? 'ordinary' : recursiveArm ? 'recursive' : undefined,
					lowerScore,
				);
				if (intent.distinct && !distinctOn)
					checkDistinctIncludes(outputs, execution?.includes ?? []);
				const scores = outputs.flatMap((output) =>
					output.kind === 'value' &&
					(output.computed === 'fts5' || output.computed === 'vectorDistance')
						? [{ output, label: scoreLabel(output.computed) }]
						: [],
				);
				if (
					scores.length &&
					outputs.some(
						(item) => item.kind === 'value' && !isWellFormedText(item.output),
					)
				)
					throw new InvalidOperationError(
						'SQLite score projection',
						'Use well-formed Unicode output names without NUL.',
					);
				for (const { output: score, label } of scores) {
					const name = foldSqliteIdentifier(score.output);
					if (
						outputs.some((other) =>
							other.kind === 'star'
								? table.columns.some(
										(column) => foldSqliteIdentifier(column.name) === name,
									)
								: other !== score &&
									foldSqliteIdentifier(other.output) === name,
						)
					)
						throw new InvalidOperationError(
							'SQLite score projection',
							`Use a distinct output alias for the ${label}.`,
						);
				}
				projection = {
					table,
					outputs,
					...(scores.length &&
						outputs.some(({ kind }) => kind === 'star') && {
							scoreAliases: scores.map(({ output, label }) => ({
								name: foldSqliteIdentifier(output.output),
								label,
							})),
						}),
				};
				const publicRankOutputs = rankOperation
					? explicitSqliteReadOutputs(
							projection,
							statement.targetList,
							'composed ranked read',
							rankOperation,
						).map(({ output }) => output)
					: undefined;
				const where = statement.whereClause;
				const typedWhere =
					whereComputed && where ? whereComputed.predicate(where) : where;
				const { ordered, partition, privatePrefix, wildcardPrivatePrefix } =
					lowerReadOrdering(
						{
							...statement,
							targetList,
							...(statement.groupClause && {
								groupClause: statement.groupClause.map((key) => {
									const fields = referenceFields(key);
									const name = outputName(fields?.at(-1));
									return name === undefined
										? key
										: sqliteKeyValue(
												key,
												outputColumn(name, outputName(fields?.at(-2))).column,
											);
								}),
							}),
							...(typedWhere && {
								whereClause:
									fts5Predicate && resolveFts5Key
										? lowerFts5Match(typedWhere, resolveFts5Key, parameters)
										: typedWhere,
							}),
							...(havingComputed &&
								statement.havingClause && {
									havingClause: lowerSqliteAggregateCondition(
										havingComputed.predicate(statement.havingClause),
										outputColumn,
										decimalReads,
										havingComputed.calculate,
									),
								}),
						},
						projection,
						outputColumn,
						rootQualifier,
						intent.distinct === true && !distinctOn,
						distinctOn ? (generalDistinctOn ? 'general' : 'plain') : undefined,
						computed,
						decimalReads,
						bindings?.keys() ?? [],
						checkGrouped,
						cursorOrder,
						rankSources,
						lowerScore,
					);
				if (scoresUsed.vectorDistances)
					projection = { ...projection, usesVectorDistances: true };
				const ordinal = binding?.ordinal;
				if (
					ordinal &&
					!ordered.sortClause?.length &&
					!aggregateRead &&
					!joinedRoot &&
					!intent.distinct &&
					!distinctOn &&
					windows.size === 0
				) {
					ordered.sortClause = [
						{
							SortBy: {
								node: sqlColumnRef(
									queryLocal(ordinal),
									queryLocal(rootQualifier),
								),
							},
						},
					];
				}
				computed.bind();
				if (whereComputed !== computed) whereComputed?.bind();
				havingComputed?.bind();
				// Equal rows are one row of the result.
				if ((intent.distinct && !distinctOn) || recursiveArm)
					ordered.targetList = sqliteKeyTargets(
						ordered.targetList,
						projection.outputs,
					);
				lowered = { SelectStmt: ordered };
				if (privatePrefix) projection = { ...projection, privatePrefix };
				if (partition) {
					const ranked = rankSqliteSelect(
						ordered,
						partition,
						publicRankOutputs,
					);
					projection = {
						...projection,
						privatePrefix: privatePrefix + ranked.privatePrefix,
						...(wildcardPrivatePrefix && { wildcardPrivatePrefix }),
					};
					lowered = ranked.ast;
				}
				if (cursorRead && cursorOrder) {
					if (typeof intent.limit !== 'number')
						throw new Error('Missing SQLite cursor limit.');
					const privateKeys = nameSqliteCursorOutputs(cursorOrder, projection);
					lowered = {
						SelectStmt: lowerSqliteCursorPage(
							ordered,
							privateKeys,
							cursorRead.boundary,
							windows.size > 0,
							parameters,
						),
					};
					projection = {
						...projection,
						privatePrefix: privateKeys.length,
						originalWildcardNames: true,
						...(cursorRead.boundary !== null &&
							windows.size > 0 &&
							projection.outputs.some(({ kind }) => kind === 'star') && {
								publicProjectionSql: sqliteCompilerDialect.render({
									SelectStmt: ordered,
								}),
							}),
						cursor: {
							keys: privateKeys.map(({ slot, declaration }) => ({
								slot,
								declaration,
							})),
							lookahead: intent.limit,
						},
					};
				}
				if (countSource) {
					lowered = {
						SelectStmt: {
							...node.SelectStmt,
							fromClause: [
								{ RangeSubselect: { ...countSource, subquery: lowered } },
							],
						},
					};
					projection = {
						table,
						...(scoresUsed.vectorDistances && { usesVectorDistances: true }),
						outputs: [
							{
								kind: 'value',
								output: '_count',
								column: { name: '_count', type: 'bigint', nullable: false },
							},
						],
					};
				}
				return sqliteCompilerDialect.render(lowered);
			},
		},
		complete(envelope) {
			if (!projection || !lowered)
				throw new Error('Missing compiled SQLite read projection.');
			if (
				!intent.countWrap &&
				intent.select?.type === 'expressions' &&
				intent.select.columns.some(
					(column) => 'js' in column && column.js !== undefined,
				)
			) {
				projection = withSqliteReadOptions(
					envelope.resultProjection,
					projection,
				);
			}
			onProjection(projection, lowered);
			return { ...envelope, ast: lowered };
		},
	};
}

export function compileSqliteRead<T>(
	plan: PlanReport,
	options?: CompileOptions,
	ordinaryRead = false,
	{
		named,
		composedRank = false,
	}: {
		named?: {
			deps: AdapterCompilerDeps;
			bindings: ReadonlyMap<string, ReadBinding>;
		};
		composedRank?: boolean;
	} = {},
): {
	query: CompiledQuery<T>;
	projection: SqliteReadProjection;
	ast: { SelectStmt: SelectStatement };
	requiresWriter: boolean;
} {
	checkSqliteCompileSchema(options?.schemaName);
	const deps = named?.deps ?? compilerDeps(options);
	const cursorRead = cursorReadRequested(options);
	let lowered:
		| { projection: SqliteReadProjection; ast: { SelectStmt: SelectStatement } }
		| undefined;
	const query = compileSelect<T>(plan, options, {
		...deps,
		prepareRead: (read, enclosingDialect) =>
			prepareSqliteRead(
				read,
				deps,
				named?.bindings,
				read === plan,
				(projection, ast) => {
					if (read === plan && 'SelectStmt' in ast)
						lowered = { projection, ast };
				},
				enclosingDialect,
				{
					ordinaryRead: ordinaryRead && read === plan,
					// An arm of a set operation returns flat rows only.
					...(read === plan && { includes: ordinaryRead ? 'nested' : 'flat' }),
					fts5Read: ordinaryRead && read === plan && !named && !composedRank,
					vectorRead: ordinaryRead && read === plan && !named && !composedRank,
					expandReceiverWildcard: named !== undefined,
					...(composedRank &&
						read === plan && { rankedComposition: 'unionAll' }),
					...(read === plan && cursorRead && { cursorRead }),
				},
			),
	});
	if (!lowered) throw new Error('Missing compiled SQLite read projection.');
	if (lowered.projection.cursor)
		recordCursorSlots(
			query,
			lowered.projection.cursor.keys.map(({ slot }) => slot),
		);
	return { query, ...lowered, requiresWriter: plan.intent?.lock !== undefined };
}

/** The alias of the one row that a FROM-less SELECT is compiled over. */
const fromlessRow = '__dbsp_row';

/** Compile `SELECT expression` as a read of one row, without the row. */
export function compileSqliteExpression<T>(
	expression: ExpressionIntent,
	options: CompileOptions | undefined,
): { query: CompiledQuery<T>; projection: SqliteReadProjection } {
	const model = requireSqliteModel(options);
	const filters = options?.defaultFilters && {
		defaultFilters: options.defaultFilters,
	};
	// Refuse a column, a relation or a star outside a subquery: there is no row.
	resolveFromlessExpression(expression, model, filters);
	const plan = planInScope(
		{
			type: 'select',
			from: fromlessRow,
			batchValuesSource: {
				alias: fromlessRow,
				columns: ['value'],
				data: [[1]],
				types: ['int4'],
				ordinality: false,
			},
			select: { type: 'expressions', columns: [expression] },
		},
		model,
		{ dialectCapabilities: SQLITE_CAPABILITIES, ...filters },
		{},
	);
	const { query, projection, ast } = compileSqliteRead<T>(plan, options, true);
	const { fromClause: _row, ...statement } = ast.SelectStmt;
	// The first parameter is the row.
	const [, ...parameters] = query.parameters;
	return {
		query: compiledQueryFromProjection<T>({
			sql: deparseSqlite(shiftParameters({ SelectStmt: statement }, -1)),
			parameters,
			columnMetadata: query.columnMetadata ?? new Map(),
		}),
		projection,
	};
}

function explicitSqliteReadOutputs(
	projection: SqliteReadProjection,
	targets: SelectStatement['targetList'],
	context: 'named read producer' | 'composed ranked read',
	operation = 'withCte',
) {
	const names = new Set<string>();
	return projection.outputs.map((output, index) => {
		if (output.kind === 'star')
			deferredRead(
				`Wildcard in a ${context}`,
				'Select its named columns explicitly.',
			);
		const target = targets?.[index];
		if (!target || !('ResTarget' in target))
			throw new Error('Missing SQLite named read target.');
		if (
			!target.ResTarget.name &&
			(output.computed !== undefined || !referenceFields(target.ResTarget.val))
		)
			deferredRead(
				`Unnamed expression in a ${context}`,
				'Give the expression a column alias.',
			);
		requireSqliteNamedColumn(output.output, operation);
		requireSqliteNestedOutputName(output.output);
		const folded = foldSqliteIdentifier(output.output);
		if (names.has(folded))
			refusedRead(
				`Named read output "${output.output}" collides after folding. Choose distinctly spelled column aliases.`,
			);
		names.add(folded);
		return output;
	});
}

function readBinding(
	name: string,
	projection: SqliteReadProjection,
	statement: SqlNode,
): ReadBinding {
	const outputs = new Map<string, NamedReadOutput>();
	const targets =
		'SelectStmt' in statement ? statement.SelectStmt.targetList : undefined;
	for (const output of explicitSqliteReadOutputs(
		projection,
		targets,
		'named read producer',
	)) {
		outputs.set(output.output, {
			...output,
			column: {
				...output.column,
				name: output.output,
				...(output.sourceTable !== undefined && { nullable: true }),
			},
		});
	}
	return readBindingFromOutputs(name, outputs);
}

function readBindingFromOutputs(
	name: string,
	outputs: ReadonlyMap<string, NamedReadOutput>,
): ReadBinding {
	return {
		table: { name, columns: [...outputs.values()].map(({ column }) => column) },
		outputs,
	};
}

export function compileSqliteCteRead<T>(
	intent: CteQueryIntent,
	adapter: Adapter,
	options?: CompileOptions,
	nql = false,
	bindingSchemas?: ReadonlyMap<string, NqlBindingOutputSchema>,
): {
	query: CompiledQuery<T>;
	projection: SqliteReadProjection;
	plan: PlanReport;
} {
	checkSqliteCompileSchema(options?.schemaName);
	const deps = {
		...includeCompilerDeps(options, adapter),
		...(bindingSchemas && { nqlBindingOutputSchemas: bindingSchemas }),
	};
	let plan: PlanReport | undefined;
	const prepared = prepareSqliteNamedReads(deps, intent.ctes, {
		recursiveAdapter: adapter,
		nql,
	});
	const envelope = compileCteQueryEnvelope<T>(
		intent,
		options,
		prepared.deps,
		undefined,
		(report, name) => {
			prepared.checkPlan(report, name);
			if (name === undefined) plan = report;
		},
		undefined,
		nql ? prepared.prepareProducer : undefined,
	);
	if (plan === undefined)
		throw new Error('Missing compiled SQLite named read plan.');
	return {
		query: finalizeEnvelope<T>(envelope),
		projection: prepared.projection(),
		plan,
	};
}

export function prepareSqliteNqlSetSources<T>(
	ctes: CteQueryIntent['ctes'],
	adapter: Adapter,
	options: CompileOptions,
): {
	ctes: readonly SqlNode[];
	parameters: readonly unknown[];
	names: Iterable<string>;
	planArm: (read: QueryIntent) => PlanReport;
	compileArm: (
		plan: PlanReport,
		composedRank: boolean,
	) => ReturnType<typeof compileSqliteRead<T>>;
} {
	checkSqliteCompileSchema(options?.schemaName);
	const prepared = prepareSqliteNamedReads(
		includeCompilerDeps(options, adapter),
		ctes,
		{ nql: true },
	);
	const { cteNodes, allCteParams, visibleCteDeps, cteProjectionByName } =
		compileCteDefinitions(
			{ ctes },
			options,
			prepared.deps,
			undefined,
			prepared.checkPlan,
			undefined,
			prepared.prepareProducer,
		);
	return {
		ctes: cteNodes,
		parameters: allCteParams,
		names: prepared.bindings.keys(),
		planArm(read: QueryIntent) {
			const plan = createPlanReportForCteQuery(read, visibleCteDeps);
			prepared.checkReceiver(plan);
			return plan;
		},
		compileArm(plan: PlanReport, composedRank: boolean) {
			return compileSqliteRead<T>(plan, options, false, {
				named: {
					deps: {
						...visibleCteDeps,
						relationTargetProjections: cteProjectionByName,
					},
					bindings: prepared.bindings,
				},
				composedRank,
			});
		},
	};
}

export function sqliteNamedWildcard(
	query: QueryIntent,
): 'root' | 'mixed' | undefined {
	const { select } = query;
	if (!select || select.type === 'all') return 'root';
	if (
		select.type === 'fields' &&
		select.fields.some((field) => field === '*' || field.endsWith('.*'))
	)
		return select.fields.length === 1 && select.fields[0] === '*'
			? 'root'
			: 'mixed';
	if (select.type === 'expressions') {
		const wildcard = select.columns.find(
			(column) =>
				column.kind === 'star' ||
				(column.kind === 'column' &&
					(column.column === '*' || column.column.endsWith('.*'))),
		);
		if (wildcard)
			return select.columns.length === 1 &&
				(wildcard.kind === 'star' ||
					(wildcard.kind === 'column' && wildcard.column === '*'))
				? 'root'
				: 'mixed';
	}
}

export function prepareSqliteNamedReads(
	deps: AdapterCompilerDeps,
	ctes: CteQueryIntent['ctes'],
	{
		wildcardHint,
		decimalReads = true,
		decimalWhere = decimalReads,
		recursiveAdapter,
		nql = false,
		bindings = new Map<string, ReadBinding>(),
	}: {
		wildcardHint?: (name: string) => string | undefined;
		decimalReads?: boolean;
		decimalWhere?: boolean;
		recursiveAdapter?: Adapter;
		nql?: boolean;
		bindings?: Map<string, ReadBinding>;
	} = {},
): {
	deps: AdapterCompilerDeps;
	checkPlan: (report: PlanReport, name: string | undefined) => void;
	projection: () => SqliteReadProjection;
	prepareProducer: (query: QueryIntent, name: string) => QueryIntent;
	checkReceiver: (report: PlanReport) => void;
	bindings: ReadonlyMap<string, ReadBinding>;
} {
	const allowRankedNamed =
		(recursiveAdapter !== undefined || nql) &&
		!ctes.some(({ kind }) => kind === 'rawCte');
	const names = new Set<string>();
	for (const cte of ctes) {
		const folded = foldSqliteIdentifier(cte.name);
		if (names.has(folded))
			refusedRead(
				`Named read "${cte.name}" collides after folding. Choose a distinct name for each CTE.`,
			);
		names.add(folded);
		if (cte.kind === 'unnestCte') continue;
		if (cte.kind === 'rawCte') {
			if (!recursiveAdapter)
				deferredRead(
					'Authored recursive CTE in a write',
					'Run the recursive read separately.',
				);
			checkRecursiveIssuers(
				cte,
				recursiveAdapter,
				sourceSqliteModel(deps.model),
			);
			checkSqliteReadWindows(cte.base, true);
			continue;
		}
		if (sqliteNamedWildcard(cte.query)) {
			const hint = wildcardHint?.(cte.name);
			if (hint) deferredRead('Wildcard in a named read producer', hint);
		}
		checkSqliteReadWindows(cte.query, true);
	}
	const openNames = new Set<string>();
	const prepareProducer = (query: QueryIntent, name: string): QueryIntent => {
		const wildcard = sqliteNamedWildcard(query);
		if (!wildcard) return query;
		if (wildcard === 'mixed' || query.joins?.length || query.include?.length)
			deferredRead(
				'Mixed or joined wildcard in a named read producer',
				'Select its named columns explicitly.',
			);
		const source = bindings.get(query.from);
		const open = source === undefined || openNames.has(query.from);
		if (
			open &&
			(query.distinct ||
				query.distinctOn?.length ||
				query.groupBy?.length ||
				query.having)
		)
			deferredRead(
				'DISTINCT or grouping over a physical wildcard in a named read producer',
				'Select its named columns explicitly.',
			);
		const columns = (source?.table ?? deps.model.getTable(query.from))?.columns;
		if (!columns?.length)
			deferredRead(
				'Wildcard in a named read producer without declared columns',
				'Select its named columns explicitly.',
			);
		if (open) openNames.add(name);
		return {
			...query,
			select: { type: 'fields', fields: columns.map(({ name }) => name) },
		};
	};
	const checkReceiver = (report: PlanReport) => {
		if (
			report.execution?.rootRange.source === 'local' &&
			openNames.has(report.rootTable) &&
			report.intent &&
			sqliteNamedWildcard(report.intent)
		)
			deferredRead(
				'Wildcard over an open named read',
				'Select its named columns explicitly.',
			);
	};
	const producers = new Map<PlanReport, string>();
	const recursiveArms = new Map<
		PlanReport,
		{ cte: RawCteIntent; arm: RecursiveArm }
	>();
	const armOutputs = new Map<
		RawCteIntent,
		Partial<Record<RecursiveArm, ReadBinding>>
	>();
	const checkNamedRead = (report: PlanReport, allowRank = false) => {
		if (report.intent?.lock)
			deferredRead(
				'Locking in a named read',
				'Run the locking read separately.',
			);
		if (!allowRank && report.intent?.distinctOn?.length)
			deferredRead(
				'DISTINCT ON in a named read',
				'Run the ranked read separately.',
			);
	};
	let receiver: PlanReport | undefined;
	let projection: SqliteReadProjection | undefined;
	return {
		bindings,
		prepareProducer,
		checkReceiver,
		deps: {
			...deps,
			...(recursiveAdapter && {
				authoredRecursiveRead: {
					checkArm(cte, arm, report) {
						checkNamedRead(report);
						if (arm === 'step') checkRecursiveStep(cte, report);
						recursiveArms.set(report, { cte, arm });
					},
					finishArms(cte, anchor, step) {
						const outputs = armOutputs.get(cte);
						if (!outputs?.anchor || !outputs.step)
							throw new Error('Missing compiled SQLite recursive outputs.');
						const finished = finishRecursiveArms(
							cte,
							anchor,
							step,
							[...outputs.anchor.outputs.values()],
							[...outputs.step.outputs.values()],
						);
						bindings.set(
							cte.name,
							readBindingFromOutputs(
								cte.name,
								new Map(
									finished.outputs.map((output) => [output.output, output]),
								),
							),
						);
						return finished.anchor;
					},
				},
			}),
			compileUnnestSource(cte, parameter) {
				try {
					const source =
						compileSqliteNqlRuntimeCte(cte, parameter) ??
						compileSqliteBatchSelect(
							sqliteUnnestBatch(cte),
							parameter,
							cte.indexColumn,
						);
					const { statement, params } = source;
					const columns =
						'columns' in source
							? source.columns
							: source.fields.map(({ column }) => column);
					bindings.set(
						cte.name,
						bindingFromColumns(
							cte.name,
							columns,
							'ordinal' in source ? source.ordinal : undefined,
						),
					);
					return {
						statement,
						parameters: params,
						declaredOutputs: columns.map(({ name, originalDbType }) => ({
							outputKey: name,
							source: {
								kind: 'expression',
								reason: 'fromUnnest output',
								...(originalDbType && { declaredType: originalDbType }),
							},
							shape: { kind: 'scalar', cardinality: 'one' },
						})),
					};
				} catch (error) {
					if (
						error instanceof InvalidOperationError &&
						error.operation === 'batchValues'
					)
						throw new InvalidOperationError('withCte', error.reason);
					throw error;
				}
			},
			prepareRead: (read, enclosingDialect) => {
				const recursive = recursiveArms.get(read);
				return prepareSqliteRead(
					read,
					deps,
					bindings,
					producers.has(read) || read === receiver || recursive !== undefined,
					(result, statement) => {
						if (recursive) {
							const { cte, arm } = recursive;
							const closed = readBinding(cte.name, result, statement);
							const outputs = armOutputs.get(cte) ?? {};
							outputs[arm] = closed;
							armOutputs.set(cte, outputs);
							if (arm === 'anchor') {
								const possiblyNull = new Map(
									// The anchor's JSON expression provenance describes only the seed.
									[...closed.outputs].map(
										([key, { inlineJsonb: _inlineJsonb, ...output }]) => [
											key,
											{
												...output,
												column: { ...output.column, nullable: true },
											},
										],
									),
								);
								bindings.set(
									cte.name,
									readBindingFromOutputs(cte.name, possiblyNull),
								);
							}
						}
						const name = producers.get(read);
						if (name !== undefined)
							bindings.set(name, readBinding(name, result, statement));
						if (read === receiver) {
							if (
								read.execution?.rootRange.source === 'local' &&
								result.outputs.some(({ kind }) => kind === 'star')
							)
								deferredRead(
									'Wildcard in a named read receiver',
									'Select its named columns explicitly.',
								);
							projection = result;
						}
					},
					enclosingDialect,
					{
						decimalReads,
						decimalWhere,
						fts5Read:
							recursiveAdapter !== undefined && !nql && read === receiver,
						...(allowRankedNamed &&
							(producers.has(read) || read === receiver) && {
								rankedComposition: 'withCte',
							}),
						...(recursive && { recursiveArm: recursive.arm }),
						...(deps.resolveIncludeStrategy && {
							includes:
								read === receiver
									? 'nested'
									: producers.has(read)
										? 'flat'
										: undefined,
						}),
						expandReceiverWildcard:
							read === receiver ||
							recursive !== undefined ||
							enclosingDialect !== undefined,
					},
				);
			},
		},
		checkPlan(report: PlanReport, name: string | undefined) {
			checkNamedRead(report, allowRankedNamed);
			if (name === undefined) {
				if (nql) checkReceiver(report);
				receiver = report;
			} else {
				producers.set(report, name);
			}
		},
		projection() {
			if (!projection)
				throw new Error('Missing compiled SQLite named read projection.');
			return projection;
		},
	};
}

export function sqliteMutationCompiler(
	options: CompileOptions | undefined,
	upsertTarget?: string,
	source?: {
		isRoot: (plan: PlanReport) => boolean;
		accept: (projection: SqliteReadProjection) => void;
	},
	typedPredicates = false,
	nqlCtes?: CteQueryIntent['ctes'],
): AdapterCompilerDeps {
	checkSqliteCompileSchema(options?.schemaName);
	const deps = compilerDeps(options);
	let jsonWhere: ReturnType<typeof typedJsonPredicates> | undefined;
	let mutationRoot: ResolvedRange | undefined;
	const computedRanges = new Set<string>();
	const jsonExtraction = new WeakSet<SqlNode>();
	const jsonText = new WeakSet<SqlNode>();
	const resolvedColumns = resolvedColumnOrigins();
	const bindings = nqlCtes?.length ? new Map<string, ReadBinding>() : undefined;
	const resolveColumn: ResolveColumn = ({ column, range }) => {
		const table =
			range.source === 'local'
				? bindings?.get(range.table)?.table
				: range.source === 'declared'
					? deps.model.getTable(range.table)
					: undefined;
		if (!table)
			return deferredRead('Reference to an undeclared mutation range');
		return columnFromTable(column, table);
	};
	const mutationDeps: AdapterCompilerDeps = {
		...deps,
		prepareRead: (read, enclosingDialect) => {
			const isRoot = source?.isRoot(read) ?? false;
			return prepareSqliteRead(
				read,
				deps,
				undefined,
				isRoot,
				(projection) => {
					if (isRoot) source?.accept(projection);
				},
				enclosingDialect,
				{ decimalReads: false, decimalWhere: true },
			);
		},
		compilerDialect: {
			...sqliteCompilerDialect,
			encodesAssignment: (column) =>
				classifySqliteColumn(column).kind === 'vector',
			...(typedPredicates && {
				encodeComparison: sqlitePredicateComparison,
				recordResolvedColumn: resolvedColumns.record,
			}),
			lowerPredicateBody(range, predicate, parameters) {
				if (!computedRanges.has(range.id)) return predicate;
				return lowerSqlitePredicateBody(
					range,
					predicate,
					parameters,
					resolveColumn,
					(node) => jsonText.has(node),
				);
			},
			compileJsonOperator(operator, left, right, parameters) {
				const predicate = jsonWhere?.compileJsonOperator?.(
					operator,
					left,
					right,
					parameters,
				);
				if (predicate) return predicate;
				const scalarKey =
					(operator === '->' || operator === '->>') &&
					admitsJsonScalarKey(right, parameters, operator === '->>');
				const compiled = sqliteCompilerDialect.compileJsonOperator?.(
					operator,
					left,
					right,
					parameters,
				);
				if (!compiled || !scalarKey) return compiled;
				const operand = resolvedColumns.get(left);
				const range = operand?.range ?? mutationRoot;
				const column = range && jsonTextSourceColumn(left, range.alias);
				const scalarTextSource =
					jsonExtraction.has(left) ||
					(range?.source === 'declared' &&
						column !== undefined &&
						classifySqliteColumn(
							resolveColumn(operand ?? { kind: 'column', range, column }),
						).kind === 'jsonb');
				if (scalarTextSource) {
					if (operator === '->') jsonExtraction.add(compiled);
					else jsonText.add(compiled);
				}
				return compiled;
			},
			compileJsonFunction(...args) {
				return jsonWhere?.compileJsonFunction?.(...args);
			},
		},
		validateMutationWhere(condition, root) {
			if (typedPredicates) {
				mutationRoot = root;
				const table = deps.model.getTable(root.table);
				jsonWhere = typedJsonPredicates(
					(field) => table?.columns.find(({ name }) => name === field),
					root.alias,
					undefined,
					(node) => {
						const operand = resolvedColumns.get(node);
						return operand && { column: resolveColumn(operand) };
					},
				);
			}
			const ranges = new Map<string, ResolvedRange>();
			addQualifier(ranges, root);
			checkCondition(
				condition,
				resolveColumn,
				ranges,
				root.id,
				true,
				{
					model: deps.model,
					depth: 0,
					scalar: true,
					typedJsonPredicates: typedPredicates,
					decimalWhere: typedPredicates,
					...(bindings && { bindings }),
					...(typedPredicates && {
						computedRange: root,
						recordComputedRange: (range: ResolvedRange) =>
							computedRanges.add(range.id),
					}),
					...(upsertTarget !== undefined && { upsertTarget }),
				},
				typedPredicates,
			);
		},
	};
	if (!bindings || !nqlCtes) return mutationDeps;
	const named = prepareSqliteNamedReads(mutationDeps, nqlCtes, {
		nql: true,
		bindings,
		decimalReads: false,
		decimalWhere: true,
	});
	const { cteNodes, allCteParams, visibleCteDeps, cteProjectionByName } =
		compileCteDefinitions(
			{ ctes: nqlCtes },
			options,
			named.deps,
			undefined,
			named.checkPlan,
			undefined,
			named.prepareProducer,
		);
	return {
		...visibleCteDeps,
		relationTargetProjections: cteProjectionByName,
		mutationCtes: { nodes: cteNodes, parameters: allCteParams },
	};
}
