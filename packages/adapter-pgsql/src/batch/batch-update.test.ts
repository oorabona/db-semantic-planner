/**
 * Batch UPDATE via unnest FROM tests — BATCH-001 Block 3
 *
 * Verifies the compileBatchUpdate strategy:
 *   UPDATE "table" SET "col" = t."col"
 *   FROM (SELECT pg_catalog.unnest(CAST($1 AS type[])) AS "match_col", pg_catalog.unnest(CAST($2 AS type[])) AS "col") AS t
 *   WHERE "table"."match_col" = t."match_col"
 *   [RETURNING ...]
 */

import {
	caseWhen,
	createOrm,
	eq,
	InvalidOperationError,
	literal,
	outerRef,
	param,
	ref,
	schema,
	sql,
	subquery,
} from '@dbsp/core';
import { rebuildCompiledQuery } from '@dbsp/types/adapter-sdk';
import { describe, expect, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';
import { stringMutationOrm } from '../test-compat/issue-441.js';

// ---------------------------------------------------------------------------
// Shared ORM helper
// ---------------------------------------------------------------------------

const batchSchema = schema({
	calls: {
		id: { type: 'integer', primaryKey: true },
		callee_id: 'integer',
		confidence: 'number',
		kind: 'text',
	},
	org_memberships: {
		org_id: { type: 'integer', primaryKey: true },
		user_id: { type: 'integer', primaryKey: true },
		role: 'text',
	},
} as const);

function createBatchAdapter() {
	return createPgCompileOnlyAdapter({ model: batchSchema.model });
}

function makeOrm() {
	return stringMutationOrm(
		createOrm({
			schema: batchSchema,
			adapter: createBatchAdapter(),
		}),
	);
}

// ---------------------------------------------------------------------------
// SC-05: Basic batch update
// ---------------------------------------------------------------------------
describe('SC-05: basic batch update', () => {
	it('counts the inferred JSON array against the final bind limit', {
		timeout: 20_000,
	}, () => {
		const model = schema({ docs: { id: 'integer', doc: 'json' } });
		const orm = createOrm({
			schema: model,
			adapter: createPgCompileOnlyAdapter(),
		});
		const compile = (length: number) =>
			orm
				.update('docs')
				.batchSet('id', [{ id: 1, doc: '{ "n": 2 }' }])
				.where({
					kind: 'or',
					conditions: Array.from({ length }, (_, value) => ({
						kind: 'comparison',
						field: 'id',
						operator: 'eq',
						value: { kind: 'param', value },
					})),
				})
				.dump();
		const admitted = compile(65_533);
		expect(admitted.params).toHaveLength(65_535);
		expect(admitted.params.slice(-2)).toStrictEqual([[1], ['{ "n": 2 }']]);
		expect(admitted.sql).toContain('ARRAY[(NULL::"docs").doc] ELSE $65535 END');
		expect(() => compile(65_534)).toThrow(
			'Invalid ParamRef: ParamRef.number exceeds maximum (65535), got: 65536',
		);
	});

	it('generates correct SQL for two rows', () => {
		const adapter = createBatchAdapter();
		const result = adapter.compileBatchUpdate({
			type: 'batchUpdate',
			table: 'calls',
			matchColumns: ['id'],
			updates: [
				{ id: 10, callee_id: 42 },
				{ id: 20, callee_id: 43 },
			],
		});

		expect(result.sql).toEqual(
			'UPDATE calls SET callee_id = t.callee_id FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS callee_id) AS t WHERE calls.id OPERATOR(pg_catalog.=) t.id',
		);
		expect(result.parameters).toEqual([
			[10, 20],
			[42, 43],
		]);
	});

	it('transposes values correctly to column arrays', () => {
		const adapter = createBatchAdapter();
		const result = adapter.compileBatchUpdate({
			type: 'batchUpdate',
			table: 'calls',
			matchColumns: ['id'],
			updates: [
				{ id: 1, callee_id: 100 },
				{ id: 2, callee_id: 200 },
				{ id: 3, callee_id: 300 },
			],
		});

		expect(result.parameters).toHaveLength(2);
		expect(result.parameters[0]).toEqual([1, 2, 3]);
		expect(result.parameters[1]).toEqual([100, 200, 300]);
	});

	it('carries plain records whole, including records that resemble expressions', () => {
		const adapter = createBatchAdapter();
		const literalShaped = { kind: 'literal', value: 'x' };
		const carried = adapter.compileBatchUpdate({
			type: 'batchUpdate',
			table: 'calls',
			matchColumns: ['id'],
			updates: [
				{ id: 1, callee_id: literalShaped },
				{ id: 2, callee_id: 5 },
			],
		});
		expect(carried.parameters).toEqual([
			[1, 2],
			[literalShaped, 5],
		]);

		expect(
			batchOn('jsonb').compileBatchUpdate({
				type: 'batchUpdate',
				table: 't',
				matchColumns: ['k'],
				updates: [
					{ k: 1, v: { kind: 'param', value: 7 } },
					{ k: 2, v: { kind: 'ref', column: 'k', outer: true } },
				],
			}).parameters,
		).toEqual([
			[1, 2],
			[
				{ kind: 'param', value: 7 },
				{ kind: 'ref', column: 'k', outer: true },
			],
		]);
	});
});

// ---------------------------------------------------------------------------
// SC-06: Mixed scalar + array
// ---------------------------------------------------------------------------
describe('SC-06: mixed scalar + array SET', () => {
	it('includes both t."col" refs and scalar params', () => {
		const adapter = createBatchAdapter();
		const result = adapter.compileBatchUpdate({
			type: 'batchUpdate',
			table: 'calls',
			matchColumns: ['id'],
			updates: [
				{ id: 10, callee_id: 42 },
				{ id: 20, callee_id: 43 },
			],
			scalarSet: { confidence: 0.85 },
		});

		// Array column from unnest
		expect(result.sql).toContain('t.callee_id');
		// Scalar column
		expect(result.sql).toContain('confidence');
		expect(result.sql).toContain('$3');
		// Scalar param is third
		expect(result.parameters).toHaveLength(3);
		expect(result.parameters[2]).toBe(0.85);
	});

	it('via builder chain: .batchSet() + .set()', () => {
		const orm = makeOrm();

		const result = orm
			.update('calls')
			.batchSet('id', [
				{ id: 10, callee_id: 42 },
				{ id: 20, callee_id: 43 },
			])
			.set({ confidence: 0.85 })
			.dump();

		expect(result.sql).toContain('t.callee_id');
		expect(result.sql).toContain('confidence');
		expect(result.params[2]).toBe(0.85);
	});

	it('keeps array-valued scalar SET columns out of the unnest refusal', () => {
		const model = schema({
			calls: {
				id: { type: 'integer', primaryKey: true },
				callee_id: 'integer',
				tags: 'text',
			},
		}).model;
		const tags = model
			.getTable('calls')
			?.columns.find((column) => column.name === 'tags');
		if (!tags) throw new Error('Expected calls.tags in the schema model');
		(tags as { originalDbType?: string }).originalDbType = 'text[]';
		const orm = stringMutationOrm(
			createOrm({
				model,
				adapter: createPgCompileOnlyAdapter({ model }),
			}),
		);

		const result = orm
			.update('calls')
			.batchSet('id', [{ id: 10, callee_id: 42 }])
			.set({ tags: ['a', 'b'] } as never)
			.dump();

		expect(result.sql).toBe(
			'UPDATE calls SET callee_id = t.callee_id,tags = $3 FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS callee_id) AS t WHERE calls.id OPERATOR(pg_catalog.=) t.id',
		);
		expect(result.params).toEqual([[10], [42], ['a', 'b']]);
	});

	it('still refuses array-typed columns that are unnested', () => {
		const model = schema({
			calls: {
				id: { type: 'integer', primaryKey: true },
				tags: 'text',
			},
		}).model;
		const tags = model
			.getTable('calls')
			?.columns.find((column) => column.name === 'tags');
		if (!tags) throw new Error('Expected calls.tags in the schema model');
		(tags as { originalDbType?: string }).originalDbType = 'text[]';
		const orm = stringMutationOrm(
			createOrm({
				model,
				adapter: createPgCompileOnlyAdapter({ model }),
			}),
		);

		expect(() =>
			orm
				.update('calls')
				.batchSet('id', [{ id: 10, tags: ['a', 'b'] } as never])
				.dump(),
		).toThrow('Batch mutation of array-typed column');
	});
});

describe('batchSet refuses repeated match keys (#1136)', () => {
	const adapter = createBatchAdapter();
	const compile = (
		matchColumns: string[],
		updates: Record<string, unknown>[],
	) =>
		adapter.compileBatchUpdate({
			type: 'batchUpdate',
			table: 'org_memberships',
			matchColumns,
			updates,
		});

	it('refuses two rows with the same single or composite key', () => {
		expect(() =>
			compile(
				['org_id'],
				[
					{ org_id: 1, role: 'a' },
					{ org_id: 2, role: 'b' },
					{ org_id: 1, role: 'c' },
				],
			),
		).toThrow(
			'Invalid update: batchSet rows 0 and 2 have the same match key (org_id); the UPDATE would apply one of them in no defined order: merge them, or split the batch',
		);
		expect(() =>
			compile(
				['org_id', 'user_id'],
				[
					{ org_id: 1, user_id: 7, role: 'a' },
					{ org_id: 1, user_id: 7, role: 'b' },
				],
			),
		).toThrow(
			'Invalid update: batchSet rows 0 and 1 have the same match key (org_id, user_id); the UPDATE would apply one of them in no defined order: merge them, or split the batch',
		);
	});

	it('compares string, bigint, boolean, date and binary keys by value', () => {
		const cases: [string, unknown, unknown][] = [
			['text', 'k1', 'k1'],
			['int8', 10n, 10n],
			['boolean', true, true],
			['timestamptz', new Date(0), new Date(0)],
			['bytea', Buffer.from([1, 2]), Uint8Array.of(1, 2)],
		];
		for (const [type, first, second] of cases) {
			expect(() =>
				batchOn(type).compileBatchUpdate({
					type: 'batchUpdate',
					table: 't',
					matchColumns: ['v'],
					updates: [
						{ v: first, w: 'a' },
						{ v: second, w: 'b' },
					],
				}),
			).toThrow(
				'Invalid update: batchSet rows 0 and 1 have the same match key (v); the UPDATE would apply one of them in no defined order: merge them, or split the batch',
			);
		}
		const ab = Buffer.from('ab');
		const cd = Buffer.from('cd');
		expect(
			batchOn('bytea').compileBatchUpdate({
				type: 'batchUpdate',
				table: 't',
				matchColumns: ['v'],
				updates: [
					{ v: ab, w: 'a' },
					{ v: cd, w: 'b' },
				],
			}).parameters,
		).toEqual([
			[ab, cd],
			['a', 'b'],
		]);
	});

	it('keeps distinct composite keys that share a component', () => {
		expect(
			compile(
				['org_id', 'user_id'],
				[
					{ org_id: 1, user_id: 7, role: 'a' },
					{ org_id: 1, user_id: 8, role: 'b' },
				],
			).parameters,
		).toEqual([
			[1, 1],
			[7, 8],
			['a', 'b'],
		]);
	});
});

// ---------------------------------------------------------------------------
// SC-07: Batch update with RETURNING
// ---------------------------------------------------------------------------
describe('batchSet keeps its array casts (ADR 0011 delivery 4)', () => {
	it('batchSet keeps its array casts', () => {
		// The INSERT element types apply to batch columns, match columns included.
		const typed = schema({
			c: {
				id: { type: 'integer', primaryKey: true },
				ts: { type: 'timestamp', dbType: 'timestamp', nullable: true },
				j: { type: 'json', dbType: 'json', nullable: true },
				n: { type: 'number', nullable: true },
				f: { type: 'decimal', dbType: 'float(24)', nullable: true },
				g: { type: 'decimal', dbType: 'float(25)', nullable: true },
			},
		});
		const orm = createOrm({
			schema: typed,
			adapter: createPgCompileOnlyAdapter({ model: typed.model }),
		});
		const row = { ts: null, j: null, n: null, f: null, g: null };
		const guards = [
			'CAST($2 AS pg_catalog.timestamp[])',
			'CAST($3 AS json[])',
			'CAST($4 AS pg_catalog.int4[])',
			'CAST($5 AS pg_catalog.float4[])',
			'CAST($6 AS pg_catalog.float8[])',
		].map(
			(array) =>
				`CASE WHEN NOT (EXISTS (SELECT 1 FROM (SELECT pg_catalog.unnest(${array}) AS value, pg_catalog.generate_subscripts(${array}, 1) AS position) AS bound_cells WHERE pg_catalog.get_bit('xC'::pg_catalog.varbit, position OPERATOR(pg_catalog.-) 1) OPERATOR(pg_catalog.=) 1 AND value IS DISTINCT FROM NULL)) THEN true ELSE CAST(pg_catalog.concat('update c: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(${array})) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END`,
		);
		expect(
			orm
				.update('c')
				.batchSet('id', [
					{ id: 1, ...row },
					{ id: 2, ...row },
				])
				.dump().sql,
		).toBe(
			`UPDATE c SET ts = t.ts,j = t.j,n = t.n,f = t.f,g = t.g FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.timestamp[])) AS ts, pg_catalog.unnest(CAST($3 AS json[])) AS j, pg_catalog.unnest(CAST($4 AS pg_catalog.int4[])) AS n, pg_catalog.unnest(CAST($5 AS pg_catalog.float4[])) AS f, pg_catalog.unnest(CAST($6 AS pg_catalog.float8[])) AS g WHERE ${guards.join(' AND ')}) AS t WHERE c.id OPERATOR(pg_catalog.=) t.id`,
		);
		expect(
			orm
				.update('c')
				.batchSet('id', [
					{ id: 1, ...row },
					{ id: 2, ...row },
				])
				.dump().params,
		).toEqual([
			[1, 2],
			[null, null],
			[null, null],
			[null, null],
			[null, null],
			[null, null],
		]);
		const at = new Date('2024-01-01T12:00:00Z');
		expect(
			orm
				.update('c')
				.batchSet('ts', [{ ts: at, n: 1 }])
				.dump().sql,
		).toBe(
			'UPDATE c SET n = t.n FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.timestamp[])) AS ts, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS n) AS t WHERE c.ts OPERATOR(pg_catalog.=) t.ts',
		);
		expect(
			orm
				.update('c')
				.batchSet('ts', [{ ts: at, n: 1 }])
				.dump().params,
		).toEqual([[at], [1]]);
	});
});

/** A compile-only adapter over `t(k integer, v <type>, w text)`. */
function batchOn(type: string) {
	const model = schema({
		t: {
			k: { type: 'integer', primaryKey: true, nullable: true },
			k2: { type: 'integer', nullable: true },
			v: { type: 'text', dbType: type, nullable: true },
			w: { type: 'text', nullable: true },
		},
	}).model;
	return createPgCompileOnlyAdapter({ model });
}

describe('batchSet cells are plain values a column array carries (#1089)', () => {
	const compile = (
		updates: Record<string, unknown>[],
		matchColumns: string[] = ['k'],
		type = 'text',
		scalarSet?: Record<string, unknown>,
	) =>
		batchOn(type).compileBatchUpdate({
			type: 'batchUpdate',
			table: 't',
			matchColumns,
			updates,
			...(scalarSet && { scalarSet }),
		});
	const refusal = (fn: () => unknown) => {
		try {
			fn();
		} catch (error) {
			expect(error).toBeInstanceOf(InvalidOperationError);
			return (error as Error).message;
		}
		throw new Error('expected a refusal');
	};

	it('carries a NULL assignment cell', () => {
		const result = compile(
			[
				{ k: 1, w: null },
				{ k: 2, w: 'x' },
			],
			['k'],
		);
		expect(result.parameters).toEqual([
			[1, 2],
			[null, 'x'],
		]);
	});

	it('carries JSON text cells in a json column', () => {
		const result = compile(
			[
				{ k: 1, v: JSON.stringify([10, 11]) },
				{ k: 2, v: JSON.stringify([20, 21]) },
			],
			['k'],
			'json',
		);
		expect(result.sql).toBe(
			'UPDATE t SET v = t1.v FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS k, pg_catalog.unnest(CAST($2 AS json[])) AS v) AS t1 WHERE t.k OPERATOR(pg_catalog.=) t1.k',
		);
		expect(result.parameters).toEqual([
			[1, 2],
			['[10,11]', '[20,21]'],
		]);
	});

	// `batchOn('jsonb')` declares logical type text over jsonb: the json
	// predicate keeps the array, so the cell is refused (#1135, D1).
	it('refuses an array cell in a batchSet row', () => {
		expect(
			refusal(() =>
				compile(
					[
						{ k: 1, v: [10, 11] },
						{ k: 2, v: [20, 21] },
					],
					['k'],
					'jsonb',
				),
			),
		).toBe(
			"Invalid update: batchSet row 0 column 'v' is an array; pass a value the column type accepts",
		);
	});

	it('refuses expression and param() cells in a batchSet row', () => {
		const orm = createOrm({
			schema: batchSchema,
			adapter: createBatchAdapter(),
		});
		const cases: [unknown, string][] = [
			[literal(7), 'an expression'],
			[ref('k'), 'ref()'],
			[param(6), 'an expression'],
			[outerRef('k'), 'outerRef()'],
			[orm.tables.calls.id, 'a ColumnRef'],
			[subquery('calls').select('id').build(), 'a SubqueryExpression'],
			[subquery('calls'), 'a query builder'],
			[caseWhen(eq('k', 1), literal('x')), 'an unfinished caseWhen()'],
			[orm.select('calls'), 'a query builder'],
		];
		const remedy = (word: string) =>
			word === 'outerRef()'
				? 'outerRef() reads an enclosing query, which a batch row does not have; pass the value, or JSON.stringify(document) for JSON data'
				: word === 'an unfinished caseWhen()'
					? 'batch cells are plain values; complete it with .else(value) and use set() per row'
					: 'batch cells are plain values; use set() per row';
		for (const [cell, word] of cases) {
			expect(refusal(() => compile([{ k: 1, w: cell }]))).toBe(
				`Invalid update: batchSet row 0 column 'w' is ${word}; ${remedy(word)}`,
			);
		}
	});

	it('refuses accessor and class-instance cells', () => {
		class Point {
			toPostgres() {
				return '(1,1)';
			}
		}
		expect(
			refusal(() =>
				compile([
					{
						k: 1,
						w: {
							get v() {
								return 1;
							},
						},
					},
				]),
			),
		).toBe(
			"Invalid update: batchSet row 0 column 'w' is an object with an accessor property; pass a string",
		);
		expect(refusal(() => compile([{ k: 1, w: new Point() }]))).toBe(
			"Invalid update: batchSet row 0 column 'w' is a class instance; pass a string",
		);
	});

	it('classifies and transposes the same extracted cell', () => {
		let reads = 0;
		const row = { k: 1 } as Record<string, unknown>;
		Object.defineProperty(row, 'w', {
			enumerable: true,
			get: () => (reads++ === 0 ? 'valid' : ['uncarried']),
		});
		const result = compile([row]);
		expect(reads).toBe(1);
		expect(result.parameters).toEqual([[1], ['valid']]);
	});

	it('refuses a sql() cell in a batchSet row', () => {
		expect(refusal(() => compile([{ k: 1, w: sql('3') }]))).toBe(
			"Invalid update: batchSet row 0 column 'w' is a sql() marker; batch cells are plain values; use set() per row",
		);
	});

	it('refuses a batchSet on a box column', () => {
		const message =
			"Invalid update: batchSet column 'v' has type box, whose array form an unnest column cannot carry; update those rows with set()";
		expect(
			refusal(() => compile([{ k: 1, v: '(1,1),(0,0)' }], ['k'], 'box')),
		).toBe(message);
		expect(
			refusal(() =>
				compile([{ v: '(1,1),(0,0)', w: 'a' }], ['v'], 'box', {
					v: '(2,2),(0,0)',
				}),
			),
		).toBe(message);
		const setOnly = compile([{ k: 1, w: 'a' }], ['k'], 'box', {
			v: '(1,1),(0,0)',
		});
		expect(setOnly.sql).toBe(
			'UPDATE t SET w = t1.w,v = $3 FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS k, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS w) AS t1 WHERE t.k OPERATOR(pg_catalog.=) t1.k',
		);
		expect(setOnly.parameters).toEqual([[1], ['a'], '(1,1),(0,0)']);
	});

	it('refuses a binary cell outside a bytea column', () => {
		for (const cell of [Buffer.from('a'), new Uint8Array([97])]) {
			expect(refusal(() => compile([{ k: 1, w: cell }]))).toBe(
				"Invalid update: batchSet row 0 column 'w' is a binary value; a binary cell needs a bytea column; pass a string",
			);
		}
		const qualified = compile(
			[{ k: 1, v: Buffer.from('a') }],
			['k'],
			'pg_catalog.bytea',
		);
		expect(qualified.parameters).toEqual([[1], [Buffer.from('a')]]);
		const bytes = compile([{ k: 1, v: Buffer.from('a') }], ['k'], 'bytea');
		expect(bytes.sql).toBe(
			'UPDATE t SET v = t1.v FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS k, pg_catalog.unnest(CAST($2 AS bytea[])) AS v) AS t1 WHERE t.k OPERATOR(pg_catalog.=) t1.k',
		);
		expect(
			refusal(() => compile([{ k: 1, w: { toPostgres: () => null } }])),
		).toBe(
			"Invalid update: batchSet row 0 column 'w' is an object with a function property; pass a string",
		);
	});

	it('refuses a NULL match key', () => {
		expect(
			refusal(() =>
				compile(
					[
						{ k: 1, k2: 1, w: 'a' },
						{ k: 2, k2: null, w: 'b' },
					],
					['k', 'k2'],
				),
			),
		).toBe(
			"Invalid update: batchSet row 1 column 'k2' is null; a NULL match key matches no row; update that row with where() and set()",
		);
		expect(
			refusal(() =>
				compile(
					[
						{ k: 1, k2: 1, w: 'a' },
						{ k: 2, k2: undefined, w: 'b' },
					],
					['k', 'k2'],
				),
			),
		).toBe(
			"Invalid update: batchSet row 1 column 'k2' is undefined; a NULL match key matches no row; update that row with where() and set()",
		);
	});
});

describe('SC-07: batch update with RETURNING', () => {
	it('appends RETURNING clause', () => {
		const adapter = createBatchAdapter();
		const result = adapter.compileBatchUpdate({
			type: 'batchUpdate',
			table: 'calls',
			matchColumns: ['id'],
			updates: [{ id: 10, callee_id: 42 }],
			returning: ['id'],
		});

		expect(result.sql).toContain('RETURNING calls.id AS id');
	});

	it('supports multiple RETURNING columns', () => {
		const adapter = createBatchAdapter();
		const result = adapter.compileBatchUpdate({
			type: 'batchUpdate',
			table: 'calls',
			matchColumns: ['id'],
			updates: [{ id: 10, callee_id: 42 }],
			returning: ['id', 'callee_id'],
		});

		expect(result.sql).toContain(
			'RETURNING calls.id AS id, calls.callee_id AS callee_id',
		);
	});

	it('builder chain: .batchSet() + .returning()', () => {
		const orm = makeOrm();

		const result = orm
			.update('calls')
			.batchSet('id', [{ id: 10, callee_id: 42 }])
			.returning(['id'])
			.dump();

		expect(result.sql).toContain('RETURNING calls.id AS id');
	});
});

// ---------------------------------------------------------------------------
// SC-08: Composite PK match
// ---------------------------------------------------------------------------
describe('SC-08: composite match columns', () => {
	it('generates AND condition in WHERE for composite key', () => {
		const adapter = createBatchAdapter();
		const result = adapter.compileBatchUpdate({
			type: 'batchUpdate',
			table: 'org_memberships',
			matchColumns: ['org_id', 'user_id'],
			updates: [
				{ org_id: 1, user_id: 10, role: 'admin' },
				{ org_id: 1, user_id: 20, role: 'member' },
			],
		});

		// WHERE with AND for two match columns
		expect(result.sql).toContain(
			'org_memberships.org_id OPERATOR(pg_catalog.=) t.org_id',
		);
		expect(result.sql).toContain(
			'org_memberships.user_id OPERATOR(pg_catalog.=) t.user_id',
		);
		// SET only the non-match column
		expect(result.sql).toContain('role = t.role');
		// 3 unnest params: org_id, user_id, role
		expect(result.parameters).toHaveLength(3);
	});

	it('builder chain: .batchSet() with array match columns', () => {
		const orm = makeOrm();

		const result = orm
			.update('org_memberships')
			.batchSet(
				['org_id', 'user_id'],
				[{ org_id: 1, user_id: 10, role: 'admin' }],
			)
			.dump();

		expect(result.sql).toContain(
			'org_memberships.org_id OPERATOR(pg_catalog.=) t.org_id',
		);
		expect(result.sql).toContain(
			'org_memberships.user_id OPERATOR(pg_catalog.=) t.user_id',
		);
	});
});

// ---------------------------------------------------------------------------
// Error cases
// ---------------------------------------------------------------------------
describe('error cases', () => {
	it('throws on empty data array', () => {
		const adapter = createBatchAdapter();
		expect(() =>
			adapter.compileBatchUpdate({
				type: 'batchUpdate',
				table: 'calls',
				matchColumns: ['id'],
				updates: [],
			}),
		).toThrow(InvalidOperationError);
	});

	it('throws when match column is missing from data', () => {
		const adapter = createBatchAdapter();
		expect(() =>
			adapter.compileBatchUpdate({
				type: 'batchUpdate',
				table: 'calls',
				matchColumns: ['id'],
				updates: [{ callee_id: 42 }], // missing 'id'
			}),
		).toThrow(InvalidOperationError);
	});

	it('builder throws on empty batchSet array', () => {
		const orm = makeOrm();

		expect(() => orm.update('calls').batchSet('id', []).dump()).toThrow(
			InvalidOperationError,
		);
	});
});

describe('batchSet binds JavaScript arrays in json columns as JSON text (#1135)', () => {
	const model = schema({
		d: {
			k: { type: 'integer', primaryKey: true },
			kj: { type: 'jsonb', nullable: true },
			j: { type: 'json', dbType: 'json', nullable: true },
			jb: { type: 'jsonb', nullable: true },
			doc: { type: 'jsonb', dbType: 'app_doc', nullable: true },
			t: { type: 'text', nullable: true },
		},
	}).model;
	const adapter = createPgCompileOnlyAdapter({ model });
	const compile = (
		updates: Record<string, unknown>[],
		matchColumns: string[] = ['k'],
		scalarSet?: Record<string, unknown>,
	) => {
		const { sql, parameters } = adapter.compileBatchUpdate({
			type: 'batchUpdate',
			table: 'd',
			matchColumns,
			updates,
			...(scalarSet && { scalarSet }),
		});
		return { sql, parameters };
	};

	it('serialises an array cell in a json column', () => {
		expect(
			compile([
				{ k: 1, jb: [1, 2] },
				{ k: 2, jb: [] },
			]),
		).toEqual({
			sql: 'UPDATE d SET jb = t.jb FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS k, pg_catalog.unnest(CAST($2 AS pg_catalog.jsonb[])) AS jb) AS t WHERE d.k OPERATOR(pg_catalog.=) t.k',
			parameters: [
				[1, 2],
				['[1,2]', '[]'],
			],
		});
		expect(
			compile([
				{ k: 1, j: [1, 2] },
				{ k: 2, j: [] },
			]),
		).toEqual({
			sql: 'UPDATE d SET j = t.j FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS k, pg_catalog.unnest(CAST($2 AS json[])) AS j) AS t WHERE d.k OPERATOR(pg_catalog.=) t.k',
			parameters: [
				[1, 2],
				['[1,2]', '[]'],
			],
		});
		expect(compile([{ k: 1, t: 'a' }], ['k'], { jb: [] }).parameters).toEqual([
			[1],
			['a'],
			'[]',
		]);
		expect(
			compile([{ k: 1, t: 'a' }], ['k'], { jb: param([1, 2]) }).parameters,
		).toEqual([[1], ['a'], '[1,2]']);
	});

	it('keeps refusing arrays outside json assignment columns', () => {
		expect(() => compile([{ k: 1, t: [1] }])).toThrow(
			"Invalid update: batchSet row 0 column 't' is an array; pass a value the column type accepts",
		);
		expect(() => compile([{ kj: [1], t: 'a' }], ['kj'])).toThrow(
			"Invalid update: batchSet row 0 column 'kj' is an array; a JavaScript array is not a match key; match on a scalar column",
		);
		expect(() => compile([{ k: 1, jb: param([1]) }])).toThrow(
			"Invalid update: batchSet row 0 column 'jb' is an expression; batch cells are plain values; use set() per row",
		);
		expect(() =>
			compile([{ k: 1, jb: param({ kind: 'param', value: [1, 2] }) }]),
		).toThrow(
			"Invalid update: batchSet row 0 column 'jb' is an expression; batch cells are plain values; use set() per row",
		);
		expect(() => compile([{ k: 1, doc: [1] }])).toThrow(
			"Invalid update: batchSet row 0 column 'doc' is an array; pass a value the column type accepts",
		);
	});

	it('refuses an array JSON cannot serialise', () => {
		const message =
			"Invalid update: column 'jb': the array cannot be serialised as JSON (Do not know how to serialize a BigInt); pass JSON text";
		expect(() => compile([{ k: 1, jb: [1n] }])).toThrow(message);
		expect(() => compile([{ k: 1, t: 'a' }], ['k'], { jb: [1n] })).toThrow(
			message,
		);
	});
});

// ---------------------------------------------------------------------------
// #1178: the duplicate match check run by PostgreSQL (opt-in)
// ---------------------------------------------------------------------------
describe('batchSet duplicate match check (#1178)', () => {
	const checkSchema = schema({
		calls: {
			id: { type: 'integer', primaryKey: true },
			callee_id: 'integer',
			confidence: 'number',
			kind: 'text',
		},
		org_memberships: {
			org_id: { type: 'integer', primaryKey: true },
			user_id: { type: 'integer', primaryKey: true },
			role: 'text',
		},
		dbsp_batch: {
			id: { type: 'integer', primaryKey: true },
			v: 'integer',
		},
	} as const);
	const adapter = () =>
		createPgCompileOnlyAdapter({ model: checkSchema.model });
	const orm = () =>
		stringMutationOrm(createOrm({ schema: checkSchema, adapter: adapter() }));
	const rows = [
		{ id: 10, callee_id: 42 },
		{ id: 20, callee_id: 43 },
	];
	const base = {
		type: 'batchUpdate',
		table: 'calls',
		matchColumns: ['id'],
		updates: rows,
		duplicateMatchCheck: true,
	} as const;

	it('refuses to rebuild a checked batch, whose rows carry no data', () => {
		const checked = adapter().compileBatchUpdate(base);
		expect(() => rebuildCompiledQuery(checked, checked)).toThrow(
			'batchSet duplicateMatchCheck: recompile the mutation',
		);
		const returning = adapter().compileBatchUpdate({
			...base,
			returning: ['id'],
		});
		expect(rebuildCompiledQuery(returning, returning).answers).toEqual([
			'duplicateMatchCheck',
		]);
	});

	it('compiles the duplicate match check around the batch update', () => {
		const plain = adapter().compileBatchUpdate(base);
		expect(plain.sql).toBe(
			`WITH dbsp_batch AS (UPDATE calls SET callee_id = t.callee_id FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS callee_id) AS t WHERE calls.id OPERATOR(pg_catalog.=) t.id RETURNING COALESCE(t.id, calls.id) AS dbsp_k0) SELECT FROM dbsp_batch WHERE (SELECT CAST(('batchSet on calls: ' OPERATOR(pg_catalog.||) pg_catalog.count(*)) OPERATOR(pg_catalog.||) ' updated rows match more than one batch row' AS pg_catalog.int4) FROM (SELECT 1 FROM (SELECT dbsp_k0, pg_catalog.row_number() OVER () AS dbsp_rn FROM dbsp_batch) AS r JOIN (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id) AS s ON r.dbsp_k0 OPERATOR(pg_catalog.=) s.id GROUP BY r.dbsp_rn HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS d HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 0) IS NULL`,
		);
		expect(plain.parameters).toEqual([
			[10, 20],
			[42, 43],
		]);

		// A listed item travels under a compiler-chosen name and is relabelled.
		expect(
			adapter().compileBatchUpdate({ ...base, returning: ['id'] }).sql,
		).toBe(
			`WITH dbsp_batch AS (UPDATE calls SET callee_id = t.callee_id FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS callee_id) AS t WHERE calls.id OPERATOR(pg_catalog.=) t.id RETURNING calls.id AS dbsp_i0, COALESCE(t.id, calls.id) AS dbsp_k0) SELECT dbsp_batch.dbsp_i0 AS id FROM dbsp_batch WHERE (SELECT CAST(('batchSet on calls: ' OPERATOR(pg_catalog.||) pg_catalog.count(*)) OPERATOR(pg_catalog.||) ' updated rows match more than one batch row' AS pg_catalog.int4) FROM (SELECT 1 FROM (SELECT dbsp_k0, pg_catalog.row_number() OVER () AS dbsp_rn FROM dbsp_batch) AS r JOIN (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id) AS s ON r.dbsp_k0 OPERATOR(pg_catalog.=) s.id GROUP BY r.dbsp_rn HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS d HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 0) IS NULL`,
		);

		expect(
			adapter().compileBatchUpdate({ ...base, returning: ['id'] }).parameters,
		).toEqual([
			[10, 20],
			[42, 43],
		]);

		// The star is the target's row then the batch source's columns.
		expect(
			adapter().compileBatchUpdate({ ...base, returning: ['*'] }).sql,
		).toBe(
			`WITH dbsp_batch AS (UPDATE calls SET callee_id = t.callee_id FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS callee_id) AS t WHERE calls.id OPERATOR(pg_catalog.=) t.id RETURNING CASE WHEN true THEN calls.* END AS dbsp_row0, t.id AS dbsp_s0_0, t.callee_id AS dbsp_s0_1, COALESCE(t.id, calls.id) AS dbsp_k0) SELECT (dbsp_batch.dbsp_row0).*, dbsp_batch.dbsp_s0_0 AS id, dbsp_batch.dbsp_s0_1 AS callee_id FROM dbsp_batch WHERE (SELECT CAST(('batchSet on calls: ' OPERATOR(pg_catalog.||) pg_catalog.count(*)) OPERATOR(pg_catalog.||) ' updated rows match more than one batch row' AS pg_catalog.int4) FROM (SELECT 1 FROM (SELECT dbsp_k0, pg_catalog.row_number() OVER () AS dbsp_rn FROM dbsp_batch) AS r JOIN (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id) AS s ON r.dbsp_k0 OPERATOR(pg_catalog.=) s.id GROUP BY r.dbsp_rn HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS d HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 0) IS NULL`,
		);

		expect(
			adapter().compileBatchUpdate({ ...base, returning: ['*'] }).parameters,
		).toEqual([
			[10, 20],
			[42, 43],
		]);

		// A filter takes $1: the UPDATE's casts and the check read $2.
		const filtered = orm()
			.update('calls')
			.batchSet('id', rows, { duplicateMatchCheck: true })
			.where(eq('kind', 'x'))
			.dump();
		expect(filtered.sql).toBe(
			`WITH dbsp_batch AS (UPDATE calls SET callee_id = t.callee_id FROM (SELECT pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($3 AS pg_catalog.int4[])) AS callee_id) AS t WHERE calls.id OPERATOR(pg_catalog.=) t.id AND calls.kind = $1 RETURNING COALESCE(t.id, calls.id) AS dbsp_k0) SELECT FROM dbsp_batch WHERE (SELECT CAST(('batchSet on calls: ' OPERATOR(pg_catalog.||) pg_catalog.count(*)) OPERATOR(pg_catalog.||) ' updated rows match more than one batch row' AS pg_catalog.int4) FROM (SELECT 1 FROM (SELECT dbsp_k0, pg_catalog.row_number() OVER () AS dbsp_rn FROM dbsp_batch) AS r JOIN (SELECT pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS id) AS s ON r.dbsp_k0 OPERATOR(pg_catalog.=) s.id GROUP BY r.dbsp_rn HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS d HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 0) IS NULL`,
		);
		expect(filtered.params).toEqual(['x', [10, 20], [42, 43]]);

		// Each key column of a composite key is paired with its own parameter.
		const composite = adapter().compileBatchUpdate({
			type: 'batchUpdate',
			table: 'org_memberships',
			matchColumns: ['user_id', 'org_id'],
			updates: [{ role: 'a', user_id: 1, org_id: 2 }],
			duplicateMatchCheck: true,
		});
		expect(composite.sql).toBe(
			`WITH dbsp_batch AS (UPDATE org_memberships SET role = t.role FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.text[])) AS role, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS user_id, pg_catalog.unnest(CAST($3 AS pg_catalog.int4[])) AS org_id) AS t WHERE org_memberships.user_id OPERATOR(pg_catalog.=) t.user_id AND org_memberships.org_id OPERATOR(pg_catalog.=) t.org_id RETURNING COALESCE(t.user_id, org_memberships.user_id) AS dbsp_k0, COALESCE(t.org_id, org_memberships.org_id) AS dbsp_k1) SELECT FROM dbsp_batch WHERE (SELECT CAST(('batchSet on org_memberships: ' OPERATOR(pg_catalog.||) pg_catalog.count(*)) OPERATOR(pg_catalog.||) ' updated rows match more than one batch row' AS pg_catalog.int4) FROM (SELECT 1 FROM (SELECT dbsp_k0, dbsp_k1, pg_catalog.row_number() OVER () AS dbsp_rn FROM dbsp_batch) AS r JOIN (SELECT pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS user_id, pg_catalog.unnest(CAST($3 AS pg_catalog.int4[])) AS org_id) AS s ON r.dbsp_k0 OPERATOR(pg_catalog.=) s.user_id AND r.dbsp_k1 OPERATOR(pg_catalog.=) s.org_id GROUP BY r.dbsp_rn HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS d HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 0) IS NULL`,
		);
		expect(composite.parameters).toEqual([['a'], [1], [2]]);

		// A repeated match column is compared once.
		expect(
			adapter().compileBatchUpdate({ ...base, matchColumns: ['id', 'id'] }).sql,
		).toBe(
			`WITH dbsp_batch AS (UPDATE calls SET callee_id = t.callee_id FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS callee_id) AS t WHERE calls.id OPERATOR(pg_catalog.=) t.id AND calls.id OPERATOR(pg_catalog.=) t.id RETURNING COALESCE(t.id, calls.id) AS dbsp_k0) SELECT FROM dbsp_batch WHERE (SELECT CAST(('batchSet on calls: ' OPERATOR(pg_catalog.||) pg_catalog.count(*)) OPERATOR(pg_catalog.||) ' updated rows match more than one batch row' AS pg_catalog.int4) FROM (SELECT 1 FROM (SELECT dbsp_k0, pg_catalog.row_number() OVER () AS dbsp_rn FROM dbsp_batch) AS r JOIN (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id) AS s ON r.dbsp_k0 OPERATOR(pg_catalog.=) s.id GROUP BY r.dbsp_rn HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS d HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 0) IS NULL`,
		);

		expect(
			adapter().compileBatchUpdate({ ...base, matchColumns: ['id', 'id'] })
				.parameters,
		).toEqual([
			[10, 20],
			[42, 43],
		]);

		// The CTE never takes the target's name.
		expect(
			adapter().compileBatchUpdate({
				type: 'batchUpdate',
				table: 'dbsp_batch',
				matchColumns: ['id'],
				updates: [{ id: 1, v: 2 }],
				duplicateMatchCheck: true,
			}).sql,
		).toBe(
			`WITH dbsp_batch1 AS (UPDATE dbsp_batch SET v = t.v FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS v) AS t WHERE dbsp_batch.id OPERATOR(pg_catalog.=) t.id RETURNING COALESCE(t.id, dbsp_batch.id) AS dbsp_k0) SELECT FROM dbsp_batch1 WHERE (SELECT CAST(('batchSet on dbsp_batch: ' OPERATOR(pg_catalog.||) pg_catalog.count(*)) OPERATOR(pg_catalog.||) ' updated rows match more than one batch row' AS pg_catalog.int4) FROM (SELECT 1 FROM (SELECT dbsp_k0, pg_catalog.row_number() OVER () AS dbsp_rn FROM dbsp_batch1) AS r JOIN (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id) AS s ON r.dbsp_k0 OPERATOR(pg_catalog.=) s.id GROUP BY r.dbsp_rn HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS d HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 0) IS NULL`,
		);

		expect(
			adapter().compileBatchUpdate({
				type: 'batchUpdate',
				table: 'dbsp_batch',
				matchColumns: ['id'],
				updates: [{ id: 1, v: 2 }],
				duplicateMatchCheck: true,
			}).parameters,
		).toEqual([[1], [2]]);

		expect(
			orm()
				.withSchema('s')
				.update('calls')
				.batchSet('id', rows, { duplicateMatchCheck: true })
				.dump().sql,
		).toBe(
			`WITH dbsp_batch AS (UPDATE s.calls SET callee_id = t.callee_id FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS callee_id) AS t WHERE calls.id OPERATOR(pg_catalog.=) t.id RETURNING COALESCE(t.id, calls.id) AS dbsp_k0) SELECT FROM dbsp_batch WHERE (SELECT CAST(('batchSet on calls: ' OPERATOR(pg_catalog.||) pg_catalog.count(*)) OPERATOR(pg_catalog.||) ' updated rows match more than one batch row' AS pg_catalog.int4) FROM (SELECT 1 FROM (SELECT dbsp_k0, pg_catalog.row_number() OVER () AS dbsp_rn FROM dbsp_batch) AS r JOIN (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id) AS s ON r.dbsp_k0 OPERATOR(pg_catalog.=) s.id GROUP BY r.dbsp_rn HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS d HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 0) IS NULL`,
		);
		expect(
			orm()
				.withSchema('s')
				.update('calls')
				.batchSet('id', rows, { duplicateMatchCheck: true })
				.dump().params,
		).toEqual([
			[10, 20],
			[42, 43],
		]);
	});

	it('names the logical table in the raised text and the physical one in the UPDATE', () => {
		const logical =
			'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
		const longSchema = schema({
			aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: {
				id: { type: 'integer', primaryKey: true },
				v: 'integer',
			},
		} as const);
		const compiled = createPgCompileOnlyAdapter({
			model: longSchema.model,
		}).compileBatchUpdate({
			type: 'batchUpdate',
			table: logical,
			matchColumns: ['id'],
			updates: [{ id: 1, v: 2 }],
			duplicateMatchCheck: true,
		});

		expect(compiled.sql).toBe(
			`WITH dbsp_batch AS (UPDATE aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa SET v = t.v FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS v) AS t WHERE aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.id OPERATOR(pg_catalog.=) t.id RETURNING COALESCE(t.id, aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.id) AS dbsp_k0) SELECT FROM dbsp_batch WHERE (SELECT CAST(('batchSet on aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: ' OPERATOR(pg_catalog.||) pg_catalog.count(*)) OPERATOR(pg_catalog.||) ' updated rows match more than one batch row' AS pg_catalog.int4) FROM (SELECT 1 FROM (SELECT dbsp_k0, pg_catalog.row_number() OVER () AS dbsp_rn FROM dbsp_batch) AS r JOIN (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id) AS s ON r.dbsp_k0 OPERATOR(pg_catalog.=) s.id GROUP BY r.dbsp_rn HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS d HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 0) IS NULL`,
		);
		expect(compiled.parameters).toEqual([[1], [2]]);
	});

	it('keeps the projection refusals of a batch RETURNING', () => {
		for (const duplicateMatchCheck of [true, undefined] as const) {
			const intent = {
				type: 'batchUpdate',
				table: 'calls',
				matchColumns: ['id'],
				updates: rows,
				...(duplicateMatchCheck && { duplicateMatchCheck }),
			} as const;
			expect(() =>
				adapter().compileBatchUpdate({
					...intent,
					returning: ['*'],
					returningItems: [{ source: '*', output: '*' }],
				}),
			).toThrow(
				'Invalid mutation RETURNING items: star RETURNING cannot carry alias-aware returningItems.',
			);
			expect(() =>
				adapter().compileBatchUpdate({ ...intent, returning: ['*', 'id'] }),
			).toThrow('Duplicate projected output "id".');
		}
	});

	it('adds the duplicate match check only when the option is true', () => {
		const one = [{ id: 1, callee_id: 5 }];
		const plainSql = `UPDATE calls SET callee_id = t.callee_id FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS callee_id) AS t WHERE calls.id OPERATOR(pg_catalog.=) t.id`;
		for (const options of [undefined, { duplicateMatchCheck: false }]) {
			const dump = orm().update('calls').batchSet('id', one, options).dump();
			expect(dump.sql).toBe(plainSql);
			expect(dump.params).toEqual([[1], [5]]);
		}

		const chain = (options?: { duplicateMatchCheck: boolean }) =>
			orm()
				.update('calls')
				.batchSet('id', one, options)
				.set({ kind: 'other' })
				.where(eq('kind', 'x'))
				.returning(['id'])
				.dump();
		const chainedPlain = `UPDATE calls SET callee_id = t.callee_id,kind = $4 FROM (SELECT pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($3 AS pg_catalog.int4[])) AS callee_id) AS t WHERE calls.id OPERATOR(pg_catalog.=) t.id AND calls.kind = $1 RETURNING calls.id AS id`;
		for (const options of [undefined, { duplicateMatchCheck: false }]) {
			expect(chain(options).sql).toBe(chainedPlain);
			expect(chain(options).params).toEqual(['x', [1], [5], 'other']);
		}
		const chained = chain({ duplicateMatchCheck: true });
		expect(chained.sql).toBe(
			`WITH dbsp_batch AS (UPDATE calls SET callee_id = t.callee_id,kind = $4 FROM (SELECT pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($3 AS pg_catalog.int4[])) AS callee_id) AS t WHERE calls.id OPERATOR(pg_catalog.=) t.id AND calls.kind = $1 RETURNING calls.id AS dbsp_i0, COALESCE(t.id, calls.id) AS dbsp_k0) SELECT dbsp_batch.dbsp_i0 AS id FROM dbsp_batch WHERE (SELECT CAST(('batchSet on calls: ' OPERATOR(pg_catalog.||) pg_catalog.count(*)) OPERATOR(pg_catalog.||) ' updated rows match more than one batch row' AS pg_catalog.int4) FROM (SELECT 1 FROM (SELECT dbsp_k0, pg_catalog.row_number() OVER () AS dbsp_rn FROM dbsp_batch) AS r JOIN (SELECT pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS id) AS s ON r.dbsp_k0 OPERATOR(pg_catalog.=) s.id GROUP BY r.dbsp_rn HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS d HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 0) IS NULL`,
		);
		expect(chained.params).toEqual(['x', [1], [5], 'other']);

		// A later batchSet() replaces the batch and its option.
		for (const options of [undefined, { duplicateMatchCheck: false }]) {
			const second = orm()
				.update('calls')
				.batchSet('id', one, { duplicateMatchCheck: true })
				.batchSet('id', [{ id: 2, callee_id: 6 }], options)
				.dump();
			expect(second.sql).toBe(plainSql);
			expect(second.params).toEqual([[2], [6]]);
		}
	});

	it('skips the JavaScript duplicate check under the PostgreSQL check', () => {
		const repeated = {
			type: 'batchUpdate',
			table: 'calls',
			matchColumns: ['id'],
			updates: [
				{ id: 1, callee_id: 1 },
				{ id: 1, callee_id: 2 },
			],
		} as const;

		expect(() => adapter().compileBatchUpdate(repeated)).toThrow(
			'Invalid update: batchSet rows 0 and 1 have the same match key (id); the UPDATE would apply one of them in no defined order: merge them, or split the batch',
		);
		const checked = adapter().compileBatchUpdate({
			...repeated,
			duplicateMatchCheck: true,
		});
		expect(checked.sql).toBe(
			`WITH dbsp_batch AS (UPDATE calls SET callee_id = t.callee_id FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS callee_id) AS t WHERE calls.id OPERATOR(pg_catalog.=) t.id RETURNING COALESCE(t.id, calls.id) AS dbsp_k0) SELECT FROM dbsp_batch WHERE (SELECT CAST(('batchSet on calls: ' OPERATOR(pg_catalog.||) pg_catalog.count(*)) OPERATOR(pg_catalog.||) ' updated rows match more than one batch row' AS pg_catalog.int4) FROM (SELECT 1 FROM (SELECT dbsp_k0, pg_catalog.row_number() OVER () AS dbsp_rn FROM dbsp_batch) AS r JOIN (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id) AS s ON r.dbsp_k0 OPERATOR(pg_catalog.=) s.id GROUP BY r.dbsp_rn HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS d HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 0) IS NULL`,
		);
		expect(checked.parameters).toEqual([
			[1, 1],
			[1, 2],
		]);
	});
});
