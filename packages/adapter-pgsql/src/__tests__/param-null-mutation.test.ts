import {
	createOrm,
	eq,
	literal,
	outerRef,
	param,
	schema,
	sql,
} from '@dbsp/core';
import { deparseSync } from 'pgsql-deparser';
import { describe, expect, it } from 'vitest';
import { createCompilerState } from '../handlers/types.js';
import { compileUpsert } from '../mutations/index.js';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';
import { queryLocal } from '../sql-identifier.js';

const db = schema({
	t: {
		id: { type: 'integer', primaryKey: true },
		j: 'jsonb',
		r: { type: 'text', dbType: 'int4range' },
	},
});
const orm = createOrm({
	schema: db,
	adapter: createPgCompileOnlyAdapter({ model: db.model }),
});

describe('#1291 fluent documents and parameter intents', () => {
	it.each([
		{ kind: 'param', value: null },
		{ kind: 'ref', column: 'j', outer: true },
		{ kind: 'ref', outer: true },
	])('binds %o as data even with the batch threshold forced to zero', (doc) => {
		const result = orm
			.insert('t')
			.values({ id: 1, j: doc })
			.dump({ batchThreshold: 0 });
		expect(result.sql).toBe('INSERT INTO t (id, j) VALUES ($1, $2)');
		expect(result.parameters).toEqual([1, doc]);
	});

	it('keeps ARRAY transport for proposed rows with a separate document conflict assignment', () => {
		const doc = { kind: 'param', value: ['inner'], tag: 'kept' };
		const result = orm
			.upsert('t')
			.values({ id: 1, j: { proposed: true } })
			.onConflict(['id'])
			.doUpdate({ j: doc })
			.dump({ batchThreshold: 0 });
		expect(result.sql).toBe(
			'INSERT INTO t (id, j) SELECT unnest(CAST($1 AS int4[])) AS id, unnest(CAST($2 AS jsonb[])) AS j ON CONFLICT (id) DO UPDATE SET j = $3',
		);
		expect(result.parameters).toEqual([
			[1],
			[{ proposed: true }],
			{ kind: 'param', value: ['inner'], tag: 'kept' },
		]);
	});

	it('binds a wrapped reference-shaped document through the column array', () => {
		const doc = { kind: 'ref', column: 'id', outer: true };
		const result = orm
			.insert('t')
			.values({ id: 1, j: param(doc) as never })
			.dump({ batchThreshold: 0 });
		expect(result.sql).toBe(
			'INSERT INTO t (id, j) SELECT unnest(CAST($1 AS int4[])) AS id, unnest(CAST($2 AS jsonb[])) AS j',
		);
		expect(result.parameters).toEqual([
			[1],
			[{ kind: 'ref', column: 'id', outer: true }],
		]);
	});

	it('keeps the normal range cast when a formerly reserved document binds last', () => {
		const doc = { kind: 'param', value: '[1,2)', toPostgres: () => '[1,2)' };
		const dump = orm
			.insert('t')
			.values({ id: 1, r: doc as never })
			.dump();
		expect(dump.sql).toBe(
			'INSERT INTO t (id, r) VALUES ($1, CAST($2 AS int4range))',
		);
		expect(dump.parameters).toEqual([
			1,
			{ kind: 'param', value: '[1,2)', toPostgres: expect.any(Function) },
		]);
		expect((dump.parameters[1] as { toPostgres(): unknown }).toPostgres()).toBe(
			'[1,2)',
		);
	});

	it('keeps the batch parameter-limit diagnostic with a document in the last slot', () => {
		const rows = Array.from({ length: 32768 }, (_, index) => ({
			id: index + 1,
			j: index === 32767 ? { kind: 'param', value: 7 } : { ordinary: true },
		}));
		expect(() => orm.insert('t').values(rows).dump()).toThrow(
			'Invalid insert: insert: batch requires 65536 parameters, exceeding PostgreSQL limit 65535',
		);
	});

	it('retains the direct adapter intent interpretation', () => {
		const adapter = createPgCompileOnlyAdapter({ model: db.model });
		const statement = adapter.compileInsert({
			type: 'insert',
			table: 't',
			values: [{ id: 1, j: { kind: 'param', value: null } }],
		});
		expect(statement.sql).toBe('INSERT INTO t (id, j) VALUES ($1, $2)');
		expect(statement.parameters).toEqual([1, null]);
		for (const reference of [
			outerRef('id'),
			{ kind: 'ref', column: 'id', outer: true },
		]) {
			expect(() =>
				adapter.compileInsert({
					type: 'insert',
					table: 't',
					values: [{ id: 1, j: reference }],
				}),
			).toThrow('outerRef() requires an enclosing query range.');
		}
	});
});

// Mutation payload types do not yet admit ExpressionRef; exercise the runtime contract.
describe('explicit null mutation parameters (#891)', () => {
	it.each([null, undefined])('update binds param(%s)', (value) => {
		const result = orm
			.modify(orm.tables.t)
			.set({ j: param(value) as never })
			.where(eq('id', 1))
			.dump();
		expect(result.sql).toBe('UPDATE t SET j = $1 WHERE t.id = $2');
		expect(result.parameters).toEqual([null, 1]);
	});
	it.each([null, undefined])('insert binds param(%s)', (value) => {
		const result = orm
			.insert('t')
			.values({ id: 1, j: param(value) as never })
			.dump();
		expect(result.sql).toBe('INSERT INTO t (id, j) VALUES ($1, $2)');
		expect(result.parameters).toEqual([1, null]);
	});
	it.each([null, undefined])('upsert binds param(%s) in VALUES', (value) => {
		const result = orm
			.upsert('t')
			.values({ id: 1, j: param(value) as never })
			.onConflict(['id'])
			.doUpdate()
			.dump();
		expect(result.sql).toBe(
			'INSERT INTO t (id, j) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET j = excluded.j',
		);
		expect(result.parameters).toEqual([1, null]);
	});
	it.each([undefined, { batchThreshold: 0 }])(
		'param() binds a ParamIntent-shaped object unwrapped one level only (%o)',
		(options) => {
			// ADR 0011 delivery 4: the inner object is a cell to bind, so the batch takes
			// VALUES and the object is bound whole.
			const inner = { kind: 'param', value: 5 };
			const result = orm
				.insert('t')
				.values([
					{ id: 1, j: param(inner) as never },
					{ id: 2, j: param(inner) as never },
				])
				.dump(options);
			expect(result.sql).toBe(
				'INSERT INTO t (id, j) VALUES ($1, $2), ($3, $4)',
			);
			expect(result.parameters).toEqual([1, inner, 2, inner]);
		},
	);
	it('param() never reclassifies its content as an expression or SQL', () => {
		// ADR 0011 delivery 4: a sql() marker inside param() is data (carried by unnest);
		// a literal() inside param() is a bound object (a class instance takes VALUES).
		const marker = sql('now()');
		const rows = [
			{ id: 1, j: param(marker) as never },
			{ id: 2, j: param(marker) as never },
		];
		const values = orm.insert('t').values(rows).dump();
		expect(values.sql).toBe('INSERT INTO t (id, j) VALUES ($1, $2), ($3, $4)');
		expect(values.parameters).toEqual([1, marker, 2, marker]);
		expect(values.parameters[1]).toBe(marker);
		const unnest = orm.insert('t').values(rows).dump({ batchThreshold: 0 });
		expect(unnest.sql).toBe(
			'INSERT INTO t (id, j) SELECT unnest(CAST($1 AS int4[])) AS id, unnest(CAST($2 AS jsonb[])) AS j',
		);
		expect(unnest.parameters).toEqual([
			[1, 2],
			[marker, marker],
		]);
		const five = literal(5);
		for (const options of [undefined, { batchThreshold: 0 }]) {
			const bound = orm
				.insert('t')
				.values([
					{ id: 1, j: param(five) as never },
					{ id: 2, j: param(five) as never },
				])
				.dump(options);
			expect(bound.sql).toBe('INSERT INTO t (id, j) VALUES ($1, $2), ($3, $4)');
			expect(bound.parameters[1]).toBe(five);
			expect(bound.parameters[3]).toBe(five);
		}
	});
	it('upsert preserves bare undefined as NULL through the ORM', () => {
		const result = orm
			.upsert('t')
			.values({ id: 1, j: undefined as never })
			.onConflict(['id'])
			.doUpdate()
			.dump();
		expect(result.sql).toBe(
			'INSERT INTO t (id, j) VALUES ($1, NULL) ON CONFLICT (id) DO UPDATE SET j = excluded.j',
		);
		expect(result.parameters).toEqual([1]);
	});
	it.each([true, false])(
		'public compileUpsert binds every placeholder with useExcluded=%s',
		(useExcluded) => {
			const state = createCompilerState();
			const ast = compileUpsert(
				{
					table: queryLocal('t'),
					columns: ['id', 'j'].map(queryLocal),
					values: [[1, undefined]],
					conflictTarget: { columns: [queryLocal('id')] },
					conflictAction: 'update',
					updateColumns: [queryLocal('j')],
					useExcluded,
				},
				{ rootTable: 't', maxRecursiveDepth: 100 },
				state,
			);
			expect(deparseSync(ast, { pretty: false })).toBe(
				`INSERT INTO t (id, j) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET j = ${useExcluded ? 'excluded.j' : '$3'}`,
			);
			expect(state.parameters).toEqual(
				useExcluded ? [1, null] : [1, null, null],
			);
			expect(state.paramIndex).toBe(state.parameters.length);
		},
	);
	it('bare null preserves existing mutation SQL', () => {
		const update = orm
			.modify(orm.tables.t)
			.set({ j: null })
			.where(eq('id', 1))
			.dump();
		expect(update.sql).toBe('UPDATE t SET j = NULL WHERE t.id = $1');
		expect(update.parameters).toEqual([1]);
		const insert = orm.insert('t').values({ id: 1, j: null }).dump();
		expect(insert.sql).toBe('INSERT INTO t (id, j) VALUES ($1, NULL)');
		expect(insert.parameters).toEqual([1]);
		const upsert = orm
			.upsert('t')
			.values({ id: 1, j: null })
			.onConflict(['id'])
			.doUpdate({ j: null })
			.dump();
		expect(upsert.sql).toBe(
			'INSERT INTO t (id, j) VALUES ($1, NULL) ON CONFLICT (id) DO UPDATE SET j = $2',
		);
		expect(upsert.parameters).toEqual([1, null]);
	});
});

it('reads a public param wrapper intent getter once', () => {
	const db = schema({ t: { v: 'integer' } });
	const orm = createOrm({
		schema: db,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
	});
	let reads = 0;
	const obj = param(17);
	Object.defineProperty(obj, 'intent', {
		get() {
			return ++reads === 1
				? { kind: 'param', value: 17 }
				: { kind: 'fieldRef', scope: 'inner', column: 'id' };
		},
	});
	const result = orm.select('t').where(eq('v', obj)).dump();
	expect(result.sql).toBe('SELECT t.* FROM t WHERE t.v = $1');
	expect(result.params).toEqual([17]);
	expect(reads).toBe(1);
});
