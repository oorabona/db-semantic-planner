import { readFileSync } from 'node:fs';
import { createOrm, schema, sql } from '@dbsp/core';
import { describe, expect, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

const columns = {
	id: 'integer',
	a: 'integer',
	b: 'integer',
	updatedAt: 'timestamp',
	tags: { type: 'text', dbType: 'text[]' },
} as const;
const db = schema({
	calls: columns,
	t: {
		id: 'integer',
		a: 'integer',
		b: 'integer',
		updatedAt: 'timestamp',
		tags: { type: 'text', dbType: 'text[]' },
	},
} as const);
const adapter = createPgCompileOnlyAdapter({ model: db.model });
const orm = createOrm({ schema: db, adapter });
const insert = (values: Record<string, unknown>[], batchThreshold = 50) =>
	adapter.compileInsert(
		{ type: 'insert', table: 't', values },
		{ batchThreshold },
	);
const upsert = (values: Record<string, unknown>[], batchThreshold = 50) =>
	adapter.compileUpsert(
		{
			type: 'upsert',
			table: 't',
			values,
			onConflict: { columns: ['id'] },
			action: { type: 'doNothing' },
		},
		{ batchThreshold },
	);
const update = (updates: Record<string, unknown>[]) =>
	adapter.compileBatchUpdate({
		type: 'batchUpdate',
		table: 't',
		updates,
		matchColumns: ['id'],
	});

function exactRefusal(run: () => unknown, message: string) {
	let caught: unknown;
	try {
		run();
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(Error);
	expect((caught as Error).message).toBe(message);
}

describe('mutation enumerable own keys contract', () => {
	it('uses all insert columns and DEFAULT for both missing and extra keys', () => {
		const result = insert([{ a: 1 }, { b: 2 }], 1);
		expect(result.sql).toBe(
			'INSERT INTO t (a, b) VALUES ($1, DEFAULT), (DEFAULT, $2)',
		);
		expect(result.parameters).toEqual([1, 2]);
		expect(
			orm
				.insert('t')
				.values([{ a: 1 }, { b: 2 }])
				.dump().sql,
		).toBe(result.sql);
	});
	it('keeps equal own-key sets homogeneous regardless of order', () => {
		expect(
			insert([
				{ a: 1, b: 2 },
				{ b: 3, a: 4 },
			]).sql,
		).toBe('INSERT INTO t (a, b) VALUES ($1, $2), ($3, $4)');
		expect(
			upsert([
				{ id: 1, a: 2 },
				{ a: 3, id: 4 },
			]).sql,
		).toBe(
			'INSERT INTO t (id, a) VALUES ($1, $2), ($3, $4) ON CONFLICT (id) DO NOTHING',
		);
		expect(
			update([
				{ id: 1, a: 2 },
				{ a: 3, id: 4 },
			]).parameters,
		).toEqual([
			[1, 4],
			[2, 3],
		]);
	});
	for (const batchThreshold of [50, 0]) {
		it(`normalizes own undefined in both rows for insert/upsert threshold ${batchThreshold}`, () => {
			const values = [
				{ id: 1, a: undefined },
				{ id: 2, a: undefined },
			];
			const inserted = insert(values, batchThreshold);
			const upserted = upsert(values, batchThreshold);
			const arraySource =
				'INSERT INTO t (id, a) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS a ' +
				"WHERE CASE WHEN NOT (EXISTS (SELECT 1 FROM (SELECT pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS value, pg_catalog.generate_subscripts(CAST($2 AS pg_catalog.int4[]), 1) AS position) AS bound_cells WHERE pg_catalog.get_bit('xC'::pg_catalog.varbit, position OPERATOR(pg_catalog.-) 1) OPERATOR(pg_catalog.=) 1 AND value IS DISTINCT FROM NULL)) THEN true ";
			expect(inserted.sql).toBe(
				batchThreshold === 0
					? arraySource +
							"ELSE CAST(pg_catalog.concat('insert into t: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($2 AS pg_catalog.int4[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END"
					: 'INSERT INTO t (id, a) VALUES ($1, NULL), ($2, NULL)',
			);
			expect(inserted.parameters).toEqual(
				batchThreshold === 0
					? [
							[1, 2],
							[null, null],
						]
					: [1, 2],
			);
			expect(upserted.sql).toBe(
				batchThreshold === 0
					? arraySource +
							"ELSE CAST(pg_catalog.concat('upsert into t: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($2 AS pg_catalog.int4[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END ON CONFLICT (id) DO NOTHING"
					: 'INSERT INTO t (id, a) VALUES ($1, NULL), ($2, NULL) ON CONFLICT (id) DO NOTHING',
			);
			expect(upserted.parameters).toEqual(
				batchThreshold === 0
					? [
							[1, 2],
							[null, null],
						]
					: [1, 2],
			);
		});
	}
	for (const [values, reason] of [
		[[{ id: 1, a: 2 }, { id: 2 }], "row 1 lacks key 'a' present in row 0"],
		[[{ id: 1 }, { id: 2, a: 3 }], "row 1 has key 'a' that row 0 does not"],
	] as const) {
		for (const operation of ['upsert', 'update'] as const) {
			it(`refuses ${operation}: ${reason} through builder and adapter`, () => {
				const rows = values.map((row) => ({ ...row }));
				const message = `Invalid ${operation}: ${operation}: ${reason}`;
				exactRefusal(
					() => (operation === 'upsert' ? upsert(rows) : update(rows)),
					message,
				);
				exactRefusal(
					() =>
						operation === 'upsert'
							? orm.upsert('t').values(rows)
							: orm.update('t').batchSet('id', rows),
					message,
				);
			});
		}
	}
	it('refuses missing match key in row zero at both entry points', () => {
		const message =
			"Invalid update: update: row 0 lacks required match key 'id'";
		exactRefusal(() => update([{ a: 1 }]), message);
		exactRefusal(() => orm.update('t').batchSet('id', [{ a: 1 }]), message);
	});
	it('refuses missing match key in a later row at both entry points', () => {
		const message =
			"Invalid update: update: row 1 lacks key 'id' present in row 0";
		exactRefusal(() => update([{ id: 1, a: 2 }, { a: 3 }]), message);
		exactRefusal(
			() => orm.update('t').batchSet('id', [{ id: 1, a: 2 }, { a: 3 }]),
			message,
		);
	});
	it('checks shape before an upsert scalar merge can hide it', () => {
		exactRefusal(
			() =>
				adapter.compileUpsert({
					type: 'upsert',
					table: 't',
					values: [{ id: 1, a: 2 }, { id: 2 }],
					onConflict: { columns: ['id'] },
					action: { type: 'doUpdate', set: { a: 4 } },
				}),
			"Invalid upsert: upsert: row 1 lacks key 'a' present in row 0",
		);
	});
	it('evaluates scalar raw expressions in batch updates', () => {
		const result = orm
			.update('calls')
			.set({ updatedAt: sql('now()') })
			.batchSet('id', [
				{ id: 1, a: 2 },
				{ id: 2, a: 3 },
			])
			.dump();
		expect(result.sql).toBe(
			'UPDATE calls SET a = t.a,"updatedAt" = now() FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS a) AS t WHERE calls.id OPERATOR(pg_catalog.=) t.id',
		);
		expect(
			adapter.compileBatchUpdate({
				type: 'batchUpdate',
				table: 'calls',
				matchColumns: ['id'],
				updates: [
					{ id: 1, a: 2 },
					{ id: 2, a: 3 },
				],
				scalarSet: { updatedAt: sql('now()') },
			}).sql,
		).toBe(result.sql);
		expect(result.params).toEqual([
			[1, 2],
			[2, 3],
		]);
	});
	it('refuses empty builders before SQL generation', () => {
		exactRefusal(
			() => orm.insert('t').values([]).dump(),
			'Invalid insert: No values provided for insert',
		);
		exactRefusal(
			() => orm.upsert('t').values([]).onConflict(['id']).doNothing().dump(),
			'Invalid upsert: No values provided for upsert',
		);
	});
	it('refuses empty adapter inserts and upserts', () => {
		exactRefusal(
			() => insert([]),
			'Invalid insert: insert: values requires at least one row',
		);
		exactRefusal(
			() => upsert([]),
			'Invalid upsert: upsert: values requires at least one row',
		);
	});

	for (const operation of ['insert', 'upsert'] as const) {
		for (const count of [65535, 65536]) {
			it(`${operation} counts ${count} actual VALUES binds through builder and adapter`, () => {
				const rows = Array.from({ length: count }, (_, id) => ({
					id,
					a: null,
					b: undefined,
				}));
				const direct = () =>
					operation === 'insert' ? insert(rows, count) : upsert(rows, count);
				const built = () =>
					operation === 'insert'
						? orm.insert('t').values(rows).dump({ batchThreshold: count })
						: orm
								.upsert('t')
								.values(rows)
								.onConflict(['id'])
								.doNothing()
								.dump({ batchThreshold: count });
				if (count === 65536) {
					const message = `Invalid ${operation}: ${operation}: batch requires 65536 parameters, exceeding PostgreSQL limit 65535`;
					exactRefusal(direct, message);
					exactRefusal(built, message);
				} else {
					const expected = `INSERT INTO t (id, a, b) VALUES ${rows.map((_, i) => `($${i + 1}, NULL, NULL)`).join(', ')}${operation === 'upsert' ? ' ON CONFLICT (id) DO NOTHING' : ''}`;
					const compiled = direct();
					const dump = built();
					expect(compiled.sql).toBe(expected);
					expect(dump.sql).toBe(expected);
					expect(compiled.parameters).toHaveLength(count);
					expect(dump.params).toHaveLength(count);
				}
			}, 120_000);
		}
	}

	it('includes upsert action WHERE binds in the final parameter count', () => {
		const where = {
			kind: 'comparison' as const,
			field: 'id',
			operator: 'eq' as const,
			value: 7,
		};
		for (const count of [65534, 65535]) {
			const rows = Array.from({ length: count }, (_, id) => ({ id, a: 1 }));
			// Raw assignment is evaluated; its column is not merged into VALUES.
			const set = { a: sql('42') };
			const options = { batchThreshold: count };
			const direct = () =>
				adapter.compileUpsert(
					{
						type: 'upsert',
						table: 't',
						values: rows.map(({ id }) => ({ id })),
						onConflict: { columns: ['id'] },
						action: { type: 'doUpdate', set, where },
					},
					options,
				);
			const built = () =>
				orm
					.upsert('t')
					.values(rows.map(({ id }) => ({ id })))
					.onConflict(['id'])
					.doUpdate(set, where)
					.dump(options);
			if (count === 65535) {
				const message =
					'Invalid upsert: upsert: batch requires 65536 parameters, exceeding PostgreSQL limit 65535';
				exactRefusal(direct, message);
				exactRefusal(built, message);
			} else {
				const expected = `INSERT INTO t (id) VALUES ${rows.map((_, i) => `($${i + 1})`).join(', ')} ON CONFLICT (id) DO UPDATE SET a = 42 WHERE t.id = $65535`;
				const compiled = direct();
				const dump = built();
				expect(compiled.sql).toBe(expected);
				expect(dump.sql).toBe(expected);
				expect(compiled.parameters).toHaveLength(65535);
				expect(dump.params).toHaveLength(65535);
			}
		}
	}, 120_000);
	for (const count of [43690, 43691]) {
		it(`bounds sparse heterogeneous inserts with ${count} rows at both entry points`, () => {
			const rows = Array.from({ length: count }, (_, i) =>
				i % 3 === 0 ? { id: null } : i % 3 === 1 ? { a: null } : { b: null },
			);
			const direct = () => insert(rows);
			const built = () => orm.insert('t').values(rows).dump();
			if (count === 43691) {
				const message =
					'Invalid insert: insert: heterogeneous batch has 43691 rows and 3 columns, exceeding cell limit 131070; split the rows by shape';
				exactRefusal(direct, message);
				exactRefusal(built, message);
			} else {
				const expected = `INSERT INTO t (id, a, b) VALUES ${rows
					.map((_, i) =>
						i % 3 === 0
							? '(NULL, DEFAULT, DEFAULT)'
							: i % 3 === 1
								? '(DEFAULT, NULL, DEFAULT)'
								: '(DEFAULT, DEFAULT, NULL)',
					)
					.join(', ')}`;
				const compiled = direct();
				const dump = built();
				expect(compiled.sql).toBe(expected);
				expect(dump.sql).toBe(expected);
				expect(compiled.parameters).toEqual([]);
				expect(dump.params).toEqual([]);
			}
		});
	}
	it('qualifies scalar array advice for an array match key at both entry points', () => {
		const rows = [{ tags: ['x'], a: 1 }];
		const message =
			"Batch mutation of array-typed column 'tags' (text[]) is not supported: unnest flattens multi-dimensional arrays. Use single-row updates, or scalar set for a non-match assignment column only when every row should receive the same array.";
		exactRefusal(
			() =>
				adapter.compileBatchUpdate({
					type: 'batchUpdate',
					table: 't',
					updates: rows,
					matchColumns: ['tags'],
				}),
			message,
		);
		exactRefusal(
			() =>
				createOrm({ model: db.model, adapter })
					.update('t')
					.batchSet('tags', rows)
					.dump(),
			message,
		);
	});
	it('counts DEFAULT cells as zero binds at the exact boundary', () => {
		const rows = Array.from({ length: 32768 }, (_, i) =>
			i === 0 ? { a: 1 } : { a: 1, b: 2 },
		);
		const expected =
			'INSERT INTO t (a, b) VALUES ($1, DEFAULT), ' +
			rows
				.slice(1)
				.map((_, i) => `($${2 * i + 2}, $${2 * i + 3})`)
				.join(', ');
		const compiled = insert(rows);
		const dump = orm.insert('t').values(rows).dump();
		expect(compiled.sql).toBe(expected);
		expect(dump.sql).toBe(expected);
		expect(compiled.parameters).toHaveLength(65535);
		expect(dump.params).toHaveLength(65535);
	}, 120_000);

	it('refuses a heterogeneous insert with 65536 actual binds through both entry points', () => {
		const rows = Array.from({ length: 32769 }, (_, i) =>
			i === 0 ? { a: null } : { a: 1, b: 2 },
		);
		const message =
			'Invalid insert: insert: batch requires 65536 parameters, exceeding PostgreSQL limit 65535';
		exactRefusal(() => insert(rows), message);
		exactRefusal(() => orm.insert('t').values(rows).dump(), message);
	}, 120_000);
	it('avoids a batch source alias colliding with target t', () => {
		const rows = [{ id: 1, a: 2 }];
		const expected =
			'UPDATE t SET a = t1.a FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS a) AS t1 WHERE t.id OPERATOR(pg_catalog.=) t1.id';
		expect(update(rows).sql).toBe(expected);
		expect(orm.update('t').batchSet('id', rows).dump().sql).toBe(expected);
	});
	it('refuses empty match keys', () => {
		const message = 'Invalid update: batchSet requires at least one match key';
		exactRefusal(
			() =>
				orm
					.update('t')
					.batchSet([], [{ id: 1, a: 2 }])
					.dump(),
			message,
		);
		exactRefusal(
			() =>
				adapter.compileBatchUpdate({
					type: 'batchUpdate',
					table: 't',
					matchColumns: [],
					updates: [{ id: 1, a: 2 }],
				}),
			message,
		);
	});
	it('refuses assignmentless batches', () => {
		const message = 'Invalid update: batchSet requires at least one assignment';
		exactRefusal(() => update([{ id: 1 }]), message);
		exactRefusal(
			() =>
				orm
					.update('t')
					.batchSet('id', [{ id: 1 }])
					.dump(),
			message,
		);
	});
	it('refuses overlapping scalar and row assignments by column name', () => {
		const message =
			"Invalid update: batchSet column 'a' also appears in scalar set";
		exactRefusal(
			() =>
				adapter.compileBatchUpdate({
					type: 'batchUpdate',
					table: 't',
					matchColumns: ['id'],
					updates: [{ id: 1, a: 2 }],
					scalarSet: { a: 9 },
				}),
			message,
		);
		exactRefusal(
			() =>
				orm
					.update('t')
					.set({ a: 9 })
					.batchSet('id', [{ id: 1, a: 2 }])
					.dump(),
			message,
		);
	});
	for (const operation of ['insert', 'upsert'] as const) {
		it(`checks maxBatchSize before ${operation} bind limits`, () => {
			const rows = Array.from({ length: 32769 }, (_, i) => ({ a: i, b: 2 }));
			const options = { maxBatchSize: 100 };
			const message = `Invalid ${operation}: Batch size 32769 exceeds maxBatchSize 100`;
			exactRefusal(
				() =>
					operation === 'insert'
						? adapter.compileInsert(
								{ type: 'insert', table: 't', values: rows },
								options,
							)
						: adapter.compileUpsert(
								{
									type: 'upsert',
									table: 't',
									values: rows,
									onConflict: { columns: ['id'] },
									action: { type: 'doNothing' },
								},
								options,
							),
				message,
			);
			const built =
				operation === 'insert'
					? orm.insert('t').values(rows)
					: orm.upsert('t').values(rows).onConflict(['id']).doNothing();
			exactRefusal(() => built.dump(options), message);
		});
		it.each([
			{ count: 1, tuples: '($1, $2)', params: [0, 2] },
			{ count: 2, tuples: '($1, $2), ($3, $4)', params: [0, 2, 1, 2] },
		])(
			`inspects ${operation} enumerable own keys once per public compilation of $count row(s)`,
			({ count, tuples, params }) => {
				const scans = Array.from({ length: count }, () => 0);
				const rows = scans.map(
					(_, index) =>
						new Proxy(
							{ id: index, a: 2 },
							{
								ownKeys(target) {
									scans[index]!++;
									return Reflect.ownKeys(target);
								},
							},
						),
				);
				const once = scans.map(() => 1);
				const built =
					operation === 'insert'
						? orm.insert('t').values(rows)
						: orm.upsert('t').values(rows).onConflict(['id']).doNothing();
				expect(scans).toEqual(once);
				const expected = `INSERT INTO t (id, a) VALUES ${tuples}${operation === 'upsert' ? ' ON CONFLICT (id) DO NOTHING' : ''}`;

				scans.fill(0);
				const direct = operation === 'insert' ? insert(rows) : upsert(rows);
				expect(direct).toMatchObject({ sql: expected, parameters: params });
				expect(scans).toEqual(once);

				// The builder holds its own copies: dump() neither reads the caller's
				// rows again nor sees a later change to them.
				scans.fill(0);
				for (const row of rows) row.a = 9;
				expect(built.dump()).toMatchObject({ sql: expected, params });
				expect(scans).toEqual(scans.map(() => 0));
			},
		);
	}
	it('ignores hidden insert cells and refuses hidden upsert and match keys', () => {
		const hidden = Object.defineProperty({ id: 1 }, 'a', { value: 99 });
		const rows = [hidden, { id: 2, a: 2 }];
		const expected = 'INSERT INTO t (id, a) VALUES ($1, DEFAULT), ($2, $3)';
		expect(insert(rows, 0)).toMatchObject({
			sql: expected,
			parameters: [1, 2, 2],
		});
		expect(orm.insert('t').values(rows).dump({ batchThreshold: 0 }).sql).toBe(
			expected,
		);
		const mismatch =
			"Invalid upsert: upsert: row 1 has key 'a' that row 0 does not";
		exactRefusal(() => upsert(rows), mismatch);
		exactRefusal(() => orm.upsert('t').values(rows), mismatch);
		const hiddenMatch = Object.defineProperty({ a: 2 }, 'id', { value: 1 });
		const missing =
			"Invalid update: update: row 0 lacks required match key 'id'";
		exactRefusal(() => update([hiddenMatch]), missing);
		exactRefusal(() => orm.update('t').batchSet('id', [hiddenMatch]), missing);
	});
	it('keeps batch updates outside maxBatchSize', () => {
		const rows = [
			{ id: 1, a: 2 },
			{ id: 2, a: 3 },
		];
		expect(
			orm.update('t').batchSet('id', rows).dump({ maxBatchSize: 1 }).sql,
		).toBe(update(rows).sql);
	});
	it('validates upsert shape before maxBatchSize', () => {
		const rows = [{ id: 1, a: 2 }, { id: 2 }];
		const message =
			"Invalid upsert: upsert: row 1 lacks key 'a' present in row 0";
		exactRefusal(
			() =>
				adapter.compileUpsert(
					{
						type: 'upsert',
						table: 't',
						values: rows,
						onConflict: { columns: ['id'] },
						action: { type: 'doNothing' },
					},
					{ maxBatchSize: 1 },
				),
			message,
		);
		exactRefusal(
			() =>
				orm
					.upsert('t')
					.values(rows)
					.onConflict(['id'])
					.doNothing()
					.dump({ maxBatchSize: 1 }),
			message,
		);
	});
	it('checks the final bind limit after unnest upsert action renumbering', () => {
		const where = {
			kind: 'and' as const,
			conditions: Array.from({ length: 65535 }, () => ({
				kind: 'comparison' as const,
				field: 'id',
				operator: 'eq' as const,
				value: 7,
			})),
		};
		const message =
			'Invalid upsert: upsert: batch requires 65536 parameters, exceeding PostgreSQL limit 65535';
		exactRefusal(
			() =>
				adapter.compileUpsert(
					{
						type: 'upsert',
						table: 't',
						values: [{ id: 1 }],
						onConflict: { columns: ['id'] },
						action: { type: 'doUpdate', set: { a: sql('42') }, where },
					},
					{ batchThreshold: 0 },
				),
			message,
		);
		exactRefusal(
			() =>
				orm
					.upsert('t')
					.values([{ id: 1 }])
					.onConflict(['id'])
					.doUpdate({ a: sql('42') }, where)
					.dump({ batchThreshold: 0 }),
			message,
		);
	}, 120_000);
	it('checks the final bind limit of an upsert from a batch', {
		timeout: 120_000,
	}, () => {
		// The batch binds 2 parameters, each comparison 1, the conflict set 1.
		const where = (comparisons: number) => ({
			kind: 'and' as const,
			conditions: Array.from({ length: comparisons }, () => ({
				kind: 'comparison' as const,
				field: 'id',
				operator: 'eq' as const,
				value: 7,
			})),
		});
		const o = orm as any;
		const batch = o.batchValues(
			[[1], [2]],
			['id', 'a'],
			['integer', 'integer'],
		);
		const upsertFrom = (comparisons: number) =>
			o
				.upsert('t')
				.from(batch)
				.where(where(comparisons))
				.onConflict(['id'])
				.doUpdate({ a: 42 })
				.dump();
		expect(upsertFrom(65532).params).toHaveLength(65535);
		exactRefusal(
			() => upsertFrom(65533),
			'Invalid upsert: upsert: batch requires 65536 parameters, exceeding PostgreSQL limit 65535',
		);
	});
	it('discovers only enumerable own keys', () => {
		const row = Object.defineProperty({ a: 1 }, 'b', {
			value: 2,
			enumerable: false,
		});
		expect(insert([row]).sql).toBe('INSERT INTO t (a) VALUES ($1)');
		expect(orm.insert('t').values([row]).dump().sql).toBe(
			'INSERT INTO t (a) VALUES ($1)',
		);
		const guide = readFileSync(
			new URL('../../../docs/guide/mutations.md', import.meta.url),
			'utf8',
		);
		expect(guide).toContain(
			'Missing enumerable own keys use the column DEFAULT',
		);
		expect(guide).toContain('requires identical enumerable own keys');
		expect(guide).toContain(
			'Batch upsert rows must have identical enumerable own keys',
		);
		const jsdoc = readFileSync(
			new URL('../../../core/src/dx/mutation-builders.ts', import.meta.url),
			'utf8',
		);
		expect(jsdoc).toContain('Missing enumerable own keys use DEFAULT');
		expect(jsdoc).toContain('Rows must share enumerable own keys');
		expect(jsdoc).toContain('Batch rows must share enumerable own keys');
	});
	it('gives operation-valid array refusal advice for update', () => {
		const rows = [
			{ id: 1, tags: ['a'] },
			{ id: 2, tags: ['b'] },
		];
		const arrayOrm = createOrm({ model: db.model, adapter });
		const message =
			"Batch mutation of array-typed column 'tags' (text[]) is not supported: unnest flattens multi-dimensional arrays. Use single-row updates, or scalar set for a non-match assignment column only when every row should receive the same array.";
		exactRefusal(() => update(rows), message);
		exactRefusal(
			() => arrayOrm.update('t').batchSet('id', rows).dump(),
			message,
		);
	});
	for (const operation of ['insert', 'upsert'] as const) {
		it(`takes VALUES for array-typed columns for ${operation}`, () => {
			const tail = operation === 'upsert' ? ' ON CONFLICT (id) DO NOTHING' : '';
			const compile = operation === 'insert' ? insert : upsert;
			const arrays = compile(
				[
					{ id: 1, tags: ['a'] },
					{ id: 2, tags: ['b'] },
				],
				0,
			);
			expect({ sql: arrays.sql, params: arrays.parameters }).toEqual({
				sql: `INSERT INTO t (id, tags) VALUES ($1, $2), ($3, $4)${tail}`,
				params: [1, ['a'], 2, ['b']],
			});
			const nulls = compile(
				[
					{ id: 1, tags: null },
					{ id: 2, tags: null },
				],
				0,
			);
			expect({ sql: nulls.sql, params: nulls.parameters }).toEqual({
				sql: `INSERT INTO t (id, tags) VALUES ($1, NULL), ($2, NULL)${tail}`,
				params: [1, 2],
			});
		});
	}
});
