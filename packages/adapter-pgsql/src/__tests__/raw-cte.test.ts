/**
 * FR-8: orm.recursive() — WITH RECURSIVE CTE via explicit base/step builders.
 *
 * Tests compile to exact SQL using createPgCompileOnlyAdapter + createOrm.
 * No DB connection required.
 */

import {
	and,
	caseWhen,
	createOrm,
	createRawCteBuilder,
	eq,
	exprRef,
	fn,
	gt,
	inSubquery,
	literal,
	NotYetSupportedError,
	op,
	param,
	type RawCteQueryBuilder,
	rangeOverlaps,
	rawExists,
	ref,
	SubqueryExpression,
	schema,
	star,
	subquery,
} from '@dbsp/core';
import type { Dump, WhereIntent } from '@dbsp/types';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
	createPgAdapter as createAdapter,
	createPgCompileOnlyAdapter,
} from '../pgsql-adapter.js';
import { withMockDriverRows } from './pg-driver-fixture.js';
import { builtShape, parsedShape } from './statement-shape.js';

const createPgAdapter = withMockDriverRows(createAdapter);

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const testSchema = schema({
	symbols: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text' },
		file_id: { type: 'integer' },
	},
	symbol_parents: {
		id: { type: 'integer', primaryKey: true },
		parent_symbol_id: { type: 'integer' },
		child_symbol_id: { type: 'integer' },
	},
	categories: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text' },
		parent_id: { type: 'integer' },
	},
	chain: {
		id: { type: 'integer', primaryKey: true },
	},
	departments: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text' },
	},
	employees: {
		id: { type: 'integer', primaryKey: true },
		departmentId: ref('departments', { inverse: 'employees' }),
	},
} as const);

function buildOrm() {
	const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
	return createOrm({ model: testSchema.model, adapter });
}

describe('orm.recursive outer distinct, distinctOn and groupBy (#1319)', () => {
	const graph = schema({
		symbols: { id: { type: 'integer', primaryKey: true } },
		calls: {
			callerId: { type: 'integer', primaryKey: true },
			calleeId: { type: 'integer', primaryKey: true },
		},
	});
	const orm = createOrm({
		schema: graph,
		adapter: createPgCompileOnlyAdapter({
			model: graph.model,
			dbCasing: 'snake_case',
		}),
	});
	const body =
		'WITH RECURSIVE walk AS (SELECT symbols.id, 0 AS depth FROM symbols WHERE symbols.id = $1 UNION SELECT calls.caller_id, walk.depth + 1 AS depth FROM calls JOIN walk AS walk ON calls.callee_id = walk.id WHERE depth < $2)';
	const opaqueBody =
		'WITH RECURSIVE walk AS (SELECT symbols.* FROM symbols WHERE symbols.id = $1 UNION ALL SELECT walk.* FROM walk WHERE walk.id = $2)';
	const symbolsBody =
		'WITH RECURSIVE symbols AS (SELECT calls.caller_id, 0 AS depth FROM calls WHERE calls.callee_id = $1 UNION SELECT calls.caller_id, symbols.depth + 1 AS depth FROM calls JOIN symbols AS symbols ON calls.callee_id = symbols.caller_id WHERE depth < $2)';
	const scopedSymbolsBody =
		'WITH RECURSIVE symbols AS (SELECT calls.caller_id, 0 AS depth FROM t1.calls WHERE calls.callee_id = $1 UNION SELECT calls.caller_id, symbols.depth + 1 AS depth FROM t1.calls JOIN symbols AS symbols ON calls.callee_id = symbols.caller_id WHERE depth < $2)';

	function walk(db = orm, name = 'walk') {
		return db.recursive(name, {
			base: db
				.select('symbols')
				.where(eq('id', 42))
				.columns(['id', literal(0).as('depth')]),
			step: db
				.select('calls')
				.join(name, {
					on: eq('calls.calleeId', exprRef(`${name}.id`)),
					as: name,
				})
				.columns([
					'callerId',
					op('+', exprRef(`${name}.depth`), literal(1)).as('depth'),
				]),
			maxDepth: 3,
			unionAll: false,
		});
	}

	function symbols(db = orm) {
		return db.recursive('symbols', {
			base: db
				.select('calls')
				.where(eq('calleeId', 42))
				.columns(['callerId', literal(0).as('depth')]),
			step: db
				.select('calls')
				.join('symbols', {
					on: eq('calls.calleeId', exprRef('symbols.caller_id')),
					as: 'symbols',
				})
				.columns([
					'callerId',
					op('+', exprRef('symbols.depth'), literal(1)).as('depth'),
				]),
			maxDepth: 3,
			unionAll: false,
		});
	}

	function opaque() {
		return orm.recursive('walk', {
			base: orm.select('symbols').where(eq('id', 1)),
			step: orm.select('walk' as never).where(eq('id', 0)),
		});
	}

	function expectDump(
		builder: RawCteQueryBuilder,
		sql: string,
		params = [42, 3],
	) {
		const actual = builder.dump();
		expect(actual.sql).toBe(sql);
		expect(actual.params).toEqual(params);
	}

	it('AC1 distinct on the outer query with columns', () => {
		expectDump(
			walk().columns(['id']).distinct(),
			`${body} SELECT DISTINCT walk.id FROM walk`,
		);
	});

	it('AC1 distinct on the outer query is idempotent', () => {
		expectDump(
			walk().columns(['id']).distinct().distinct(),
			`${body} SELECT DISTINCT walk.id FROM walk`,
		);
	});

	it('AC1 distinct on the outer query without columns', () => {
		expectDump(walk().distinct(), `${body} SELECT DISTINCT walk.* FROM walk`);
	});

	it('AC2 the clauses mutate and return the builder', () => {
		const distinct = walk().columns(['id']);
		expect(distinct.distinct()).toBe(distinct);
		expectDump(distinct, `${body} SELECT DISTINCT walk.id FROM walk`);
		const distinctOn = walk().columns(['id']).orderBy('id');
		expect(distinctOn.distinctOn('id')).toBe(distinctOn);
		expectDump(
			distinctOn,
			`${body} SELECT DISTINCT ON (id) walk.id FROM walk ORDER BY walk.id ASC`,
		);
		const groupBy = walk().columns(['id']);
		expect(groupBy.groupBy(['id'])).toBe(groupBy);
		expectDump(groupBy, `${body} SELECT walk.id FROM walk GROUP BY walk.id`);
	});

	it('AC3 distinctOn replaces its list and an empty call clears it', () => {
		const ordered = () =>
			walk().columns(['id', 'depth']).orderBy('id').orderBy('depth');
		expectDump(
			ordered().distinctOn('id'),
			`${body} SELECT DISTINCT ON (id) walk.id, walk.depth FROM walk ORDER BY walk.id ASC, walk.depth ASC`,
		);
		expectDump(
			ordered().distinctOn('depth').distinctOn('id'),
			`${body} SELECT DISTINCT ON (id) walk.id, walk.depth FROM walk ORDER BY walk.id ASC, walk.depth ASC`,
		);
		expectDump(
			ordered().distinctOn('id', 'depth'),
			`${body} SELECT DISTINCT ON (id, depth) walk.id, walk.depth FROM walk ORDER BY walk.id ASC, walk.depth ASC`,
		);
		expectDump(
			walk().columns(['id']).distinctOn('id').distinctOn(),
			`${body} SELECT walk.id FROM walk`,
		);
	});

	it('AC4 groupBy appends in call order', () => {
		expectDump(
			walk()
				.columns(['id', 'depth'])
				.groupBy(['id'])
				.groupBy([])
				.groupBy(['depth']),
			`${body} SELECT walk.id, walk.depth FROM walk GROUP BY walk.id, walk.depth`,
		);
		expectDump(
			walk().columns(['id', 'depth']).groupBy(['depth', 'id']),
			`${body} SELECT walk.id, walk.depth FROM walk GROUP BY walk.depth, walk.id`,
		);
	});

	it('AC5 groupBy beside an aggregate column', () => {
		expectDump(
			walk()
				.columns(['id', fn('min', exprRef('depth')).as('minDepth')])
				.orderBy('id')
				.groupBy(['id']),
			`${body} SELECT walk.id, min(depth) AS "minDepth" FROM walk GROUP BY walk.id ORDER BY walk.id ASC`,
		);
		expectDump(
			walk()
				.columns(['id', op('+', fn('min', exprRef('depth')), param(7)).as('m')])
				.groupBy(['id']),
			`${body} SELECT walk.id, min(depth) + $3 AS m FROM walk GROUP BY walk.id`,
			[42, 3, 7],
		);
	});

	it('AC6 distinct and distinctOn combine with groupBy, where, orderBy, limit and offset', () => {
		expectDump(
			walk().columns(['id']).distinct().groupBy(['id']),
			`${body} SELECT DISTINCT walk.id FROM walk GROUP BY walk.id`,
		);
		expectDump(
			walk().columns(['id']).orderBy('id').distinctOn('id').groupBy(['id']),
			`${body} SELECT DISTINCT ON (id) walk.id FROM walk GROUP BY walk.id ORDER BY walk.id ASC`,
		);
		expectDump(
			walk()
				.columns(['id'])
				.where(gt('depth', 0))
				.orderBy('id')
				.limit(2)
				.offset(1)
				.distinct(),
			`${body} SELECT DISTINCT walk.id FROM walk WHERE walk.depth > $3 ORDER BY walk.id ASC LIMIT 2 OFFSET 1`,
			[42, 3, 0],
		);
		expectDump(
			walk().columns(['id']).distinct().distinctOn(),
			`${body} SELECT DISTINCT walk.id FROM walk`,
		);
	});

	it('AC7 DISTINCT ON does not add or reorder ORDER BY keys', () => {
		expectDump(
			walk().columns(['id', 'depth']).orderBy('depth').distinctOn('id'),
			`${body} SELECT DISTINCT ON (id) walk.id, walk.depth FROM walk ORDER BY walk.depth ASC`,
		);
		expectDump(
			walk()
				.columns(['id', 'depth'])
				.orderBy('depth', 'desc')
				.orderBy('id')
				.distinctOn('id'),
			`${body} SELECT DISTINCT ON (id) walk.id, walk.depth FROM walk ORDER BY walk.depth DESC, walk.id ASC`,
		);
	});

	it.each([
		['without schema', () => symbols(), symbolsBody],
		[
			'under withSchema',
			() => symbols(orm.withSchema('t1')),
			scopedSymbolsBody,
		],
	] as const)(
		'AC8 keys resolve against the homonymous CTE %s',
		(_, build, cte) => {
			const outer =
				'SELECT DISTINCT ON (caller_id) symbols.caller_id FROM symbols GROUP BY symbols.caller_id ORDER BY symbols.caller_id ASC';
			expectDump(
				build()
					.columns(['callerId'])
					.orderBy('callerId')
					.distinctOn('callerId')
					.groupBy(['callerId']),
				`${cte} ${outer}`,
			);
		},
	);

	it('AC8 the walk itself remains unqualified under withSchema', () => {
		expectDump(
			walk(orm.withSchema('t1')).columns(['id']).distinct(),
			'WITH RECURSIVE walk AS (SELECT symbols.id, 0 AS depth FROM t1.symbols WHERE symbols.id = $1 UNION SELECT calls.caller_id, walk.depth + 1 AS depth FROM t1.calls JOIN walk AS walk ON calls.callee_id = walk.id WHERE depth < $2) SELECT DISTINCT walk.id FROM walk',
		);

		const adapterScoped = createOrm({
			schema: graph,
			adapter: createPgCompileOnlyAdapter({
				model: graph.model,
				dbCasing: 'snake_case',
				schemaName: 't2',
			}),
		});
		expectDump(
			walk(adapterScoped).columns(['id']).distinctOn('id'),
			'WITH RECURSIVE walk AS (SELECT symbols.id, 0 AS depth FROM t2.symbols WHERE symbols.id = $1 UNION SELECT calls.caller_id, walk.depth + 1 AS depth FROM t2.calls JOIN walk AS walk ON calls.callee_id = walk.id WHERE depth < $2) SELECT DISTINCT ON (id) walk.id FROM walk',
		);
	});

	it('AC14 a CTE-qualified key names the CTE column beside a homonymous alias', () => {
		const aliased = () =>
			walk().columns([op('%', exprRef('id'), literal(2)).as('id'), 'depth']);
		expectDump(
			aliased().orderBy('walk.id').distinctOn('walk.id'),
			`${body} SELECT DISTINCT ON (walk.id) id % 2 AS id, walk.depth FROM walk ORDER BY walk.id ASC`,
		);
		expectDump(
			aliased().orderBy('id').distinctOn('id'),
			`${body} SELECT DISTINCT ON (id) id % 2 AS id, walk.depth FROM walk ORDER BY id ASC`,
		);
		expectDump(
			aliased().groupBy(['id', 'depth']),
			`${body} SELECT id % 2 AS id, walk.depth FROM walk GROUP BY walk.id, walk.depth`,
		);
		expectDump(
			walk(orm, 'select')
				.columns(['id'])
				.orderBy('select.id')
				.distinctOn('select.id')
				.groupBy(['select.id']),
			'WITH RECURSIVE "select" AS (SELECT symbols.id, 0 AS depth FROM symbols WHERE symbols.id = $1 UNION SELECT calls.caller_id, "select".depth + 1 AS depth FROM calls JOIN "select" AS "select" ON calls.callee_id = "select".id WHERE depth < $2) SELECT DISTINCT ON ("select".id) "select".id FROM "select" GROUP BY "select".id ORDER BY "select".id ASC',
		);
		const logicalAlias = () =>
			symbols().columns([
				op('%', exprRef('callerId'), literal(2)).as('callerId'),
			]);
		expectDump(
			logicalAlias().orderBy('callerId').distinctOn('callerId'),
			`${symbolsBody} SELECT DISTINCT ON (caller_id) caller_id % 2 AS "callerId" FROM symbols ORDER BY "callerId" ASC`,
		);
		expectDump(
			logicalAlias().orderBy('symbols.callerId').distinctOn('symbols.callerId'),
			`${symbolsBody} SELECT DISTINCT ON (symbols.caller_id) caller_id % 2 AS "callerId" FROM symbols ORDER BY symbols.caller_id ASC`,
		);
		const dottedAlias = () =>
			walk()
				.columns([op('%', exprRef('id'), literal(2)).as('walk.id')])
				.distinctOn('walk.id');
		expectDump(
			dottedAlias().orderBy('walk.id'),
			`${body} SELECT DISTINCT ON (walk.id) id % 2 AS "walk.id" FROM walk ORDER BY "walk.id" ASC`,
		);
		expectDump(
			dottedAlias().orderBy(exprRef('walk.id')),
			`${body} SELECT DISTINCT ON (walk.id) id % 2 AS "walk.id" FROM walk ORDER BY walk.id ASC`,
		);
	});

	it('AC9 outer intent fields follow the plain builder', () => {
		const grouped = walk()
			.columns(['id'])
			.distinct()
			.distinctOn()
			.groupBy(['id'])
			.buildIntent().query;
		expect(grouped).toMatchObject({ distinct: true, groupBy: ['id'] });
		expect(grouped).not.toHaveProperty('distinctOn');
		expect(
			Object.keys(
				walk().columns(['id']).distinctOn().groupBy([]).buildIntent().query,
			),
		).toEqual(['type', 'from', 'select']);
		expect(Object.keys(walk().columns(['id']).buildIntent().query)).toEqual([
			'type',
			'from',
			'select',
		]);

		const builder = walk()
			.columns(['id', 'depth'])
			.orderBy('id')
			.groupBy(['id'])
			.distinctOn('id');
		const first = builder.dump().intent;
		builder.groupBy(['depth']).distinctOn('depth');
		expect(first.query).toMatchObject({ groupBy: ['id'], distinctOn: ['id'] });
		expect(builder.dump().intent.query).toMatchObject({
			groupBy: ['id', 'depth'],
			distinctOn: ['depth'],
		});
		builder.distinctOn();
		expect(builder.buildIntent().query).not.toHaveProperty('distinctOn');
		expect(builder.dump().intent.query).not.toHaveProperty('distinctOn');

		const keys = ['id'];
		const independent = walk().columns(['id', 'depth']).groupBy(keys);
		keys[0] = 'depth';
		expect(independent.dump().intent.query.groupBy).toEqual(['id']);
		expectDump(
			independent,
			`${body} SELECT walk.id, walk.depth FROM walk GROUP BY walk.id`,
		);
	});

	it('AC11 distinctOn and groupBy accept column names only, and the three methods return this', () => {
		expectTypeOf<Parameters<RawCteQueryBuilder['distinctOn']>>().toEqualTypeOf<
			[...columns: string[]]
		>();
		expectTypeOf<Parameters<RawCteQueryBuilder['groupBy']>>().toEqualTypeOf<
			[columns: readonly string[]]
		>();
		interface RecursiveSubtype extends RawCteQueryBuilder {
			readonly marker: 'recursive subtype';
		}
		function typecheck(
			builder: RecursiveSubtype,
			readonlyKeys: readonly string[],
		) {
			expectTypeOf(
				builder.distinct().marker,
			).toEqualTypeOf<'recursive subtype'>();
			expectTypeOf(
				builder.distinctOn('id').marker,
			).toEqualTypeOf<'recursive subtype'>();
			expectTypeOf(
				builder.groupBy(readonlyKeys).marker,
			).toEqualTypeOf<'recursive subtype'>();
			// @ts-expect-error Model ColumnRefs do not name a CTE column.
			builder.distinctOn(orm.tables.symbols.id);
			// @ts-expect-error Model ColumnRefs do not name a CTE column.
			builder.groupBy([orm.tables.symbols.id]);
		}
		expectTypeOf(typecheck).returns.toEqualTypeOf<void>();
	});

	it.each([
		[
			'distinct before distinctOn',
			() => walk().columns(['id']).distinct().distinctOn('id'),
		],
		[
			'distinctOn before distinct',
			() => walk().columns(['id']).distinctOn('id').distinct(),
		],
	] as const)(
		'AC13 gives DISTINCT ON precedence and restores DISTINCT after clearing: %s',
		(_, build) => {
			const builder = build();
			expectDump(builder, `${body} SELECT DISTINCT ON (id) walk.id FROM walk`);
			expect(builder.buildIntent().query).toMatchObject({
				distinct: true,
				distinctOn: ['id'],
			});
			expectDump(
				builder.distinctOn(),
				`${body} SELECT DISTINCT walk.id FROM walk`,
			);
		},
	);

	it('RT1 a ColumnRef is refused in distinctOn and groupBy', () => {
		const ref = orm.tables.symbols.id as never;
		expect(() => walk().distinctOn(ref)).toThrow(
			/^Invalid distinctOn: a ColumnRef names a model table; the recursive query reads only 'walk', so use a column name$/,
		);
		expect(() => walk().groupBy([ref])).toThrow(
			/^Invalid groupBy: a ColumnRef names a model table; the recursive query reads only 'walk', so use a column name$/,
		);
	});

	it.each([
		[
			'distinctOn',
			'empty key',
			(w: RawCteQueryBuilder) => w.distinctOn('depth', ''),
		],
		[
			'distinctOn',
			'null',
			(w: RawCteQueryBuilder) => w.distinctOn('depth', null as never),
		],
		[
			'distinctOn',
			'number',
			(w: RawCteQueryBuilder) => w.distinctOn(5 as never),
		],
		[
			'groupBy',
			'empty key',
			(w: RawCteQueryBuilder) => w.groupBy(['depth', '']),
		],
		[
			'groupBy',
			'undefined',
			(w: RawCteQueryBuilder) => w.groupBy(['depth', undefined as never]),
		],
		[
			'groupBy',
			'hole',
			(w: RawCteQueryBuilder) => {
				const keys = ['depth'];
				keys.length = 2;
				return w.groupBy(keys);
			},
		],
		[
			'groupBy',
			'expression',
			(w: RawCteQueryBuilder) => w.groupBy([exprRef('id') as never]),
		],
	] as const)(
		'RT2 %s rejects %s at call time without changing the builder',
		(method, invalidKey, invoke) => {
			const builder = walk()
				.columns(['id'])
				.orderBy('id')
				.groupBy(['id'])
				.distinctOn('id');
			const advice = `(?=.*${method})(?=.*use a column name)`;
			const supported =
				invalidKey === 'expression' ? `${advice}|(?=.*#1072)` : advice;
			const message = new RegExp(
				`^(?!.*(?:or a ColumnRef|or an expression))(?:${supported})`,
				's',
			);
			expect(() => invoke(builder)).toThrow(message);
			const actual = builder.dump();
			expect(actual.sql).toBe(
				`${body} SELECT DISTINCT ON (id) walk.id FROM walk GROUP BY walk.id ORDER BY walk.id ASC`,
			);
			expect(actual.params).toEqual([42, 3]);
			expect(actual.intent.query.groupBy).toEqual(['id']);
		},
	);

	describe.each([
		['distinctOn', (w: RawCteQueryBuilder, key: string) => w.distinctOn(key)],
		['groupBy', (w: RawCteQueryBuilder, key: string) => w.groupBy([key])],
	] as const)('RT4 %s with a known projection', (_, keyBy) => {
		for (const [terminal, finish] of [
			['dump', async (query: RawCteQueryBuilder) => query.dump()],
			['all', (query: RawCteQueryBuilder) => query.all()],
			['execute', (query: RawCteQueryBuilder) => query.execute()],
		] as const) {
			it.each(['nope', 'walk.nope'])(
				`refuses %s via ${terminal}`,
				async (key) => {
					const query = keyBy(walk().columns(['id']), key);
					const message =
						"Local relation 'walk' does not project expression column 'nope'.";
					await expect(finish(query)).rejects.toMatchObject({ message });
				},
			);
		}

		it('refuses a model-only column under withSchema', () => {
			expect(() =>
				keyBy(symbols(orm.withSchema('t1')).columns(['callerId']), 'id').dump(),
			).toThrow(
				expect.objectContaining({
					message:
						"Local relation 'symbols' does not project expression column 'id'.",
				}),
			);
		});
		it('refuses the CTE name without a matching column', () => {
			expect(() => keyBy(walk().columns(['id']), 'walk').dump()).toThrow(
				expect.objectContaining({
					message:
						"Local relation 'walk' does not project expression column 'walk'.",
				}),
			);
		});
		it('refuses an outer projection alias that orderBy accepts', () => {
			const parity = walk()
				.columns([op('%', exprRef('id'), literal(2)).as('parity')])
				.orderBy('parity');
			expectDump(
				parity,
				`${body} SELECT id % 2 AS parity FROM walk ORDER BY parity ASC`,
			);
			expect(() => keyBy(parity, 'parity').dump()).toThrow(
				expect.objectContaining({
					message:
						"Local relation 'walk' does not project expression column 'parity'.",
				}),
			);
		});
	});

	it('RT4 compilation of a known key reaches the connection check', async () => {
		await expect(walk().columns(['id']).distinctOn('id').all()).rejects.toThrow(
			/^Cannot execute recursive\(\)\.all\(\): this PgAdapter was constructed without a connection\.(?=\r?\n|$)/,
		);
	});

	it('RT4 refuses a grouping qualifier outside the CTE', () => {
		expect(() => walk().columns(['id']).groupBy(['symbols.id']).dump()).toThrow(
			new Error(
				"Qualifier 'symbols' is not visible in this query. The query reads 'walk'.",
			),
		);
		expectDump(
			walk().columns(['id']).groupBy(['id']),
			`${body} SELECT walk.id FROM walk GROUP BY walk.id`,
		);
	});

	it.each([
		[
			'projection',
			(q: RawCteQueryBuilder, r: string) => q.columns([exprRef(r).as('v')]),
			'SELECT walk.depth AS v FROM walk',
		],
		[
			'projected operator',
			(q: RawCteQueryBuilder, r: string) =>
				q.columns([op('+', exprRef(r), literal(1)).as('v')]),
			'SELECT walk.depth + 1 AS v FROM walk',
		],
		[
			'ORDER BY expression',
			(q: RawCteQueryBuilder, r: string) =>
				q.columns(['id']).orderBy(exprRef(r)),
			'SELECT walk.id FROM walk ORDER BY walk.depth ASC',
		],
		[
			'ORDER BY string',
			(q: RawCteQueryBuilder, r: string) => q.columns(['id']).orderBy(r),
			'SELECT walk.id FROM walk ORDER BY walk.depth ASC',
		],
	])(
		'refuses in a %s a table that the outer query does not read (#1086)',
		(_position, build, outer) => {
			expect(() => build(walk(), 'calls.depth').dump()).toThrow(
				new Error(
					"Qualifier 'calls' is not visible in this query. The query reads 'walk'.",
				),
			);
			expectDump(build(walk(), 'walk.depth'), `${body} ${outer}`);
		},
	);

	it('RT4 emits an unknown DISTINCT ON key for an opaque projection', () => {
		expectDump(
			opaque().columns(['id']).distinctOn('nope'),
			`${opaqueBody} SELECT DISTINCT ON (nope) walk.id FROM walk`,
			[1, 0],
		);
	});

	it('RT4 emits an unknown GROUP BY key for an opaque projection', () => {
		expectDump(
			opaque().columns(['id']).groupBy(['nope']),
			`${opaqueBody} SELECT walk.id FROM walk GROUP BY walk.nope`,
			[1, 0],
		);
	});

	it('RT4 emits the CTE name as a key with an opaque projection and a computed select target', () => {
		expectDump(
			opaque()
				.columns([op('%', exprRef('id'), literal(2)).as('parity')])
				.distinctOn('walk'),
			`${opaqueBody} SELECT DISTINCT ON (walk) id % 2 AS parity FROM walk`,
			[1, 0],
		);
	});

	it('RT4 leaves an opaque outer projection alias to PostgreSQL', () => {
		expectDump(
			opaque()
				.columns([op('%', exprRef('id'), literal(2)).as('parity')])
				.orderBy('parity')
				.distinctOn('parity'),
			`${opaqueBody} SELECT DISTINCT ON (parity) id % 2 AS parity FROM walk ORDER BY parity ASC`,
			[1, 0],
		);
	});
});

/** Normalize whitespace for SQL comparison */
function ws(sql: string): string {
	return sql.replace(/\s+/g, ' ').trim();
}

function relationQuery(from = 'employees', column = 'name') {
	return {
		type: 'select' as const,
		from,
		select: {
			type: 'expressions' as const,
			columns: [
				{ kind: 'column' as const, column: 'id' },
				{
					kind: 'relationColumn' as const,
					relation: 'department',
					column,
					as: `department.${column}`,
				},
			],
		},
		include: [{ relation: 'department', strategy: 'flat' as const }],
	};
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('FR-8: orm.recursive() — WITH RECURSIVE CTE', () => {
	it('resolves a declared recursive CTE root from the physical inventory', () => {
		const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
		const result = adapter.compileCteQuery({
			kind: 'cteQuery',
			ctes: [
				{
					kind: 'rawCte',
					name: 'employee_rows',
					base: {
						type: 'select',
						from: 'employees',
						select: { type: 'all' },
					},
					step: {
						type: 'select',
						from: 'employee_rows',
						select: { type: 'all' },
					},
					unionAll: true,
				},
			],
			query: { type: 'select', from: 'employee_rows', select: { type: 'all' } },
		});

		expect(ws(result.sql)).toBe(
			'WITH RECURSIVE employee_rows AS (SELECT employees.* FROM employees UNION ALL SELECT employee_rows.* FROM employee_rows) SELECT employee_rows.* FROM employee_rows',
		);
	});

	it('plans relation paths in a recursive CTE anchor over a model table', () => {
		const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
		const result = adapter.compileCteQuery({
			kind: 'cteQuery',
			ctes: [
				{
					kind: 'rawCte',
					name: 'employee_rows',
					base: relationQuery(),
					step: {
						type: 'select',
						from: 'employee_rows',
						select: { type: 'all' },
					},
					unionAll: true,
				},
			],
			query: { type: 'select', from: 'employee_rows', select: { type: 'all' } },
		});

		expect(ws(result.sql)).toBe(
			'WITH RECURSIVE employee_rows AS (SELECT employees.id, department.name AS "department.name" FROM employees JOIN departments AS department ON employees."departmentId" = department.id UNION ALL SELECT employee_rows.* FROM employee_rows) SELECT employee_rows.* FROM employee_rows',
		);
	});

	it('plans relation paths in a recursive CTE step over a model table', () => {
		const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
		const result = adapter.compileCteQuery({
			kind: 'cteQuery',
			ctes: [
				{
					kind: 'rawCte',
					name: 'employee_rows',
					base: {
						type: 'select',
						from: 'employees',
						select: { type: 'fields', fields: ['id', 'departmentId'] },
					},
					step: relationQuery('employees', 'id'),
					unionAll: true,
				},
			],
			query: { type: 'select', from: 'employee_rows', select: { type: 'all' } },
		});

		expect(ws(result.sql)).toBe(
			'WITH RECURSIVE employee_rows AS (SELECT employees.id, employees."departmentId" FROM employees UNION ALL SELECT employees.id, department.id AS "department.id" FROM employees JOIN departments AS department ON employees."departmentId" = department.id) SELECT employee_rows.* FROM employee_rows',
		);
	});

	it('T1: basic — base + step, no maxDepth, UNION ALL (default)', () => {
		const orm = buildOrm() as any;

		const chain = orm.recursive('parent_chain', {
			base: orm.select('symbols').where(eq('id', 1)),
			step: orm.select('parent_chain'),
		});

		const dump = chain.dump();

		expect(ws(dump.sql)).toEqual(
			'WITH RECURSIVE parent_chain AS (' +
				'SELECT symbols.* FROM symbols WHERE symbols.id = $1' +
				' UNION ALL ' +
				'SELECT parent_chain.* FROM parent_chain' +
				') SELECT parent_chain.* FROM parent_chain',
		);
		expect(dump.params).toEqual([1]);
	});

	it('keeps its recursive source unqualified under a schema scope', () => {
		const orm = buildOrm() as any;
		const scoped = orm.withSchema('tenant_x');

		const dump = scoped
			.recursive('chain', {
				base: scoped.select('categories').where(eq('id', 1)),
				step: scoped.select('chain'),
			})
			.dump();

		expect(ws(dump.sql)).toEqual(
			'WITH RECURSIVE chain AS (' +
				'SELECT categories.* FROM tenant_x.categories WHERE categories.id = $1' +
				' UNION ALL ' +
				'SELECT chain.* FROM chain' +
				') SELECT chain.* FROM chain',
		);
		expect(dump.params).toEqual([1]);
	});

	it('checks the schema scope of each recursive arm', () => {
		const orm = buildOrm() as any;
		const scoped = orm.withSchema('tenant_x');
		expect(() =>
			scoped
				.recursive('chain', {
					base: orm.select('categories'),
					step: scoped.select('chain'),
				})
				.dump(),
		).toThrow(/schema scope/);
		expect(() =>
			scoped
				.recursive('chain', {
					base: scoped.select('categories'),
					step: orm.select('chain'),
				})
				.dump(),
		).toThrow(/schema scope/);
	});

	it('keeps a physical table in the anchor and its own name in the step', () => {
		const orm = (buildOrm() as any).withSchema('tenant_x');

		const dump = orm
			.recursive('chain', {
				base: orm.select('chain'),
				step: orm.select('chain'),
			})
			.dump();

		expect(ws(dump.sql)).toEqual(
			'WITH RECURSIVE chain AS (' +
				'SELECT chain.* FROM tenant_x.chain' +
				' UNION ALL ' +
				'SELECT chain.* FROM chain' +
				') SELECT chain.* FROM chain',
		);
	});

	it('T2: UNION (dedup) instead of UNION ALL', () => {
		const orm = buildOrm() as any;

		const chain = orm.recursive('cats', {
			base: orm.select('categories').where(eq('id', 5)),
			step: orm.select('cats'),
			unionAll: false,
		});

		const dump = chain.dump();

		expect(ws(dump.sql)).toContain('UNION SELECT');
		expect(ws(dump.sql)).not.toContain('UNION ALL');
		expect(dump.params).toEqual([5]);
	});

	it('T3: outer .columns() projection', () => {
		const orm = buildOrm() as any;

		const chain = orm.recursive('parent_chain', {
			base: orm.select('symbols').where(eq('id', 42)),
			step: orm.select('parent_chain'),
		});

		const dump = chain.columns(['id', 'name']).dump();

		// Outer query should SELECT only id, name
		const outerSelect = dump.sql.split(') SELECT ')[1];
		expect(outerSelect).toContain('parent_chain.id');
		expect(outerSelect).toContain('parent_chain.name');
		expect(outerSelect).not.toContain('file_id');
		expect(dump.params).toEqual([42]);
	});

	it('T3b: successive outer .where() calls combine with AND (#1063)', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('parent_chain', {
				base: orm.select('symbols').where(eq('id', 42)),
				step: orm.select('parent_chain'),
			})
			.where(eq('file_id', 7))
			.where(gt('id', 1))
			.dump();

		expect(ws(dump.sql)).toEqual(
			'WITH RECURSIVE parent_chain AS (SELECT symbols.* FROM symbols WHERE symbols.id = $1 UNION ALL SELECT parent_chain.* FROM parent_chain) SELECT parent_chain.* FROM parent_chain WHERE parent_chain.file_id = $2 AND parent_chain.id > $3',
		);
		expect(dump.params).toEqual([42, 7, 1]);
	});

	it('T4: outer .orderBy() appended to outer query', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('parent_chain', {
				base: orm.select('symbols').where(eq('id', 1)),
				step: orm.select('parent_chain'),
			})
			.columns(['id', 'name'])
			.orderBy('id')
			.dump();

		expect(ws(dump.sql)).toContain('ORDER BY parent_chain.id ASC');
	});

	it('T5: outer .orderBy() DESC', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('parent_chain', {
				base: orm.select('symbols').where(eq('id', 1)),
				step: orm.select('parent_chain'),
			})
			.orderBy('name', 'desc')
			.dump();

		expect(ws(dump.sql)).toContain('ORDER BY parent_chain.name DESC');
	});

	it('T6: outer .limit() and .offset()', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('parent_chain', {
				base: orm.select('symbols').where(eq('id', 7)),
				step: orm.select('parent_chain'),
			})
			.limit(10)
			.offset(5)
			.dump();

		expect(ws(dump.sql)).toContain('LIMIT 10');
		expect(ws(dump.sql)).toContain('OFFSET 5');
	});

	it('T7: base params are correctly offset in final output', () => {
		const orm = buildOrm() as any;

		// Base has $1 (id = rootId), outer query has no extra params
		const dump = orm
			.recursive('parent_chain', {
				base: orm.select('symbols').where(eq('id', 99)),
				step: orm.select('parent_chain'),
			})
			.dump();

		// Base param → $1; outer SELECT has no params
		expect(dump.params).toEqual([99]);
		expect(dump.sql).toContain('$1');
	});

	it('binds a tuple range in the recursive outer WHERE after the anchor parameter', () => {
		const orm = buildOrm();
		const { sql, params } = orm
			.recursive('tree', {
				base: orm
					.select('symbols')
					.columns(['id', fn('int4range', literal(1), literal(5)).as('span')])
					.where(eq('id', 99)),
				step: orm.select('tree').columns(['id', 'span']),
			})
			.where(gt('id', 3))
			.where(rangeOverlaps('span', [2, 4], 'int4range'))
			.dump();

		expect({ sql, params }).toEqual({
			sql: 'WITH RECURSIVE tree AS (SELECT symbols.id, int4range(1, 5) AS span FROM symbols WHERE symbols.id = $1 UNION ALL SELECT tree.id, tree.span FROM tree) SELECT tree.* FROM tree WHERE tree.id > $2 AND tree.span && int4range($3, $4)',
			params: [99, 3, 2, 4],
		});
	});

	it('lowers a composed predicate in a recursive outer WHERE', () => {
		const orm = buildOrm();
		const { sql, params } = orm
			.recursive('tree', {
				base: orm.select('symbols').columns(['id']).where(eq('id', 99)),
				step: orm.select('tree').columns(['id']),
			})
			.where(
				op(
					'AND',
					op('>', exprRef('id'), param(1)),
					op('<', exprRef('id'), param(4)),
				),
			)
			.dump();

		expect({ sql, params }).toEqual({
			sql: 'WITH RECURSIVE tree AS (SELECT symbols.id FROM symbols WHERE symbols.id = $1 UNION ALL SELECT tree.id FROM tree) SELECT tree.* FROM tree WHERE tree.id > $2 AND tree.id < $3',
			params: [99, 1, 4],
		});
	});

	it('T8: WITH RECURSIVE keyword is present', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('cats', {
				base: orm.select('categories').where(eq('parent_id', 1)),
				step: orm.select('cats'),
			})
			.dump();

		expect(ws(dump.sql)).toMatch(/^WITH RECURSIVE/);
	});

	it('T9: buildIntent() produces correct CteQueryIntent structure', () => {
		const orm = buildOrm() as any;

		const builder = orm.recursive('parent_chain', {
			base: orm.select('symbols').where(eq('id', 1)),
			step: orm.select('parent_chain'),
			maxDepth: 10,
			unionAll: true,
		});

		const intent = builder.buildIntent();

		expect(intent.kind).toBe('cteQuery');
		expect(intent.ctes).toHaveLength(1);
		const cte = intent.ctes[0];
		expect(cte.kind).toBe('rawCte');
		expect(cte.name).toBe('parent_chain');
		expect(cte.unionAll).toBe(true);
		expect(cte.maxDepth).toBe(10);
		expect(cte.base.from).toBe('symbols');
		expect(cte.step.from).toBe('parent_chain');
		expect(intent.query.from).toBe('parent_chain');
	});

	it('T10: step query with WHERE compiles correctly and renumbers params', () => {
		const orm = buildOrm() as any;

		// Base: WHERE id = $1 (param: rootId)
		// Step: WHERE name IS NOT NULL (no extra params)
		// Outer: no params
		const dump = orm
			.recursive('parent_chain', {
				base: orm.select('symbols').where(eq('id', 42)),
				step: orm.select('parent_chain').where(eq('name', 'foo')),
			})
			.dump();

		// Base param → $1 (42), step param → $2 ('foo')
		expect(dump.params).toEqual([42, 'foo']);
		expect(dump.sql).toContain('$1');
		expect(dump.sql).toContain('$2');
	});

	it('T11: error thrown when no adapter provided', () => {
		const orm = buildOrm() as any;

		// createRawCteBuilder is imported at top level — build without adapter
		const builder = createRawCteBuilder(
			'test',
			{
				base: orm.select('symbols'),
				step: orm.select('test'),
			},
			undefined, // no adapter
		);

		expect(() => builder.dump()).toThrow(/requires an adapter/);
	});

	it('T12: maxDepth injects WHERE "depth" < $N in step query (no prior step WHERE)', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('chain', {
				base: orm.select('categories').where(eq('parent_id', 1)),
				step: orm.select('chain'),
				maxDepth: 10,
				depthColumn: 'depth',
			})
			.dump();

		// base: $1=1 (parent_id), maxDepth: $2=10
		// step has no WHERE → depth guard becomes: WHERE depth < $2
		expect(dump.params).toEqual([1, 10]);
		expect(ws(dump.sql)).toEqual(
			'WITH RECURSIVE chain AS (' +
				'SELECT categories.* FROM categories WHERE categories.parent_id = $1' +
				' UNION ALL ' +
				'SELECT chain.* FROM chain WHERE depth < $2' +
				') SELECT chain.* FROM chain',
		);
	});

	it('quotes a depth column named binary, a keyword PostgreSQL refuses bare', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('chain', {
				base: orm.select('categories').where(eq('parent_id', 1)),
				step: orm.select('chain'),
				maxDepth: 3,
				depthColumn: 'binary',
			})
			.dump();

		expect(dump.params).toEqual([1, 3]);
		expect(ws(dump.sql)).toEqual(
			'WITH RECURSIVE chain AS (' +
				'SELECT categories.* FROM categories WHERE categories.parent_id = $1' +
				' UNION ALL ' +
				'SELECT chain.* FROM chain WHERE "binary" < $2' +
				') SELECT chain.* FROM chain',
		);
	});

	it('T13: maxDepth AND-ed with existing step WHERE clause', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('chain', {
				base: orm.select('categories').where(eq('parent_id', 1)),
				step: orm.select('chain').where(eq('name', 'active')),
				maxDepth: 5,
				depthColumn: 'depth',
			})
			.dump();

		// base: $1=1, step: $2='active', maxDepth: $3=5
		// step already has WHERE → depth guard becomes: AND depth < $3
		expect(dump.params).toEqual([1, 'active', 5]);
		expect(ws(dump.sql)).toContain('WHERE chain.name = $2 AND depth < $3');
	});

	it('T14: maxDepth without depthColumn defaults to "depth"', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('chain', {
				base: orm.select('categories').where(eq('parent_id', 2)),
				step: orm.select('chain'),
				maxDepth: 7,
				// depthColumn not specified — should default to 'depth'
			})
			.dump();

		expect(dump.params).toEqual([2, 7]);
		expect(ws(dump.sql)).toContain('WHERE depth < $2');
	});
});

// ---------------------------------------------------------------------------
// One tree per CTE statement (ADR 0012): no `$N` text is renumbered
// ---------------------------------------------------------------------------

const dollarSchema = schema({
	items: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		cost$1: { type: 'string', nullable: true },
	},
});

function dollarOrm() {
	const adapter = createPgCompileOnlyAdapter({ model: dollarSchema.model });
	// Untyped like buildOrm(): a recursive step reads the CTE name, not a model table.
	const orm = createOrm({ model: dollarSchema.model, adapter }) as any;
	return { adapter, orm };
}

/** `concat('Price: $1', <column>) = $N`: a constant holding `$1` in a WHERE. */
function priceEq(column: string) {
	return fn('concat', literal('Price: $1'), exprRef(column)).eq('Price: $1x');
}

describe('CTE composition keeps $-constants and $-identifiers (ADR 0012)', () => {
	it('AC2 simple-cte: a simple CTE after a parameterised CTE keeps its constant and column', () => {
		const { orm } = dollarOrm();

		const dump =
			orm.nql`with a as (items | where name = ${'x'} | select id), b as (items | where "cost$1" = ${'y'} | select id, "cost$1", 'Price: $1' as label) b | select id, label`.dump() as Dump;

		expect(dump.sql).toBe(
			'WITH a AS (SELECT items.id FROM items WHERE items.name = $1), b AS (SELECT items.id, items."cost$1", \'Price: $1\' AS label FROM items WHERE items."cost$1" = $2) SELECT b.id, b.label FROM b',
		);
		expect(dump.params).toEqual(['x', 'y']);
	});

	it('AC2b recursive-outer: the outer query of orm.recursive keeps its constant and column', () => {
		const { orm } = dollarOrm();

		const dump = orm
			.recursive('chain', {
				base: orm.select('items').where(eq('name', 'root')),
				step: orm.select('chain').where(eq('name', 'k')),
			})
			.where(and(eq('cost$1', 'c'), priceEq('name')))
			.dump();

		expect(dump.sql).toBe(
			'WITH RECURSIVE chain AS (SELECT items.* FROM items WHERE items.name = $1 UNION ALL SELECT chain.* FROM chain WHERE chain.name = $2) SELECT chain.* FROM chain WHERE chain."cost$1" = $3 AND concat(\'Price: $1\', chain.name) = $4',
		);
		expect(dump.params).toEqual(['root', 'k', 'c', 'Price: $1x']);
	});

	it('AC2c recursive-step: the step keeps its constant and column beside the depth guard', () => {
		const { orm } = dollarOrm();

		const filtered = orm
			.recursive('chain', {
				base: orm.select('items').where(eq('name', 'root')),
				step: orm
					.select('chain')
					.where(and(eq('cost$1', 'k'), priceEq('name'))),
				maxDepth: 3,
			})
			.dump();

		expect(filtered.sql).toBe(
			'WITH RECURSIVE chain AS (SELECT items.* FROM items WHERE items.name = $1 UNION ALL SELECT chain.* FROM chain WHERE chain."cost$1" = $2 AND concat(\'Price: $1\', chain.name) = $3 AND depth < $4) SELECT chain.* FROM chain',
		);
		expect(filtered.params).toEqual(['root', 'k', 'Price: $1x', 3]);
	});

	it("AC2c recursive-step: a step with no WHERE and a 'WHERE' constant gets a valid depth guard", () => {
		const { orm } = dollarOrm();

		const unfiltered = orm
			.recursive('chain', {
				base: orm
					.select('items')
					.columns(['id', 'name'])
					.where(eq('name', 'root')),
				step: orm
					.select('chain')
					.columns([
						'id',
						fn('concat', literal('a WHERE b $1'), exprRef('name')).as('name'),
					]),
				maxDepth: 3,
			})
			.dump();

		expect(unfiltered.sql).toBe(
			"WITH RECURSIVE chain AS (SELECT items.id, items.name FROM items WHERE items.name = $1 UNION ALL SELECT chain.id, concat('a WHERE b $1', name) AS name FROM chain WHERE depth < $2) SELECT chain.* FROM chain",
		);
		expect(unfiltered.params).toEqual(['root', 3]);
		expect(parsedShape(unfiltered.sql)).toEqual({
			sort: false,
			limit: false,
			offset: false,
			lock: false,
			with: { recursive: true, ctes: [{ name: 'chain', columns: [] }] },
		});
	});

	it('AC2d raw-cte-after-cte: a raw CTE after a parameterised CTE keeps its constant and column', () => {
		const { adapter, orm } = dollarOrm();

		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'a',
						query: orm.select('items').where(eq('name', 'x')).buildIntent(),
					},
					{
						kind: 'rawCte',
						name: 'chain',
						base: orm.select('items').where(eq('name', 'root')).buildIntent(),
						step: orm
							.select('chain')
							.where(and(eq('cost$1', 'k'), priceEq('name')))
							.buildIntent(),
						unionAll: true,
					},
				],
				query: orm.select('chain').buildIntent(),
			},
			{ model: dollarSchema.model },
		);

		expect(compiled.sql).toBe(
			'WITH RECURSIVE a AS (SELECT items.* FROM items WHERE items.name = $1), chain AS (SELECT items.* FROM items WHERE items.name = $2 UNION ALL SELECT chain.* FROM chain WHERE chain."cost$1" = $3 AND concat(\'Price: $1\', chain.name) = $4) SELECT chain.* FROM chain',
		);
		expect(compiled.parameters).toEqual(['x', 'root', 'k', 'Price: $1x']);
		const expected = {
			sort: false,
			limit: false,
			offset: false,
			lock: false,
			with: {
				recursive: true,
				ctes: [
					{ name: 'a', columns: [] },
					{ name: 'chain', columns: [] },
				],
			},
		};
		expect(parsedShape(compiled.sql)).toEqual(expected);
		expect(builtShape(compiled)).toEqual(expected);
	});
});

// ============================================================================
// ADR 0011 delivery 6: outer columns() and orderBy() leaves
// ============================================================================

describe('raw CTE outer columns and orderBy leaves (ADR 0011 delivery 6)', () => {
	const d6Db = schema({
		posts: {
			id: { type: 'integer', primaryKey: true },
			user_id: { type: 'integer' },
			score: { type: 'integer' },
		},
	});
	const orm = createOrm({
		schema: d6Db,
		adapter: createPgCompileOnlyAdapter({ model: d6Db.model }),
		suppressDxWarnings: true,
	});
	const base = orm
		.select('posts')
		.columns(['id', 'user_id', 'score'])
		.where(eq('id', 1));
	const step = orm.select('posts').columns(['id', 'user_id', 'score']);
	const rc = () => orm.recursive('tree', { base, step });
	const head =
		'WITH RECURSIVE tree AS (SELECT posts.id, posts.user_id, posts.score FROM posts WHERE posts.id = $1 UNION ALL SELECT posts.id, posts.user_id, posts.score FROM posts) ';
	const out = (dump: { sql: string; params: readonly unknown[] }) => [
		dump.sql,
		dump.params,
	];
	const notYet = (
		run: () => unknown,
		construct: string,
		position: string,
		issue: number,
	) => {
		let caught: unknown;
		try {
			run();
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(NotYetSupportedError);
		const e = caught as NotYetSupportedError;
		expect([e.construct, e.position, e.issue]).toEqual([
			construct,
			position,
			issue,
		]);
	};

	it('AC16 raw CTE expression columns and orderings', () => {
		expect(
			out(
				rc()
					.columns(['id', fn('abs', exprRef('score')).as('a')])
					.dump(),
			),
		).toEqual([`${head}SELECT tree.id, abs(score) AS a FROM tree`, [1]]);
		expect(
			out(
				rc()
					.columns([literal(1).as('one')])
					.dump(),
			),
		).toEqual([`${head}SELECT 1 AS one FROM tree`, [1]]);
		expect(
			out(
				rc()
					.orderBy(fn('abs', exprRef('score')), 'desc')
					.dump(),
			),
		).toEqual([`${head}SELECT tree.* FROM tree ORDER BY abs(score) DESC`, [1]]);
		expect(out(rc().orderBy(1, 'desc').dump())).toEqual([
			`${head}SELECT tree.* FROM tree ORDER BY 1 DESC`,
			[1],
		]);
		expect(
			out(
				rc()
					.columns(['id', ref('score')])
					.dump(),
			),
		).toEqual([`${head}SELECT tree.id, score FROM tree`, [1]]);
		expect(out(rc().columns(['id', 'score']).dump())).toEqual([
			`${head}SELECT tree.id, tree.score FROM tree`,
			[1],
		]);
		expect(out(rc().orderBy('score', 'desc').dump())).toEqual([
			`${head}SELECT tree.* FROM tree ORDER BY tree.score DESC`,
			[1],
		]);
	});

	it('RF9 raw CTE refusals: ColumnRefs, null entries, unaliased subqueries and constants, non-position orderings', () => {
		const posts = orm.tables.posts;
		const colRef = (helper: string) =>
			`Invalid ${helper}: a ColumnRef names a model table; the recursive query reads only 'tree', so use a column name or an expression`;
		expect(() => rc().columns([posts.score])).toThrow(colRef('columns'));
		expect(() => rc().orderBy(posts.score)).toThrow(colRef('orderBy'));
		const nullRefusal = (helper: string) =>
			`Invalid ${helper}: null is not an expression argument; use literal(null), param(value) or an expression`;
		expect(() => rc().columns(['id', null as never])).toThrow(
			nullRefusal('columns'),
		);
		expect(() => rc().orderBy(null as never)).toThrow(nullRefusal('orderBy'));
		expect(() => rc().columns([subquery('posts').count() as never])).toThrow(
			'Invalid columns: a subquery column needs a name; use .asExpr(alias)',
		);
		expect(() => rc().columns([5 as never])).toThrow(
			'Invalid columns: a constant column needs a name; use literal(value).as(alias) or param(value).as(alias)',
		);
		for (const [leaf, kind] of [
			[1.5, 'the number 1.5'],
			[true, 'a boolean'],
			[new Date('2024-01-01T00:00:00Z'), 'a Date'],
		] as const)
			expect(() => rc().orderBy(leaf as never)).toThrow(
				`Invalid orderBy: ${kind} does not name a column or an expression to order by`,
			);
	});

	it('AC16 bound data shaped like a query stays data in raw CTE entries', () => {
		const data = { kind: 'subquery', query: 'text' };
		expect(
			out(
				rc()
					.columns(['id', param(data).as('d')])
					.dump(),
			),
		).toEqual([`${head}SELECT tree.id, $2 AS d FROM tree`, [1, data]]);
		expect(out(rc().orderBy(param(data)).dump())).toEqual([
			`${head}SELECT tree.* FROM tree ORDER BY $2 ASC`,
			[1, data],
		]);
	});
});

describe('raw CTE outer query and default filters (#1095)', () => {
	const tables = {
		categories: {
			id: { type: 'integer', primaryKey: true },
			name: { type: 'text' },
			parent_id: { type: 'integer' },
		},
		users: {
			id: { type: 'integer', primaryKey: true },
			name: { type: 'text' },
		},
		// The CTE name, declared so the step builder type-checks (as in T12).
		chain: { id: { type: 'integer', primaryKey: true } },
	} as const;
	const db = schema(tables, undefined, {
		defaultFilters: { users: eq('id', 7) },
	});
	const orm = createOrm({
		schema: db,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
		suppressDxWarnings: true,
	});
	const off = orm.withoutDefaultFilters();
	type Orm = typeof orm;
	// The T12 shape: the injected depth guard reads a column this fixture does
	// not carry, so these rows assert compiled SQL and never execute it.
	const rc = (o: Orm = orm) =>
		o.recursive('chain', {
			base: o.select('categories').where(eq('parent_id', 1)),
			step: o.select('chain'),
			maxDepth: 3,
		});
	const HEAD =
		'WITH RECURSIVE chain AS (SELECT categories.* FROM categories WHERE categories.parent_id = $1 UNION ALL SELECT chain.* FROM chain WHERE depth < $2) ';
	const out = (d: { sql: string; params: readonly unknown[] }) => [
		d.sql,
		d.params,
	];

	it('filters an unissued subquery in the outer where through dump, buildIntent and all', async () => {
		const query = (o: Orm) =>
			rc(o).where(eq('id', subquery('users').max('id')));
		const sql = `${HEAD}SELECT chain.* FROM chain WHERE chain.id = (SELECT max(users.id) FROM users WHERE users.id = $3)`;
		expect(out(query(orm).dump())).toEqual([sql, [1, 3, 7]]);
		const compiled = createPgCompileOnlyAdapter({
			model: db.model,
		}).compileCteQuery(query(orm).buildIntent(), { model: db.model });
		expect([compiled.sql, compiled.parameters]).toEqual([sql, [1, 3, 7]]);
		const calls: unknown[][] = [];
		const pool = {
			query: async (...args: unknown[]) => {
				calls.push(args);
				return { rows: [], rowCount: 0, fields: [] };
			},
			connect: async () => {
				throw new Error('no connection in this test');
			},
			end: async () => {},
		};
		const connected = createOrm({
			schema: db,
			adapter: createPgAdapter(pool as never),
			suppressDxWarnings: true,
		});
		await query(connected as unknown as Orm).all();
		expect(calls).toHaveLength(1);
		expect(calls[0]).toEqual([
			{ text: sql, values: [1, 3, 7], rowMode: 'array' },
		]);
	});
	it('keeps issued builders in the outer query', () => {
		expect(
			out(
				rc()
					.where(eq('id', orm.select('users').max('id')))
					.dump(),
			),
		).toEqual([
			`${HEAD}SELECT chain.* FROM chain WHERE chain.id = (SELECT max(users.id) FROM users WHERE users.id = $3)`,
			[1, 3, 7],
		]);
		expect(
			out(
				rc()
					.where(eq('id', off.select('users').max('id')))
					.dump(),
			),
		).toEqual([
			`${HEAD}SELECT chain.* FROM chain WHERE chain.id = (SELECT max(users.id) FROM users)`,
			[1, 3],
		]);
		expect(
			out(
				rc()
					.columns(['id', orm.select('users').count().asExpr('n')])
					.dump(),
			),
		).toEqual([
			`${HEAD}SELECT chain.id, (SELECT count(*) FROM users WHERE users.id = $3) AS n FROM chain`,
			[1, 3, 7],
		]);
		expect(
			out(
				rc()
					.columns(['id', off.select('users').count().asExpr('n')])
					.dump(),
			),
		).toEqual([
			`${HEAD}SELECT chain.id, (SELECT count(*) FROM users) AS n FROM chain`,
			[1, 3],
		]);
		expect(
			out(rc().orderBy(orm.select('users').count().asExpr('n')).dump()),
		).toEqual([
			`${HEAD}SELECT chain.* FROM chain ORDER BY (SELECT count(*) FROM users WHERE users.id = $3) ASC`,
			[1, 3, 7],
		]);
		expect(
			out(rc().orderBy(off.select('users').count().asExpr('n')).dump()),
		).toEqual([
			`${HEAD}SELECT chain.* FROM chain ORDER BY (SELECT count(*) FROM users) ASC`,
			[1, 3],
		]);
	});
	it('keeps a builder issued by an ORM over another schema object', () => {
		const otherDb = schema(tables, undefined, {
			defaultFilters: { users: eq('id', 11) },
		});
		const other = createOrm({
			schema: otherDb,
			adapter: createPgCompileOnlyAdapter({ model: otherDb.model }),
			suppressDxWarnings: true,
		});
		expect(
			out(
				rc()
					.where(eq('id', other.select('users').max('id')))
					.dump(),
			),
		).toEqual([
			`${HEAD}SELECT chain.* FROM chain WHERE chain.id = (SELECT max(users.id) FROM users WHERE users.id = $3)`,
			[1, 3, 11],
		]);
	});
	it('reads unfiltered after withoutDefaultFilters', () => {
		expect(
			out(
				rc(off)
					.where(eq('id', subquery('users').max('id')))
					.dump(),
			),
		).toEqual([
			`${HEAD}SELECT chain.* FROM chain WHERE chain.id = (SELECT max(users.id) FROM users)`,
			[1, 3],
		]);
	});
	it('keeps unissued subqueries over unfiltered tables', () => {
		expect(
			out(
				rc()
					.where(eq('id', subquery('categories').max('id')))
					.dump(),
			),
		).toEqual([
			`${HEAD}SELECT chain.* FROM chain WHERE chain.id = (SELECT max(categories.id) FROM categories)`,
			[1, 3],
		]);
	});
	describe('unissued subqueries in outer columns and orderBy', () => {
		const exist = () =>
			caseWhen(
				rawExists(new SubqueryExpression({ type: 'select', from: 'users' })),
				literal(1),
			).else(literal(0));
		// Each form reads the filtered table `users`: [build, SQL with `<f>` where
		// the filter predicate goes].
		const forms: readonly [
			string,
			(o: Orm) => { dump(): Dump },
			(filter: (qualifier: string, glue: string) => string) => string,
		][] = [
			[
				'a column',
				(o) => rc(o).columns(['id', subquery('users').count().asExpr('n')]),
				(f) =>
					`SELECT chain.id, (SELECT count(*) FROM users${f('users', ' WHERE ')}) AS n FROM chain`,
			],
			[
				'an ordering',
				(o) => rc(o).orderBy(subquery('users').count()),
				(f) =>
					`SELECT chain.* FROM chain ORDER BY (SELECT count(*) FROM users${f('users', ' WHERE ')}) ASC`,
			],
			[
				'an operator operand',
				(o) =>
					rc(o).columns([
						'id',
						op('+', exprRef('id'), subquery('users').count()).as('m'),
					]),
				(f) =>
					`SELECT chain.id, id + (SELECT count(*) FROM users${f('users', ' WHERE ')}) AS m FROM chain`,
			],
			[
				'a CASE condition',
				(o) => rc(o).columns(['id', exist().as('f')]),
				(f) =>
					`SELECT chain.id, CASE WHEN EXISTS (SELECT 1 FROM users AS users_sq${f('users_sq', ' WHERE ')}) THEN 1 ELSE 0 END AS f FROM chain`,
			],
			[
				'an IN body',
				(o) =>
					rc(o).columns([
						'id',
						caseWhen(
							inSubquery('id', subquery('users').select('id')),
							literal(1),
						)
							.else(literal(0))
							.as('f'),
					]),
				(f) =>
					`SELECT chain.id, CASE WHEN chain.id = ANY (SELECT users_subq_0.id FROM users AS users_subq_0${f('users_subq_0', ' WHERE ')}) THEN 1 ELSE 0 END AS f FROM chain`,
			],
			[
				'an aggregate FILTER',
				(o) =>
					rc(o).columns([
						fn('count', star())
							.filter(
								rawExists(
									new SubqueryExpression({ type: 'select', from: 'users' }),
								),
							)
							.as('n'),
					]),
				(f) =>
					`SELECT count(*) FILTER (WHERE EXISTS (SELECT 1 FROM users AS users_sq${f('users_sq', ' WHERE ')})) AS n FROM chain`,
			],
			[
				'a CASE ordering',
				(o) => rc(o).orderBy(exist()),
				(f) =>
					`SELECT chain.* FROM chain ORDER BY CASE WHEN EXISTS (SELECT 1 FROM users AS users_sq${f('users_sq', ' WHERE ')}) THEN 1 ELSE 0 END ASC`,
			],
		];
		const plainDb = schema(tables);
		const plain = createOrm({
			schema: plainDb,
			adapter: createPgCompileOnlyAdapter({ model: plainDb.model }),
			suppressDxWarnings: true,
		}) as unknown as Orm;
		it.each(forms)('filters %s under the filtered ORM', (_name, build, sql) => {
			expect(out(build(orm).dump())).toEqual([
				`${HEAD}${sql((qualifier, glue) => `${glue}${qualifier}.id = $3`)}`,
				[1, 3, 7],
			]);
		});
		it.each(forms)(
			'leaves %s unfiltered without a filter and after an opt-out',
			(_name, build, sql) => {
				for (const o of [plain, off])
					expect(out(build(o).dump())).toEqual([
						`${HEAD}${sql(() => '')}`,
						[1, 3],
					]);
			},
		);
		it('keeps the policy of an issued builder for the bodies it holds', () => {
			expect(
				out(
					rc()
						.columns([
							'id',
							orm
								.select('categories')
								.where(
									rawExists(
										new SubqueryExpression({ type: 'select', from: 'users' }),
									),
								)
								.count()
								.asExpr('n'),
						])
						.dump(),
				),
			).toEqual([
				`${HEAD}SELECT chain.id, (SELECT count(*) FROM categories WHERE EXISTS (SELECT 1 FROM users AS users_sq WHERE users_sq.id = $3)) AS n FROM chain`,
				[1, 3, 7],
			]);
		});
	});
	it('filters a subquery used as a range bound in a step body', () => {
		const ranged = schema(
			{
				users: { id: { type: 'integer', primaryKey: true }, name: 'text' },
				posts: {
					id: { type: 'integer', primaryKey: true },
					score: 'integer',
					span: { type: 'int4range' },
				},
			},
			undefined,
			{ defaultFilters: { users: eq('id', 7) } },
		);
		const form = createOrm({
			schema: ranged,
			adapter: createPgCompileOnlyAdapter({ model: ranged.model }),
			suppressDxWarnings: true,
		});
		expect(
			out(
				form
					.recursive('tree', {
						base: form.select('posts').columns(['id', 'score', 'span']),
						step: form
							.select('tree' as never)
							.columns(['id', 'score', 'span'])
							.where(
								rawExists(
									new SubqueryExpression({
										type: 'select',
										from: 'posts',
										where: rangeOverlaps('span', {
											lower: subquery('users').max('id'),
											upper: 6,
										}),
									}),
								),
							),
					})
					.dump(),
			),
		).toEqual([
			"WITH RECURSIVE tree AS (SELECT posts.id, posts.score, posts.span FROM posts UNION ALL SELECT tree.id, tree.score, tree.span FROM tree WHERE EXISTS (SELECT 1 FROM posts AS posts_sq WHERE posts_sq.span && int4range((SELECT max(users.id) FROM users WHERE users.id = $1), $2, '[)'))) SELECT tree.* FROM tree",
			[7, 6],
		]);
	});
	it('checks an outer condition whose metadata points back at it', () => {
		const cond = {
			kind: 'comparison',
			field: 'id',
			operator: 'eq',
			value: 1,
		} as Record<string, unknown>;
		cond.meta = { cond };
		expect(
			out(
				rc()
					.where(cond as unknown as WhereIntent)
					.dump(),
			),
		).toEqual([
			`${HEAD}SELECT chain.* FROM chain WHERE chain.id = $3`,
			[1, 3, 1],
		]);
		expect(() =>
			rc().columns([
				'id',
				caseWhen(cond as unknown as WhereIntent, literal(1))
					.else(literal(0))
					.as('f'),
			]),
		).not.toThrow();
	});
	it('treats a FROM naming the CTE as the local source', () => {
		expect(
			out(
				orm
					.recursive('users', {
						base: orm.select('categories'),
						step: off.select('users'),
						maxDepth: 2,
					})
					.where(eq('id', subquery('users').max('id')))
					.dump(),
			),
		).toEqual([
			'WITH RECURSIVE users AS (SELECT categories.* FROM categories UNION ALL SELECT users.* FROM users WHERE depth < $1) SELECT users.* FROM users WHERE users.id = (SELECT max(users_1.id) FROM users AS users_1)',
			[2],
		]);
	});
	it('keeps base and step policies', () => {
		// The opted-out base reads a table the schema filters.
		const filteredDb = schema(tables, undefined, {
			defaultFilters: { users: eq('id', 7), categories: eq('parent_id', 9) },
		});
		const filtered = createOrm({
			schema: filteredDb,
			adapter: createPgCompileOnlyAdapter({ model: filteredDb.model }),
			suppressDxWarnings: true,
		});
		expect(
			out(
				filtered
					.recursive('chain', {
						base: filtered.withoutDefaultFilters().select('categories'),
						step: filtered.select('chain'),
						maxDepth: 3,
					})
					.dump(),
			),
		).toEqual([
			'WITH RECURSIVE chain AS (SELECT categories.* FROM categories UNION ALL SELECT chain.* FROM chain WHERE depth < $1) SELECT chain.* FROM chain',
			[3],
		]);
		expect(
			out(
				orm
					.recursive('chain', {
						base: off.select('categories'),
						step: orm.select('chain'),
						maxDepth: 3,
					})
					.dump(),
			),
		).toEqual([
			'WITH RECURSIVE chain AS (SELECT categories.* FROM categories UNION ALL SELECT chain.* FROM chain WHERE depth < $1) SELECT chain.* FROM chain',
			[3],
		]);
		expect(
			out(
				orm
					.recursive('chain', {
						base: orm.select('categories').where(eq('parent_id', 1)),
						step: off
							.select('chain')
							.where(eq('id', subquery('users').max('id'))),
						maxDepth: 3,
					})
					.dump(),
			),
		).toEqual([
			'WITH RECURSIVE chain AS (SELECT categories.* FROM categories WHERE categories.parent_id = $1 UNION ALL SELECT chain.* FROM chain WHERE chain.id = (SELECT max(users.id) FROM users) AND depth < $2) SELECT chain.* FROM chain',
			[1, 3],
		]);
		// A filtered step filters its unissued scan.
		expect(
			out(
				orm
					.recursive('chain', {
						base: orm.select('categories').where(eq('parent_id', 1)),
						step: orm
							.select('chain')
							.where(eq('id', subquery('users').max('id'))),
						maxDepth: 3,
					})
					.dump(),
			),
		).toEqual([
			'WITH RECURSIVE chain AS (SELECT categories.* FROM categories WHERE categories.parent_id = $1 UNION ALL SELECT chain.* FROM chain WHERE chain.id = (SELECT max(users.id) FROM users WHERE users.id = $2) AND depth < $3) SELECT chain.* FROM chain',
			[1, 7, 3],
		]);
	});
});
