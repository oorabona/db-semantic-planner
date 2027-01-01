import nodeTypes, { isDate, isProxy } from 'node:util/types';
import { EXPRESSION_BRAND, REF_BRAND } from '@dbsp/types';
import {
	FLUENT_BATCH_ROW_IDENTITY,
	isIssuedValue,
	issuedValueMark,
	issueValue,
	markPlannedReport,
	OUTER_REF_BRAND,
	PARAM_INTENT_IDENTITY,
} from '@dbsp/types/internal';
/**
 * Mutation compilation: INSERT, UPDATE, DELETE, UPSERT.
 * Extracted from PgAdapter.compileInsert/Update/Delete/Upsert/etc.
 *
 * @internal
 */

import {
	Errors,
	InvalidOperationError,
	isSqlRaw,
	POSTGRESQL_CAPABILITIES,
} from '@dbsp/core';
import {
	assertCompatibleValue,
	coerceValue,
	getRelationalReadPolicy,
	hasReservedValueMark,
	inspectMutationRows,
	isValueExpression,
	leafKind,
	planInScope,
	readMutationCell,
	requiresScalarDocumentTransport,
	resolveReportIncludes,
	resolveSelectWhere,
	resolveValueExpression,
} from '@dbsp/core/internal';
import type {
	BatchUpdateIntent,
	ColumnIR,
	CompiledQuery,
	CompileOptions,
	DeleteIntent,
	ExpressionIntent,
	InsertFromIntent,
	InsertIntent,
	InsertSelectIntent,
	ModelIR,
	MutationReturningItem,
	OutputDescriptor,
	PlanReport,
	QueryIntent,
	ResolvedExpression,
	ResolvedRange,
	UpdateIntent,
	UpsertConflictAction,
	UpsertConflictTarget,
	UpsertFromIntent,
	UpsertIntent,
	UpsertSelectIntent,
	WhereIntent,
} from '@dbsp/types';
import { isParamIntent, RangeAllocator } from '@dbsp/types';
import type { Node, OnConflictClause } from '@pgsql/types';
import {
	type AdapterCompilerDeps,
	includePlanningScope,
} from './adapter-compiler-deps.js';
import {
	compileCteQueryEnvelope,
	createPlanReportForQuery,
	issuedReadPlan,
} from './adapter-compiler-recursive.js';
import {
	compileSelectEnvelope,
	nestedSelectCompiler,
} from './adapter-compiler-select.js';
import {
	emittedBindName,
	hasBindingName,
	queryScope,
	relationBinding,
	requirePendingOutputName,
	sourceBindingFor,
	sourceClassifier,
	withBindingName,
	withRanges,
} from './binding-registry.js';
import {
	batchMutationLabel,
	isKnownNativeArrayType,
} from './column-array-null-guard.js';
import { buildResultTargets, physicalResultRange } from './column-metadata.js';
import { buildCustomFnFilter, renumberParamRefsInAst } from './compiler.js';
import { POSTGRES_COMPILER_DIALECT } from './compiler-dialect.js';
import {
	inferPgArrayType,
	parseRawExpression,
	transposeToColumnArrays,
	validateBatchCardinality,
} from './compiler-utils.js';
import {
	arrayAssignmentBaseType,
	batchTransportType,
	canonicalDbTypeParts,
	catalogTypeFromDeclaration,
	columnArrayTransport,
	dbTypeCastTarget,
	isDeclaredEnumType,
	nonCommaDelimiterType,
	normalizeIdentifierForComparison,
	quoteTypeIdentifier,
	renderColumnDbType,
	serialTransportType,
	splitDbType,
	splitQualifiedIdentifier,
	validateDbType,
} from './db-type.js';
import { deparseQuoted } from './deparse.js';
import {
	type CompilerContext,
	type CompilerState,
	createCompilerState,
} from './handlers/index.js';
import {
	isCatalogJsonTypeName,
	type JsonArrayDisposition,
	jsonArrayDisposition,
	serialiseJsonArray,
	validateJsonCollection,
} from './json-array-cells.js';
import { hasCatalogArrayTypeName } from './mutations/catalog-array-type-names.js';
import { wrapWithDuplicateMatchCheck } from './mutations/duplicate-match-check.js';
import {
	type BatchUpdateConfig,
	buildOnConflictClause,
	compileDelete as compileDeleteMutation,
	compileInsertFrom as compileInsertFromMutation,
	compileInsert as compileInsertMutation,
	compileUnnestInsert as compileUnnestInsertMutation,
	compileUnnestUpdateParts as compileUnnestUpdateMutation,
	compileUnnestUpsert as compileUnnestUpsertMutation,
	compileUpdate as compileUpdateMutation,
	compileUpsertFrom as compileUpsertFromMutation,
	compileUpsert as compileUpsertMutation,
	type DeleteConfig,
	type InsertConfig,
	type InsertFromConfig,
	type MutationColumnAddress,
	type MutationColumnMetadata,
	type MutationTableMetadata,
	type UpdateConfig,
	type UpsertConfig,
	type UpsertFromConfig,
} from './mutations/index.js';
import {
	buildMatchInputStatement,
	recordMatchInputResult,
} from './mutations/insert-match-input.js';
import {
	buildReturningExprs,
	COMPILED_MUTATION_VALUE,
	type CompiledMutationValue,
	DEFAULT_INSERT_CELL,
	isCompiledMutationValue,
} from './mutations/mutation-compiler.js';
import { CAPTURED_PARAM, unwrapIssuedParamIntent } from './param-intent.js';
import type { AssignmentInput, AssignmentInputs } from './param-ref.js';
import {
	finalizeEnvelope,
	fromAstProjection,
	type ProjectionEnvelope,
	preserveOneToOne,
} from './projection-envelope.js';
import { modelColumnReadSource } from './read-policy.js';
import { MAX_DEPTH_LIMIT } from './recursive/cte-compiler.js';
import {
	queryScopeForBindingProjections,
	resolveRelationTarget,
} from './relation-target-projection.js';
import {
	compileResolvedCondition,
	compileResolvedExpression,
	withIssuedReadDeps,
} from './resolved-condition-compiler.js';
import {
	queryLocal,
	resolveDeclaredIdentifier,
	type SqlIdentifier,
} from './sql-identifier.js';
import {
	commonTableExpression,
	requireStatementAst,
	shiftParameters,
	withLeadingCtes,
} from './statement-ast.js';
import { StatementRanges } from './statement-ranges.js';
import { validateIdentifier } from './validate.js';
import {
	isPrivateWriteSourceName,
	privatelyNameWriteSources,
} from './write-source-names.js';
import { writeSourceUuidType } from './write-source-types.js';

export const POSTGRESQL_PARAMETER_LIMIT = 65_535;
export const HETEROGENEOUS_INSERT_CELL_LIMIT = 2 * POSTGRESQL_PARAMETER_LIMIT;

/** Validate nonempty input and the insert/upsert batch-size limit. */
export function validateMutationRowCount(
	operation: 'insert' | 'upsert' | 'update',
	rows: readonly Record<string, unknown>[],
	options?: CompileOptions,
): void {
	if (rows.length === 0)
		throw new InvalidOperationError(
			operation,
			operation === 'update'
				? 'batchSet requires at least one row'
				: `${operation}: values requires at least one row`,
		);
	if (
		operation !== 'update' &&
		options?.maxBatchSize !== undefined &&
		rows.length > options.maxBatchSize
	)
		throw new InvalidOperationError(
			operation,
			`Batch size ${rows.length} exceeds maxBatchSize ${options.maxBatchSize}`,
		);
}

function assertParameterLimit(
	operation: 'insert' | 'upsert',
	count: number,
): void {
	if (count > POSTGRESQL_PARAMETER_LIMIT)
		throw new InvalidOperationError(
			operation,
			`${operation}: batch requires ${count} parameters, exceeding PostgreSQL limit ${POSTGRESQL_PARAMETER_LIMIT}`,
		);
}

// ============================================================================
// Internal helpers
// ============================================================================

type SourceCteFragment = ProjectionEnvelope & {
	readonly ast: Node;
};

export type WriteFromSource =
	| { readonly kind: 'declared' }
	| { readonly kind: 'local'; readonly forward?: 'projected' | 'pending' }
	| {
			readonly kind: 'query';
			readonly query: QueryIntent;
			readonly readDeps?: AdapterCompilerDeps;
	  };

export function* requiredWriteBindings(
	intent: InsertFromIntent | UpsertFromIntent,
	captured?: ReadonlySet<string>,
): Iterable<string> {
	const requirements = intent.requiredBindings;
	if (requirements === undefined) return;
	const seen = new Set<string>();
	const pending = [...requirements.roots].reverse();
	while (pending.length > 0) {
		const name = pending.pop();
		if (name === undefined || seen.has(name)) continue;
		seen.add(name);
		yield name;
		if (!captured?.has(name) && Object.hasOwn(requirements.reads, name))
			pending.push(...[...(requirements.reads[name] ?? [])].reverse());
	}
}

export function resolveWriteFromSource(
	intent: InsertFromIntent | UpsertFromIntent,
	model: ModelIR,
	bindings?: ReadonlySet<string>,
	writableBindings?: ReadonlySet<string>,
): WriteFromSource {
	const missing = (name: string): never => {
		throw new InvalidOperationError(
			intent.type,
			`Required NQL binding '${name}' is unavailable. Compile the complete NQL bundle or provide its captured result.`,
		);
	};
	for (const name of requiredWriteBindings(intent, writableBindings)) {
		if (!bindings?.has(name)) missing(name);
	}
	if (intent.sourceKind === 'declared') return { kind: 'declared' };
	if (intent.sourceKind === 'write-binding') {
		if (!writableBindings?.has(intent.source)) missing(intent.source);
		return { kind: 'local' };
	}
	if (bindings?.has(intent.source)) return { kind: 'local' };
	if (intent.sourceQuery !== undefined)
		return { kind: 'query', query: intent.sourceQuery };
	if (intent.sourceKind === 'read-binding') missing(intent.source);
	return { kind: model.getTable(intent.source) ? 'declared' : 'local' };
}

function compileSourceQueryCte(
	sourceName: string,
	sourceQuery: QueryIntent,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
): SourceCteFragment {
	// The CTE name is refused before anything is derived from the source.
	validateIdentifier(emittedBindName(queryLocal(sourceName)), 'alias');
	const issuedBody = getRelationalReadPolicy(sourceQuery) !== undefined;
	let readDeps = withIssuedReadDeps(sourceQuery, deps);
	const classifySource = sourceClassifier(
		readDeps.bindingNames,
		readDeps.scope,
	);
	if (
		issuedBody &&
		readDeps.schemaName !== undefined &&
		classifySource(sourceQuery.from) === 'declared'
	) {
		const root = sourceQuery.from;
		const qualifier = readDeps.declaredNames?.table(root);
		const shadow =
			qualifier === undefined
				? undefined
				: readDeps.scope?.sources.get(qualifier);
		if (shadow !== undefined && qualifier !== undefined) {
			// A qualified physical root can shadow a CTE qualifier while both
			// remain available to FROM by their respective source names.
			const binding = relationBinding({
				qualifier: queryLocal(qualifier),
				kind: 'declared-table',
				logicalTable: root,
			});
			readDeps = {
				...readDeps,
				scope: withRanges(readDeps.scope, [binding]),
			};
		}
	}
	const issued = issuedReadPlan(sourceQuery, readDeps, undefined);
	const sourcePlan =
		'report' in issued
			? issued.report
			: planInScope(
					sourceQuery,
					readDeps.model,
					{
						dialectCapabilities:
							deps.dialectCapabilities ?? POSTGRESQL_CAPABILITIES,
						...(issued.filters !== undefined && {
							defaultFilters: issued.filters,
						}),
					},
					{
						...(issuedBody && { classifySource }),
						...includePlanningScope(readDeps),
					},
				);
	const source = compileSelectEnvelope(sourcePlan, options, readDeps);
	return {
		...source,
		ast: requireStatementAst(source, `the source query '${sourceName}'`),
	};
}

function withFallbackSource(
	deps: AdapterCompilerDeps,
	name: string,
	source: SourceCteFragment | undefined,
): AdapterCompilerDeps {
	if (source === undefined) return deps;
	const bindingNames = withBindingName(deps.bindingNames, queryLocal(name));
	const projections = new Map(deps.relationTargetProjections);
	projections.set(name, source);
	const scope = queryScopeForBindingProjections(bindingNames, projections);
	return { ...deps, bindingNames, ...(scope !== undefined && { scope }) };
}

function compileMutationEnvelope(
	ast: Node,
	rootTable: string,
	state: ReturnType<typeof createCompilerState>,
	deps: AdapterCompilerDeps,
	returning?: readonly string[],
	returningItems?: readonly MutationReturningItem[],
): ProjectionEnvelope {
	const ctes = deps.mutationCtes;
	const statement = ctes
		? withLeadingCtes(shiftParameters(ast, ctes.parameters.length), ctes.nodes)
		: ast;
	const sql = (deps.compilerDialect ?? POSTGRES_COMPILER_DIALECT).render(
		statement,
	);
	const starOutputs = returning?.includes('*')
		? new Map(
				(deps.model.getTable(rootTable)?.columns ?? []).map((column) => [
					declaredMutationColumn(deps, rootTable, column.name),
					{
						outputKey: declaredMutationColumn(deps, rootTable, column.name),
						logicalKey: column.name,
						source: modelColumnReadSource(rootTable, column),
						shape: { kind: 'scalar' as const, cardinality: 'one' as const },
						producerColumn: column,
					},
				]),
			)
		: undefined;
	if (starOutputs !== undefined) {
		const publicKeys = new Set(
			[...starOutputs.values()].map((output) => output.logicalKey),
		);
		for (const output of returning ?? [])
			if (output !== '*' && publicKeys.has(output))
				throw new Error(
					`Duplicate projected output ${JSON.stringify(output)}.`,
				);
	}
	const targetRecords = (returning ?? []).map((output, index) => {
		if (output === '*')
			return {
				star: {
					targets: [
						physicalResultRange(rootTable, deps.model, deps.declaredNames),
					],
				},
				...(starOutputs !== undefined && { starOutputs }),
				starOpen: true as const,
			};
		const source = returningItems?.[index]?.source ?? output;
		const column = deps.model
			.getTable(rootTable)
			?.columns.find((candidate) => candidate.name === source);
		const descriptor: OutputDescriptor & {
			readonly producerColumn?: ColumnIR;
		} =
			column === undefined
				? {
						outputKey: output,
						source: {
							kind: 'unresolved',
							reason: 'RETURNING source has no issuing declaration',
						},
						shape: { kind: 'scalar', cardinality: 'one' },
					}
				: {
						outputKey: output,
						source: modelColumnReadSource(rootTable, column),
						shape: { kind: 'scalar', cardinality: 'one' },
						producerColumn: column,
					};
		return { descriptor };
	});
	return fromAstProjection({
		sql,
		parameters: ctes
			? [...ctes.parameters, ...state.parameters]
			: state.parameters,
		ast: statement,
		rootTable,
		model: deps.model,
		targetRecords,
		...(state.requiresUnnamedExecution && { requiresUnnamedExecution: true }),
		...(deps.declaredNames !== undefined && {
			declaredNames: deps.declaredNames,
		}),
	});
}

function compileMutationQuery(
	ast: Node,
	rootTable: string,
	state: ReturnType<typeof createCompilerState>,
	deps: AdapterCompilerDeps,
	returning?: readonly string[],
	returningItems?: readonly MutationReturningItem[],
): CompiledQuery {
	return finalizeEnvelope(
		compileMutationEnvelope(
			ast,
			rootTable,
			state,
			deps,
			returning,
			returningItems,
		),
		'write',
	);
}

function prependSourceCte(
	query: ProjectionEnvelope,
	sourceName: string,
	sourceCte: SourceCteFragment | undefined,
	deps: AdapterCompilerDeps,
): CompiledQuery {
	if (sourceCte === undefined) {
		return finalizeEnvelope(query, 'write');
	}
	const sourceCteName = emittedBindName(queryLocal(sourceName));
	validateIdentifier(sourceCteName, 'alias');
	// The source query is a CTE in the mutation's own WITH; the mutation's
	// parameters follow the source's, shifted in the tree (ADR 0012).
	const definition = commonTableExpression(sourceCteName, sourceCte.ast);
	const combined = withLeadingCtes(
		shiftParameters(
			requireStatementAst(query, `the mutation reading '${sourceName}'`),
			sourceCte.parameters.length,
		),
		[definition],
	);
	const ast = deps.deferWriteSourceNaming
		? combined
		: privatelyNameWriteSources(combined, new Map([[definition, sourceName]]));
	return finalizeEnvelope(
		preserveOneToOne(query, {
			sql: deparseQuoted(ast),
			parameters: [...sourceCte.parameters, ...query.parameters],
			ast,
		}),
		'write',
	);
}

function declaredMutationTable(
	deps: AdapterCompilerDeps,
	table: string,
): SqlIdentifier {
	return resolveDeclaredIdentifier(
		deps.declaredNames,
		deps.dbCasing ?? 'preserve',
		{
			kind: 'table',
			table,
		},
	);
}

function declaredMutationTableMetadata(
	deps: AdapterCompilerDeps,
	logicalTable: string,
): MutationTableMetadata {
	return {
		logicalTable,
		physicalName: declaredMutationTable(deps, logicalTable),
	};
}

function declaredMutationColumn(
	deps: AdapterCompilerDeps,
	table: string,
	column: string,
): SqlIdentifier {
	return resolveDeclaredIdentifier(
		deps.declaredNames,
		deps.dbCasing ?? 'preserve',
		{
			kind: 'column',
			table,
			column,
		},
	);
}

function declaredMutationColumnAddress(
	deps: AdapterCompilerDeps,
	logicalTable: string,
	logicalColumn: string,
): MutationColumnAddress {
	return {
		logicalTable,
		logicalColumn,
		physicalName: declaredMutationColumn(deps, logicalTable, logicalColumn),
	};
}

function mutationBinding(
	deps: AdapterCompilerDeps,
	table: string,
	source?: WriteFromSource,
	/**
	 * `table` is the table the statement writes: PostgreSQL resolves the target
	 * of INSERT, UPDATE and DELETE, and its name in the statement, to the table
	 * even when a CTE of the WITH has that name.
	 */
	written = false,
) {
	if (
		source === undefined
			? (!written && hasBindingName(deps.bindingNames, table)) ||
				(deps.declaredNames !== undefined &&
					deps.declaredNames.table(table) === undefined)
			: source.kind !== 'declared'
	) {
		const qualifier = queryLocal(table);
		const pendingOutputNames = sourceBindingFor(
			deps.scope,
			qualifier,
		)?.pendingOutputNames;
		return relationBinding({
			qualifier,
			kind: 'cte-bind',
			...(pendingOutputNames !== undefined && { pendingOutputNames }),
		});
	}
	return relationBinding({
		qualifier: declaredMutationTable(deps, table),
		kind: 'declared-table',
		logicalTable: table,
	});
}

function mutationSourceColumn(
	deps: AdapterCompilerDeps,
	binding: ReturnType<typeof mutationBinding>,
	logicalTable: string,
	column: string,
): SqlIdentifier {
	if (binding.kind !== 'declared-table') {
		requirePendingOutputName(binding, column);
		return queryLocal(column);
	}
	return declaredMutationColumn(deps, logicalTable, column);
}

function mutationReturningSources(
	deps: AdapterCompilerDeps,
	table: string,
	returning: readonly string[],
	items: readonly { source: string }[] | undefined,
): SqlIdentifier[] {
	return (items?.map((item) => item.source) ?? returning).map((column) =>
		column === '*'
			? queryLocal(column)
			: declaredMutationColumn(deps, table, column),
	);
}

function mutationContext(
	deps: AdapterCompilerDeps,
	rootTable: string,
	maxRecursiveDepth: number,
	written = true,
): CompilerContext {
	const binding = mutationBinding(deps, rootTable, undefined, written);
	return {
		...deps,
		rootTable,
		// The written table hides a source of its name from the statement's own
		// ranges; a FROM in a subquery still reads that source.
		scope:
			deps.scope === undefined
				? queryScope([binding])
				: written && binding.kind === 'declared-table'
					? withRanges(deps.scope, [binding])
					: deps.scope,
		statementRanges: StatementRanges.of([binding]),
		...(deps.schemaName !== undefined && { schema: deps.schemaName }),
		maxRecursiveDepth,
		compileCustomFnFilter: buildCustomFnFilter,
		compileNestedSelect: nestedSelectCompiler(undefined, deps),
	} as CompilerContext;
}

function catalogArrayCastType(type: string): string | undefined {
	const parts = canonicalDbTypeParts(type, 'cast');
	if (!parts.isArray) return undefined;
	const base = catalogTypeFromDeclaration(type);
	const name = `_${base}`;
	return hasCatalogArrayTypeName(name) ? `pg_catalog.${name}` : undefined;
}

/**
 * Build addressed column metadata for a table, keyed by emitted physical name.
 * Logical model lookup happens before that key is built, so the SQL compiler
 * never asks a logical map for a physical identifier.
 * `inferPgArrayType` uses the resolved database type for schema-driven casts.
 * Prefers `originalDbType` when set (preserves precision info from introspection).
 * Returns undefined if no columns found (or model unavailable).
 */
function getColumnTypes(
	tableName: string,
	columns: string[],
	deps: AdapterCompilerDeps,
	unnestedColumns: ReadonlySet<string> = new Set(),
	operation: 'insert' | 'upsert' | 'update' = 'insert',
): Record<string, MutationColumnMetadata> | undefined {
	const table = deps.model.getTable(tableName);
	if (!table) return undefined;
	const columnsByName = new Map(
		table.columns.map((column) => [column.name, column]),
	);
	let result: Record<string, MutationColumnMetadata> | undefined;
	const targetSchema = deps.schemaName;
	for (const col of columns) {
		const columnIR = columnsByName.get(col);
		if (columnIR) {
			// No prototype: a column named `__proto__` is an own entry.
			result ??= Object.create(null) as Record<string, MutationColumnMetadata>;
			// Prefer originalDbType over ColumnType, resolved to a safe cast target.
			// Validate the FULL originalDbType before deriving the cast target:
			// dbTypeCastTarget strips the modifier for bounded built-ins, so a
			// malformed input like numeric(foo) would otherwise be reduced to a
			// valid `numeric` and slip past validation. A defined-but-empty
			// originalDbType is treated as absent (fall back to ColumnType).
			const authored = columnIR.originalDbType?.trim();
			const renderedType =
				authored !== undefined && authored !== ''
					? validateDbType(renderColumnDbType(columnIR, targetSchema))
					: columnIR.type;
			const transportType = splitDbType(renderedType).isArray
				? arrayAssignmentBaseType(renderedType)
				: dbTypeCastTarget(renderedType);
			const castTarget =
				columnIR.originalDbTypeSchema === 'pg_catalog' &&
				splitDbType(renderedType).isArray
					? (catalogArrayCastType(transportType) ?? transportType)
					: transportType;
			// The batch path unnests a single-dimension array parameter into rows.
			// unnest FLATTENS a multi-dimensional array, so a column whose type is
			// itself an array cannot be batch-inserted via unnest — fail loud with a
			// clear message instead of emitting SQL PostgreSQL rejects at runtime.
			if (unnestedColumns.has(col) && castTarget.trim().endsWith('[]')) {
				throw new Error(
					`Batch mutation of array-typed column '${col}' (${castTarget}) is not supported: unnest flattens multi-dimensional arrays. ${operation === 'update' ? 'Use single-row updates, or scalar set for a non-match assignment column only when every row should receive the same array.' : 'Set batchThreshold to at least the batch size to use VALUES, or use single-row mutations for array columns.'}`,
				);
			}
			// Mutation compiler columns are physical identifiers. Keep the cast map
			// in that same SQL namespace after looking up the logical model column.
			const physicalName = declaredMutationColumn(deps, tableName, col);
			const columnArray = unnestedColumns.has(col)
				? columnArrayTransport(
						authored ? renderedType : renderColumnDbType(columnIR),
						columnIR,
					)
				: undefined;
			const unprovenArrayType =
				isKnownNativeArrayType(castTarget) &&
				targetSchema === undefined &&
				columnIR.originalDbTypeSchema === undefined &&
				!isDeclaredEnumType(columnIR) &&
				splitQualifiedIdentifier(splitDbType(renderedType).base) === null;
			const describeAssignment =
				!deps.compilerDialect?.encodesAssignment?.(columnIR) &&
				jsonArrayDisposition(columnIR) === 'describe';
			result[physicalName] = {
				logicalTable: tableName,
				logicalColumn: col,
				physicalName,
				databaseType: castTarget,
				...(describeAssignment && {
					assignmentInput: {
						column: col,
						operation,
						...((columnIR.type === 'json' || columnIR.type === 'jsonb') && {
							json: true,
						}),
					},
				}),
				...(unprovenArrayType && { arrayValueTypeProven: false }),
				...(authored !== undefined &&
					targetSchema !== undefined &&
					columnIR.originalDbTypeSchema === undefined &&
					!isDeclaredEnumType(columnIR) &&
					splitDbType(authored).isArray &&
					splitQualifiedIdentifier(splitDbType(authored).base) === null &&
					!castTarget.startsWith('pg_catalog.') && {
						typeWitness: {
							table: declaredMutationTable(deps, tableName),
							column: physicalName,
							...(targetSchema !== undefined && { schema: targetSchema }),
						},
					}),
				...(columnIR.type === 'json' && !authored && { implicitJson: true }),
				...columnArray,
			};
		}
	}
	return result;
}

type MutationValuePosition = 'SET' | 'DO UPDATE SET' | 'VALUES';

/**
 * Prepare JSON array bind text and register scalar objects for validation.
 * Accepted scalar objects retain the driver's existing binding behavior.
 */
type JsonAssignmentWriter = (
	column: string,
	value: unknown,
	domainOnly?: boolean,
) => string | undefined;

function jsonAssignmentWriter(
	deps: AdapterCompilerDeps,
	table: string,
	operation: 'insert' | 'update' | 'upsert',
) {
	const columns = new Map(
		(deps.model.getTable(table)?.columns ?? []).map((c) => [c.name, c]),
	);
	const dispositions = new Map<string, JsonArrayDisposition>();
	const objects = new Map<object, string>();
	const write: JsonAssignmentWriter = (column, value, domainOnly) => {
		// A bare array is the value itself, whatever own properties it has;
		// only a non-array is unwrapped as a param() intent.
		const payload = Array.isArray(value)
			? value
			: unwrapIssuedParamIntent(value);
		if (payload === null || typeof payload !== 'object') return undefined;
		const columnIR = columns.get(column);
		if (columnIR?.type !== 'json' && columnIR?.type !== 'jsonb')
			return undefined;
		let disposition = dispositions.get(column);
		if (disposition === undefined) {
			disposition = jsonArrayDisposition(columnIR);
			dispositions.set(column, disposition);
		}
		if (disposition === 'keep' || (domainOnly && disposition !== 'describe'))
			return undefined;
		if (Array.isArray(payload)) {
			return disposition === 'serialise'
				? serialiseJsonArray(payload, column, operation)
				: undefined;
		}
		if (!objects.has(payload)) objects.set(payload, column);
		return undefined;
	};
	return {
		write,
		validate() {
			// Capturing a later cell can change the serializer on an earlier object.
			// Inspect the captured references after compiling the statement, without
			// rereading cells or calling the serializers the driver will use.
			for (const [payload, column] of objects)
				validateJsonCollection(payload, column, operation);
		},
	};
}

/**
 * Prepares one value of a mutation statement for `column`; also tells
 * whether a JavaScript array was serialised in a VALUES row, which keeps the
 * batch on VALUES as the unserialised array cell would (#1135, D2).
 */
type MutationValuePreparer = ((
	value: unknown,
	position: MutationValuePosition,
	column: string,
) => unknown) & {
	readonly jsonArrayInValues: () => boolean;
	readonly writeJsonAssignment: JsonAssignmentWriter;
	readonly validateJsonAssignments: () => void;
	readonly cell: (
		row: Readonly<Record<string, unknown>>,
		position: MutationValuePosition,
		column: string,
	) => unknown;
};

/** The expression intent of an expression value (ADR 0011), if it is one. */
function valueExpressionIntent(leaf: unknown): ExpressionIntent | undefined {
	if (typeof leaf !== 'object' || leaf === null) return undefined;
	if (issuedValueMark(leaf, EXPRESSION_BRAND) === true) {
		return (leaf as { intent: ExpressionIntent }).intent;
	}
	if (issuedValueMark(leaf, REF_BRAND) === 'ref')
		return {
			kind: 'ref',
			column: (leaf as unknown as { target: string }).target,
		};
	if (issuedValueMark(leaf, OUTER_REF_BRAND) === true)
		return leaf as ExpressionIntent;
	return undefined;
}

interface UpdateAssignmentCompiler {
	validate(expression: ResolvedExpression, root: ResolvedRange): void;
	lower(column: string, expression: Node, parameters: unknown[]): Node;
}

/**
 * The value preparer of one mutation statement (ADR 0011 delivery 4). Each
 * value goes through core's `coerceValue`; an expression value is resolved
 * against the target table, bound as the root range of an allocator of its
 * own (each value is a separate SQL scope, and a shared allocator would make
 * alias searches grow with the batch), and returned as a
 * `CompiledMutationValue`; a `sql()` marker in
 * `values()` is parsed. Plain values, `param()` wrappers and the `sql()`
 * markers of SET positions are returned unchanged.
 */
function mutationValuePreparer(
	deps: AdapterCompilerDeps,
	table: string,
	operation: 'insert' | 'update' | 'upsert',
	assignments?: UpdateAssignmentCompiler,
): MutationValuePreparer {
	const { write: writeJsonAssignment, validate: validateJsonAssignments } =
		jsonAssignmentWriter(deps, table, operation);
	let jsonArrayInValues = false;
	let valueContext: CompilerContext | undefined;
	const valueScope = () => {
		const allocator = new RangeAllocator();
		const root = allocator.bind(table, table);
		for (const name of [
			...(deps.bindingNames ?? []),
			...(deps.scope?.bindings.keys() ?? []),
		]) {
			allocator.reserve(name);
		}
		return { allocator, root };
	};
	const refuseRead = (
		reference: { readonly column: string } | { readonly relation: string },
	): never => {
		const read =
			'column' in reference
				? `column '${reference.column}'`
				: `relation '${reference.relation}'`;
		throw new InvalidOperationError(
			operation,
			`values() cannot read ${read}; an INSERT row has no columns in scope. Use a value, param(), literal() or an uncorrelated subquery`,
		);
	};
	const prepare = (
		value: unknown,
		position: MutationValuePosition,
		column: string,
	): unknown => {
		if (isSqlRaw(value)) {
			if (position !== 'VALUES') return value;
			const sql = value.sql;
			return issueValue(
				{
					[COMPILED_MUTATION_VALUE]: true,
					compile: () => parseRawExpression(sql),
				} satisfies CompiledMutationValue,
				COMPILED_MUTATION_VALUE,
			);
		}
		const leaf = coerceValue(value, operation, 'mutation value');
		const intent = valueExpressionIntent(leaf);
		if (intent === undefined || isParamIntent(intent)) {
			const scalar =
				intent === undefined
					? leaf
					: issueValue({ kind: 'param', value: intent.value }, CAPTURED_PARAM);
			const json = writeJsonAssignment(column, scalar);
			if (json === undefined) return scalar;
			if (position === 'VALUES') jsonArrayInValues = true;
			return json;
		}
		const { allocator, root } = valueScope();
		const resolved = resolveValueExpression(
			intent,
			root,
			allocator,
			deps.model,
			{
				label: position,
				classifySource: sourceClassifier(deps.bindingNames, deps.scope),
				...(position === 'VALUES' && { unreadableRoot: refuseRead }),
			},
		);
		assignments?.validate(resolved, root);
		// One context for every cell: it depends on the statement only.
		valueContext ??= {
			...mutationContext(deps, table, MAX_DEPTH_LIMIT),
			currentAlias: declaredMutationTable(deps, table),
		};
		const ctx = valueContext;
		return issueValue(
			{
				[COMPILED_MUTATION_VALUE]: true,
				compile(state) {
					const expression = compileResolvedExpression(resolved, ctx, state);
					return (
						assignments?.lower(column, expression, state.parameters) ??
						expression
					);
				},
			} satisfies CompiledMutationValue,
			COMPILED_MUTATION_VALUE,
		);
	};
	const capturedRows = new WeakMap<object, Map<string, unknown>>();
	return Object.assign(prepare, {
		jsonArrayInValues: () => jsonArrayInValues,
		writeJsonAssignment,
		validateJsonAssignments,
		cell(
			row: Readonly<Record<string, unknown>>,
			position: MutationValuePosition,
			column: string,
		): unknown {
			let captured = capturedRows.get(row);
			if (captured === undefined) {
				captured = new Map();
				capturedRows.set(row, captured);
			}
			if (captured.has(column)) return captured.get(column);
			const prepared = prepare(
				readMutationCell(row, column, operation) ?? null,
				position,
				column,
			);
			captured.set(column, prepared);
			return prepared;
		},
	});
}

/**
 * Whether the `unnest` strategy can carry a cell in a column array and store
 * what VALUES stores. An expression value or a `sql()` marker never is; a
 * `param(v)` is judged by `v`, read for transport only.
 */
const canDetectProxy = Function.prototype.toString
	.call(isProxy)
	.includes('[native code]');

function carriedByUnnest(cell: unknown, preserveShapeRefusals = true): boolean {
	if (isCompiledMutationValue(cell) || isSqlRaw(cell)) return false;
	if (issuedValueMark(cell, PARAM_INTENT_IDENTITY) === true) return false;
	const value = unwrapIssuedParamIntent(cell);
	if (value === null || value === undefined) return true;
	switch (typeof value) {
		case 'string':
		case 'number':
		case 'boolean':
		case 'bigint':
			return true;
		case 'object':
			break;
		default:
			return false;
	}
	if (Array.isArray(value)) return false;
	if (!canDetectProxy || isProxy(value)) return false;
	if (requiresScalarDocumentTransport(value as object)) return false;
	if (value instanceof Date || ArrayBuffer.isView(value)) return true;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return false;
	// pg serialises an array element without the null guard of a scalar
	// parameter, so an object that customises its serialisation (toPostgres,
	// toJSON, an accessor) is bound as a VALUES cell. Descriptors are read
	// without invoking a getter.
	const descriptors = Object.getOwnPropertyDescriptors(value);
	for (const descriptor of Reflect.ownKeys(descriptors).map(
		(key) => descriptors[key as keyof typeof descriptors] as PropertyDescriptor,
	))
		if (!('value' in descriptor) || typeof descriptor.value === 'function')
			return false;
	return !preserveShapeRefusals || !isFormerWriteShape(value);
}

function isFormerWriteShape(value: unknown): boolean {
	if (value === null || typeof value !== 'object' || isProxy(value))
		return false;
	const kind = Object.getOwnPropertyDescriptor(value, 'kind')?.value;
	return (
		(kind === 'param' && Object.hasOwn(value, 'value')) ||
		(kind === 'ref' &&
			Object.getOwnPropertyDescriptor(value, 'outer')?.value === true)
	);
}

/** Preserve the fluent carrier's descriptor-based omission of a hidden value getter. */
function fluentBatchAssignment(value: unknown): unknown {
	if (value === null || typeof value !== 'object' || isProxy(value))
		return value;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return value;
	const descriptors = Object.getOwnPropertyDescriptors(value);
	if (
		descriptors.kind?.value !== 'param' ||
		descriptors.value?.enumerable !== false ||
		descriptors.value.get === undefined
	)
		return value;
	delete descriptors.value;
	return Object.create(prototype, descriptors);
}

/** The column-array cells of an unnest batch: a `param(v)` contributes `v`. */
function unnestCells(values: readonly unknown[][]): unknown[][] {
	return values.map((row) =>
		row.map((cell) => unwrapIssuedParamIntent(cell) ?? null),
	);
}

/** Whether a declared column type is itself an array (unnest would flatten it). */
function hasArrayTypedColumn(
	columnTypes: Record<string, MutationColumnMetadata> | undefined,
): boolean {
	return Object.values(columnTypes ?? {}).some((metadata) =>
		metadata.databaseType.trim().endsWith('[]'),
	);
}

function identifierText(part: string): string {
	const trimmed = part.trim();
	return trimmed.startsWith('"') && trimmed.endsWith('"')
		? trimmed.slice(1, -1).replace(/""/g, '"')
		: trimmed.toLowerCase();
}

/** The element type of the array a batch column is cast to (`pg_catalog.` dropped). */
function unnestElementType(
	physicalColumn: string,
	columnTypes: Record<string, MutationColumnMetadata> | undefined,
): string {
	const base = inferPgArrayType(physicalColumn, columnTypes)
		.slice(0, -2)
		.trim();
	const qualified = splitQualifiedIdentifier(base);
	return qualified && identifierText(qualified.schema) === 'pg_catalog'
		? identifierText(qualified.name)
		: identifierText(base);
}

/**
 * Whether an `unnest` batch would store other values than VALUES for these
 * columns: a non-comma-delimiter column type, or a binary cell (the value a
 * `param(v)` transports included) in a column whose array element is not
 * `bytea`.
 */
function needsValuesStrategy(
	table: string,
	columns: readonly string[],
	values: readonly (readonly unknown[])[],
	columnTypes: Record<string, MutationColumnMetadata> | undefined,
	deps: AdapterCompilerDeps,
): boolean {
	if (
		Object.values(columnTypes ?? {}).some(
			(metadata) => nonCommaDelimiterType(metadata.databaseType) !== undefined,
		)
	)
		return true;
	return columns.some((column, index) => {
		const binary = values.some((row) =>
			ArrayBuffer.isView(unwrapIssuedParamIntent(row[index])),
		);
		return (
			binary &&
			(columnTypes?.[declaredMutationColumn(deps, table, column)] ===
				undefined ||
				unnestElementType(
					declaredMutationColumn(deps, table, column),
					columnTypes,
				) !== 'bytea')
		);
	});
}

/**
 * The comparable text of a match-key cell, or undefined when JavaScript
 * equality cannot decide it (an object other than a `Date` or binary value).
 */
function matchKeyText(cell: unknown): string | undefined {
	if (cell instanceof Date)
		return Number.isNaN(cell.getTime()) ? undefined : `date:${cell.getTime()}`;
	if (ArrayBuffer.isView(cell))
		return `bytes:${Buffer.from(cell.buffer, cell.byteOffset, cell.byteLength).toString('hex')}`;
	switch (typeof cell) {
		case 'string':
		case 'number':
		case 'bigint':
		case 'boolean':
			return `${typeof cell}:${String(cell)}`;
		default:
			return undefined;
	}
}

/**
 * Refuses a `batchSet` whose rows repeat a match key (#1136): UPDATE … FROM
 * updates the target row once, from one of the matching source rows, in no
 * defined order.
 */
function assertDistinctMatchKeys(
	allColumns: readonly string[],
	matchColumns: readonly string[],
	values: readonly (readonly unknown[])[],
): void {
	const indexes = matchColumns.map((column) => allColumns.indexOf(column));
	const seen = new Map<string, number>();
	values.forEach((row, rowIndex) => {
		const parts = indexes.map((index) => matchKeyText(row[index]));
		if (parts.some((part) => part === undefined)) return;
		const key = parts.join('\u0000');
		const first = seen.get(key);
		if (first !== undefined)
			throw new InvalidOperationError(
				'update',
				`batchSet rows ${first} and ${rowIndex} have the same match key (${matchColumns.join(', ')}); the UPDATE would apply one of them in no defined order: merge them, or split the batch`,
			);
		seen.set(key, rowIndex);
	});
}

/** Leaf kinds an expression resolver would read (ADR 0011); a batch cell is never one. */
const DX_LEAF_KINDS = new Set([
	'an expression',
	'a ColumnRef',
	'a SubqueryExpression',
	'ref()',
	'outerRef()',
	'a query builder',
	'a sql() marker',
	'an unfinished caseWhen()',
]);

/** The word for a cell `carriedByUnnest` refuses. */
function uncarriedKind(cell: unknown): string {
	if (typeof cell !== 'object' || cell === null) return leafKind(cell);
	if (Array.isArray(cell)) return 'an array';
	const prototype = Object.getPrototypeOf(cell);
	if (prototype !== Object.prototype && prototype !== null)
		return 'a class instance';
	const descriptors = Object.getOwnPropertyDescriptors(cell);
	const values = Reflect.ownKeys(descriptors).map(
		(key) => descriptors[key as keyof typeof descriptors] as PropertyDescriptor,
	);
	if (values.some((descriptor) => !('value' in descriptor)))
		return 'an object with an accessor property';
	if (values.some((d) => typeof d.value === 'function'))
		return 'an object with a function property';
	if (isFormerWriteShape(cell)) return 'an object shaped like a param() intent';
	return leafKind(cell);
}

function uncarriedRemedy(kind: string): string {
	if (kind === 'outerRef()')
		return 'outerRef() reads an enclosing query, which a batch row does not have; pass the value, or JSON.stringify(document) for JSON data';
	if (kind === 'an unfinished caseWhen()')
		return 'batch cells are plain values; complete it with .else(value) and use set() per row';
	if (kind === 'an object shaped like a param() intent')
		return 'pass JSON.stringify(document) if it is JSON data for a json column, or use set() per row';
	if (DX_LEAF_KINDS.has(kind))
		return 'batch cells are plain values; use set() per row';
	return 'pass a string';
}

/**
 * Checks one `batchSet` cell, read once by the caller, before it is
 * transposed (#1089): no expression or marker, only what a column array
 * carries as `set()` would store it, binary cells only in `bytea`, and no
 * `NULL` match key.
 */
function assertBatchCell(
	cell: unknown,
	column: string,
	row: number,
	isMatchColumn: boolean,
	elementType: () => string,
): void {
	const refuse = (kind: string, remedy: string): never => {
		throw new InvalidOperationError(
			'update',
			`batchSet row ${row} column '${column}' is ${kind}; ${remedy}`,
		);
	};
	const kind = leafKind(cell);
	assertCompatibleValue(cell, 'batchSet');
	if (DX_LEAF_KINDS.has(kind)) refuse(kind, uncarriedRemedy(kind));
	if (Array.isArray(cell))
		refuse(
			'an array',
			isMatchColumn
				? 'a JavaScript array is not a match key; match on a scalar column'
				: 'pass a value the column type accepts',
		);
	if (!carriedByUnnest(cell, isMatchColumn)) {
		const uncarried = uncarriedKind(cell);
		refuse(uncarried, uncarriedRemedy(uncarried));
	}
	if (ArrayBuffer.isView(cell) && elementType() !== 'bytea')
		refuse(
			'a binary value',
			'a binary cell needs a bytea column; pass a string',
		);
	if (isMatchColumn && (cell === null || cell === undefined))
		refuse(
			kind,
			'a NULL match key matches no row; update that row with where() and set()',
		);
}

// ============================================================================
// compileInsert
// ============================================================================

/**
 * Compile an insert intent to executable SQL.
 *
 * Strategy switch (per CompileOptions):
 * - rows <= batchThreshold (default 50): VALUES ($1,$2),($3,$4),...
 * - rows > batchThreshold, or batchThreshold === 0 for a non-empty batch:
 *   SELECT unnest($1::type[]),... when the rows are homogeneous, no column is
 *   array-typed or of a non-comma-delimiter type (box, geometry, geography),
 *   and every cell travels in a column array as VALUES would store it
 *   (binary cells only in bytea); VALUES otherwise.
 *
 * Extracted body of PgAdapter.compileInsert().
 */
export function compileInsert(
	intent: InsertIntent,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
	rowShape?: ReturnType<typeof inspectMutationRows>,
): CompiledQuery {
	// schemaName precedence (options > adapter ctor) is resolved in PgAdapter.buildCompileDeps; deps.schemaName is authoritative here
	const ctx = mutationContext(deps, intent.table, MAX_DEPTH_LIMIT);
	const state = createCompilerState();

	const rows = intent.values ?? [];
	const { columns, heterogeneous, rowKeys } =
		rowShape ??
		inspectMutationRows(rows, {
			operation: 'insert',
		});
	validateMutationRowCount('insert', rows, options);
	if (intent.matchInput === true)
		return compileMatchInput(intent, columns, heterogeneous, deps);
	if (
		heterogeneous &&
		rows.length > HETEROGENEOUS_INSERT_CELL_LIMIT / columns.length
	)
		throw new InvalidOperationError(
			'insert',
			`insert: heterogeneous batch has ${rows.length} rows and ${columns.length} columns, exceeding cell limit ${HETEROGENEOUS_INSERT_CELL_LIMIT}; split the rows by shape`,
		);
	const prepare = mutationValuePreparer(deps, intent.table, 'insert');
	const values = rows.map((row, index) =>
		columns.map((col) =>
			rowKeys[index]?.has(col)
				? prepare.cell(row, 'VALUES', col)
				: DEFAULT_INSERT_CELL,
		),
	);
	const batchThreshold = options?.batchThreshold ?? 50;
	// unnest only when every cell is carried as is and no column is array-typed;
	// otherwise VALUES stores the same rows (ADR 0011 delivery 4).
	const eligible =
		!heterogeneous &&
		values.length > 0 &&
		(batchThreshold === 0 || values.length > batchThreshold);
	const candidateTypes = eligible
		? getColumnTypes(intent.table, columns, deps)
		: undefined;
	const useUnnest =
		eligible &&
		!hasArrayTypedColumn(candidateTypes) &&
		!prepare.jsonArrayInValues() &&
		values.every((row) => row.every((cell) => carriedByUnnest(cell))) &&
		!needsValuesStrategy(intent.table, columns, values, candidateTypes, deps);
	const columnTypes = getColumnTypes(
		intent.table,
		columns,
		deps,
		useUnnest ? new Set(columns) : undefined,
	);

	const config: InsertConfig = {
		table: declaredMutationTable(deps, intent.table),
		tableMetadata: declaredMutationTableMetadata(deps, intent.table),
		columns: columns.map((column) =>
			declaredMutationColumn(deps, intent.table, column),
		),
		values: useUnnest ? unnestCells(values) : values,
		...(intent.returning && { returning: [...intent.returning] }),
		...(intent.returning && {
			returningSources: mutationReturningSources(
				deps,
				intent.table,
				intent.returning,
				intent.returningItems,
			),
		}),
		...(intent.returningItems && { returningItems: intent.returningItems }),
		...(columnTypes && { columnTypes }),
	};

	// Strategy switch: unnest for large batches, VALUES for small (INV-03)
	const ast = useUnnest
		? compileUnnestInsertMutation(config, ctx, state)
		: compileInsertMutation(config, ctx, state);
	prepare.validateJsonAssignments();
	if (!useUnnest) assertParameterLimit('insert', state.parameters.length);
	return compileMutationQuery(
		ast,
		intent.table,
		state,
		deps,
		intent.returning,
		intent.returningItems,
	);
}

// ============================================================================
// compileInsertFrom
// ============================================================================

type BindingInsertColumn = {
	/** The target column, and the binding column's logical name. */
	readonly name: string;
	/** The binding CTE's output column the value is read from. */
	readonly source: SqlIdentifier;
};

/**
 * The columns an insert-from or upsert-from inserts when its source is a
 * read binding and no column list is given (#1139): the binding CTE's
 * output columns, as its projection records them, each inserted into the
 * target column of the same logical name and read from the label the CTE
 * emits: the source CTE compiled here, or the binding already materialized
 * by an NQL program. A projected column the target table does not have is
 * refused by name. Undefined when the source is a table or a runtime binding,
 * or when the binding's outputs are unknown.
 */
function bindingInsertColumns(
	intent: InsertFromIntent | UpsertFromIntent,
	deps: AdapterCompilerDeps,
	operation: 'insert' | 'upsert',
	sourceCte: SourceCteFragment | undefined,
): BindingInsertColumn[] | undefined {
	if (intent.columns !== undefined) return undefined;
	const sourceShape =
		sourceCte?.projection.kind === 'known' ? sourceCte.projection : undefined;
	const relation =
		sourceCte === undefined
			? resolveRelationTarget(queryLocal(intent.source), deps)
			: undefined;
	const unnamed = sourceShape?.hasUnnamed || relation?.hasUnnamed;
	if (unnamed)
		throw new InvalidOperationError(
			operation,
			`${operation}-from source '${intent.source}' has an unnamed result position; alias every expression before inferring write columns`,
		);
	if (sourceShape?.open || relation?.openOutputs)
		throw new InvalidOperationError(
			operation,
			`${operation}-from source '${intent.source}' has an open star; provide explicit columns before writing`,
		);
	const outputs =
		sourceCte !== undefined
			? [
					...(sourceCte.projection.kind === 'known'
						? sourceCte.projection.outputs.values()
						: []),
				].map((output) => ({
					logicalKey: output.logicalKey,
					outputKey: queryLocal(output.outputKey),
					source: output.source,
				}))
			: [
					...(resolveRelationTarget(
						queryLocal(intent.source),
						deps,
					).outputs?.values() ?? []),
				];
	if (outputs.length === 0) return undefined;
	const columns: BindingInsertColumn[] = [];
	for (const output of outputs) {
		if (output.source.kind === 'ambiguous') return undefined;
		columns.push({ name: output.logicalKey, source: output.outputKey });
	}
	const target = deps.model.getTable(intent.table);
	if (target) {
		const known = new Set(target.columns.map((c) => c.name));
		const missing = columns
			.map((column) => column.name)
			.filter((name) => !known.has(name));
		if (missing.length > 0)
			throw new InvalidOperationError(
				operation,
				`${operation}-from source '${intent.source}' projects ${missing.map((m) => `'${m}'`).join(', ')}, which table '${intent.table}' does not have`,
			);
	}
	return columns;
}

/**
 * Compile an insert-from intent to executable SQL (NQL-ALIGN).
 * INSERT INTO target (cols) SELECT cols FROM source WHERE ... LIMIT ... RETURNING ...
 * Extracted body of PgAdapter.compileInsertFrom().
 */
export function compileInsertFrom(
	intent: InsertFromIntent,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
	inferredColumns?: readonly string[],
	source = resolveWriteFromSource(intent, deps.model),
): CompiledQuery {
	// schemaName precedence (options > adapter ctor) is resolved in PgAdapter.buildCompileDeps; deps.schemaName is authoritative here
	const sourceCte =
		source.kind === 'query'
			? compileSourceQueryCte(
					intent.source,
					source.query,
					options,
					source.readDeps ?? deps,
				)
			: undefined;
	const sourceDeps = withFallbackSource(deps, intent.source, sourceCte);
	const { bindingNames } = sourceDeps;

	const ctx = mutationContext(
		sourceDeps,
		intent.source,
		MAX_DEPTH_LIMIT,
		false,
	);
	const state = createCompilerState();
	const sourceBinding = mutationBinding(sourceDeps, intent.source, source);
	const bindingColumns =
		source.kind === 'declared'
			? undefined
			: bindingInsertColumns(intent, deps, 'insert', sourceCte);
	const bindingSources = new Map(
		bindingColumns?.map((column) => [column.name, column.source]),
	);
	const insertColumns =
		intent.columns ??
		inferredColumns ??
		bindingColumns?.map((column) => column.name);
	const columns = insertColumns?.map((column) => ({
		target: declaredMutationColumn(deps, intent.table, column),
		source:
			bindingSources.get(column) ??
			mutationSourceColumn(deps, sourceBinding, intent.source, column),
		targetAddress: declaredMutationColumnAddress(deps, intent.table, column),
		...(sourceBinding.kind === 'declared-table' && {
			sourceAddress: declaredMutationColumnAddress(deps, intent.source, column),
		}),
	}));
	let sourceAlias: SqlIdentifier | undefined;
	if (inferredColumns !== undefined && columns !== undefined) {
		const names = columns.map(({ source }) =>
			RangeAllocator.generatedAlias(source),
		);
		// A bare identifier matching the range can denote its whole row. A
		// recursive namesake can also receive a private name after assembly.
		if (
			names.includes(RangeAllocator.generatedAlias(sourceBinding.qualifier)) ||
			(deps.schemaName === undefined && names.some(isPrivateWriteSourceName))
		) {
			const allocator = new RangeAllocator([
				...names,
				...(bindingNames ?? []),
				...(deps.scope?.bindings.keys() ?? []),
			]);
			sourceAlias = queryLocal(
				allocator.allocate(intent.source, '__dbsp_copy_source').alias,
			);
		}
	}
	// The source CTE is a local source of the WHERE, as in its compile context.
	const whereCompiler = resolvedWriteSourceWhere(
		intent,
		sourceDeps,
		sourceBinding,
		sourceCte,
		sourceAlias,
		source.kind === 'local' && source.forward !== undefined,
	);
	const config: InsertFromConfig = {
		targetTable: declaredMutationTable(deps, intent.table),
		targetTableMetadata: declaredMutationTableMetadata(deps, intent.table),
		source: sourceBinding,
		...(columns && { columns }),
		...(inferredColumns !== undefined && { unqualifiedSourceColumns: true }),
		...(sourceAlias !== undefined && { sourceAlias }),
		...(whereCompiler && { whereCompiler }),
		...(intent.limit !== undefined && { limit: intent.limit }),
		...(intent.returning && { returning: [...intent.returning] }),
		...(intent.returning && {
			returningSources: mutationReturningSources(
				deps,
				intent.table,
				intent.returning,
				intent.returningItems,
			),
		}),
		...(intent.returningItems && { returningItems: intent.returningItems }),
	};

	const ast = compileInsertFromMutation(config, ctx, state);

	return prependSourceCte(
		compileMutationEnvelope(
			ast,
			intent.table,
			state,
			deps,
			intent.returning,
			intent.returningItems,
		),
		intent.source,
		sourceCte,
		deps,
	);
}

/**
 * Resolve a mutation WHERE through core's root condition resolver, as a SELECT
 * WHERE is, and return a compiler for it. Table reads within the condition
 * follow mutation policy. A builder nested in the WHERE keeps its own policy.
 */
export function resolvedMutationWhere(
	where: WhereIntent | undefined,
	table: string,
	deps: AdapterCompilerDeps,
	sourceProjection?: ProjectionEnvelope,
	sourceAlias?: SqlIdentifier,
	localWriteSource = false,
): ((ctx: CompilerContext, state: CompilerState) => Node) | undefined {
	if (!where) return undefined;
	const classify = sourceClassifier(deps.bindingNames, deps.scope);
	const allocator = new RangeAllocator(
		[],
		deps.mutationCtes ? classify : undefined,
	);
	const root = allocator.bind(
		table,
		table,
		undefined,
		localWriteSource ? 'local' : 'declared',
	);
	if (sourceAlias !== undefined) allocator.reserve(sourceAlias);
	// Generated subquery aliases must not capture a NQL binding in scope.
	for (const name of [
		...(deps.bindingNames ?? []),
		...(deps.scope?.bindings.keys() ?? []),
	]) {
		allocator.reserve(name);
	}
	const resolved = resolveSelectWhere(
		where,
		root,
		[root],
		allocator,
		deps.model,
		0,
		[],
		classify,
		localWriteSource ? root.id : undefined,
	);
	if (!resolved) {
		throw new Error(
			`Internal error: the mutation WHERE on '${table}' resolved to nothing.`,
		);
	}
	deps.validateMutationWhere?.(resolved, root);
	return (ctx, state) => {
		const predicate = compileResolvedCondition(
			resolved,
			sourceProjection === undefined && !deps.deferWriteSourceTypes
				? ctx
				: {
						...ctx,
						writeSourceAnyType: (operand) =>
							operand.range !== root
								? undefined
								: deps.deferWriteSourceTypes
									? 'deferred'
									: writeSourceUuidType(
											sourceProjection,
											operand.column,
											deps.model,
										),
					},
			state,
		);
		return (
			ctx.compilerDialect?.lowerPredicateBody?.(
				root,
				predicate,
				state.parameters,
			) ?? predicate
		);
	};
}

function resolvedWriteSourceWhere(
	intent: InsertFromIntent | UpsertFromIntent,
	deps: AdapterCompilerDeps,
	binding: ReturnType<typeof mutationBinding>,
	sourceCte: SourceCteFragment | undefined,
	sourceAlias?: SqlIdentifier,
	forward = false,
) {
	if (intent.where === undefined) return undefined;
	const local = binding.kind !== 'declared-table';
	const hasSelectedProjection =
		local &&
		(forward ||
			intent.sourceKind !== undefined ||
			intent.sourceQuery !== undefined);
	const projection = !hasSelectedProjection
		? undefined
		: (sourceCte ?? deps.relationTargetProjections?.get(intent.source));
	const provedSourceOutputs =
		projection?.sourceTypeUnresolved !== true &&
		projection?.projection.kind === 'known' &&
		projection.projection.outputs.size > 0 &&
		[...projection.projection.outputs.values()].every(
			(output) =>
				output.producerColumn !== undefined ||
				(output.source.kind === 'expression' &&
					output.source.declaredType !== undefined),
		);
	const qualifier = sourceAlias ?? binding.qualifier;
	const physicalScope = local
		? undefined
		: withRanges(deps.scope, [{ ...binding, qualifier }]);
	const compile = resolvedMutationWhere(
		intent.where,
		intent.source,
		{
			...deps,
			deferWriteSourceTypes:
				hasSelectedProjection &&
				deps.deferWriteSourceTypes === true &&
				!provedSourceOutputs,
		},
		projection,
		sourceAlias,
		local,
	);
	return physicalScope === undefined || compile === undefined
		? compile
		: (ctx: CompilerContext, state: CompilerState) =>
				compile({ ...ctx, scope: physicalScope }, state);
}

/** Compile a scan's policy against the physical source of an NQL write. */
export function compileNqlWriteSourcePolicy(
	table: string,
	deps: AdapterCompilerDeps,
	sourceAlias?: SqlIdentifier,
): { predicate: Node; parameters: readonly unknown[] } | undefined {
	const { defaultFilters } = deps;
	if (!defaultFilters) return undefined;
	const { execution } = resolveReportIncludes(
		{ type: 'select', from: table },
		[],
		deps.model,
		{ defaultFilters },
	);
	const filter = execution.where;
	if (!filter) return undefined;
	const ctx = mutationContext(deps, table, MAX_DEPTH_LIMIT);
	const state = createCompilerState();
	const predicate = compileResolvedCondition(
		filter,
		{ ...ctx, currentAlias: sourceAlias ?? declaredMutationTable(deps, table) },
		state,
	);
	return { predicate, parameters: state.parameters };
}

/**
 * The filter of an update or a delete. An intent without one must say so with
 * `allowAll`. The caller compiles the returned value, the one checked here.
 */
function authorizedWhere(
	intent: UpdateIntent | DeleteIntent,
): UpdateIntent['where'] {
	const where = intent.where;
	if (where || intent.allowAll === true) return where;
	throw Errors.unsafeOperation(
		intent.type,
		'WHERE clause required. Add `where` to the intent, or `allowAll: true` to write every row.',
	);
}

// ============================================================================
// compileUpdate
// ============================================================================

/**
 * Compile an update intent to executable SQL.
 * Extracted body of PgAdapter.compileUpdate().
 */
export function compileUpdate(
	intent: UpdateIntent,
	_options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
	assignments?: UpdateAssignmentCompiler,
): CompiledQuery {
	const where = authorizedWhere(intent);
	// schemaName precedence (options > adapter ctor) is resolved in PgAdapter.buildCompileDeps; deps.schemaName is authoritative here
	const ctx = mutationContext(deps, intent.table, MAX_DEPTH_LIMIT);
	const state = createCompilerState();

	const setColumns = Object.keys(intent.set ?? {});
	const columnTypes = getColumnTypes(
		intent.table,
		setColumns,
		deps,
		undefined,
		'update',
	);
	const whereCompiler = resolvedMutationWhere(where, intent.table, deps);

	const prepare = mutationValuePreparer(
		deps,
		intent.table,
		'update',
		assignments,
	);
	const config: UpdateConfig = {
		table: declaredMutationTable(deps, intent.table),
		tableMetadata: declaredMutationTableMetadata(deps, intent.table),
		set: setColumns.map((column) => ({
			column: declaredMutationColumn(deps, intent.table, column),
			value: prepare.cell(intent.set, 'SET', column),
		})),
		...(whereCompiler && { whereCompiler }),
		...(intent.returning && { returning: [...intent.returning] }),
		...(intent.returning && {
			returningSources: mutationReturningSources(
				deps,
				intent.table,
				intent.returning,
				intent.returningItems,
			),
		}),
		...(intent.returningItems && { returningItems: intent.returningItems }),
		...(columnTypes && { columnTypes }),
	};

	const ast = compileUpdateMutation(config, ctx, state);
	prepare.validateJsonAssignments();
	return compileMutationQuery(
		ast,
		intent.table,
		state,
		deps,
		intent.returning,
		intent.returningItems,
	);
}

// ============================================================================
// compileBatchUpdate
// ============================================================================

/**
 * Compile a batch update intent to executable SQL using unnest FROM strategy (BATCH-001).
 *
 * Generates:
 *   UPDATE "table" SET "update_col" = t."update_col" [, "scalar_col" = $N]
 *   FROM (SELECT pg_catalog.unnest(CAST($1 AS type[])) AS "match_col",
 *                pg_catalog.unnest(CAST($2 AS type[])) AS "update_col") AS t
 *   WHERE "table"."match_col" = t."match_col"
 *   [RETURNING ...]
 *
 * With `duplicateMatchCheck: true` on the intent the statement carries the
 * duplicate match check and the comparison of keys as given is skipped.
 *
 * Extracted body of PgAdapter.compileBatchUpdate().
 */
export function compileBatchUpdate(
	intent: BatchUpdateIntent,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
	compileRange?: (
		columns: readonly string[],
		matches: readonly string[],
		cells: readonly (readonly unknown[])[],
		alias: string,
		parameter: number,
	) => { readonly rangeFunction: Node; readonly params: readonly unknown[] },
): CompiledQuery {
	const ctx = mutationContext(deps, intent.table, MAX_DEPTH_LIMIT);
	const state = createCompilerState();

	validateMutationRowCount('update', intent.updates, options);
	if (intent.matchColumns.length === 0)
		throw new InvalidOperationError(
			'update',
			'batchSet requires at least one match key',
		);

	const matchColumns = [...intent.matchColumns];
	const { columns: allColumns, rowKeys } = inspectMutationRows(intent.updates, {
		operation: 'update',
		homogeneous: true,
		requiredKeys: matchColumns,
	});

	const assignmentColumns = allColumns.filter(
		(column) => !matchColumns.includes(column),
	);
	const scalarColumns = Object.keys(intent.scalarSet ?? {});
	if (assignmentColumns.length === 0 && scalarColumns.length === 0)
		throw new InvalidOperationError(
			'update',
			'batchSet requires at least one assignment',
		);
	for (const column of assignmentColumns) {
		if (scalarColumns.includes(column))
			throw new InvalidOperationError(
				'update',
				`batchSet column '${column}' also appears in scalar set`,
			);
	}

	// Column checks first: the array-typed refusal, then the transposed
	// columns' array delimiter (#1089).
	const columnTypes = getColumnTypes(
		intent.table,
		[...allColumns, ...Object.keys(intent.scalarSet ?? {})],
		deps,
		new Set(allColumns),
		'update',
	);
	for (const column of allColumns) {
		const databaseType =
			columnTypes?.[declaredMutationColumn(deps, intent.table, column)]
				?.databaseType;
		const delimiterType =
			databaseType === undefined
				? undefined
				: nonCommaDelimiterType(databaseType);
		if (delimiterType !== undefined)
			throw new InvalidOperationError(
				'update',
				`batchSet column '${column}' has type ${databaseType}, whose array form an unnest column cannot carry; update those rows with set()`,
			);
	}

	const matchColumnSet = new Set(matchColumns);
	const prepare = mutationValuePreparer(deps, intent.table, 'update');
	const encode = deps.compilerDialect?.encodesAssignment;
	const dialectEncoded =
		compileRange && encode
			? new Set(
					deps.model
						.getTable(intent.table)
						?.columns.filter(
							(column) => allColumns.includes(column.name) && encode(column),
						)
						.map(({ name }) => name),
				)
			: undefined;
	const serializedArrays = new Map<number, Uint8Array>();
	// Build the row-major values matrix: each cell is read once, checked, and
	// that same value is transposed. A bare array in a json assignment column
	// is transposed as its JSON text (#1135, D3).
	const values = intent.updates.map((row, index) =>
		allColumns.map((col, columnIndex) => {
			if (!rowKeys[index]?.has(col)) return null;
			const read = readMutationCell(row, col, 'update', false);
			if (!Array.isArray(read) && !matchColumnSet.has(col))
				prepare.writeJsonAssignment(col, read, true);
			const cell =
				Array.isArray(read) && !matchColumnSet.has(col)
					? (prepare.writeJsonAssignment(col, read) ?? read)
					: !matchColumnSet.has(col) &&
							issuedValueMark(row, FLUENT_BATCH_ROW_IDENTITY) === true
						? fluentBatchAssignment(read)
						: read;
			if (
				!(
					Array.isArray(cell) &&
					!matchColumnSet.has(col) &&
					dialectEncoded?.has(col)
				)
			)
				assertBatchCell(cell, col, index, matchColumnSet.has(col), () =>
					unnestElementType(
						declaredMutationColumn(deps, intent.table, col),
						columnTypes,
					),
				);
			if (
				Array.isArray(read) &&
				typeof cell === 'string' &&
				columnTypes?.[declaredMutationColumn(deps, intent.table, col)]
					?.implicitJson
			) {
				let positions = serializedArrays.get(columnIndex);
				if (positions === undefined) {
					positions = new Uint8Array(Math.ceil(intent.updates.length / 8));
					serializedArrays.set(columnIndex, positions);
				}
				const offset = index >>> 3;
				positions[offset] = positions[offset]! | (0x80 >>> (index & 7));
			}
			return cell ?? null;
		}),
	);
	validateBatchCardinality(allColumns, values);
	// The check PostgreSQL runs replaces the comparison of keys as given.
	if (intent.duplicateMatchCheck !== true)
		assertDistinctMatchKeys(allColumns, matchColumns, values);

	// Transpose to column-major arrays
	const columnArrays = compileRange
		? []
		: transposeToColumnArrays(allColumns, values);

	// Build scalar SET entries from scalarSet
	const scalarSet = intent.scalarSet
		? Object.keys(intent.scalarSet).map((column) => ({
				column,
				value: prepare.cell(intent.scalarSet!, 'SET', column),
			}))
		: undefined;

	// Compile optional WHERE guard (e.g., AND EXISTS(...))
	// The guard uses the shared `state` so $N numbering continues from unnest params.
	let whereGuard: import('@pgsql/types').Node | undefined;
	const guardCompiler = resolvedMutationWhere(intent.where, intent.table, deps);
	// The guard qualifies the updated table by its physical name, as UPDATE's WHERE does.
	if (guardCompiler)
		whereGuard = guardCompiler(
			{
				...ctx,
				currentAlias:
					declaredMutationTableMetadata(deps, intent.table)?.physicalName ??
					declaredMutationTable(deps, intent.table),
			},
			state,
		);

	const config: BatchUpdateConfig = {
		table: declaredMutationTable(deps, intent.table),
		tableMetadata: declaredMutationTableMetadata(deps, intent.table),
		matchColumns: matchColumns.map((column) =>
			declaredMutationColumn(deps, intent.table, column),
		),
		allColumns: allColumns.map((column) =>
			declaredMutationColumn(deps, intent.table, column),
		),
		columnArrays,
		...(compileRange && {
			compileRange: (alias, state) => {
				const { rangeFunction, params } = compileRange(
					allColumns,
					matchColumns,
					values,
					alias,
					state.parameters.length + 1,
				);
				state.parameters.push(...params);
				state.paramIndex = state.parameters.length;
				return rangeFunction;
			},
		}),
		...(serializedArrays.size > 0 && { serializedArrays }),
		...(intent.duplicateMatchCheck === true && { duplicateMatchCheck: true }),
		...(scalarSet && {
			scalarSet: scalarSet.map(({ column, value }) => ({
				column: declaredMutationColumn(deps, intent.table, column),
				value,
			})),
		}),
		...(intent.returning && { returning: [...intent.returning] }),
		...(intent.returning && {
			returningSources: mutationReturningSources(
				deps,
				intent.table,
				intent.returning,
				intent.returningItems,
			),
		}),
		...(intent.returningItems && { returningItems: intent.returningItems }),
		...(columnTypes && { columnTypes }),
		...(whereGuard !== undefined && { whereGuard }),
	};

	const { statement, check } = compileUnnestUpdateMutation(config, ctx, state);
	prepare.validateJsonAssignments();
	if (intent.duplicateMatchCheck !== true)
		return compileMutationQuery(
			statement,
			intent.table,
			state,
			deps,
			intent.returning,
			intent.returningItems,
		);
	// The wrapper changes the result list: its public star contains the target
	// columns and then the explicit batch-source columns.
	const update = compileMutationEnvelope(
		statement,
		intent.table,
		state,
		deps,
		intent.returning,
		intent.returningItems,
	);
	const checked = wrapWithDuplicateMatchCheck(statement, {
		...check,
		logicalTable: intent.table,
	});
	const resultAst = {
		UpdateStmt: {
			...(statement as { UpdateStmt: object }).UpdateStmt,
			returningClause: { exprs: checked.resultTargets },
		},
	} as Node;
	const compiled = finalizeEnvelope(
		preserveOneToOne(update, {
			sql: deparseQuoted(checked.statement),
			parameters: update.parameters,
			ast: checked.statement,
			resultProjection: {
				targets: buildResultTargets(
					resultAst,
					intent.table,
					deps.model,
					deps.declaredNames,
				),
			},
		}),
		'write',
	);
	if (!intent.returning || intent.returning.length === 0)
		checkedBatchUpdatesWithoutReturning.add(compiled);
	return compiled;
}

/**
 * The checked batch updates compiled without a RETURNING: their outer query
 * selects an empty list, one row per updated row.
 */
const checkedBatchUpdatesWithoutReturning = new WeakSet<CompiledQuery>();

/** Whether `query` is a checked batch update whose result rows carry no data. */
export function returnsRowsWithoutData(query: CompiledQuery): boolean {
	return checkedBatchUpdatesWithoutReturning.has(query);
}

// ============================================================================
// compileDelete
// ============================================================================

/**
 * Compile a delete intent to executable SQL.
 * Extracted body of PgAdapter.compileDelete().
 */
export function compileDelete(
	intent: DeleteIntent,
	_options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
): CompiledQuery {
	const where = authorizedWhere(intent);
	// schemaName precedence (options > adapter ctor) is resolved in PgAdapter.buildCompileDeps; deps.schemaName is authoritative here
	const ctx = mutationContext(deps, intent.table, MAX_DEPTH_LIMIT);
	const state = createCompilerState();

	// Core's root condition resolver resolves the WHERE, relations included.
	const whereCompiler = resolvedMutationWhere(where, intent.table, deps);

	const config: DeleteConfig = {
		table: declaredMutationTable(deps, intent.table),
		tableMetadata: declaredMutationTableMetadata(deps, intent.table),
		...(whereCompiler && { whereCompiler }),
		...(intent.returning && { returning: [...intent.returning] }),
		...(intent.returning && {
			returningSources: mutationReturningSources(
				deps,
				intent.table,
				intent.returning,
				intent.returningItems,
			),
		}),
		...(intent.returningItems && { returningItems: intent.returningItems }),
	};

	const ast = compileDeleteMutation(config, ctx, state);
	return compileMutationQuery(
		ast,
		intent.table,
		state,
		deps,
		intent.returning,
		intent.returningItems,
	);
}

// ============================================================================
// compileUpsert
// ============================================================================

/** The conflict SET of an upsert: raw expressions and prepared scalar values. */
type ConflictSet = {
	readonly rawExprs: Record<string, string>;
	readonly scalarSet: Record<string, unknown>;
};

/**
 * Prepare an upsert's explicit conflict SET, shared by `.values()` upserts and
 * batch-sourced upserts (#1189).
 */
function prepareConflictSet(
	action: UpsertConflictAction,
	prepare: ReturnType<typeof mutationValuePreparer>,
): ConflictSet {
	const rawExprs = Object.create(null) as Record<string, string>;
	const scalarSet = Object.create(null) as Record<string, unknown>;
	if (action.type === 'doUpdate' && action.set) {
		for (const key of Object.keys(action.set)) {
			const val = prepare.cell(action.set, 'DO UPDATE SET', key);
			if (isSqlRaw(val)) rawExprs[key] = val.sql;
			else scalarSet[key] = val;
		}
	}
	return { rawExprs, scalarSet };
}

/**
 * The ON CONFLICT part of an upsert's configuration, resolved in the target's
 * scope: the target, the action, the update columns (an explicit SET, or the
 * inserted columns outside a column target), the column types and the action
 * condition in its own parameter space. Shared by `.values()` upserts and
 * batch-sourced upserts (#1189).
 */
function conflictClauseConfig(
	intent: {
		readonly table: string;
		readonly onConflict: UpsertConflictTarget;
		readonly action: UpsertConflictAction;
		readonly returning?: readonly string[];
		readonly returningItems?: readonly MutationReturningItem[];
	},
	columns: readonly string[],
	deps: AdapterCompilerDeps,
	{ rawExprs, scalarSet }: ConflictSet,
	unnestedColumns: ReadonlySet<string> | undefined,
): Omit<UpsertConfig, 'table' | 'tableMetadata' | 'columns' | 'values'> {
	// Build conflict target
	const conflictTarget: {
		columns?: SqlIdentifier[];
		columnAddresses?: MutationColumnAddress[];
		constraint?: SqlIdentifier;
		constraintAddress?: {
			logicalTable: string;
			logicalConstraint: string;
			physicalName: SqlIdentifier;
		};
	} = {};

	if ('columns' in intent.onConflict) {
		conflictTarget.columns = intent.onConflict.columns.map((column) =>
			declaredMutationColumn(deps, intent.table, column),
		);
		conflictTarget.columnAddresses = intent.onConflict.columns.map((column) =>
			declaredMutationColumnAddress(deps, intent.table, column),
		);
	} else if ('constraint' in intent.onConflict) {
		const physicalName = resolveDeclaredIdentifier(
			deps.declaredNames,
			deps.dbCasing ?? 'preserve',
			{
				kind: 'constraint',
				table: intent.table,
				constraint: intent.onConflict.constraint,
			},
		);
		conflictTarget.constraint = physicalName;
		conflictTarget.constraintAddress = {
			logicalTable: intent.table,
			logicalConstraint: intent.onConflict.constraint,
			physicalName,
		};
	}

	// Build conflict action
	const conflictAction: 'nothing' | 'update' =
		intent.action.type === 'doNothing' ? 'nothing' : 'update';

	// Determine update columns.
	// All columns in intent.action.set are update columns (both scalar and raw).
	// Scalars bind independently; raw values use the parsed SQL expression.
	let updateColumns: SqlIdentifier[] | undefined;
	let logicalUpdateColumns: string[] | undefined;
	if (intent.action.type === 'doUpdate') {
		if (intent.action.set) {
			// All keys in set become update columns (raw + scalar combined)
			logicalUpdateColumns = Object.keys(intent.action.set);
			updateColumns = logicalUpdateColumns.map((column) =>
				declaredMutationColumn(deps, intent.table, column),
			);
		} else {
			// Default: update all non-conflict columns
			const conflictCols =
				'columns' in intent.onConflict ? intent.onConflict.columns : [];
			logicalUpdateColumns = columns.filter(
				(col) => !conflictCols.includes(col),
			);
			updateColumns = logicalUpdateColumns.map((column) =>
				declaredMutationColumn(deps, intent.table, column),
			);
		}
	}

	const columnTypes = getColumnTypes(
		intent.table,
		[...new Set([...columns, ...Object.keys(scalarSet)])],
		deps,
		unnestedColumns,
		'upsert',
	);
	const hasRawExprs = Object.keys(rawExprs).length > 0;
	const actionWhere =
		intent.action.type === 'doUpdate' && intent.action.where
			? intent.action.where
			: undefined;
	const actionWhereCompiler = resolvedMutationWhere(
		actionWhere,
		intent.table,
		deps,
	);

	return {
		...(intent.action.type === 'doUpdate' &&
			intent.action.set && {
				updateValues: new Map(
					Object.entries(scalarSet).map(([column, value]) => [
						declaredMutationColumn(deps, intent.table, column),
						value,
					]),
				),
			}),
		conflictTarget,
		conflictAction,
		...(updateColumns && { updateColumns }),
		...(logicalUpdateColumns && {
			updateColumnAddresses: logicalUpdateColumns.map((column) =>
				declaredMutationColumnAddress(deps, intent.table, column),
			),
		}),
		...(intent.returning && { returning: [...intent.returning] }),
		...(intent.returning && {
			returningSources: mutationReturningSources(
				deps,
				intent.table,
				intent.returning,
				intent.returningItems,
			),
		}),
		...(intent.returningItems && { returningItems: intent.returningItems }),
		...(columnTypes && { columnTypes }),
		...(hasRawExprs && {
			updateExpressions: new Map(
				Object.entries(rawExprs).map(([column, sql]) => [
					declaredMutationColumn(deps, intent.table, column),
					sql,
				]),
			),
		}),
		...(actionWhere &&
			actionWhereCompiler && {
				actionWhereIntent: actionWhere,
				compileActionWhere: (_where, paramState) => {
					// Lower the action in its own parameter namespace, then append it. The
					// complete upsert statement is checked once after all parameters exist.
					const actionState = createCompilerState();
					const actionNode = actionWhereCompiler(
						{
							...mutationContext(deps, intent.table, MAX_DEPTH_LIMIT),
							currentAlias: declaredMutationTable(deps, intent.table),
						},
						actionState,
					);
					const shifted = renumberParamRefsInAst(
						actionNode,
						paramState.paramIndex,
					);
					paramState.parameters.push(...actionState.parameters);
					paramState.paramIndex += actionState.paramIndex;
					return shifted;
				},
			}),
	};
}

/**
 * Compile an upsert intent to executable SQL (DX-026).
 * Extracted body of PgAdapter.compileUpsert().
 */
export function compileUpsert(
	intent: UpsertIntent,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
	rowShape?: ReturnType<typeof inspectMutationRows>,
): CompiledQuery {
	const ctx = mutationContext(deps, intent.table, MAX_DEPTH_LIMIT);
	const state = createCompilerState();

	const rows = intent.values ?? [];
	const { columns: inspectedColumns, rowKeys } =
		rowShape ??
		inspectMutationRows(rows, {
			operation: 'upsert',
			homogeneous: true,
		});

	validateMutationRowCount('upsert', rows, options);
	const columns = [...inspectedColumns];
	if (intent.matchInput === true)
		return compileMatchInput(intent, columns, false, deps);

	// Explicit SET values apply only on conflict; INSERT rows retain their values().
	const prepare = mutationValuePreparer(deps, intent.table, 'upsert');
	const values = rows.map((row, index) =>
		columns.map((col) =>
			rowKeys[index]?.has(col) ? prepare.cell(row, 'VALUES', col) : null,
		),
	);
	const { rawExprs, scalarSet } = prepareConflictSet(intent.action, prepare);
	const batchThreshold = options?.batchThreshold ?? 50;
	// unnest only when every cell is carried as is and no column is array-typed;
	// otherwise VALUES stores the same rows (ADR 0011 delivery 4).
	const eligible =
		values.length > 0 &&
		(batchThreshold === 0 || values.length > batchThreshold);
	const candidateTypes = eligible
		? getColumnTypes(intent.table, columns, deps, undefined, 'upsert')
		: undefined;
	const useUnnest =
		eligible &&
		!hasArrayTypedColumn(candidateTypes) &&
		!prepare.jsonArrayInValues() &&
		values.every((row) => row.every((cell) => carriedByUnnest(cell))) &&
		!needsValuesStrategy(intent.table, columns, values, candidateTypes, deps);

	const config: UpsertConfig = {
		table: declaredMutationTable(deps, intent.table),
		tableMetadata: declaredMutationTableMetadata(deps, intent.table),
		columns: columns.map((column) =>
			declaredMutationColumn(deps, intent.table, column),
		),
		values: useUnnest ? unnestCells(values) : values,
		...conflictClauseConfig(
			intent,
			columns,
			deps,
			{ rawExprs, scalarSet },
			useUnnest ? new Set(columns) : undefined,
		),
	};

	// Strategy switch: unnest for large batches, VALUES for small (INV-03)
	const ast = useUnnest
		? compileUnnestUpsertMutation(config, ctx, state)
		: compileUpsertMutation(config, ctx, state);
	prepare.validateJsonAssignments();
	assertParameterLimit('upsert', state.parameters.length);
	return compileMutationQuery(
		ast,
		intent.table,
		state,
		deps,
		intent.returning,
		intent.returningItems,
	);
}

// ============================================================================
// compileUpsertFrom
// ============================================================================

/**
 * Compile an upsert-from intent to executable SQL (NQL-BIND).
 * INSERT INTO target SELECT ... FROM source ON CONFLICT (cols) DO UPDATE SET ...
 * Extracted body of PgAdapter.compileUpsertFrom().
 */
export function compileUpsertFrom(
	intent: UpsertFromIntent,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
	source = resolveWriteFromSource(intent, deps.model),
): CompiledQuery {
	// schemaName precedence (options > adapter ctor) is resolved in PgAdapter.buildCompileDeps; deps.schemaName is authoritative here
	const sourceCte =
		source.kind === 'query'
			? compileSourceQueryCte(
					intent.source,
					source.query,
					options,
					source.readDeps ?? deps,
				)
			: undefined;
	const sourceDeps = withFallbackSource(deps, intent.source, sourceCte);

	const ctx = mutationContext(
		sourceDeps,
		intent.source,
		MAX_DEPTH_LIMIT,
		false,
	);
	const state = createCompilerState();
	const sourceBinding = mutationBinding(sourceDeps, intent.source, source);
	// The source CTE is a local source of the WHERE, as in its compile context.
	const whereCompiler = resolvedWriteSourceWhere(
		intent,
		sourceDeps,
		sourceBinding,
		sourceCte,
		undefined,
		source.kind === 'local' && source.forward !== undefined,
	);

	if (intent.columns !== undefined && intent.columns.length === 0)
		throw new InvalidOperationError(
			'upsert',
			'upsert-from columns must name at least one column; omit columns to insert every column of the target',
		);
	// Derive columns from model if not explicitly specified (needed for ON CONFLICT SET)
	const bindingColumns =
		source.kind === 'declared' ||
		(source.kind === 'local' && source.forward === 'pending')
			? undefined
			: bindingInsertColumns(intent, deps, 'upsert', sourceCte);
	const bindingSources = new Map(
		bindingColumns?.map((column) => [column.name, column.source]),
	);
	let columns: string[] | undefined = bindingColumns?.map(
		(column) => column.name,
	);
	if (intent.columns) {
		columns = [...intent.columns];
	} else if (columns === undefined) {
		const targetTable = deps.model.getTable(intent.table);
		if (targetTable) {
			columns = targetTable.columns.map((c) => c.name);
		}
	}

	const config: UpsertFromConfig = {
		targetTable: declaredMutationTable(deps, intent.table),
		targetTableMetadata: declaredMutationTableMetadata(deps, intent.table),
		source: sourceBinding,
		conflictColumns: intent.conflictColumns.map((column) =>
			declaredMutationColumn(deps, intent.table, column),
		),
		conflictColumnAddresses: intent.conflictColumns.map((column) =>
			declaredMutationColumnAddress(deps, intent.table, column),
		),
		...(columns && {
			columns: columns.map((column) => ({
				target: declaredMutationColumn(deps, intent.table, column),
				source:
					bindingSources.get(column) ??
					mutationSourceColumn(deps, sourceBinding, intent.source, column),
				targetAddress: declaredMutationColumnAddress(
					deps,
					intent.table,
					column,
				),
				...(sourceBinding.kind === 'declared-table' && {
					sourceAddress: declaredMutationColumnAddress(
						deps,
						intent.source,
						column,
					),
				}),
			})),
		}),
		...(whereCompiler && { whereCompiler }),
		...(intent.limit !== undefined && { limit: intent.limit }),
		...(intent.returning && { returning: [...intent.returning] }),
		...(intent.returning && {
			returningSources: mutationReturningSources(
				deps,
				intent.table,
				intent.returning,
				intent.returningItems,
			),
		}),
		...(intent.returningItems && { returningItems: intent.returningItems }),
	};

	const ast = compileUpsertFromMutation(config, ctx, state);

	return prependSourceCte(
		compileMutationEnvelope(
			ast,
			intent.table,
			state,
			deps,
			intent.returning,
			intent.returningItems,
		),
		intent.source,
		sourceCte,
		deps,
	);
}

// ============================================================================
// compileInsertSelect / compileUpsertSelect (#1189)
// ============================================================================

type SelectMutationIntent = InsertSelectIntent | UpsertSelectIntent;

/** The checked batch read of a select-form insert or upsert. */
export type PreparedBatchSelect = {
	/** The plan that is compiled as the statement's body (a batch source). */
	readonly report: PlanReport | undefined;
	/** The batch rows (the arrays' common length); 0 for a CTE source. */
	readonly rows: number;
	/** The inserted columns, in the order the body's SELECT lists them. */
	readonly columns: readonly string[];
	readonly assignments?: AssignmentInputs;
	/** The compiled `WITH … SELECT` of a CTE source and its parameters (#1212). */
	readonly cteSource?: {
		readonly ast: Node;
		readonly parameters: readonly unknown[];
	};
};

function transposedJsonAssignments(
	deps: AdapterCompilerDeps,
	table: string,
	columns: readonly string[],
	operation: 'insert' | 'upsert',
): AssignmentInputs | undefined {
	let assignments: Map<string, AssignmentInput> | undefined;
	for (const column of deps.model.getTable(table)?.columns ?? []) {
		if (
			columns.includes(column.name) &&
			(column.type === 'json' || column.type === 'jsonb') &&
			!deps.compilerDialect?.encodesAssignment?.(column) &&
			jsonArrayDisposition(column) === 'describe'
		) {
			assignments ??= new Map();
			assignments.set(column.name, {
				column: column.name,
				operation,
				json: true,
				transposed: true,
			});
		}
	}
	return assignments;
}

/** Read properties a batch read may carry besides its root and projection. */
const BATCH_SELECT_PROPERTIES = new Set([
	'type',
	'from',
	'select',
	'where',
	'batchValuesSource',
]);

function presentProperty(value: unknown): boolean {
	return !(
		value === undefined ||
		value === false ||
		(Array.isArray(value) && value.length === 0)
	);
}

/** The leaf kinds a batch cell may be; any other kind is an expression. */
const DATA_LEAF_KINDS = new Set(['an array', 'a Date', 'a plain object']);

/**
 * Reject expression leaves and the two reserved document shapes as
 * `batchValues()` write-source cells.
 */
function isExpressionLeaf(cell: unknown): boolean {
	return (
		isFormerWriteShape(cell) ||
		isCompiledMutationValue(cell) ||
		(typeof cell === 'object' &&
			cell !== null &&
			!DATA_LEAF_KINDS.has(leafKind(cell)))
	);
}

/** Payload shape alone never identifies an expression in a matching write. */
function isMatchInputExpression(cell: object, allowOwnBrand = false): boolean {
	const compiled = findValueDescriptor(cell, COMPILED_MUTATION_VALUE);
	const carrier = allowOwnBrand
		? 'parameter-wrapper'
		: ArrayBuffer.isView(cell) || isDate(cell)
			? 'native-scalar'
			: 'value';
	return (
		isAccessor(compiled) ||
		compiled?.value === true ||
		hasReservedValueMark(cell, carrier) ||
		isValueExpression(
			cell,
			allowOwnBrand ? 'explicit-except-own-brand' : 'explicit',
		)
	);
}

/**
 * Whether a value serialises as written: primitives, and arrays and plain
 * objects whose own properties are data properties, all the way down.
 */
function isPlainJsonValue(value: unknown): boolean {
	if (value === null) return true;
	if (typeof value !== 'object')
		return (
			typeof value === 'string' ||
			typeof value === 'number' ||
			typeof value === 'boolean'
		);
	const array = Array.isArray(value);
	const prototype = Object.getPrototypeOf(value);
	if (
		array
			? prototype !== Array.prototype
			: prototype !== Object.prototype && prototype !== null
	)
		return false;
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key === 'symbol') continue;
		if (key === 'toJSON') return false;
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor === undefined) continue;
		if (descriptor.get !== undefined || descriptor.set !== undefined)
			return false;
		if (array && key === 'length') continue;
		if (!isPlainJsonValue(descriptor.value)) return false;
	}
	return true;
}

type JsonData = null | string | number | boolean | object;

type JsonCaptureFrame = {
	readonly source: object;
	readonly target: object;
	readonly keys: readonly (string | symbol)[];
	cursor: number;
};

function hasPlainJsonPrototype(value: object, array: boolean): boolean {
	const prototype = Object.getPrototypeOf(value);
	const builtin = array ? Array : Object;
	if (prototype === builtin.prototype || (!array && prototype === null))
		return true;
	if (prototype === null || isProxy(prototype)) return false;
	// An intrinsic from another context has its own native constructor and
	// prototype. Check the descriptor so a custom constructor getter stays inert.
	const owner = Object.getOwnPropertyDescriptor(
		prototype,
		'constructor',
	)?.value;
	return (
		typeof owner === 'function' &&
		!isProxy(owner) &&
		Object.getOwnPropertyDescriptor(owner, 'prototype')?.value === prototype &&
		Function.prototype.toString.call(owner) ===
			Function.prototype.toString.call(builtin)
	);
}

function isOrdinaryMatchObject(
	value: object,
	checkSymbolAccessors = true,
): boolean {
	for (
		let source: object | null = value;
		source !== null;
		source = Object.getPrototypeOf(source)
	) {
		if (isProxy(source)) return false;
		if (!checkSymbolAccessors) continue;
		for (const key of Object.getOwnPropertySymbols(source)) {
			const descriptor = Object.getOwnPropertyDescriptor(source, key);
			if (descriptor !== undefined && !Object.hasOwn(descriptor, 'value'))
				return false;
		}
	}
	return true;
}

function findValueDescriptor(
	value: object,
	key: PropertyKey,
): PropertyDescriptor | undefined {
	for (
		let source: object | null = value;
		source !== null;
		source = Object.getPrototypeOf(source)
	) {
		const descriptor = Object.getOwnPropertyDescriptor(source, key);
		if (descriptor !== undefined) return descriptor;
	}
	return undefined;
}

function isAccessor(descriptor: PropertyDescriptor | undefined): boolean {
	return descriptor !== undefined && !Object.hasOwn(descriptor, 'value');
}

function hasJsonDiscriminatorAccessor(value: object): boolean {
	const kind = findValueDescriptor(value, 'kind');
	return (
		isAccessor(kind) ||
		isAccessor(findValueDescriptor(value, 'buildIntent')) ||
		isAccessor(findValueDescriptor(value, 'buildSubqueryIntent')) ||
		(kind?.value === 'ref' && isAccessor(findValueDescriptor(value, 'outer')))
	);
}

function hasScalarSerializer(value: object): boolean {
	return ['toJSON', 'toPostgres'].some((key) => {
		const descriptor = findValueDescriptor(value, key);
		return isAccessor(descriptor) || typeof descriptor?.value === 'function';
	});
}

// The browser playground provides a subset of the Node predicates.
const nonRecordBrands = [
	nodeTypes.isAnyArrayBuffer,
	nodeTypes.isArgumentsObject,
	nodeTypes.isBoxedPrimitive,
	nodeTypes.isCryptoKey,
	nodeTypes.isExternal,
	nodeTypes.isGeneratorObject,
	nodeTypes.isKeyObject,
	nodeTypes.isMap,
	nodeTypes.isMapIterator,
	nodeTypes.isModuleNamespaceObject,
	nodeTypes.isNativeError,
	nodeTypes.isPromise,
	nodeTypes.isRegExp,
	nodeTypes.isSet,
	nodeTypes.isSetIterator,
	nodeTypes.isWeakMap,
	nodeTypes.isWeakSet,
].filter((hasBrand) => typeof hasBrand === 'function');

function jsonCaptureFrame(
	source: object,
	nativeJson: boolean,
	nested = false,
): JsonCaptureFrame | undefined {
	if (
		ArrayBuffer.isView(source) ||
		isDate(source) ||
		!isOrdinaryMatchObject(source)
	)
		return undefined;
	const array = Array.isArray(source);
	const prototype = Object.getPrototypeOf(source);
	const plain =
		nativeJson || nested
			? hasPlainJsonPrototype(source, array)
			: array
				? prototype === Array.prototype
				: prototype === Object.prototype || prototype === null;
	if (
		!plain ||
		(!array && nonRecordBrands.some((hasBrand) => hasBrand(source))) ||
		isMatchInputExpression(source) ||
		(nativeJson
			? 'toJSON' in source ||
				'toPostgres' in source ||
				hasJsonDiscriminatorAccessor(source)
			: hasScalarSerializer(source))
	)
		return undefined;
	if (array) {
		for (let index = 0; index < source.length; index++) {
			if (!Object.hasOwn(source, index)) return undefined;
		}
	}
	return {
		source,
		target: Object.setPrototypeOf(array ? [] : {}, null) as object,
		keys: Reflect.ownKeys(source),
		cursor: 0,
	};
}

function jsonPrimitive(
	value: unknown,
	nativeJson: boolean,
): value is Exclude<JsonData, object> {
	return (
		value === null ||
		typeof value === 'string' ||
		typeof value === 'boolean' ||
		(typeof value === 'number' && (!nativeJson || Number.isFinite(value)))
	);
}

const NativeDate = Date;
const nativeDatePrototype = NativeDate.prototype;
const nativeDateGetTime = nativeDatePrototype.getTime;
const nativeDateToISOString = nativeDatePrototype.toISOString;
const nativeDateSerializers = [
	['toPostgres', undefined],
	['toJSON', nativeDatePrototype.toJSON],
	['toISOString', nativeDateToISOString],
	['valueOf', nativeDatePrototype.valueOf],
	[Symbol.toPrimitive, nativeDatePrototype[Symbol.toPrimitive]],
] as const;

/** Observe Date serialization only through descriptors and the native value. */
function nativeDateTime(value: Date): number | undefined {
	for (const [key, intrinsic] of nativeDateSerializers) {
		const descriptor = findValueDescriptor(value, key);
		if (isAccessor(descriptor) || descriptor?.value !== intrinsic)
			return undefined;
	}
	return nativeDateGetTime.call(value);
}

/** Capture values from descriptors. Serialization uses only the captured data. */
function captureMatchJson(
	value: unknown,
	nativeJson: boolean,
): JsonData | undefined {
	if (jsonPrimitive(value, nativeJson)) return value;
	if (typeof value !== 'object' || value === null) return undefined;
	const root = jsonCaptureFrame(value, nativeJson);
	if (root === undefined) return undefined;
	const stack = [root];
	const ancestors = new Set([value]);
	const copies = new WeakMap([[value, root.target]]);
	let frame = root;
	while (true) {
		const key = frame.keys[frame.cursor++];
		if (key === undefined) {
			ancestors.delete(frame.source);
			stack.pop();
			const parent = stack.at(-1);
			if (parent === undefined) return root.target;
			frame = parent;
			continue;
		}
		if (
			typeof key === 'symbol' ||
			(Array.isArray(frame.source) && key === 'length')
		)
			continue;
		const descriptor = Object.getOwnPropertyDescriptor(frame.source, key);
		if (descriptor === undefined || !Object.hasOwn(descriptor, 'value'))
			return undefined;
		const child: unknown = descriptor.value;
		if (child === undefined && !Array.isArray(frame.source)) continue;
		let captured: JsonData;
		let next: JsonCaptureFrame | undefined;
		if (jsonPrimitive(child, nativeJson)) {
			captured = child;
		} else if (!nativeJson && child === undefined) {
			captured = null;
		} else {
			if (typeof child !== 'object' || child === null || ancestors.has(child))
				return undefined;
			const prior = copies.get(child);
			if (prior !== undefined) {
				captured = prior;
			} else if (!nativeJson && isDate(child)) {
				if (
					!isOrdinaryMatchObject(child, false) ||
					!(child instanceof NativeDate) ||
					isMatchInputExpression(child)
				)
					return undefined;
				const time = nativeDateTime(child);
				if (time === undefined) return undefined;
				captured = Number.isFinite(time)
					? nativeDateToISOString.call(child)
					: null;
			} else {
				next = jsonCaptureFrame(child, nativeJson, true);
				if (next === undefined) return undefined;
				captured = next.target;
				copies.set(child, captured);
				ancestors.add(child);
			}
		}
		Object.defineProperty(frame.target, key, {
			value: captured,
			enumerable: descriptor.enumerable === true,
		});
		if (next !== undefined) {
			stack.push(next);
			frame = next;
		}
	}
}

function unwrapMatchInputParam(cell: unknown): unknown {
	if (typeof cell !== 'object' || cell === null || isProxy(cell)) return cell;
	if (!isOrdinaryMatchObject(cell, false) || isMatchInputExpression(cell, true))
		return cell;
	if (issuedValueMark(cell, PARAM_INTENT_IDENTITY) === true) {
		const bound = Object.getOwnPropertyDescriptor(cell, 'value');
		return bound && 'value' in bound ? bound.value : cell;
	}
	if (issuedValueMark(cell, EXPRESSION_BRAND) !== true) return cell;
	const intent = Object.getOwnPropertyDescriptor(cell, 'intent')?.value;
	if (
		!intent ||
		typeof intent !== 'object' ||
		!isOrdinaryMatchObject(intent, false)
	)
		return cell;
	if (Object.getOwnPropertyDescriptor(intent, 'kind')?.value !== 'param')
		return cell;
	const bound = Object.getOwnPropertyDescriptor(intent, 'value');
	return bound && 'value' in bound ? bound.value : cell;
}

function matchInputCell(
	cell: unknown,
	transport: 'json' | 'bytea' | 'scalar',
	refuse: (reason: string) => never,
): unknown {
	const value = unwrapMatchInputParam(cell);
	if (value === null || value === undefined) return null;
	const nativeJson = transport === 'json';
	const notCarried = nativeJson
		? 'a non-plain JSON cell'
		: 'a cell an array cannot carry';
	const binary = ArrayBuffer.isView(value);
	if (typeof value === 'object') {
		const date = isDate(value);
		// Check prototypes before inspecting markers or a native representation.
		if (!isOrdinaryMatchObject(value, !binary && !date))
			return refuse(notCarried);
		if (isMatchInputExpression(value))
			return refuse(
				!binary && !date && !isIssuedValue(value) && hasReservedValueMark(value)
					? 'a value issued without a compatible DBSP brand'
					: 'an expression cell',
			);
		if (date) {
			if (nativeJson || !(value instanceof NativeDate))
				return refuse(notCarried);
			const time = nativeDateTime(value);
			return time === undefined ? refuse(notCarried) : new NativeDate(time);
		}
	}
	if (typeof value === 'string') return value;
	if (!nativeJson) {
		if (Array.isArray(value))
			return refuse('an array cell outside a JSON column');
		if (binary) {
			if (transport !== 'bytea')
				return refuse('a binary cell outside a bytea column');
			return matchInputBinary(value) ?? refuse(notCarried);
		}
		if (
			typeof value === 'number' ||
			typeof value === 'boolean' ||
			typeof value === 'bigint'
		)
			return value;
	}
	const captured = captureMatchJson(value, nativeJson);
	if (captured === undefined) return refuse(notCarried);
	try {
		return JSON.stringify(captured);
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
		return refuse(
			nativeJson
				? 'a JSON cell exceeding the runtime serialization limit'
				: notCarried,
		);
	}
}

/** Array type syntax and the known catalog array spellings. */
export function declaresPostgresArray(declared: string): boolean {
	const { base, isArray } = splitDbType(declared);
	if (isArray) return true;
	const qualified = splitQualifiedIdentifier(base);
	if (qualified && identifierText(qualified.schema) !== 'pg_catalog')
		return false;
	return hasCatalogArrayTypeName(identifierText(qualified?.name ?? base));
}

function compileMatchInput(
	intent: InsertIntent | UpsertIntent,
	columns: readonly string[],
	heterogeneous: boolean,
	deps: AdapterCompilerDeps,
): CompiledQuery {
	const { type, table, returning } = intent;
	const refuse = (message: string): never => {
		throw new InvalidOperationError(
			type,
			`returning({ matchInput }) ${message}`,
		);
	};
	if (!returning?.length || returning.includes('*'))
		return refuse(
			'needs explicit returning columns; name the columns to return',
		);
	const modelTable = deps.model.getTable(table);
	const primaryKey = modelTable?.primaryKey;
	const keyName = Array.isArray(primaryKey) ? primaryKey[0] : primaryKey;
	const key = modelTable?.columns.find((column) => column.name === keyName);
	if (
		!modelTable ||
		!key ||
		(Array.isArray(primaryKey) && primaryKey.length !== 1) ||
		(key.autoIncrement !== true && key.identity === undefined)
	)
		return refuse(
			`needs a single-column key generated by a sequence (serial or identity); ${table}'s key is not`,
		);
	if (columns.includes(key.name))
		return refuse(
			`cannot be used when the rows set the key column '${key.name}'; leave it to the sequence`,
		);
	if (heterogeneous)
		return refuse(
			'needs uniform rows: every row must name the same columns; pass null for a column a row leaves empty',
		);

	const state = createCompilerState();
	const tableName = declaredMutationTable(deps, table);
	const columnName = (column: string) =>
		declaredMutationColumn(deps, table, column);
	let conflict: OnConflictClause | undefined;
	if (intent.type === 'upsert') {
		if (intent.action.type !== 'doNothing')
			return refuse(
				'needs doNothing(): an update on conflict does not return the key reserved for that input row',
			);
		const target = intent.onConflict;
		const keyArbiter = () =>
			refuse(
				`needs a different arbiter: the conflict target must name columns other than the key '${key.name}', which the statement reserves`,
			);
		// A declared constraint can have the name that dbsp computes for the key.
		const declared =
			!('columns' in target) &&
			modelTable.uniqueConstraints?.some(
				({ name }) => name === target.constraint,
			) === true;
		if (
			'columns' in target
				? target.columns.length === 0 || target.columns.includes(key.name)
				: !declared &&
					(target.constraint === modelTable.primaryKeyName ||
						target.constraint === key.uniqueConstraintName)
		)
			return keyArbiter();
		const config = conflictClauseConfig(
			intent,
			[],
			deps,
			{ rawExprs: {}, scalarSet: {} },
			undefined,
		);
		const constraint = config.conflictTarget.constraint;
		if (constraint !== undefined && !declared) {
			const physicalTable =
				deps.declaredNames?.physicalModel?.model.getTable(tableName);
			if (
				('constraint' in target &&
					deps.declaredNames?.isPrimaryKey(table, target.constraint)) ||
				constraint ===
					physicalTable?.columns.find(
						(column) => column.name === columnName(key.name),
					)?.uniqueConstraintName
			)
				return keyArbiter();
		}
		conflict = buildOnConflictClause(
			{
				...config,
				table: declaredMutationTable(deps, table),
				columns: [],
				values: [],
			},
			state,
		);
	}

	const overrides = key.identity === 'always';
	const sourceColumns = columns.map((column) => {
		const modelColumn = modelTable.columns.find(
			(entry) => entry.name === column,
		);
		if (modelColumn === undefined)
			throw new Error(`Column '${column}' is absent from '${table}'`);
		if (overrides && modelColumn.identity === 'always')
			return refuse(
				`cannot be used when a row sets the generated column '${column}', which OVERRIDING SYSTEM VALUE would let through`,
			);
		const rendered = renderColumnDbType(modelColumn, deps.schemaName);
		const catalogType = modelColumn.originalPgCatalogTypeName;
		const hasDeclaredType = !!modelColumn.originalDbType?.trim();
		let declared = rendered;
		if (catalogType !== undefined && !splitDbType(rendered).isArray) {
			// Use the catalog name, not a formatted alias such as "timestamp
			// with time zone". The destination applies its own type modifiers.
			declared = `pg_catalog.${quoteTypeIdentifier(catalogType)}`;
		} else if (!hasDeclaredType && modelColumn.type === 'json') {
			declared = 'pg_catalog.json';
		}
		declared = validateDbType(declared);
		const rejectColumn = (reason: string): never =>
			refuse(
				`cannot carry column '${column}': ${reason}; remove matchInput to keep it`,
			);
		if (declaresPostgresArray(declared))
			return rejectColumn('it is array-typed');
		const delimiter = nonCommaDelimiterType(declared);
		if (delimiter !== undefined)
			return rejectColumn(`type ${delimiter} uses a non-comma array delimiter`);
		const qualified = splitQualifiedIdentifier(splitDbType(declared).base);
		const transport = isCatalogJsonTypeName(declared)
			? 'json'
			: qualified !== null &&
					identifierText(qualified.schema) === 'pg_catalog' &&
					identifierText(qualified.name) === 'bytea'
				? 'bytea'
				: 'scalar';
		const values = intent.values.map((row, i) =>
			matchInputCell(
				readMutationCell(row, column, type, false),
				transport,
				(kind) => rejectColumn(`row ${i + 1} has ${kind}`),
			),
		);
		const transportType =
			serialTransportType(declared) ?? batchTransportType(declared);
		// Types inferred from the model denote the built-ins. An authored type
		// spelling keeps its declared address and length-safe transport cast.
		const elementType =
			!hasDeclaredType &&
			transportType === declared &&
			!splitDbType(declared).schemaQualified
				? `pg_catalog.${catalogTypeFromDeclaration(declared)}`
				: transportType;
		return {
			column: columnName(column),
			values,
			elementType,
		};
	});

	const returningExprs = buildReturningExprs(
		returning,
		tableName,
		mutationReturningSources(deps, table, returning, intent.returningItems),
		intent.returningItems,
	);
	const { ast, ordinal, presence } = buildMatchInputStatement(
		{
			table: tableName,
			logicalTable: table,
			...(deps.schemaName !== undefined && {
				schema: queryLocal(deps.schemaName),
			}),
			key: columnName(key.name),
			override: overrides,
			columns: sourceColumns,
			length: intent.values.length,
			returning: (returningExprs ?? []).map((node) => {
				const { name, val } = (
					node as { ResTarget: { name: string; val: Node } }
				).ResTarget;
				return { label: name, value: val };
			}),
			physicalColumns: modelTable.columns.map((column) =>
				columnName(column.name),
			),
			...(conflict !== undefined && { conflict }),
		},
		state,
	);
	const projection = compileMutationEnvelope(
		{
			InsertStmt: {
				relation: { relname: tableName, inh: true, relpersistence: 'p' },
				...(returningExprs !== undefined && {
					returningClause: { exprs: returningExprs },
				}),
			},
		},
		table,
		state,
		deps,
		returning,
		intent.returningItems,
	);
	const compiled = finalizeEnvelope(
		preserveOneToOne(projection, {
			sql: deparseQuoted(ast),
			parameters: state.parameters,
			ast,
		}),
		'write',
	);
	recordMatchInputResult(compiled, {
		ordinal,
		presence,
		length: intent.values.length,
		allowSkipped: intent.type === 'upsert',
	});
	return compiled;
}

const BINARY_PROTOTYPES: readonly object[] = [
	...(typeof Buffer === 'undefined' ? [] : [Buffer.prototype]),
	Uint8Array.prototype,
	Int8Array.prototype,
	Uint8ClampedArray.prototype,
];

/** Whether a binary cell is a standard byte view with no own overrides. */
function isPlainBinary(cell: ArrayBufferView): boolean {
	return (
		BINARY_PROTOTYPES.includes(Object.getPrototypeOf(cell)) &&
		Reflect.ownKeys(cell).every(
			(key) => typeof key === 'string' && /^\d+$/.test(key),
		)
	);
}

function nativeViewReader<T>(
	prototype: object,
	key: PropertyKey,
): (view: ArrayBufferView) => T {
	const get = Object.getOwnPropertyDescriptor(prototype, key)?.get;
	if (get === undefined)
		throw new Error(`Missing native view accessor '${String(key)}'`);
	return (view) => Reflect.apply(get, view, []) as T;
}

function viewReaders(prototype: object) {
	return {
		buffer: nativeViewReader<ArrayBufferLike>(prototype, 'buffer'),
		byteOffset: nativeViewReader<number>(prototype, 'byteOffset'),
		byteLength: nativeViewReader<number>(prototype, 'byteLength'),
	};
}

const typedArrayPrototype = Object.getPrototypeOf(
	Uint8Array.prototype,
) as object;
const typedArrayReaders = viewReaders(typedArrayPrototype);
const typedArrayName = nativeViewReader<string | undefined>(
	typedArrayPrototype,
	Symbol.toStringTag,
);
const dataViewReaders = viewReaders(DataView.prototype);
const typedArrayValues = Uint8Array.prototype.values;

/** Use the view's native span without enumerating its indices or passing overrides to pg. */
function matchInputBinary(cell: ArrayBufferView): Buffer | undefined {
	if (
		Object.hasOwn(cell, 'buffer') ||
		Object.hasOwn(cell, 'byteOffset') ||
		Object.hasOwn(cell, 'byteLength') ||
		Object.hasOwn(cell, 'toString') ||
		Object.hasOwn(cell, 'length')
	)
		return undefined;
	// This native getter returns undefined for a DataView, even across contexts.
	const dataView = typedArrayName(cell) === undefined;
	const readers = dataView ? dataViewReaders : typedArrayReaders;
	try {
		const length = readers.byteLength(cell);
		// Typed arrays report zero for both an empty span and an invalid view.
		// Creating their iterator validates the view without reading any elements.
		if (!dataView && length === 0) Reflect.apply(typedArrayValues, cell, []);
		// The native view constructor checks the storage's internal byte length.
		// Buffer.from(storage) would read a caller-defined byteLength property.
		const bytes = new Uint8Array(
			readers.buffer(cell),
			readers.byteOffset(cell),
			length,
		);
		return Buffer.from(bytes);
	} catch (error) {
		if (error instanceof TypeError || error instanceof RangeError)
			return undefined;
		throw error;
	}
}

/**
 * A batch type written without a schema for a target type of `public` is that
 * type: it is given the target's name, so its cast does not depend on the
 * `search_path`. Any other declaration is kept.
 */
function batchTypeInPublic(declared: string, targetType: string): string {
	const target = splitDbType(targetType);
	const named = splitQualifiedIdentifier(target.base);
	const batch = splitDbType(declared.trim());
	if (
		named === null ||
		normalizeIdentifierForComparison(named.schema) !== 'public' ||
		splitQualifiedIdentifier(batch.base) !== null ||
		normalizeIdentifierForComparison(batch.base) !==
			normalizeIdentifierForComparison(named.name)
	)
		return declared;
	const modifier = batch.modifier === undefined ? '' : `(${batch.modifier})`;
	return `${target.base}${modifier}${batch.isArray ? '[]' : ''}`;
}

/** The same plan, its batch read under `types`. */
function withBatchTypes(
	report: PlanReport,
	types: readonly string[],
): PlanReport {
	const retyped = <T extends PlanReport['intent']>(read: T): T =>
		read?.batchValuesSource === undefined
			? read
			: {
					...read,
					batchValuesSource: { ...read.batchValuesSource, types },
				};
	return markPlannedReport({
		...report,
		...(report.intent && { intent: retyped(report.intent) }),
		...(report.executableIntent && {
			executableIntent: retyped(report.executableIntent),
		}),
	});
}

/**
 * Plan a select-form intent's batch read and check it (#1189): the read that
 * is compiled is the issuer's plan, or the plan of `select` under the compile
 * options' filters when the issuer did not register it. The checks run on
 * that plan's executable intent, the one compiled.
 */
export function prepareBatchSelect(
	operation: 'insert' | 'upsert',
	intent: SelectMutationIntent,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
	checkCtePlan?: (report: PlanReport, name: string | undefined) => void,
	cteRead?: {
		readonly allowLimit: true;
		readonly prepareProducer: (query: QueryIntent, name: string) => QueryIntent;
	},
): PreparedBatchSelect {
	const label = intent.type;
	const fail = (text: string) => new InvalidOperationError(operation, text);
	if (intent.ctes !== undefined)
		return prepareCteSelect(
			operation,
			intent,
			options,
			deps,
			checkCtePlan,
			cteRead,
		);
	const readDeps = withIssuedReadDeps(intent.select, deps);
	const issued = issuedReadPlan(intent.select, readDeps, deps.defaultFilters);
	const report =
		'report' in issued
			? issued.report
			: createPlanReportForQuery(intent.select, readDeps.model, issued.filters);
	const read = report.executableIntent ?? report.intent;
	const bv = read?.batchValuesSource;
	if (read === undefined || read.type !== 'select' || bv === undefined)
		throw fail(`${label} reads only a batch, with a where`);
	if (read.from !== bv.alias)
		throw fail(
			`${label} select reads '${read.from}' but its batch is '${bv.alias}'`,
		);
	for (const key of Reflect.ownKeys(read))
		if (
			typeof key === 'string' &&
			!BATCH_SELECT_PROPERTIES.has(key) &&
			presentProperty(Reflect.get(read, key))
		)
			throw fail(`${label} reads only a batch, with a where`);
	if (deps.model.getTable(bv.alias) !== undefined)
		throw fail(
			`the batch alias '${bv.alias}' names a model table; give the batch another alias`,
		);
	const arrays = Array.isArray(bv.data)
		? bv.data.filter((column) => Array.isArray(column)).length
		: 0;
	if (
		!Array.isArray(bv.columns) ||
		!Array.isArray(bv.types) ||
		arrays !== bv.columns.length ||
		bv.data.length !== bv.columns.length ||
		bv.types.length !== bv.columns.length
	)
		throw fail(
			`${label} batch '${bv.alias}' has ${bv.columns?.length} columns, ${arrays} arrays and ${bv.types?.length} types`,
		);
	bv.columns.forEach((column, index) => {
		if ((bv.types[index] ?? '').trim() === '')
			throw fail(`${label} batch '${bv.alias}' column '${column}' has no type`);
	});
	const names = [...bv.columns, ...(bv.ordinality ? ['ord'] : [])];
	const seenNames = new Set<string>();
	for (const name of names) {
		if (seenNames.has(name))
			throw fail(`the batch '${bv.alias}' has two columns named '${name}'`);
		seenNames.add(name);
	}

	// The projection: the inserted columns, in order, nothing else.
	const projection = read.select;
	const insertedColumns = intent.columns;
	if (
		projection?.type !== 'fields' ||
		projection.fields.length === 0 ||
		insertedColumns.length === 0
	)
		throw fail(`${label} needs the select to list the inserted columns`);
	const seenColumns = new Set<string>();
	for (const column of insertedColumns) {
		if (seenColumns.has(column))
			throw fail(`${label} columns name '${column}' twice`);
		seenColumns.add(column);
		if (!seenNames.has(column))
			throw fail(
				`column '${column}' is not a column of the batch '${bv.alias}'`,
			);
	}
	if (projection.fields.length !== insertedColumns.length)
		throw fail(
			`${label} select lists ${projection.fields.length} fields for ${insertedColumns.length} inserted columns`,
		);
	projection.fields.forEach((field, index) => {
		if (field !== insertedColumns[index])
			throw fail(
				`${label} select field '${field}' is not the inserted column '${insertedColumns[index]}' at position ${index + 1}`,
			);
	});

	// Inserted columns only, typed as their target columns.
	const table = deps.model.getTable(intent.table);
	const targetColumns = new Map(
		(table?.columns ?? []).map((column) => [column.name, column]),
	);
	const types = [...bv.types];
	names.forEach((name, index) => {
		const target = targetColumns.get(name);
		const isOrd = index >= bv.columns.length;
		if (isOrd && !seenColumns.has(name)) return;
		if (target === undefined)
			throw fail(
				`batch column '${name}' is not a column of '${intent.table}'; build the batch with the inserted columns only`,
			);
		if (!seenColumns.has(name))
			throw fail(
				`the batch column '${name}' is not inserted; an insert batch holds only the inserted columns`,
			);
		const renderedTarget = validateDbType(
			renderColumnDbType(target, deps.schemaName),
		);
		const targetType = canonicalDbTypeParts(renderedTarget);
		if (targetType.isArray)
			throw fail(
				`the target column '${name}' is an array type; a batch cannot insert into it`,
			);
		if (isOrd) return;
		// The read casts the declared type with one trailing `[]` stripped.
		const batchDeclared = bv.types[index] as string;
		const castType = batchTypeInPublic(batchDeclared, renderedTarget).trim();
		types[index] = castType;
		const castDeclared = castType.endsWith('[]')
			? castType.slice(0, -2)
			: castType;
		const batchType = canonicalDbTypeParts(castDeclared, 'cast');
		const mismatch = () =>
			fail(
				`the batch column '${name}' has type ${batchDeclared}, but ${intent.table}.${name} is ${targetType.base}${targetType.modifier === undefined ? '' : `(${targetType.modifier})`}`,
			);
		if (batchType.base !== targetType.base || batchType.isArray)
			throw mismatch();
		// A declared length (a bare `char` or `bit` included, which means 1)
		// would shorten a value before the target column checks it (#1280);
		// refused before the widths are compared, so every width gets the advice.
		const unbounded = batchTransportType(castDeclared);
		if (unbounded !== castDeclared)
			throw fail(
				`the batch column '${name}' is declared ${batchDeclared}, whose length would shorten a value before ${intent.table}.${name} receives it; declare it ${unbounded} to pass the value whole`,
			);
		if (
			batchType.modifier !== undefined &&
			batchType.modifier !== targetType.modifier
		)
			throw mismatch();
	});

	// Geometry and transport: one row per index, every cell carried as is.
	const rows = bv.data[0]?.length ?? 0;
	if (rows === 0) throw fail(`the batch '${bv.alias}' has no rows`);
	if (bv.data.some((column) => (column?.length ?? 0) !== rows))
		throw fail(
			`the batch '${bv.alias}' has arrays of unequal length (${bv.data
				.map((column) => column?.length ?? 0)
				.join(', ')})`,
		);
	if (options?.maxBatchSize !== undefined && rows > options.maxBatchSize)
		throw fail(
			`Batch size ${rows} exceeds maxBatchSize ${options.maxBatchSize}`,
		);
	const assignments = transposedJsonAssignments(
		deps,
		intent.table,
		insertedColumns,
		operation,
	);
	bv.columns.forEach((column, index) => {
		const declared = types[index] as string;
		const delimiter = nonCommaDelimiterType(declared);
		if (delimiter !== undefined)
			throw fail(
				`the batch column '${column}' has type ${delimiter}, whose array literal unnest cannot carry`,
			);
		const json = isCatalogJsonTypeName(
			declared.endsWith('[]') ? declared.slice(0, -2) : declared,
		);
		const bytea = canonicalDbTypeParts(declared).base === 'bytea';
		for (const cell of bv.data[index] as readonly unknown[]) {
			if (assignments?.has(column))
				validateJsonCollection(cell, column, operation);
			if (isExpressionLeaf(cell))
				throw fail(
					`the batch column '${column}' holds a cell an array cannot carry; use values() for it`,
				);
			if (Array.isArray(cell)) {
				if (json && isPlainJsonValue(cell)) continue;
				if (json)
					throw fail(
						`the batch column '${column}' holds a cell an array cannot carry; use values() for it`,
					);
				throw fail(
					`the batch column '${column}' holds an array cell; unnest would flatten it, give one value per row`,
				);
			}
			if (ArrayBuffer.isView(cell)) {
				if (bytea && isPlainBinary(cell)) continue;
				if (bytea)
					throw fail(
						`the batch column '${column}' holds a cell an array cannot carry; use values() for it`,
					);
				throw fail(
					`the batch column '${column}' holds a binary cell outside a bytea column`,
				);
			}
			if (
				!carriedByUnnest(cell) ||
				(typeof cell === 'object' &&
					cell !== null &&
					!(cell instanceof Date) &&
					!isPlainJsonValue(cell))
			)
				throw fail(
					`the batch column '${column}' holds a cell an array cannot carry; use values() for it`,
				);
		}
	});
	return {
		report: types.some((type, index) => type !== bv.types[index])
			? withBatchTypes(report, types)
			: report,
		rows,
		columns: insertedColumns,
		...(assignments && { assignments }),
	};
}

/**
 * Check and compile a select-form intent that ends a `withCte` chain (#1212).
 * Its read is rooted at one of the chain's CTEs, lists exactly `columns`, in
 * order. Typed chains admit a WHERE, and NQL sources also admit a LIMIT.
 * The checks run on the plan that is compiled. The chain and the read are
 * compiled as `WITH … SELECT`, the INSERT's body.
 */
function prepareCteSelect(
	operation: 'insert' | 'upsert',
	intent: SelectMutationIntent,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
	checkCtePlan:
		| ((report: PlanReport, name: string | undefined) => void)
		| undefined,
	cteRead: Parameters<typeof prepareBatchSelect>[5],
): PreparedBatchSelect {
	const label = intent.type;
	const fail = (text: string) => new InvalidOperationError(operation, text);
	const ctes = intent.ctes ?? [];
	const names = new Set<string>();
	for (const cte of ctes) {
		if (names.has(cte.name))
			throw fail(`${label} declares the CTE '${cte.name}' twice`);
		names.add(cte.name);
		const kind = (cte as { kind: string }).kind;
		if (kind !== 'unnestCte' && kind !== 'simpleCte')
			throw fail(
				`${label} CTE '${cte.name}' is a '${kind}'; a chain insert takes unnestCte and simpleCte`,
			);
		if (cte.kind === 'unnestCte') {
			const values = Object.values(cte.columns);
			if (values.length === 0)
				throw fail(`${label} CTE '${cte.name}' has no columns`);
			if (!values.every((column) => Array.isArray(column)))
				throw fail(
					`${label} CTE '${cte.name}' has a column that is not an array`,
				);
			const lengths = values.map((column) => column.length);
			if (lengths.some((length) => length !== lengths[0]))
				throw fail(
					`${label} CTE '${cte.name}' has columns of unequal length (${lengths.join(', ')})`,
				);
		}
	}
	if (options?.maxBatchSize !== undefined)
		throw fail(
			'maxBatchSize applies to values() rows or a batch source; a CTE source has no row count when compiled',
		);
	const checkRead = (read: QueryIntent | undefined): QueryIntent => {
		const columns = intent.columns;
		if (
			read === undefined ||
			read.type !== 'select' ||
			read.batchValuesSource !== undefined ||
			!names.has(read.from)
		)
			throw fail(`${label} reads one CTE of its chain, with a where`);
		for (const key of Reflect.ownKeys(read))
			if (
				typeof key === 'string' &&
				!BATCH_SELECT_PROPERTIES.has(key) &&
				!(cteRead?.allowLimit && key === 'limit') &&
				presentProperty(Reflect.get(read, key))
			)
				throw fail(`${label} reads one CTE of its chain, with a where`);
		const fields = read.select?.type === 'fields' ? read.select.fields : [];
		if (fields.length !== columns.length)
			throw fail(
				`${label} select lists ${fields.length} fields for ${columns.length} inserted columns`,
			);
		fields.forEach((field, index) => {
			if (field !== columns[index])
				throw fail(
					`${label} select field '${typeof field === 'string' ? field : 'expression'}' is not the inserted column '${columns[index]}' at position ${index + 1}`,
				);
		});
		return read;
	};
	const columns = intent.columns;
	if (columns.length === 0)
		throw fail(`${label} columns must name at least one column`);
	const seen = new Set<string>();
	for (const column of columns) {
		if (seen.has(column)) throw fail(`${label} columns name '${column}' twice`);
		seen.add(column);
	}
	const readSource = checkRead(intent.select).from;
	const assignments = transposedJsonAssignments(
		deps,
		intent.table,
		columns,
		operation,
	);
	let planned = false;
	const compiled = compileCteQueryEnvelope(
		{ kind: 'cteQuery', ctes, query: intent.select },
		options,
		deps,
		undefined,
		(report, cteName) => {
			checkCtePlan?.(report, cteName);
			// The checks run on the plans that are compiled.
			const read = report.executableIntent ?? report.intent;
			if (cteName !== undefined) {
				if (read?.batchValuesSource !== undefined)
					throw fail(
						`${label} CTE '${cteName}' reads a batch; insert a batch with from(batch)`,
					);
				return;
			}
			checkRead(read);
			planned = true;
		},
		assignments === undefined
			? undefined
			: { name: readSource, inputs: assignments },
		cteRead?.prepareProducer,
	);
	if (!planned) throw fail(`${label} read was not planned`);
	const ast = requireStatementAst(compiled, `the read of ${label}`);
	refuseLockOnCte(operation, ast, [...names]);
	const cteSource = { ast, parameters: compiled.parameters };
	return { report: undefined, rows: 0, columns: intent.columns, cteSource };
}

/**
 * Refuse a lock on a SELECT, nested ones included, whose FROM names a CTE
 * visible there: each body sees the CTEs declared before it, the outer read
 * every CTE. PostgreSQL does not lock a CTE's source rows (`subqueries.md`).
 */
function refuseLockOnCte(
	operation: 'insert' | 'upsert',
	ast: Node,
	names: readonly string[],
): void {
	const select = (ast as { SelectStmt?: Record<string, unknown> }).SelectStmt;
	const withCtes = ((select?.withClause as { ctes?: unknown[] } | undefined)
		?.ctes ?? []) as { CommonTableExpr?: { ctequery?: unknown } }[];
	const visit = (node: unknown, visible: ReadonlySet<string>): void => {
		if (node === null || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const item of node) visit(item, visible);
			return;
		}
		const stmt = (node as { SelectStmt?: Record<string, unknown> }).SelectStmt;
		if (stmt !== undefined) {
			const locked = Array.isArray(stmt.lockingClause)
				? stmt.lockingClause.length > 0
				: false;
			// The FROM's root: its first item, through the left side of joins.
			let root = (stmt.fromClause as unknown[] | undefined)?.[0] as
				| {
						RangeVar?: { relname?: string; schemaname?: string };
						JoinExpr?: { larg?: unknown };
				  }
				| undefined;
			while (root?.JoinExpr !== undefined)
				root = root.JoinExpr.larg as typeof root;
			const range = root?.RangeVar;
			const reads =
				range !== undefined &&
				range.schemaname === undefined &&
				range.relname !== undefined &&
				visible.has(range.relname);
			if (locked && reads)
				throw new InvalidOperationError(
					operation,
					'a lock on a CTE read does not lock its source rows; put the lock in the body that reads the table',
				);
		}
		for (const [key, value] of Object.entries(node))
			if (key !== 'withClause') visit(value, visible);
	};
	withCtes.forEach((cte, index) => {
		visit(cte.CommonTableExpr?.ctequery, new Set(names.slice(0, index)));
	});
	visit(ast, new Set(names));
}

/**
 * The INSERT of a select-form intent: `INSERT INTO table (columns) <select>`,
 * with an ON CONFLICT clause for an upsert and RETURNING when asked. The
 * clauses after the select number their parameters after it; the bind limit
 * is checked on the assembled statement.
 */
function compileSelectMutation(
	intent: SelectMutationIntent,
	prepared: PreparedBatchSelect,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
	lowerSource: ((ast: Node) => Node) | undefined,
): CompiledQuery {
	const operation = intent.type === 'insert_select' ? 'insert' : 'upsert';
	const ctx = mutationContext(deps, intent.table, MAX_DEPTH_LIMIT);
	const table = declaredMutationTable(deps, intent.table);
	const tableMetadata = declaredMutationTableMetadata(deps, intent.table);
	const dbTable = tableMetadata?.physicalName ?? table;
	// A chain's WITH stays in the source SELECT, out of the conflict clause's
	// scope: INSERT INTO t (…) WITH … SELECT … (#1212).
	const source =
		prepared.cteSource ??
		compileSelectEnvelope(
			prepared.report as PlanReport,
			options,
			withIssuedReadDeps(intent.select, deps),
			undefined,
			() => batchMutationLabel(`${operation} into`, dbTable, ctx.schema),
			undefined,
			prepared.assignments,
		);
	const selectAst =
		prepared.cteSource?.ast ??
		requireStatementAst(
			source as ProjectionEnvelope,
			`the batch read of ${intent.type}`,
		);
	const state = createCompilerState();
	const columns = prepared.columns.map((column) =>
		declaredMutationColumn(deps, intent.table, column),
	);
	let onConflictClause: OnConflictClause | undefined;
	let validateJsonAssignments: (() => void) | undefined;
	if (intent.type === 'upsert_select') {
		const prepare = mutationValuePreparer(deps, intent.table, 'upsert');
		validateJsonAssignments = prepare.validateJsonAssignments;
		const conflictSet = prepareConflictSet(intent.action, prepare);
		const config: UpsertConfig = {
			table,
			tableMetadata,
			columns,
			values: [],
			...conflictClauseConfig(
				intent,
				prepared.columns,
				deps,
				conflictSet,
				undefined,
			),
		};
		onConflictClause = buildOnConflictClause(config, state);
	}
	const returningExprs = buildReturningExprs(
		intent.returning,
		dbTable,
		intent.returning &&
			mutationReturningSources(
				deps,
				intent.table,
				intent.returning,
				intent.returningItems,
			),
		intent.returningItems,
	);
	const clauses: Node = {
		InsertStmt: {
			relation: {
				relname: dbTable,
				...(ctx.schema && { schemaname: ctx.schema }),
				inh: true,
				relpersistence: 'p',
			},
			cols: columns.map((column) => ({ ResTarget: { name: column } })),
			...(onConflictClause && { onConflictClause }),
			...(returningExprs && { returningClause: { exprs: returningExprs } }),
			override: 'OVERRIDING_NOT_SET',
		},
	};
	const shifted = shiftParameters(clauses, source.parameters.length) as {
		InsertStmt: Record<string, unknown>;
	};
	const ast: Node = {
		InsertStmt: {
			...shifted.InsertStmt,
			selectStmt: lowerSource?.(selectAst) ?? selectAst,
		},
	} as Node;
	state.parameters.splice(0, 0, ...source.parameters);
	validateJsonAssignments?.();
	assertParameterLimit(operation, state.parameters.length);
	return compileMutationQuery(
		ast,
		intent.table,
		state,
		deps,
		intent.returning,
		intent.returningItems,
	);
}

/** Compile an insert-select intent (Extracted body of PgAdapter.compileInsertSelect()). */
export function compileInsertSelect(
	intent: InsertSelectIntent,
	prepared: PreparedBatchSelect,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
	lowerSource?: (ast: Node) => Node,
): CompiledQuery {
	return compileSelectMutation(intent, prepared, options, deps, lowerSource);
}

/** Compile an upsert-select intent (Extracted body of PgAdapter.compileUpsertSelect()). */
export function compileUpsertSelect(
	intent: UpsertSelectIntent,
	prepared: PreparedBatchSelect,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
	lowerSource?: (ast: Node) => Node,
): CompiledQuery {
	return compileSelectMutation(intent, prepared, options, deps, lowerSource);
}
