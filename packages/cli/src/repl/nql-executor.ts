/**
 * NQL Executor - Execute NQL queries via @dbsp/nql + ORM
 *
 * Flow:
 * NQL string → parse() → compile() → IntentAST → plan()/compileX() → SQL → execute
 *
 * Part of NQLM (NQL CLI Migration) - Block 2
 */

import {
	extractPseudoColumnKeywords,
	type ModelIR,
	type MutationIntent,
	type PlanReport,
	plan,
	type QueryIntent,
} from '@dbsp/core';
import {
	compileNqlRead,
	createBindingFinalPlan,
	createNqlProgram,
} from '@dbsp/core/internal';
import { type CompileResult, compile as compileNql, NqlLexer } from '@dbsp/nql';
import type { DumpSequenceStep } from '@dbsp/types';

/**
 * Extract IntentSummary from NQL compilation result
 */
function extractIntentSummary(
	compiled: CompileResult,
	intentType: IntentSummary['type'],
): IntentSummary {
	if (compiled.query) {
		const q = compiled.query;
		return {
			type: 'query',
			table: q.from,
			with: (q.include ?? []).map((i) => i.relation),
			hasWhere: !!q.where,
			hasGroupBy: !!(q.groupBy && q.groupBy.length > 0),
			hasOrderBy: !!(q.orderBy && q.orderBy.length > 0),
			ctes: [], // CTEs are at program level, not in CompileResult
		};
	}

	if (compiled.mutation) {
		const m = compiled.mutation;
		return {
			type: intentType,
			table: m.table,
			with: [],
			hasWhere: 'where' in m && !!m.where,
			hasGroupBy: false,
			hasOrderBy: false,
			ctes: [],
		};
	}

	if (compiled.setOperation) {
		const setOp = compiled.setOperation;
		// Narrow to QueryIntent (which has `from`/`where`) vs nested SetOperationIntent
		const leftLeaf = 'from' in setOp.left ? setOp.left : null;
		return {
			type: 'setOperation',
			table: leftLeaf?.from ?? '',
			with: [],
			hasWhere: leftLeaf != null ? !!leftLeaf.where : false,
			hasGroupBy: false,
			hasOrderBy: false,
			ctes: [],
		};
	}

	// Fallback for edge cases
	return {
		type: intentType,
		table: '',
		with: [],
		hasWhere: false,
		hasGroupBy: false,
		hasOrderBy: false,
		ctes: [],
	};
}

/**
 * Error thrown when NQL parsing fails
 */
export class NqlParseError extends Error {
	constructor(
		public readonly errors: Array<{ code: string; message: string }>,
	) {
		const messages = errors.map((e) => e.message).join('\n');
		super(`NQL parse error:\n${messages}`);
		this.name = 'NqlParseError';
	}
}

/**
 * Error thrown when NQL compilation fails
 */
export class NqlCompileError extends Error {
	constructor(message: string) {
		super(`NQL compile error: ${message}`);
		this.name = 'NqlCompileError';
	}
}

/**
 * Result of NQL execution
 */
export interface NqlExecutionResult {
	/** Compiled SQL query */
	sql: string;
	/** Query parameters */
	params: readonly unknown[];
	/** Query result rows */
	rows: readonly Record<string, unknown>[];
	/** Number of affected rows (for mutations) */
	affectedRows?: number;
	/** Intent type that was executed */
	intentType: 'query' | 'insert' | 'update' | 'delete' | 'upsert';
}

/**
 * Simplified intent summary for assertions
 */
export interface IntentSummary {
	/** Intent type */
	type: 'query' | 'insert' | 'update' | 'delete' | 'upsert' | 'setOperation';
	/** Main table name */
	table: string;
	/** Relations joined via `with` keyword */
	with: string[];
	/** Has WHERE clause */
	hasWhere: boolean;
	/** Has GROUP BY clause */
	hasGroupBy: boolean;
	/** Has ORDER BY clause */
	hasOrderBy: boolean;
	/** CTE names (let bindings) */
	ctes: string[];
}

/**
 * Result of NQL compilation (SQL only, no execution)
 */
export interface NqlCompileOnlyResult {
	/** Compiled SQL query */
	sql: string;
	/** Query parameters */
	params: readonly unknown[];
	/** Intent type */
	intentType:
		| 'query'
		| 'insert'
		| 'update'
		| 'delete'
		| 'upsert'
		| 'setOperation';
	/** The program writes, and has several statements. */
	hasWrites?: true;
	/** Its statements, in order: `sql` and `params` are those of the last one. */
	sequence?: readonly DumpSequenceStep[];
	/** Intent summary for assertions */
	intent: IntentSummary;
	/** Full plan report (only for queries — mutations don't have one) */
	planReport?: PlanReport;
	/** How the compiled SQL returns included rows. */
	includePayloads?: PlanReport['includePayloads'];
}

/**
 * Options for NQL compilation
 */
export interface NqlCompileOptions {
	/** Database schema name for schema-scoped queries */
	schemaName?: string;
	/** DB column casing — describes what casing the database uses (default: 'preserve') */
	dbCasing?: 'snake_case' | 'camelCase' | 'preserve';
}

const MUTATION_TYPES = {
	insert: 'insert',
	insert_from: 'insert',
	insert_select: 'insert',
	update: 'update',
	batchUpdate: 'update',
	delete: 'delete',
	upsert: 'upsert',
	upsert_from: 'upsert',
	upsert_select: 'upsert',
} as const satisfies Record<MutationIntent['type'], IntentSummary['type']>;

/** A write that copies a table or a bind runs here only as a step of a program. */
function refuseWriteFrom(mutation: MutationIntent | undefined): void {
	if (mutation?.type === 'insert_from')
		throw new NqlCompileError('Use orm.nql to execute INSERT FROM.');
	if (mutation?.type === 'upsert_from')
		throw new NqlCompileError('Use orm.nql to execute UPSERT FROM.');
}

/**
 * Compile NQL to SQL without executing
 *
 * Useful for REPL preview and testing. Creates its own CompileOnlyAdapter internally.
 *
 * @param nql - NQL query string
 * @param model - ModelIR schema
 * @param options - Optional compilation options (dialect, schemaName)
 * @returns Compiled SQL and parameters
 *
 * @example
 * ```typescript
 * const result = compileNqlToSql(
 *   'users | where active = true | limit 10',
 *   model
 * );
 * console.log(result.sql);    // SELECT * FROM "users" WHERE "active" = $1 LIMIT 10
 * console.log(result.params); // [true]
 * ```
 */
export async function compileNqlToSql(
	nql: string,
	model: ModelIR,
	options?: NqlCompileOptions,
): Promise<NqlCompileOnlyResult> {
	// Lazy-load adapter to avoid loading pgsql-parser at module init time
	// pgsql-parser has issues with ESM dynamic requires, so we defer its import
	// until it's actually needed (CLI-PGSQL-LAZY-LOAD)
	const { createPgCompileOnlyAdapter } = await import('@dbsp/adapter-pgsql');

	// Create compile-only adapter for SQL generation (no DB connection needed)
	const adapter = createPgCompileOnlyAdapter({
		model,
		...(options?.schemaName !== undefined && {
			schemaName: options.schemaName,
		}),
		...(options?.dbCasing !== undefined && {
			dbCasing: options.dbCasing,
		}),
	});

	// 1. Parse and compile NQL to IntentAST
	const compiled = compileNqlToIntent(nql, model);

	const hasBindings = (compiled.bindings?.size ?? 0) > 0;
	const writes =
		compiled.mutation !== undefined ||
		(compiled.mutationBindings?.size ?? 0) > 0;

	// 2. Compile IntentAST to SQL using adapter
	if (compiled.cteQuery || hasBindings) {
		// A program that writes is shown and run by the path of orm.nql.
		const program =
			writes && hasBindings
				? createNqlProgram(nql, model, adapter, options?.schemaName).dump()
				: undefined;
		if (program !== undefined && program.sequence === undefined)
			refuseWriteFrom(compiled.mutation);
		const read =
			compiled.query && program === undefined
				? compileNqlRead(
						{ ...compiled, query: compiled.query },
						model,
						adapter,
						options,
					)
				: undefined;
		const single =
			program === undefined
				? (read?.compiled ?? adapter.compile(compiled, { ...options, model }))
				: undefined;
		const intentType = compiled.mutation
			? MUTATION_TYPES[compiled.mutation.type]
			: compiled.setOperation
				? 'setOperation'
				: 'query';
		const summary = extractIntentSummary(
			compiled.cteQuery
				? { ...compiled, query: compiled.cteQuery.query }
				: compiled,
			intentType,
		);
		summary.ctes = compiled.cteQuery?.ctes.map((cte) => cte.name) ?? [
			...(compiled.bindings?.keys() ?? []),
		];
		return {
			sql: program?.sql ?? single?.sql ?? '',
			params: program?.params ?? single?.parameters ?? [],
			intentType,
			...(program?.sequence !== undefined && {
				hasWrites: true as const,
				sequence: program.sequence,
			}),
			includePayloads: single?.hydrationPlan?.includePayloads,
			intent: summary,
			...(read
				? { planReport: read.planReport }
				: compiled.query && compiled.bindings?.has(compiled.query.from)
					? {
							planReport: createBindingFinalPlan(
								compiled.query,
								compiled,
								model,
								adapter.dialectCapabilities,
							),
						}
					: {}),
		};
	}

	if (compiled.query) {
		const queryIntent = compiled.query;
		// Read capabilities from adapter (always available on BaseAdapter)
		const planReport = plan(queryIntent, model, {
			dialectCapabilities: adapter.dialectCapabilities,
		});
		const compiledQuery = adapter.compile(planReport, { model });

		return {
			sql: compiledQuery.sql,
			params: compiledQuery.parameters,
			includePayloads: compiledQuery.hydrationPlan?.includePayloads,
			intentType: 'query',
			intent: extractIntentSummary(compiled, 'query'),
			planReport,
		};
	}

	if (compiled.setOperation) {
		const result = adapter.compileSetOperation(compiled.setOperation, model);

		return {
			sql: result.sql,
			params: result.parameters,
			intentType: 'setOperation',
			intent: extractIntentSummary(compiled, 'setOperation'),
		};
	}

	if (compiled.mutation) {
		const mutation = compiled.mutation;

		switch (mutation.type) {
			case 'insert': {
				const compiledQuery = adapter.compileInsert(mutation);
				return {
					sql: compiledQuery.sql,
					params: compiledQuery.parameters,
					intentType: 'insert',
					intent: extractIntentSummary(compiled, 'insert'),
				};
			}
			case 'update': {
				const compiledQuery = adapter.compileUpdate(mutation);
				return {
					sql: compiledQuery.sql,
					params: compiledQuery.parameters,
					intentType: 'update',
					intent: extractIntentSummary(compiled, 'update'),
				};
			}
			case 'delete': {
				const compiledQuery = adapter.compileDelete(mutation);
				return {
					sql: compiledQuery.sql,
					params: compiledQuery.parameters,
					intentType: 'delete',
					intent: extractIntentSummary(compiled, 'delete'),
				};
			}
			case 'upsert': {
				const compiledQuery = adapter.compileUpsert(mutation);
				return {
					sql: compiledQuery.sql,
					params: compiledQuery.parameters,
					intentType: 'upsert',
					intent: extractIntentSummary(compiled, 'upsert'),
				};
			}
			default:
				refuseWriteFrom(mutation);
				throw new NqlCompileError(
					`Unknown mutation type: ${JSON.stringify(mutation)}`,
				);
		}
	}

	throw new NqlCompileError(
		'NQL compiled to neither query, mutation, nor set operation',
	);
}

/**
 * Internal: Parse and compile NQL to IntentAST
 */
function compileNqlToIntent(nql: string, _model: ModelIR): CompileResult {
	const compilerOptions = extractPseudoColumnKeywords(_model);
	const result = compileNql(nql, _model, undefined, compilerOptions);

	if (!result.success) {
		throw new NqlParseError(result.errors);
	}

	if (!result.ast) {
		throw new NqlCompileError('Compilation succeeded but no AST produced');
	}

	return result.ast;
}

/** A trailing bang confirms a write only when it is outside strings and comments. */
export function readNqlConfirmation(input: string): {
	source: string;
	confirmed: boolean;
} {
	const trimmed = input.trim();
	const confirmed =
		trimmed.endsWith('!') &&
		NqlLexer.tokenize(trimmed).errors.some(
			({ offset }) => offset === trimmed.length - 1,
		);
	return { source: confirmed ? trimmed.slice(0, -1).trim() : input, confirmed };
}

export function describeNqlStatement(input: string, model: ModelIR) {
	const compiled = compileNqlToIntent(input, model);
	const intentType = compiled.mutation
		? MUTATION_TYPES[compiled.mutation.type]
		: compiled.setOperation
			? 'setOperation'
			: 'query';
	const intent = extractIntentSummary(
		compiled.cteQuery
			? { ...compiled, query: compiled.cteQuery.query }
			: compiled,
		intentType,
	);
	intent.ctes = compiled.cteQuery?.ctes.map(({ name }) => name) ?? [
		...(compiled.bindings?.keys() ?? []),
	];
	return {
		intent,
		writes:
			compiled.mutation !== undefined ||
			(compiled.mutationBindings?.size ?? 0) > 0,
	};
}

/**
 * Check if a string is valid NQL (does not start with REPL commands)
 *
 * REPL commands: .tables, .schema, !sql, etc.
 */
export function isNqlQuery(input: string): boolean {
	const trimmed = input.trim();

	// REPL commands start with . or !
	if (trimmed.startsWith('.') || trimmed.startsWith('!')) {
		return false;
	}

	// Empty input
	if (!trimmed) {
		return false;
	}

	return true;
}

/**
 * Get the IntentAST from NQL without compiling to SQL
 *
 * Useful for debugging and introspection.
 */
export function getNqlIntent(
	nql: string,
	model: ModelIR,
): { query: QueryIntent | undefined; mutation: MutationIntent | undefined } {
	const compiled = compileNqlToIntent(nql, model);
	return {
		query: compiled.query ? compiled.query : undefined,
		mutation: compiled.mutation,
	};
}
