import type { BareNames, RootRanges } from './column-names.js';
import type { RowSource } from './types.js';
/**
 * `withCte()`: a `WITH` built from fluent sources (#1190, BATCH-001 Block 5).
 *
 * Each CTE of a chain takes one source: an unnest of value arrays
 * (`fromUnnest`), or a query body (`as`). A body is a query builder from
 * `orm.select()` / `orm.from(<table>)`, or a callback `(db) => builder` whose
 * `db.select` also accepts the names of the CTEs declared before it.
 * `.query()` closes the chain with the outer query.
 *
 * @example
 * ```typescript
 * const rows = await orm
 *   .withCte('raw').as(orm.select('posts').columns(['id', 'authorId']).limit(5))
 *   .withCte('deduped').as((db) => db.select('raw').columns(['authorId']).distinctOn('authorId'))
 *   .query((db) => db.select('deduped'))
 *   .all();
 * ```
 */

import type {
	Adapter,
	CompiledQuery,
	CteQueryIntent,
	ModelIR,
	QueryIntent,
	SimpleCteIntent,
	UnnestCteIntent,
} from '@dbsp/types';
import { issueValue } from '@dbsp/types/internal';
import { executeCompiledQuery } from '../adapter.js';
import { isBoundPayload } from '../intent-payload.js';
import { requireAdapter as requireAdapterUtil } from './builder-utils.js';
import { InvalidOperationError } from './errors.js';
import {
	type CteChainSource,
	InsertBuilder,
	UpsertBuilder,
} from './mutation-builders.js';
import { QueryBuilderImpl } from './query-builder.js';
import type { QueryBuilder } from './query-builder-types.js';
import {
	readHooksOf,
	runStatementRead,
	setReadHooks,
} from './read-with-hooks.js';
import { ResultHydrator } from './result-hydrator.js';
import { NON_SUBQUERY_BUILDER_BRAND } from './symbols.js';

// ============================================================================
// Types
// ============================================================================

/** True when `T` is a union of two or more members. */
type IsUnion<T, U = T> = T extends unknown
	? [U] extends [T]
		? false
		: true
	: never;

/**
 * True when `Name` is exactly one string literal: not `string`, not a
 * template type such as `` `cte_${string}` ``, not a union of literals.
 */
export type IsSingleLiteral<Name extends string> =
	{} extends Record<Name, 1>
		? false
		: IsUnion<Name> extends false
			? true
			: false;

/**
 * The rows `db.select` reads in a callback: the model's tables, a CTE of the
 * chain as `unknown` (a CTE takes precedence over a table of its name), and
 * once the chain declares a non-literal name, `unknown` for every name, since
 * any table could be shadowed.
 */
export type CteScopeRows<
	DB,
	Names extends string,
	Dynamic extends boolean,
> = Dynamic extends true
	? Record<string, unknown>
	: Omit<DB, Names> & Record<Names, unknown>;

type CteScopeInput<
	Inputs,
	Names extends string,
	K extends string,
> = K extends Names ? unknown : K extends keyof Inputs ? Inputs[K] : unknown;

type CteTableInput<DB, Inputs, K extends keyof DB> = K extends keyof Inputs
	? Inputs[K]
	: DB[K];

/**
 * The view a callback body or outer query receives. `select` accepts the
 * model's tables and the CTEs declared so far, with the row type of
 * `CteScopeRows`.
 */
type CteRow<Rows, K extends string> = K extends keyof Rows ? Rows[K] : unknown;
/**
 * The columns of a CTE, by name. `unknown` when the type cannot list them: a
 * star beside other entries, an alias in a variable, or a row type written by
 * hand. An output without an alias has no name to read.
 */
type CteOutputs<TRow, S extends RowSource> = 0 extends 1 & S['projection']
	? TRow
	: S['projection'] extends 'all' | 'none'
		? [S['aggregates']] extends [never]
			? string extends S['names']
				? unknown
				: Record<S['names'], unknown>
			: KnownOutputs<TRow, S>
		: S['projection'] extends 'star'
			? unknown
			: KnownOutputs<TRow, S>;
type KnownOutputs<TRow, S extends RowSource> = [
	Extract<S['aggregates'], { readonly unnamed: true }>,
] extends [never]
	? [S['names']] extends [keyof S['row']]
		? TRow
		: unknown
	: unknown;
/** What a join may read: the tables, and each CTE by the row of its body. */
type CteJoinable<DB, Names extends string, Rows> = Omit<DB, Names> & {
	[K in Names]: K extends keyof Rows ? Rows[K] : unknown;
};

export interface CteScope<
	DB,
	Names extends string = never,
	Dynamic extends boolean = false,
	Inputs = DB,
	Rows = {},
> {
	select<K extends keyof CteScopeRows<DB, Names, Dynamic> & string>(
		name: K,
	): QueryBuilder<
		CteScopeRows<DB, Names, Dynamic>[K],
		Dynamic extends true ? unknown : CteScopeInput<Inputs, Names, K>,
		RowSource<
			K,
			CteScopeRows<DB, Names, Dynamic>[K],
			BareNames<
				K extends Names ? CteRow<Rows, K> : CteScopeRows<DB, Names, Dynamic>[K]
			>,
			RootRanges<
				K,
				K extends Names ? CteRow<Rows, K> : CteScopeRows<DB, Names, Dynamic>[K]
			>,
			Dynamic extends true
				? Record<string, unknown>
				: CteJoinable<DB, Names, Rows>,
			'all',
			never,
			never,
			K,
			never,
			never
		>
	>;
	/** A name typed `string` type-checks; the compiler checks it. */
	select<K extends string>(
		name: string extends K ? K : never,
	): QueryBuilder<unknown>;
}

/** A body or outer query given as a callback over the chain's scope. */
export type CteBodyCallback<
	DB,
	Names extends string,
	Dynamic extends boolean,
	Inputs = DB,
	Rows = {},
> = (db: CteScope<DB, Names, Dynamic, Inputs, Rows>) => QueryBuilder<unknown>;

/**
 * The scope a `query()` callback receives: `select` as in a body, and the
 * insert and upsert that may end the chain, reading one of its CTEs with
 * `from(name, { columns })` (#1212).
 */
export interface CteClosingScope<
	DB,
	Names extends string = never,
	Dynamic extends boolean = false,
	Inputs = DB,
	Rows = {},
> extends CteScope<DB, Names, Dynamic, Inputs, Rows> {
	insert<K extends keyof DB & string>(
		table: K,
	): InsertBuilder<
		DB[K],
		void,
		Dynamic extends true ? string : Names,
		CteTableInput<DB, Inputs, K>
	>;
	upsert<K extends keyof DB & string>(
		table: K,
	): UpsertBuilder<
		DB[K],
		void,
		Dynamic extends true ? string : Names,
		CteTableInput<DB, Inputs, K>,
		BareNames<DB[K]>,
		DB
	>;
}

/**
 * A query builder that reads rows, known by a method only it has. Comparing
 * the whole `QueryBuilder` for each CTE costs a program several times the memory.
 */
type SelectQuery<TRow = unknown> = {
	include(relation: string): unknown;
	all(): Promise<TRow[]>;
};

/** The chain's scope as a closing callback types it. */
type ClosingScopeOf<
	DB,
	Names extends string,
	Current extends string,
	Dynamic extends boolean,
	Inputs = DB,
	Rows = {},
> = CteClosingScope<
	DB,
	Names | Current,
	Dynamic extends true
		? true
		: IsSingleLiteral<Current> extends true
			? false
			: true,
	Inputs,
	Rows
>;

/** Options of one CTE of a `withCte` chain. */
export type CteOptions = {
	/**
	 * With the PostgreSQL adapter of the same release, `true` emits
	 * `AS MATERIALIZED`: PostgreSQL keeps a CTE that is read apart from the query
	 * that reads it. `false` emits `AS NOT MATERIALIZED`: PostgreSQL may merge it
	 * into each query that reads it. Omitted, PostgreSQL decides. Another adapter
	 * may ignore the choice.
	 */
	readonly materialized?: boolean | undefined;
};

/** Creates a select builder on the chain's ORM. */
export type CteSelectFactory = (name: string) => QueryBuilder<unknown>;

type UnnestSource = {
	readonly kind: 'unnest';
	readonly columns: Record<string, readonly unknown[]>;
	readonly types?: Readonly<Record<string, string>>;
};
type QuerySource = {
	readonly kind: 'query';
	readonly body: QueryBuilderImpl<unknown>;
};

/** One CTE of a chain: its name, its source and an unnest index column. */
type CteDeclaration = {
	readonly name: string;
	readonly source: UnnestSource | QuerySource;
	readonly indexColumn?: string;
	readonly materialized?: boolean;
};

/**
 * Creates the insert and upsert builders a chain's final statement may be
 * (#1212), bound to the chain.
 */
export type CteMutationFactory = {
	insert(table: string, chain: CteChainSource): InsertBuilder<unknown>;
	upsert(table: string, chain: CteChainSource): UpsertBuilder<unknown>;
};

type CteChainContext = {
	readonly adapter: Adapter | undefined;
	readonly schemaName: string | undefined;
	readonly model: ModelIR | undefined;
	readonly select: CteSelectFactory | undefined;
	readonly mutate: CteMutationFactory | undefined;
};

const cteSourceModels = new WeakMap<object, ModelIR>();

/** Preserve the caller's model identity without changing CteBuilder's public constructor. */
export function withCteSourceModel<T extends object>(
	builder: T,
	model: ModelIR | undefined,
): T {
	if (model) cteSourceModels.set(builder, model);
	return builder;
}

const CLOSING_MUTATION_REASON =
	'withCte().query() callback must return a query builder, or db.insert()/db.upsert() reading a CTE of the chain with from(name)';

const BODY_KIND_REASON =
	'withCte().as() takes a query builder from orm.select() or orm.from(<table>)';
const QUERY_CALLBACK_REASON =
	'withCte().query() callback must return a query builder from orm.select() or orm.from(<table>)';
const FOREIGN_MODEL_REASON =
	"withCte() takes builders from an ORM on the chain's schema() model";
const LOCK_REASON =
	'a lock on a CTE read does not lock its source rows; put the lock in the body that reads the table';

function refuse(reason: string): never {
	throw new InvalidOperationError('withCte', reason);
}

/** @internal Read a `withCte` call's options, once, when it is made. */
export function readCteMaterialized(
	options: CteOptions | undefined,
): boolean | undefined {
	const materialized: unknown = options?.materialized;
	if (materialized === undefined || typeof materialized === 'boolean')
		return materialized;
	return refuse('the materialized option must be true, false or omitted');
}

// ============================================================================
// CteBuilder
// ============================================================================

/**
 * One link of a `withCte` chain: the CTEs declared before it and the CTE it
 * declares. Obtain via `orm.withCte(name)`.
 *
 * `fromUnnest` and `as` set this link's source, `withIndex` its unnest index
 * column, and each returns the link;
 * `withCte(next)` returns a new link holding a copy of the declarations, so
 * every handle keeps the declarations its type describes.
 */
export class CteBuilder<
	DB = Record<string, unknown>,
	/** The CTEs declared before this link. */
	Names extends string = never,
	/** Whether one of `Names` is not a single string literal. */
	Dynamic extends boolean = false,
	/** The CTE this link declares. */
	Current extends string = never,
	Inputs = DB,
	/** The rows of the bodies given to `as()`, by CTE name. */
	Rows = {},
> {
	private readonly cteName: string;
	private readonly context: CteChainContext;
	private readonly previous: readonly CteDeclaration[];
	private source: UnnestSource | QuerySource | undefined;
	private indexColumnName: string | undefined;

	constructor(
		name: string,
		adapter?: Adapter,
		schemaName?: string,
		model?: ModelIR,
		select?: CteSelectFactory,
		previous: readonly CteDeclaration[] = [],
		mutate?: CteMutationFactory,
		private readonly materialized?: boolean,
	) {
		this.cteName = name;
		this.context = { adapter, schemaName, model, select, mutate };
		this.previous = previous;
		issueValue(this, NON_SUBQUERY_BUILDER_BRAND);
	}

	/**
	 * Provide the column arrays for an unnest() CTE. All arrays must have the
	 * same length. A second call replaces the first.
	 *
	 * @param columns - A record of column name → array of values.
	 * @param types - PostgreSQL element types keyed by column name.
	 */
	fromUnnest(
		columns: Record<string, readonly unknown[]>,
		types?: Readonly<Record<string, string>>,
	): this {
		if (this.source?.kind === 'query')
			refuse(`CTE '${this.cteName}' already has a source`);
		const lengths = Object.values(columns).map((arr) => arr.length);
		if (lengths.length > 1 && !lengths.every((l) => l === lengths[0])) {
			throw new InvalidOperationError(
				'withCte',
				`Array length mismatch in CTE unnest columns: lengths are [${lengths.join(', ')}]`,
			);
		}
		this.source = {
			kind: 'unnest',
			columns: types === undefined ? columns : copyUnnestColumns(columns),
			...(types !== undefined && { types: Object.freeze({ ...types }) }),
		};
		return this;
	}

	/**
	 * Add a 0-based ordinality index column. Applies
	 * only to a CTE from `fromUnnest()`.
	 *
	 * @param columnName - The name of the index column in the CTE.
	 */
	withIndex(columnName: string): this {
		if (this.source?.kind === 'query')
			refuse('withIndex() applies only to a CTE from fromUnnest()');
		this.indexColumnName = columnName;
		return this;
	}

	/**
	 * Name a query as this CTE. The body is a query builder from
	 * `orm.select()` / `orm.from(<table>)` on a model table, or a callback
	 * `(db) => builder` whose `db.select` also reads the CTEs declared
	 * before this one. The body keeps its own default-filter policy.
	 */
	// biome-ignore lint/suspicious/noExplicitAny: `as<Row>(…)` says nothing of the source
	as<TRow, TSource extends RowSource = any>(
		body:
			| QueryBuilder<TRow, any, TSource>
			| ((
					db: CteScope<DB, Names, Dynamic, Inputs, Rows>,
			  ) => QueryBuilder<TRow, any, TSource>),
	): CteBuilder<
		DB,
		Names,
		Dynamic,
		Current,
		Inputs,
		Rows & { readonly [K in Current]: CteOutputs<TRow, TSource> }
	> {
		if (this.source !== undefined)
			refuse(`CTE '${this.cteName}' already has a source`);
		if (this.indexColumnName !== undefined)
			refuse('withIndex() applies only to a CTE from fromUnnest()');
		if (this.context.model?.getTable(this.cteName) !== undefined)
			refuse(
				`CTE '${this.cteName}' has the name of a declared table; name a query body CTE differently`,
			);
		const builder =
			typeof body === 'function'
				? this.checkedBuilder((body as any)(this.scope()), BODY_KIND_REASON)
				: this.checkedBuilder(body, BODY_KIND_REASON);
		if (
			typeof body !== 'function' &&
			this.context.model?.getTable(builder.from) === undefined
		)
			refuse(
				'a plain body must read a model table; read a CTE through the callback (db) => db.select(name)',
			);
		// A callback that set this link's source or index meanwhile does not
		// get to keep both.
		if (this.source !== undefined)
			refuse(`CTE '${this.cteName}' already has a source`);
		if (this.indexColumnName !== undefined)
			refuse('withIndex() applies only to a CTE from fromUnnest()');
		this.source = { kind: 'query', body: builder };
		return this as any;
	}

	/**
	 * Declare the next CTE of the chain. Returns a new link; this one is left
	 * unchanged.
	 *
	 * @param options - Options of the CTE `name`, not of the whole chain.
	 */
	withCte<Next extends string>(
		name: Next,
		options?: CteOptions,
	): CteBuilder<
		DB,
		Names | Current,
		Dynamic extends true
			? true
			: [Current] extends [never]
				? false
				: IsSingleLiteral<Current> extends true
					? false
					: true,
		Next,
		Inputs,
		Rows
	> {
		const materialized = readCteMaterialized(options);
		const declarations = this.declarations();
		if (declarations.some((declaration) => declaration.name === name))
			refuse(`CTE '${name}' is already defined in this WITH`);
		return setReadHooks(
			withCteSourceModel(
				new CteBuilder(
					name,
					this.context.adapter,
					this.context.schemaName,
					this.context.model,
					this.context.select,
					declarations,
					this.context.mutate,
					materialized,
				),
				cteSourceModels.get(this),
			),
			readHooksOf(this),
		);
	}

	/**
	 * Close the chain with its outer query: a select builder, whose result
	 * type it keeps, or a callback `(db) => builder` with the result type
	 * given explicitly. The callback may instead return `db.insert(table)` or
	 * `db.upsert(table)` reading a CTE of the chain with `from(name, { columns })`
	 * (#1212); `query()` then returns that builder.
	 */
	query<TResult>(selectBuilder: SelectQuery<TResult>): CteQueryBuilder<TResult>;
	/**
	 * Close the chain with an insert or upsert reading one of its CTEs
	 * (#1212): the callback's `db.insert(table).from(name, { columns })` or
	 * `db.upsert(table)…`, returned as is.
	 */
	query<
		// biome-ignore lint/suspicious/noExplicitAny: any row and result type
		B extends InsertBuilder<any, any, any> | UpsertBuilder<any, any, any>,
	>(
		callback: (
			db: ClosingScopeOf<DB, Names, Current, Dynamic, Inputs, Rows>,
		) => B,
	): B;
	query<TResult = unknown>(
		callback: (
			db: ClosingScopeOf<DB, Names, Current, Dynamic, Inputs, Rows>,
		) => SelectQuery,
	): CteQueryBuilder<TResult>;
	query<TResult = unknown>(
		outer: SelectQuery<TResult> | ((db: never) => unknown),
	): unknown {
		const declarations = this.declarations();
		let builder: QueryBuilderImpl<unknown>;
		if (typeof outer === 'function') {
			const chain = this.chainSource(declarations);
			const result = (outer as (db: unknown) => unknown)(this.scope(chain));
			// A chain may end with the insert or upsert its scope created,
			// reading one of its CTEs (#1212).
			if (result instanceof InsertBuilder || result instanceof UpsertBuilder) {
				if (result.endsCteChain(chain))
					return result as unknown as CteQueryBuilder<TResult>;
				// A builder of a chain's scope that does not end this call's chain:
				// another chain, another query() call, or no CTE read.
				if (result.belongsToCteChain()) refuse(CLOSING_MUTATION_REASON);
			}
			builder = this.checkedBuilder(result, QUERY_CALLBACK_REASON);
		} else {
			builder = outer as QueryBuilderImpl<unknown>;
			this.checkSourceModel(builder);
		}
		return setReadHooks(
			new CteQueryBuilder<TResult>(
				declarations,
				builder as QueryBuilderImpl<TResult>,
				this.context.adapter,
				this.context.schemaName,
				this.context.model,
			),
			readHooksOf(this),
		);
	}

	/** The declarations before this link plus its own, which needs a source. */
	private declarations(): readonly CteDeclaration[] {
		if (this.source === undefined)
			refuse(
				`CTE '${this.cteName}' requires a source — call .fromUnnest() or .as() first`,
			);
		return [
			...this.previous,
			{
				name: this.cteName,
				source: this.source,
				...(this.indexColumnName !== undefined && {
					indexColumn: this.indexColumnName,
				}),
				...(this.materialized !== undefined && {
					materialized: this.materialized,
				}),
			},
		];
	}

	private scope(
		chain?: CteChainSource,
	): CteScope<DB, Names, Dynamic, Inputs, Rows> {
		const select = this.context.select;
		if (select === undefined)
			refuse('a callback body requires a CTE chain created by orm.withCte()');
		const mutate = this.context.mutate;
		return {
			select: (name: string) => select(name),
			...(chain !== undefined &&
				mutate !== undefined && {
					insert: (table: string) => mutate.insert(table, chain),
					upsert: (table: string) => mutate.upsert(table, chain),
				}),
		} as unknown as CteScope<DB, Names, Dynamic, Inputs, Rows>;
	}

	/** What an insert or upsert ending this chain needs from it (#1212). */
	private chainSource(declarations: readonly CteDeclaration[]): CteChainSource {
		const select = this.context.select;
		const names = declarations.map((declaration) => declaration.name);
		return {
			names,
			issueCtes: () => issueDeclarations(declarations, true).ctes,
			issueRead: (name, conditions, columns) => {
				if (select === undefined)
					refuse('a CTE read requires a chain created by orm.withCte()');
				let read = select(name).columns([
					...columns,
				]) as QueryBuilderImpl<unknown>;
				for (const condition of conditions)
					read = read.where(condition) as QueryBuilderImpl<unknown>;
				const query = read.buildRelationalReadIntent(
					'insert source',
					names,
					names,
				);
				refuseLockOnCteRead(query, names);
				return query;
			},
		};
	}

	/** A select builder of the chain's model, or a refusal. */
	private checkedBuilder(
		value: unknown,
		reason: string,
	): QueryBuilderImpl<unknown> {
		if (
			!(value instanceof QueryBuilderImpl) ||
			value.batchValuesSource !== undefined
		)
			refuse(reason);
		this.checkSourceModel(value);
		return value as QueryBuilderImpl<unknown>;
	}

	private checkSourceModel(value: QueryBuilderImpl<unknown>): void {
		if (
			this.context.model !== undefined &&
			(value.ctx.compilation?.sourceModel ?? value.ctx.model) !==
				(cteSourceModels.get(this) ?? this.context.model)
		)
			refuse(FOREIGN_MODEL_REASON);
	}
}

// ============================================================================
// CteQueryBuilder
// ============================================================================

/**
 * Result of compiling a CTE query.
 */
export interface CteDump {
	readonly sql: string;
	readonly params: readonly unknown[];
	readonly intent: CteQueryIntent;
}

/**
 * Fluent builder for executing a WITH ... SELECT query.
 *
 * Produced by `CteBuilder.query()`. It holds the declarations made before
 * `query()` was called; every builder is issued when the intent is built.
 */
export class CteQueryBuilder<TResult = unknown> {
	private readonly declarations: readonly CteDeclaration[];
	private readonly outerBuilder: QueryBuilderImpl<TResult>;
	private readonly adapter: Adapter | undefined;
	private readonly schemaName: string | undefined;
	private readonly model: ModelIR | undefined;

	constructor(
		declarations: readonly CteDeclaration[],
		outerBuilder: QueryBuilderImpl<TResult>,
		adapter?: Adapter,
		schemaName?: string,
		model?: ModelIR,
	) {
		this.declarations = declarations;
		this.outerBuilder = outerBuilder;
		this.adapter = adapter;
		this.schemaName = schemaName;
		this.model = model;
		issueValue(this, NON_SUBQUERY_BUILDER_BRAND);
	}

	/**
	 * Build the CteQueryIntent AST. Each body is issued with the names of the
	 * CTEs declared before it, the outer query with every name of the chain.
	 */
	buildIntent(): CteQueryIntent {
		const { ctes, visible } = issueDeclarations(this.declarations, false);
		const query =
			this.outerBuilder.buildRelationalReadIntent?.('CTE query', visible) ??
			this.outerBuilder.buildIntent();
		refuseLockOnCteRead(query, visible);
		return { kind: 'cteQuery', ctes, query };
	}

	private requireAdapter(): Adapter {
		return requireAdapterUtil(this.adapter, 'withCte');
	}

	private compileOptions():
		| { readonly schemaName?: string; readonly model?: ModelIR }
		| undefined {
		if (this.schemaName === undefined && this.model === undefined) {
			return undefined;
		}
		return {
			...(this.schemaName !== undefined && { schemaName: this.schemaName }),
			...(this.model !== undefined && { model: this.model }),
		};
	}

	/**
	 * Compile to SQL and return an observability dump.
	 */
	dump(): CteDump {
		const adapter = this.requireAdapter();
		const intent = this.buildIntent();
		const compileOptions = this.compileOptions();

		const compiled: CompiledQuery = adapter.compileCteQuery(
			intent,
			compileOptions,
		);

		return {
			sql: compiled.sql,
			params: compiled.parameters,
			intent,
		};
	}

	/**
	 * Execute the CTE query and return all results.
	 */
	async all(): Promise<TResult[]> {
		const adapter = this.requireAdapter();
		const intent = this.buildIntent();
		const compileOptions = this.compileOptions();
		// The hooks of the instance whose adapter executes the chain.
		return runStatementRead<TResult>({
			hooks: readHooksOf(this),
			statement: intent,
			rawIntent: intent.query,
			resultType: 'all',
			schemaName: this.schemaName,
			compile: () => adapter.compileCteQuery<TResult>(intent, compileOptions),
			execute: (compiled) =>
				executeCompiledQuery(adapter, compiled, 'withCte().all()'),
			finish: (rows, compiled) => {
				const plan = compiled.hydrationPlan;
				if (plan === undefined) return;
				const hydrator = new ResultHydrator<TResult>(
					this.outerBuilder.ctx.model,
					intent.query.from,
				);
				hydrator.hydrateIncludes(rows, plan, compiled);
			},
		});
	}

	/**
	 * Alias for all().
	 */
	execute(): Promise<TResult[]> {
		return this.all();
	}
}

function copyUnnestColumns(columns: Record<string, readonly unknown[]>) {
	return Object.freeze(
		Object.fromEntries(
			Object.entries(columns).map(([name, values]) => [
				name,
				Array.isArray(values) ? Object.freeze([...values]) : values,
			]),
		),
	);
}

/**
 * Issue each CTE with its visible predecessors. Typed sources already own
 * their outer arrays. Preserve the mutation snapshot for untyped sources.
 */
function issueDeclarations(
	declarations: readonly CteDeclaration[],
	copyArrays: boolean,
): {
	readonly ctes: (UnnestCteIntent | SimpleCteIntent)[];
	readonly visible: string[];
} {
	const ctes: (UnnestCteIntent | SimpleCteIntent)[] = [];
	const visible: string[] = [];
	for (const declaration of declarations) {
		const choice = declaration.materialized !== undefined && {
			materialized: declaration.materialized,
		};
		if (declaration.source.kind === 'unnest') {
			ctes.push({
				kind: 'unnestCte',
				name: declaration.name,
				columns:
					copyArrays && declaration.source.types === undefined
						? copyUnnestColumns(declaration.source.columns)
						: declaration.source.columns,
				...(declaration.source.types !== undefined && {
					types: declaration.source.types,
				}),
				...(declaration.indexColumn !== undefined && {
					indexColumn: declaration.indexColumn,
				}),
				...choice,
			});
		} else {
			const query = declaration.source.body.buildRelationalReadIntent(
				'CTE',
				[...visible],
				[...visible],
			);
			refuseLockOnCteRead(query, visible);
			ctes.push({
				kind: 'simpleCte',
				name: declaration.name,
				query,
				...choice,
			});
		}
		visible.push(declaration.name);
	}
	return { ctes, visible };
}

/**
 * Refuse a lock on a SELECT, nested ones included, whose FROM is a CTE
 * visible at that point: PostgreSQL does not apply it to the CTE's source
 * rows.
 */
function refuseLockOnCteRead(
	intent: QueryIntent,
	visible: readonly string[],
): void {
	if (visible.length === 0) return;
	const names = new Set(visible);
	const seen = new Set<object>();
	const visit = (value: unknown): void => {
		if (
			typeof value !== 'object' ||
			value === null ||
			seen.has(value) ||
			ArrayBuffer.isView(value) ||
			value instanceof Date
		)
			return;
		seen.add(value);
		if (Array.isArray(value)) {
			for (const item of value) visit(item);
			return;
		}
		const node = value as Record<string, unknown>;
		if (
			node.type === 'select' &&
			typeof node.lock === 'object' &&
			node.lock !== null &&
			typeof node.from === 'string' &&
			names.has(node.from) &&
			node.batchValuesSource === undefined
		)
			refuse(LOCK_REASON);
		for (const [key, child] of Object.entries(node)) {
			// A bound value is data, never a query: a JSON literal shaped like a
			// locked SELECT is not one.
			if (isBoundPayload(node, key, child)) continue;
			visit(child);
		}
	};
	visit(intent);
}

// ADR 0011: refused by name as a scalar leaf or a subquery, never planned as a
// body nor bound as a parameter (coerce.ts, toSubqueryExpression).
Object.defineProperty(CteBuilder.prototype, NON_SUBQUERY_BUILDER_BRAND, {
	value: true,
});
Object.defineProperty(CteQueryBuilder.prototype, NON_SUBQUERY_BUILDER_BRAND, {
	value: true,
});
