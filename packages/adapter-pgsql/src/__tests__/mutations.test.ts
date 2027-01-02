/**
 * Mutation Compiler Tests
 */

import {
	cast,
	createOrm,
	eq,
	exists,
	existsSubquery,
	fn,
	literal,
	ModelIRImpl,
	notExists,
	param,
	ref,
	SubqueryExpression,
	schema as schemaFn,
	UnsafeOperationError,
} from '@dbsp/core';

import type {
	ColumnIR,
	DeleteIntent,
	ModelIR,
	TableIR,
	UpdateIntent,
} from '@dbsp/types';

import type { Node } from '@pgsql/types';
import { describe, expect, it } from 'vitest';
import { createDeclaredNameResolver } from '../declared-name-resolver.js';
import type { CompilerContext, CompilerState } from '../handlers/types.js';
import {
	buildOnConflictClause,
	compileDelete,
	compileInsert,
	compileUpdate,
	compileUpsert,
	conditionalUpdate,
	type DeleteConfig,
	excludedRef,
	type InsertConfig,
	type UpdateConfig,
	type UpsertConfig,
} from '../mutations/index.js';
import { compileUnnestInsert } from '../mutations/mutation-compiler.js';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';
import { deparse } from '../pgsql-deparser.js';
import { createPgPhysicalModel } from '../physical-model/index.js';
import { queryLocal } from '../sql-identifier.js';

describe('insert returning matchInput', () => {
	const sequenceKey = {
		type: 'integer',
		primaryKey: true,
		autoIncrement: true,
	} as const;
	const database = schemaFn({
		t: { id: sequenceKey, k: 'text', n: { type: 'integer', nullable: true } },
		provided: { id: { type: 'integer', primaryKey: true }, k: 'text' },
		composite: {
			id: sequenceKey,
			part: { type: 'integer', primaryKey: true },
			k: 'text',
		},
		identities: {
			id: { type: 'integer', primaryKey: true },
			ticket: 'integer',
			k: { type: 'text', unique: true },
		},
		types: {
			id: sequenceKey,
			box: { type: 'text', dbType: 'box' },
			catalogBox: { type: 'text', dbType: 'pg_catalog.box' },
			geometry: { type: 'text', dbType: 'gis.geometry' },
			geography: { type: 'text', dbType: 'gis.geography' },
			bare_geometry: { type: 'text', dbType: 'geometry' },
			bare_geography: { type: 'text', dbType: 'geography' },
			array: { type: 'text', dbType: 'text[]' },
			catalogArray: { type: 'text', dbType: 'pg_catalog._int4' },
			unqualifiedCatalogArray: { type: 'text', dbType: '_int4' },
			aclArray: { type: 'text', dbType: 'pg_catalog._aclitem' },
			customScalar: { type: 'text', dbType: 'app._int4' },
			text: 'text',
			number: 'integer',
		},
	});
	const tables = new Map(database.model.tables);
	const table = tables.get('t') as TableIR;
	tables.set('t', {
		...table,
		primaryKeyName: 't_pkey',
		columns: table.columns.map((column) => {
			if (column.name === 'n')
				return { ...column, unique: true, uniqueConstraintName: 't_n_key' };
			if (column.name === 'id')
				return { ...column, unique: true, uniqueConstraintName: 't_id_unique' };
			return column;
		}),
	});
	const identities = tables.get('identities') as TableIR;
	tables.set('identities', {
		...identities,
		columns: identities.columns.map((column) =>
			column.name === 'k' ? column : { ...column, identity: 'always' },
		),
	});
	const model = new ModelIRImpl(tables, new Map(database.model.relations));
	const orm = createOrm({
		schema: { ...database, model },
		adapter: createPgCompileOnlyAdapter(),
	});
	const enabled = { matchInput: true } as const;
	const shortRows = [
		{ k: 'k3', n: 0 },
		{ k: 'k2', n: 1 },
		{ k: 'k1', n: 2 },
	];
	const shortParameters = [['k3', 'k2', 'k1'], [0, 1, 2], '"t"', 'id'];
	const directSource = [
		'FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.text[])) AS dbsp_c0, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS dbsp_c1,',
		'pg_catalog.unnest(ARRAY(SELECT g FROM pg_catalog.generate_series(CAST(1 AS bigint), GREATEST(pg_catalog.cardinality(CAST($1 AS pg_catalog.text[])), pg_catalog.cardinality(CAST($2 AS pg_catalog.int4[])))) AS g ORDER BY g)) AS dbsp_ord) AS dbsp_input),',
	].join(' ');
	const reservation = (
		operation: 'insert' | 'upsert',
		target = 't',
		source = directSource,
		relation = '$3',
		key = '$4',
	) =>
		[
			'WITH dbsp_reserved AS (SELECT dbsp_input.dbsp_ord, pg_catalog.nextval((SELECT',
			'COALESCE(CAST(dbsp_sequence.dbsp_sequence_name AS pg_catalog.regclass),',
			`CAST(CAST(pg_catalog.concat('${operation} on t: key ''', CAST(${key} AS pg_catalog.text),`,
			`''' has no sequence on this table; insert through the table that owns it') AS pg_catalog.int4) AS pg_catalog.regclass))`,
			`FROM (SELECT pg_catalog.pg_get_serial_sequence(CAST(CAST(${relation} AS pg_catalog.regclass) AS pg_catalog.text), ${key}) AS dbsp_sequence_name) AS dbsp_sequence)) AS dbsp_key, dbsp_input.dbsp_c0, dbsp_input.dbsp_c1`,
			source,
			`dbsp_inserted AS (INSERT INTO ${target} (id, k, n) SELECT dbsp_reserved.dbsp_key, dbsp_reserved.dbsp_c0, dbsp_reserved.dbsp_c1 FROM dbsp_reserved`,
		].join(' ');
	const join = [
		'RETURNING t.id AS dbsp_returned_key, t.id AS dbsp_r0, t.k AS dbsp_r1),',
		'dbsp_matched AS (SELECT dbsp_reserved.dbsp_ord, dbsp_inserted.dbsp_returned_key, dbsp_inserted.dbsp_r0, dbsp_inserted.dbsp_r1',
		'FROM dbsp_reserved FULL JOIN dbsp_inserted ON dbsp_reserved.dbsp_key OPERATOR(pg_catalog.=) dbsp_inserted.dbsp_returned_key)',
		'SELECT dbsp_matched.dbsp_ord, dbsp_matched.dbsp_returned_key IS NOT NULL AS dbsp_inserted_row, dbsp_matched.dbsp_r0 AS id, dbsp_matched.dbsp_r1 AS k FROM dbsp_matched',
	].join(' ');
	const unmatched =
		'(SELECT pg_catalog.count(*) FROM dbsp_inserted WHERE NOT (EXISTS (SELECT 1 FROM dbsp_reserved WHERE dbsp_reserved.dbsp_key OPERATOR(pg_catalog.=) dbsp_inserted.dbsp_returned_key)))';
	const returnedDuplicates =
		'(SELECT pg_catalog.count(*) FROM (SELECT 1 FROM dbsp_inserted GROUP BY dbsp_returned_key HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS dbsp_returned_duplicates)';
	const reservedDuplicates =
		'(SELECT pg_catalog.count(*) FROM (SELECT 1 FROM dbsp_reserved GROUP BY dbsp_key HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS dbsp_reserved_duplicates)';
	const countChecks = (operation: 'insert' | 'upsert') =>
		[
			'WHERE (SELECT CASE',
			`WHEN ${unmatched} OPERATOR(pg_catalog.>) 0 THEN CAST(pg_catalog.concat('${operation} on t: ', ${unmatched}, ' returned rows match no input row') AS pg_catalog.int4)`,
			`WHEN ${returnedDuplicates} OPERATOR(pg_catalog.>) 0 THEN CAST(pg_catalog.concat('${operation} on t: ', ${returnedDuplicates}, ' returned keys repeat') AS pg_catalog.int4)`,
			`WHEN ${reservedDuplicates} OPERATOR(pg_catalog.>) 0 THEN CAST(pg_catalog.concat('${operation} on t: ', ${reservedDuplicates}, ' reserved keys repeat') AS pg_catalog.int4)`,
		].join(' ');
	const missingRows =
		'(SELECT pg_catalog.count(*) FROM dbsp_reserved) OPERATOR(pg_catalog.-) (SELECT pg_catalog.count(*) FROM dbsp_inserted)';
	const missingCheck = `WHEN (${missingRows}) OPERATOR(pg_catalog.>) 0 THEN CAST(pg_catalog.concat('insert on t: ', ${missingRows}, ' input rows have no inserted row') AS pg_catalog.int4)`;
	const expectedInsert = `${reservation('insert')} ${join} ${countChecks('insert')} ${missingCheck} END) IS NULL`;
	const expectedUpsert = `${reservation('upsert')} ON CONFLICT (k) DO NOTHING ${join} ${countChecks('upsert')} END) IS NULL`;
	const insert = () => orm.insert('t');
	const upsert = () => orm.upsert('t').values(shortRows);

	it('compiles the explicit name of the upsert arbiter', () => {
		const query = upsert()
			.onConflictConstraint('t_n_key')
			.doNothing()
			.returning(['id', 'k'], enabled)
			.dump();
		expect(query.sql).toBe(
			`${reservation('upsert')} ON CONFLICT ON CONSTRAINT t_n_key DO NOTHING ${join} ${countChecks('upsert')} END) IS NULL`,
		);
		expect(query.params).toStrictEqual(shortParameters);
	});

	function withTypeMetadata(k: Partial<ColumnIR>, n: Partial<ColumnIR> = {}) {
		const tables = new Map(model.tables);
		tables.set('t', {
			...table,
			columns: table.columns.map((column) => ({
				...column,
				...(column.name === 'k' ? k : column.name === 'n' ? n : {}),
			})),
		});
		return createOrm({
			model: new ModelIRImpl(tables, new Map(model.relations)),
			adapter: createPgCompileOnlyAdapter(),
		});
	}

	it('uses json transport for logical json and honors the explicit physical override', () => {
		const json = withTypeMetadata(
			{ type: 'json' },
			{ type: 'json', originalDbType: 'pg_catalog.jsonb' },
		);
		const cells = [{ k: '{ "n": 1, "n": 2 }', n: '{ "n": 1, "n": 2 }' }];
		const compiled = [
			json.insert('t').values(cells).returning(['id', 'k'], enabled).dump(),
			json
				.upsert('t')
				.values(cells)
				.onConflict(['k'])
				.doNothing()
				.returning(['id', 'k'], enabled)
				.dump(),
		];
		for (const [index, expected] of [
			expectedInsert,
			expectedUpsert,
		].entries()) {
			expect(compiled[index]?.sql).toBe(
				expected
					.replaceAll(
						'CAST($1 AS pg_catalog.text[])',
						'CAST($1 AS pg_catalog.json[])',
					)
					.replaceAll(
						'CAST($2 AS pg_catalog.int4[])',
						'CAST($2 AS pg_catalog.jsonb[])',
					),
			);
		}
	});

	it('keeps the existing cast for authored names and models without catalog provenance', () => {
		const legacy = withTypeMetadata({ originalDbType: 'text' });
		const authored = schemaFn({
			t: {
				id: { type: 'integer', primaryKey: true, autoIncrement: true },
				k: { type: 'text', dbType: 'pg_catalog.text' },
				n: 'integer',
			},
		});
		const qualified = createOrm({
			schema: authored,
			adapter: createPgCompileOnlyAdapter(),
		});
		const bare = createOrm({
			schema: schemaFn({
				t: { ...authored.definition.t, k: { type: 'text', dbType: 'text' } },
			}),
			adapter: createPgCompileOnlyAdapter(),
		});
		const bareSql = expectedInsert.replaceAll(
			'CAST($1 AS pg_catalog.text[])',
			'CAST($1 AS text[])',
		);
		expect(
			legacy
				.insert('t')
				.values(shortRows)
				.returning(['id', 'k'], enabled)
				.dump().sql,
		).toBe(bareSql);
		expect(
			bare.insert('t').values(shortRows).returning(['id', 'k'], enabled).dump()
				.sql,
		).toBe(bareSql);
		expect(
			qualified
				.insert('t')
				.values(shortRows)
				.returning(['id', 'k'], enabled)
				.dump().sql,
		).toBe(expectedInsert);
	});

	it('refuses a JavaScript array for a logical json cell with a physical text declaration', () => {
		const text = withTypeMetadata({
			type: 'json',
			originalDbType: 'pg_catalog.text',
		});
		expect(() =>
			text
				.insert('t')
				.values({ k: [1, 2] })
				.returning(['id'], enabled)
				.dump(),
		).toThrow(
			expect.objectContaining({
				message:
					"Invalid insert: returning({ matchInput }) cannot carry column 'k': row 1 has an array cell outside a JSON column; remove matchInput to keep it",
			}),
		);
	});

	it('binds nullable typed values and their positions in the exact SQL', () => {
		const fixtures = [
			{
				modelType: 'datetime',
				cast: 'pg_catalog.timestamptz',
				input: [
					{ k: 'text', n: null },
					{ k: 'other', n: '2025-01-02 12:00:00' },
				],
				values: ['2025-01-02 12:00:00'],
				positions: [2],
			},
			{
				modelType: 'text',
				cast: 'pg_catalog.bytea',
				input: [
					{ k: 'text', n: null },
					{ k: 'other', n: null },
				],
				values: [],
				positions: [],
			},
		] as const;
		for (const { modelType, cast, input, values, positions } of fixtures) {
			const database = withTypeMetadata(
				{},
				{ type: modelType, originalDbType: cast },
			);
			for (const operation of ['insert', 'upsert'] as const) {
				const builder =
					operation === 'insert'
						? database.insert('t')
						: database.upsert('t').onConflict(['k']).doNothing();
				const source = [
					'FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.text[])) AS dbsp_c0,',
					`pg_catalog.unnest(ARRAY(SELECT CASE WHEN dbsp_packed1.dbsp_ord IS NULL THEN NULL::${cast} ELSE dbsp_packed1.dbsp_c1 END`,
					'FROM (SELECT pg_catalog.generate_series(CAST(1 AS bigint), CAST(2 AS bigint)) AS dbsp_ord) AS dbsp_positions1',
					`LEFT JOIN (SELECT pg_catalog.unnest(CAST($2 AS ${cast}[])) AS dbsp_c1, pg_catalog.unnest(CAST($3 AS pg_catalog.int4[])) AS dbsp_ord) AS dbsp_packed1`,
					'ON dbsp_positions1.dbsp_ord OPERATOR(pg_catalog.=) dbsp_packed1.dbsp_ord ORDER BY dbsp_positions1.dbsp_ord)) AS dbsp_c1,',
					'pg_catalog.generate_series(CAST(1 AS bigint), CAST(2 AS bigint)) AS dbsp_ord',
					`WHERE CASE WHEN pg_catalog.current_setting('array_nulls') OPERATOR(pg_catalog.=) 'on' THEN true ELSE CAST(pg_catalog.concat('${operation} on t: returning({ matchInput }) requires array_nulls=on for SQL NULL cells') AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS dbsp_input),`,
				].join(' ');
				const reserve = reservation(operation, 't', source, '$4', '$5');
				const expected =
					operation === 'insert'
						? `${reserve} ${join} ${countChecks('insert')} ${missingCheck} END) IS NULL`
						: `${reserve} ON CONFLICT (k) DO NOTHING ${join} ${countChecks('upsert')} END) IS NULL`;
				const dump = builder
					.values(input)
					.returning(['id', 'k'], enabled)
					.dump();
				expect(dump.sql).toBe(expected);
				expect(dump.params).toStrictEqual([
					['text', 'other'],
					values,
					positions,
					'"t"',
					'id',
				]);
			}
		}

		const ordinary = insert()
			.values(Array.from({ length: 60 }, () => ({ k: 'text', n: null })))
			.returning(['id', 'k'])
			.dump();
		expect(ordinary.sql).toBe(
			'INSERT INTO t (k, n) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.text[])) AS k, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS n ' +
				"WHERE CASE WHEN NOT (EXISTS (SELECT 1 FROM (SELECT pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS value, pg_catalog.generate_subscripts(CAST($2 AS pg_catalog.int4[]), 1) AS position) AS bound_cells WHERE pg_catalog.get_bit('xFFFFFFFFFFFFFFF'::pg_catalog.varbit, position OPERATOR(pg_catalog.-) 1) OPERATOR(pg_catalog.=) 1 AND value IS DISTINCT FROM NULL)) THEN true " +
				"ELSE CAST(pg_catalog.concat('insert into t: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($2 AS pg_catalog.int4[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END " +
				'RETURNING t.id AS id, t.k AS k',
		);
	});

	it('refuses a named catalog array type before execution', () => {
		expect(() =>
			orm
				.insert('types')
				.values({ catalogArray: '{1,2}' })
				.returning(['id'], enabled)
				.dump(),
		).toThrow(
			"Invalid insert: returning({ matchInput }) cannot carry column 'catalogArray': it is array-typed; remove matchInput to keep it",
		);
	});

	it('refuses unqualified and catalogue array spellings and accepts a qualified custom scalar', () => {
		for (const row of [
			{ unqualifiedCatalogArray: '{1,2}' },
			{ aclArray: '{alice=r/alice}' },
		]) {
			const column = Object.keys(row)[0];
			expect(() =>
				orm.insert('types').values(row).returning(['id'], enabled).dump(),
			).toThrow(
				`Invalid insert: returning({ matchInput }) cannot carry column '${column}': it is array-typed; remove matchInput to keep it`,
			);
		}
		const dump = orm
			.insert('types')
			.values({ customScalar: 'scalar', number: 1 })
			.returning(['id', 'customScalar'], enabled)
			.dump();
		const expected = expectedInsert
			.replaceAll('insert on t:', 'insert on types:')
			.replace(
				'INSERT INTO t (id, k, n)',
				'INSERT INTO types (id, "customScalar", number)',
			)
			.replace(
				'RETURNING t.id AS dbsp_returned_key, t.id AS dbsp_r0, t.k AS dbsp_r1',
				'RETURNING types.id AS dbsp_returned_key, types.id AS dbsp_r0, types."customScalar" AS dbsp_r1',
			)
			.replaceAll('CAST($1 AS pg_catalog.text[])', 'CAST($1 AS app._int4[])')
			.replace(
				'dbsp_matched.dbsp_r1 AS k',
				'dbsp_matched.dbsp_r1 AS "customScalar"',
			);
		expect([dump.sql, dump.params]).toEqual([
			expected,
			[['scalar'], [1], '"types"', 'id'],
		]);
	});

	it('compiles BY DEFAULT without an override on a qualified target', () => {
		const byDefault = new Map(tables);
		byDefault.set('t', {
			...table,
			columns: table.columns.map((column) => {
				if (column.name !== 'id') return column;
				const { autoIncrement: _autoIncrement, ...key } = column;
				return { ...key, identity: 'byDefault' };
			}),
		});
		const db = createOrm({
			schema: {
				...database,
				model: new ModelIRImpl(byDefault, new Map(database.model.relations)),
			},
			adapter: createPgCompileOnlyAdapter(),
		}).withSchema('match_identity_test');
		const dump = db
			.insert('t')
			.values(shortRows)
			.returning(['id', 'k'], enabled)
			.dump();
		expect([dump.sql, dump.params]).toEqual([
			`${reservation('insert', 'match_identity_test.t')} ${join} ${countChecks('insert')} ${missingCheck} END) IS NULL`,
			[['k3', 'k2', 'k1'], [0, 1, 2], '"match_identity_test"."t"', 'id'],
		]);
	});

	it.each([
		['smallserial', 'int2'],
		['serial2', 'int2'],
		['serial', 'int4'],
		['serial4', 'int4'],
		['bigserial', 'int8'],
		['serial8', 'int8'],
	])(
		'compiles the physical array cast for secondary %s',
		(dbType, physical) => {
			const db = createOrm({
				schema: schemaFn({
					t: { id: sequenceKey, k: 'text', n: { type: 'integer', dbType } },
				}),
				adapter: createPgCompileOnlyAdapter(),
			});
			const dump = db
				.insert('t')
				.values(shortRows)
				.returning(['id', 'k'], enabled)
				.dump();
			expect([dump.sql, dump.params]).toEqual([
				expectedInsert.replaceAll(
					'CAST($2 AS pg_catalog.int4[])',
					`CAST($2 AS pg_catalog.${physical}[])`,
				),
				shortParameters,
			]);
		},
	);

	const keyDeclared = (dbType: string) =>
		createOrm({
			schema: schemaFn({
				t: {
					id: { type: 'integer', dbType, primaryKey: true },
					k: 'text',
					n: { type: 'integer', nullable: true },
				},
			}),
			adapter: createPgCompileOnlyAdapter(),
		});

	it.each([
		'serial',
		'serial2',
		'serial4',
		'serial8',
		'smallserial',
		'bigserial',
	])('takes a key declared %s as a key generated by a sequence', (dbType) => {
		const db = keyDeclared(dbType);
		const i = db
			.insert('t')
			.values(shortRows)
			.returning(['id', 'k'], enabled)
			.dump();
		expect([i.sql, i.params]).toEqual([expectedInsert, shortParameters]);
		const u = db
			.upsert('t')
			.values(shortRows)
			.onConflict(['k'])
			.doNothing()
			.returning(['id', 'k'], enabled)
			.dump();
		expect([u.sql, u.params]).toEqual([expectedUpsert, shortParameters]);
	});

	it('takes a key of a type named serial in another schema as a key without a sequence', () => {
		expect(() =>
			keyDeclared('app.serial')
				.insert('t')
				.values(shortRows)
				.returning(['id'], enabled)
				.dump(),
		).toThrow('needs a single-column key generated by a sequence');
	});

	it('refuses custom serialization nested inside scalar cells', () => {
		let calls = 0;
		const value = param({
			nested: {
				toJSON() {
					calls++;
					return 'serialized';
				},
			},
		});
		expect(() =>
			orm
				.insert('types')
				.values({ text: value } as never)
				.returning(['id'], enabled)
				.dump(),
		).toThrow(
			"Invalid insert: returning({ matchInput }) cannot carry column 'text': row 1 has a cell an array cannot carry; remove matchInput to keep it",
		);
		expect(calls).toBe(0);
	});

	it('compiles the same exact one-statement SQL for 3 or 60 rows', () => {
		const keys = [
			'k60',
			'k59',
			'k58',
			'k57',
			'k56',
			'k55',
			'k54',
			'k53',
			'k52',
			'k51',
			'k50',
			'k49',
			'k48',
			'k47',
			'k46',
			'k45',
			'k44',
			'k43',
			'k42',
			'k41',
			'k40',
			'k39',
			'k38',
			'k37',
			'k36',
			'k35',
			'k34',
			'k33',
			'k32',
			'k31',
			'k30',
			'k29',
			'k28',
			'k27',
			'k26',
			'k25',
			'k24',
			'k23',
			'k22',
			'k21',
			'k20',
			'k19',
			'k18',
			'k17',
			'k16',
			'k15',
			'k14',
			'k13',
			'k12',
			'k11',
			'k10',
			'k9',
			'k8',
			'k7',
			'k6',
			'k5',
			'k4',
			'k3',
			'k2',
			'k1',
		];
		const nums = [
			0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
			21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38,
			39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56,
			57, 58, 59,
		];
		const short = insert()
			.values(shortRows)
			.returning(['id', 'k'], enabled)
			.dump();
		const long = insert()
			.values(
				Array.from({ length: 60 }, (_, n) => ({
					k: `k${60 - n}`,
					n,
				})),
			)
			.returning(['id', 'k'], enabled)
			.dump();
		expect([short.sql, short.params]).toEqual([
			expectedInsert,
			shortParameters,
		]);
		expect([long.sql, long.params]).toEqual([
			expectedInsert,
			[keys, nums, '"t"', 'id'],
		]);
	});

	it('keeps the option when values, onConflict or doNothing follow it', () => {
		const i = insert().returning(['id', 'k'], enabled).values(shortRows).dump();
		const u = upsert()
			.returning(['id', 'k'], enabled)
			.onConflict(['k'])
			.doNothing()
			.dump();
		expect([i.sql, i.params]).toEqual([expectedInsert, shortParameters]);
		expect([u.sql, u.params]).toEqual([expectedUpsert, shortParameters]);
		const uAfterValues = orm
			.upsert('t')
			.returning(['id', 'k'], enabled)
			.values(shortRows)
			.onConflict(['k'])
			.doNothing()
			.dump();
		expect([uAfterValues.sql, uAfterValues.params]).toEqual([
			expectedUpsert,
			shortParameters,
		]);
	});

	it('keeps ordinary RETURNING when omitted, false, or replaced', () => {
		const i = insert().values(shortRows);
		const u = upsert().onConflict(['k']).doNothing();
		const expected = 'INSERT INTO t (k, n) VALUES ($1, $2), ($3, $4), ($5, $6)';
		const parameters = ['k3', 0, 'k2', 1, 'k1', 2];
		for (const b of [
			i.returning(['id']),
			i.returning(['id'], { matchInput: false }),
			i.returning(['k'], enabled).returning(['id']),
			i.returning(['k'], enabled).returning(['id'], { matchInput: false }),
		]) {
			const d = b.dump();
			expect([d.sql, d.params]).toEqual([
				`${expected} RETURNING t.id AS id`,
				parameters,
			]);
		}
		for (const b of [
			u.returning(['id']),
			u.returning(['id'], { matchInput: false }),
			u.returning(['k'], enabled).returning(['id']),
			u.returning(['k'], enabled).returning(['id'], { matchInput: false }),
		]) {
			const d = b.dump();
			expect([d.sql, d.params]).toEqual([
				`${expected} ON CONFLICT (k) DO NOTHING RETURNING t.id AS id`,
				parameters,
			]);
		}
	});

	it.each([
		['provided', { k: 'x' }],
		['composite', { k: 'x', part: 1 }],
	] as const)(
		'refuses a key on %s without one generated primary-key column',
		(t, row) => {
			expect(() =>
				orm
					.insert(t)
					.values(row as never)
					.returning(['id'], enabled)
					.dump(),
			).toThrow(
				`Invalid insert: returning({ matchInput }) needs a single-column key generated by a sequence (serial or identity); ${t}'s key is not`,
			);
		},
	);

	it('refuses supplied keys, even when undefined', () => {
		for (const id of [1, undefined])
			expect(() =>
				insert()
					.values({ id, k: 'k' } as never)
					.returning(['k'], enabled)
					.dump(),
			).toThrow(
				"Invalid insert: returning({ matchInput }) cannot be used when the rows set the key column 'id'; leave it to the sequence",
			);
	});

	it('refuses heterogeneous insert rows', () => {
		expect(() =>
			insert()
				.values([{ k: 'a', n: 1 }, { k: 'b' }])
				.returning(['id'], enabled)
				.dump(),
		).toThrow(
			'Invalid insert: returning({ matchInput }) needs uniform rows: every row must name the same columns; pass null for a column a row leaves empty',
		);
	});

	it('refuses doUpdate in either call order', () => {
		const u = upsert().onConflict(['k']);
		for (const b of [
			u.doUpdate({ n: 4 }).returning(['id'], enabled),
			u.returning(['id'], enabled).doUpdate({ n: 4 }),
		])
			expect(() => b.dump()).toThrow(
				'Invalid upsert: returning({ matchInput }) needs doNothing(): an update on conflict does not return the key reserved for that input row',
			);
	});

	it('refuses key and empty conflict targets in either call order', () => {
		const u = upsert();
		const after = u.returning(['id'], enabled);
		for (const b of [
			u.onConflict(['id']).doNothing().returning(['id'], enabled),
			after.onConflict(['id']).doNothing(),
			u.onConflict(['k', 'id']).doNothing().returning(['id'], enabled),
			after.onConflict(['k', 'id']).doNothing(),
			u.onConflictConstraint('t_pkey').doNothing().returning(['id'], enabled),
			after.onConflictConstraint('t_pkey').doNothing(),
			u.onConflictConstraint('pk_t').doNothing().returning(['id'], enabled),
			after.onConflictConstraint('pk_t').doNothing(),
			u
				.onConflictConstraint('t_id_unique')
				.doNothing()
				.returning(['id'], enabled),
			after.onConflictConstraint('t_id_unique').doNothing(),
			u.onConflict([]).doNothing().returning(['id'], enabled),
			after.onConflict([]).doNothing(),
		]) {
			expect(() => b.dump()).toThrow(
				"Invalid upsert: returning({ matchInput }) needs a different arbiter: the conflict target must name columns other than the key 'id', which the statement reserves",
			);
		}
	});

	it('accepts a UNIQUE constraint with the name dbsp computes for a key', () => {
		const tables = new Map(model.tables);
		tables.set('t', {
			...(tables.get('t') as TableIR),
			uniqueConstraints: [{ name: 'pk_t', columns: ['k', 'n'] }],
		});
		const dump = createOrm({
			model: new ModelIRImpl(tables, new Map(model.relations)),
			adapter: createPgCompileOnlyAdapter(),
		})
			.upsert('t')
			.values(shortRows)
			.onConflictConstraint('pk_t')
			.doNothing()
			.returning(['id', 'k'], enabled)
			.dump();
		expect(dump.sql).toBe(
			expectedUpsert.replace(
				'ON CONFLICT (k) DO NOTHING',
				'ON CONFLICT ON CONSTRAINT pk_t DO NOTHING',
			),
		);
	});

	it('refuses pk_<table> when a UNIQUE constraint has that name once mapped', () => {
		const upsert = createOrm({
			model: new ModelIRImpl(
				new Map([
					[
						'tBox',
						{
							...(model.tables.get('t') as TableIR),
							name: 'tBox',
							primaryKeyName: 't_box_pkey',
							uniqueConstraints: [{ name: 'pk_t_box', columns: ['k', 'n'] }],
						},
					],
				]),
				new Map(),
			),
			adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
		})
			.upsert('tBox')
			.values(shortRows)
			.onConflictConstraint('pk_tBox')
			.doNothing();
		for (const statement of [upsert, upsert.returning(['id', 'k'], enabled)])
			expect(() => statement.dump()).toThrow(
				"Declared constraint 'tBox.pk_tBox' is absent from the physical model.",
			);
	});

	it('refuses batch and CTE sources, including after where', () => {
		const batch = orm.batchValues([['x']], ['k'], ['text']);
		const filter = eq('k', 'x');
		const batchInsert = insert().from(batch);
		const batchUpsert = orm
			.upsert('t')
			.from(batch)
			.onConflict(['k'])
			.doNothing();
		const fromInsert = batchInsert.returning(['id'], enabled);
		const fromUpsert = batchUpsert.returning(['id'], enabled);
		const beforeInsert = insert().returning(['id'], enabled).from(batch);
		const beforeUpsert = orm
			.upsert('t')
			.returning(['id'], enabled)
			.from(batch)
			.onConflict(['k'])
			.doNothing();
		const cte = orm.withCte('input').fromUnnest({ k: ['x'] }, { k: 'text' });
		for (const [label, b] of [
			['insert', fromInsert],
			['insert', fromInsert.where(filter)],
			['insert', batchInsert.where(filter).returning(['id'], enabled)],
			['upsert', fromUpsert],
			['upsert', fromUpsert.where(filter)],
			['upsert', batchUpsert.where(filter).returning(['id'], enabled)],
			['insert', beforeInsert],
			['insert', beforeInsert.where(filter)],
			['upsert', beforeUpsert],
			['upsert', beforeUpsert.where(filter)],
			[
				'insert',
				cte.query((db) =>
					db
						.insert('t')
						.from('input', { columns: ['k'] })
						.returning(['id'], enabled),
				),
			],
			[
				'upsert',
				cte.query((db) =>
					db
						.upsert('t')
						.from('input', { columns: ['k'] })
						.onConflict(['k'])
						.doNothing()
						.returning(['id'], enabled),
				),
			],
			[
				'insert',
				cte.query((db) =>
					db
						.insert('t')
						.returning(['id'], enabled)
						.from('input', { columns: ['k'] }),
				),
			],
			[
				'upsert',
				cte.query((db) =>
					db
						.upsert('t')
						.returning(['id'], enabled)
						.from('input', { columns: ['k'] })
						.onConflict(['k'])
						.doNothing(),
				),
			],
			[
				'insert',
				cte.query((db) =>
					db
						.insert('t')
						.returning(['id'], enabled)
						.from('input', { columns: ['k'] })
						.where(filter),
				),
			],
			[
				'upsert',
				cte.query((db) =>
					db
						.upsert('t')
						.returning(['id'], enabled)
						.from('input', { columns: ['k'] })
						.onConflict(['k'])
						.doNothing()
						.where(filter),
				),
			],
			[
				'insert',
				cte.query((db) =>
					db
						.insert('t')
						.from('input', { columns: ['k'] })
						.where(filter)
						.returning(['id'], enabled),
				),
			],
			[
				'upsert',
				cte.query((db) =>
					db
						.upsert('t')
						.from('input', { columns: ['k'] })
						.onConflict(['k'])
						.doNothing()
						.where(filter)
						.returning(['id'], enabled),
				),
			],
		] as const)
			expect(() => b.dump()).toThrow(
				`Invalid ${label}: returning({ matchInput }) needs values() rows`,
			);
	});

	it('refuses cells outside column array transport and accepts param', () => {
		for (const [row, message] of [
			[
				{ box: '(1,2),(3,4)' },
				"column 'box': type box uses a non-comma array delimiter",
			],
			[
				{ catalogBox: '(1,2),(3,4)' },
				"column 'catalogBox': type box uses a non-comma array delimiter",
			],
			[
				{ geometry: 'POINT(1 2)' },
				"column 'geometry': type geometry uses a non-comma array delimiter",
			],
			[
				{ geography: 'POINT(1 2)' },
				"column 'geography': type geography uses a non-comma array delimiter",
			],
			[
				{ bare_geometry: 'POINT(1 2)' },
				"column 'bare_geometry': type geometry uses a non-comma array delimiter",
			],
			[
				{ bare_geography: 'POINT(1 2)' },
				"column 'bare_geography': type geography uses a non-comma array delimiter",
			],
			[{ array: ['a'] }, "column 'array': it is array-typed"],
			[
				{ text: ['a'] },
				"column 'text': row 1 has an array cell outside a JSON column",
			],
			[
				{ number: fn('abs', param(5)) },
				"column 'number': row 1 has an expression cell",
			],
			[
				{ text: Uint8Array.of(1) },
				"column 'text': row 1 has a binary cell outside a bytea column",
			],
		] as const)
			expect(() =>
				orm
					.insert('types')
					.values(row as never)
					.returning(['id'], enabled)
					.dump(),
			).toThrow(
				expect.objectContaining({
					message: `Invalid insert: returning({ matchInput }) cannot carry ${message}; remove matchInput to keep it`,
				}),
			);
		expect(
			orm
				.insert('types')
				.values({ number: param(5) } as never)
				.returning(['id'], enabled)
				.dump().params,
		).toEqual([[5], '"types"', 'id']);
		const customBox = withTypeMetadata({ originalDbType: 'app.box' });
		expect(
			customBox
				.insert('t')
				.values(shortRows)
				.returning(['id', 'k'], enabled)
				.dump().sql,
		).toBe(
			expectedInsert.replaceAll(
				'CAST($1 AS pg_catalog.text[])',
				'CAST($1 AS app.box[])',
			),
		);
	});

	it.each([[[]], [['*']], [['id', '*']]])(
		'refuses returning projection %j',
		(columns) => {
			for (const [label, b] of [
				[
					'insert',
					insert()
						.values(shortRows)
						.returning(columns as never, enabled),
				],
				[
					'upsert',
					upsert()
						.onConflict(['k'])
						.doNothing()
						.returning(columns as never, enabled),
				],
			] as const)
				expect(() => b.dump()).toThrow(
					`Invalid ${label}: returning({ matchInput }) needs explicit returning columns; name the columns to return`,
				);
		},
	);

	it('refuses empty rows before compiling', async () => {
		const noInsert = insert().values([]).returning(['id'], enabled);
		const noUpsert = orm
			.upsert('t')
			.values([])
			.onConflict(['k'])
			.doNothing()
			.returning(['id'], enabled);
		expect(() => noInsert.dump()).toThrow(
			'Invalid insert: No values provided for insert',
		);
		await expect(noInsert.execute()).rejects.toThrow(
			'Invalid insert: No values provided for insert',
		);
		expect(() => noUpsert.dump()).toThrow(
			'Invalid upsert: No values provided for upsert',
		);
		await expect(noUpsert.execute()).rejects.toThrow(
			'Invalid upsert: No values provided for upsert',
		);
	});

	it('honors maxBatchSize without splitting', () => {
		const i = insert().values(shortRows).returning(['id'], enabled);
		const u = upsert().onConflict(['k']).doNothing().returning(['id'], enabled);
		expect(() => i.dump({ maxBatchSize: 2 })).toThrow(
			'Invalid insert: Batch size 3 exceeds maxBatchSize 2',
		);
		expect(() => u.dump({ maxBatchSize: 2 })).toThrow(
			'Invalid upsert: Batch size 3 exceeds maxBatchSize 2',
		);
	});

	it('refuses values for another ALWAYS identity when overriding the key', () => {
		const insert = orm.insert('identities');
		const upsert = orm.upsert('identities').onConflict(['k']).doNothing();
		for (const [mode, builder] of Object.entries({ insert, upsert })) {
			expect(() =>
				builder
					.values({ k: 'given', ticket: 5 })
					.returning(['id'], enabled)
					.dump(),
			).toThrow(
				`Invalid ${mode}: returning({ matchInput }) cannot be used when a row sets the generated column 'ticket', which OVERRIDING SYSTEM VALUE would let through`,
			);
		}
	});
});

const mutationBehaviorModel = schemaFn({
	users: { id: 'integer', name: 'text', email: 'text', active: 'boolean' },
	archived_users: { id: 'integer', name: 'text', email: 'text' },
	import_users: { id: 'integer', name: 'text', email: 'text' },
	symbols: { id: 'integer', name: 'text' },
	embeddings: {
		id: 'integer',
		symbolId: ref('symbols', { as: 'symbol', inverse: 'embeddings' }),
	},
	posts: { id: 'integer', title: 'text' },
	comments: {
		id: 'integer',
		postId: ref('posts', { as: 'comment', inverse: 'comments' }),
	},
}).model;

describe('Mutation Compiler', () => {
	const createContext = (table: string, schema?: string): CompilerContext => {
		const model = schemaFn({
			[table]: {
				id: 'integer',
				name: 'string',
				email: 'string',
				active: 'boolean',
				published: 'boolean',
				archived: 'boolean',
				deletedAt: 'timestamp',
				deleted_at: 'timestamp',
				updatedAt: 'timestamp',
				updated_at: 'timestamp',
				created_at: 'timestamp',
				role: 'string',
				age: 'integer',
				maintenance_mode: 'boolean',
				year: 'integer',
			},
		}).model;
		const ctx: CompilerContext = {
			rootTable: table,
			maxRecursiveDepth: 100,
			declaredNames: createDeclaredNameResolver(
				createPgPhysicalModel({
					mode: 'logical',
					model,
					schema: 'public',
					dbCasing: 'preserve',
				}),
			),
		};
		if (schema) (ctx as any).schema = schema;
		return ctx;
	};

	const createState = (): CompilerState => ({
		parameters: [],
		paramIndex: 0,
		joins: [],
		ctes: new Map<string, Node>(),
		aliases: new Map<string, string>(),
	});

	describe('compileInsert', () => {
		it('keeps literal dots in the schema and relation of the inferred row type', () => {
			const state = createState();
			const table = queryLocal('json.docs');
			const column = queryLocal('doc');
			const node = compileUnnestInsert(
				{
					table,
					columns: [column],
					values: [[' {"n": 1, "n": 2} ']],
					columnTypes: {
						doc: {
							logicalTable: 'docs',
							logicalColumn: 'doc',
							physicalName: column,
							databaseType: 'jsonb',
							implicitJson: true,
						},
					},
				},
				createContext('docs', 'tenant.app'),
				state,
			);
			const refusal = `(pg_catalog.jsonb_populate_record(NULL::"tenant.app"."json.docs", '[]'::pg_catalog.jsonb)).doc`;
			expect(deparse(node)).toBe(
				[
					'INSERT INTO "tenant.app"."json.docs" (doc) SELECT',
					"CASE WHEN 'jsonb'::pg_catalog.regtype OPERATOR(pg_catalog.<>) 'pg_catalog.jsonb'::pg_catalog.regtype",
					`THEN ${refusal}`,
					"WHEN pg_catalog.pg_typeof(dbsp_array.dbsp_value0) OPERATOR(pg_catalog.=) 'pg_catalog.jsonb'::pg_catalog.regtype THEN dbsp_array.dbsp_value0",
					"WHEN pg_catalog.pg_typeof(dbsp_array.dbsp_value0) OPERATOR(pg_catalog.=) 'pg_catalog.json'::pg_catalog.regtype THEN dbsp_array.dbsp_value0",
					"WHEN pg_catalog.pg_typeof(dbsp_array.dbsp_value0) OPERATOR(pg_catalog.=) 'pg_catalog.text'::pg_catalog.regtype",
					`THEN CASE WHEN dbsp_array.dbsp_value0 IS NULL THEN dbsp_array.dbsp_value0 ELSE (pg_catalog.json_populate_record(NULL::"tenant.app"."json.docs", pg_catalog.json_build_object('doc', CAST(CAST(CAST(dbsp_array.dbsp_value0 AS pg_catalog.text) AS pg_catalog.jsonb) AS pg_catalog.text)))).doc END`,
					`ELSE ${refusal} END AS doc`,
					'FROM (SELECT pg_catalog.unnest(CASE WHEN false THEN ARRAY[(NULL::"tenant.app"."json.docs").doc] ELSE $1 END) AS dbsp_value0) AS dbsp_array',
				].join(' '),
			);
			expect(state.parameters).toStrictEqual([[' {"n": 1, "n": 2} ']]);
		});

		it('should compile basic INSERT statement', () => {
			const ctx = createContext('users');
			const state = createState();

			const config: InsertConfig = {
				table: queryLocal('users'),
				columns: ['name', 'email'].map(queryLocal),
				values: [['John', 'john@example.com']],
			};

			const result = compileInsert(config, ctx, state);

			expect(result).toHaveProperty('InsertStmt');
			const stmt = (result as any).InsertStmt;
			expect(stmt.relation.relname).toBe('users');
			expect(stmt.cols).toHaveLength(2);
			expect(stmt.selectStmt).toBeDefined();
		});

		it('should handle parameters correctly', () => {
			const ctx = createContext('posts');
			const state = createState();

			const config: InsertConfig = {
				table: queryLocal('posts'),
				columns: ['title', 'content'].map(queryLocal),
				values: [['Hello', 'World']],
			};

			compileInsert(config, ctx, state);

			expect(state.parameters).toEqual(['Hello', 'World']);
			expect(state.paramIndex).toBe(2);
		});

		it('should include RETURNING clause when specified', () => {
			const ctx = createContext('users');
			const state = createState();

			const config: InsertConfig = {
				table: queryLocal('users'),
				columns: ['name'].map(queryLocal),
				values: [['Jane']],
				returning: ['id', 'name'],
				returningSources: ['id', 'name'].map(queryLocal),
			};

			const result = compileInsert(config, ctx, state);
			const stmt = (result as any).InsertStmt;

			expect(stmt.returningClause?.exprs).toBeDefined();
			expect(stmt.returningClause?.exprs).toHaveLength(2);
		});

		it('should handle schema when provided', () => {
			const ctx = createContext('users', 'tenant_1');
			const state = createState();

			const config: InsertConfig = {
				table: queryLocal('users'),
				columns: ['name'].map(queryLocal),
				values: [['Test']],
			};

			const result = compileInsert(config, ctx, state);
			const stmt = (result as any).InsertStmt;

			expect(stmt.relation.schemaname).toBe('tenant_1');
		});

		it('should handle multiple rows', () => {
			const ctx = createContext('tags');
			const state = createState();

			const config: InsertConfig = {
				table: queryLocal('tags'),
				columns: ['name'].map(queryLocal),
				values: [['tag1'], ['tag2'], ['tag3']],
			};

			const result = compileInsert(config, ctx, state);
			const stmt = (result as any).InsertStmt;

			expect(stmt.selectStmt.SelectStmt.valuesLists).toHaveLength(3);
			expect(state.parameters).toEqual(['tag1', 'tag2', 'tag3']);
		});

		it('binds range values as contextual parameters', () => {
			const ctx = createContext('priceTiers');
			const state = createState();

			const config: InsertConfig = {
				table: queryLocal('priceTiers'),
				columns: ['name', 'quantityRange'].map(queryLocal),
				values: [['Tier 1', '[1,50)']],
				columnTypes: { quantityRange: 'int4range' },
			};

			const result = compileInsert(config, ctx, state);
			const stmt = (result as any).InsertStmt;
			const valuesRow = stmt.selectStmt.SelectStmt.valuesLists[0].List.items;

			// First column (name) should be a plain ParamRef
			expect(valuesRow[0]).toHaveProperty('ParamRef');
			expect(valuesRow[0].ParamRef.number).toBe(1);

			expect(valuesRow[1]).toEqual({ ParamRef: { number: 2 } });

			expect(state.parameters).toEqual(['Tier 1', '[1,50)']);
		});
	});

	describe('compileUpdate', () => {
		it('should compile basic UPDATE statement', () => {
			const ctx = createContext('users');
			const state = createState();

			const config: UpdateConfig = {
				table: queryLocal('users'),
				set: [
					{ column: queryLocal('name'), value: 'Updated' },
					{ column: queryLocal('active'), value: true },
				],
			};

			const result = compileUpdate(config, ctx, state);

			expect(result).toHaveProperty('UpdateStmt');
			const stmt = (result as any).UpdateStmt;
			expect(stmt.relation.relname).toBe('users');
			expect(stmt.targetList).toHaveLength(2);
		});

		it('should handle null values', () => {
			const ctx = createContext('users');
			const state = createState();

			const config: UpdateConfig = {
				table: queryLocal('users'),
				set: [{ column: queryLocal('deletedAt'), value: null }],
			};

			const result = compileUpdate(config, ctx, state);
			const stmt = (result as any).UpdateStmt;
			const target = stmt.targetList[0];

			// Null values should be A_Const with isnull: true
			expect(target.ResTarget.val).toHaveProperty('A_Const');
			expect(target.ResTarget.val.A_Const.isnull).toBe(true);
		});

		it('should include RETURNING clause when specified', () => {
			const ctx = createContext('users');
			const state = createState();

			const config: UpdateConfig = {
				table: queryLocal('users'),
				set: [{ column: queryLocal('name'), value: 'Test' }],
				returning: ['id', 'name', 'updatedAt'],
				returningSources: ['id', 'name', 'updatedAt'].map(queryLocal),
			};

			const result = compileUpdate(config, ctx, state);
			const stmt = (result as any).UpdateStmt;

			expect(stmt.returningClause?.exprs).toBeDefined();
			expect(stmt.returningClause?.exprs).toHaveLength(3);
		});

		it('binds range SET values as contextual parameters', () => {
			const ctx = createContext('priceTiers');
			const state = createState();

			const config: UpdateConfig = {
				table: queryLocal('priceTiers'),
				set: [
					{ column: queryLocal('name'), value: 'Updated Tier' },
					{ column: queryLocal('quantityRange'), value: '[10,100)' },
				],
				columnTypes: { quantityRange: 'int4range' },
			};

			const result = compileUpdate(config, ctx, state);
			const stmt = (result as any).UpdateStmt;

			// First SET target (name) should have a plain ParamRef
			const nameTarget = stmt.targetList[0].ResTarget.val;
			expect(nameTarget).toHaveProperty('ParamRef');

			const rangeTarget = stmt.targetList[1].ResTarget.val;
			expect(rangeTarget).toEqual({ ParamRef: { number: 2 } });

			expect(state.parameters).toEqual(['Updated Tier', '[10,100)']);
		});
	});

	describe('compileDelete', () => {
		it('should compile basic DELETE statement', () => {
			const ctx = createContext('posts');
			const state = createState();

			const config: DeleteConfig = {
				table: queryLocal('posts'),
			};

			const result = compileDelete(config, ctx, state);

			expect(result).toHaveProperty('DeleteStmt');
			const stmt = (result as any).DeleteStmt;
			expect(stmt.relation.relname).toBe('posts');
		});

		it('should include RETURNING clause when specified', () => {
			const ctx = createContext('users');
			const state = createState();

			const config: DeleteConfig = {
				table: queryLocal('users'),
				returning: ['id'],
				returningSources: ['id'].map(queryLocal),
			};

			const result = compileDelete(config, ctx, state);
			const stmt = (result as any).DeleteStmt;

			expect(stmt.returningClause?.exprs).toBeDefined();
			expect(stmt.returningClause?.exprs).toHaveLength(1);
		});
	});
});

describe('UPSERT Compiler', () => {
	const createContext = (table: string): CompilerContext => ({
		rootTable: table,
		maxRecursiveDepth: 100,
	});

	const createState = (): CompilerState => ({
		parameters: [],
		paramIndex: 0,
		joins: [],
		ctes: new Map<string, Node>(),
		aliases: new Map<string, string>(),
	});

	describe('buildOnConflictClause', () => {
		it('should build DO NOTHING clause', () => {
			const ctx = createContext('users');
			const state = createState();

			const config: UpsertConfig = {
				table: queryLocal('users'),
				columns: ['email', 'name'].map(queryLocal),
				values: [['test@example.com', 'Test']],
				conflictTarget: { columns: [queryLocal('email')].map(queryLocal) },
				conflictAction: 'nothing',
			};

			const result = buildOnConflictClause(config, state);

			expect(result.action).toBe('ONCONFLICT_NOTHING');
			expect(result.infer).toBeDefined();
			expect(result.infer?.indexElems).toHaveLength(1);
		});

		it('should build DO UPDATE clause', () => {
			const ctx = createContext('users');
			const state = createState();

			const config: UpsertConfig = {
				table: queryLocal('users'),
				columns: ['email', 'name'].map(queryLocal),
				values: [['test@example.com', 'Test']],
				conflictTarget: { columns: [queryLocal('email')].map(queryLocal) },
				conflictAction: 'update',
				updateColumns: ['name'].map(queryLocal),
			};

			const result = buildOnConflictClause(config, state);

			expect(result.action).toBe('ONCONFLICT_UPDATE');
			expect(result.targetList).toBeDefined();
			expect(result.targetList).toHaveLength(1);
		});

		it('should use EXCLUDED references for update values', () => {
			const ctx = createContext('users');
			const state = createState();

			const config: UpsertConfig = {
				table: queryLocal('users'),
				columns: ['email', 'name', 'lastLogin'].map(queryLocal),
				values: [['a@b.com', 'A', new Date()]],
				conflictTarget: { columns: [queryLocal('email')].map(queryLocal) },
				conflictAction: 'update',
				updateColumns: ['name', 'lastLogin'].map(queryLocal),
				useExcluded: true,
			};

			const result = buildOnConflictClause(config, state);
			const target = result.targetList![0] as any;

			// Should reference EXCLUDED.column
			expect(target.ResTarget.val.ColumnRef.fields[0].String.sval).toBe(
				'excluded',
			);
		});

		it('should handle constraint-based conflict target', () => {
			const ctx = createContext('users');
			const state = createState();

			const config: UpsertConfig = {
				table: queryLocal('users'),
				columns: ['email'].map(queryLocal),
				values: [['test@example.com']],
				conflictTarget: { constraint: queryLocal('users_email_unique') },
				conflictAction: 'nothing',
			};

			const result = buildOnConflictClause(config, state);

			expect(result.infer?.conname).toBe('users_email_unique');
		});
	});

	describe('compileUpsert', () => {
		it('should compile complete UPSERT statement', () => {
			const ctx = createContext('users');
			const state = createState();

			const config: UpsertConfig = {
				table: queryLocal('users'),
				columns: ['email', 'name'].map(queryLocal),
				values: [['a@b.com', 'A']],
				conflictTarget: { columns: [queryLocal('email')].map(queryLocal) },
				conflictAction: 'update',
				updateColumns: ['name'].map(queryLocal),
			};

			const result = compileUpsert(config, ctx, state);

			expect(result).toHaveProperty('InsertStmt');
			const stmt = (result as any).InsertStmt;
			expect(stmt.onConflictClause).toBeDefined();
			expect(stmt.onConflictClause.action).toBe('ONCONFLICT_UPDATE');
		});

		it('should include RETURNING clause', () => {
			const ctx = createContext('users');
			const state = createState();

			const config: UpsertConfig = {
				table: queryLocal('users'),
				columns: ['email'].map(queryLocal),
				values: [['test@example.com']],
				conflictTarget: { columns: [queryLocal('email')].map(queryLocal) },
				conflictAction: 'nothing',
				returning: ['id', 'email'],
				returningSources: ['id', 'email'].map(queryLocal),
			};

			const result = compileUpsert(config, ctx, state);
			const stmt = (result as any).InsertStmt;

			expect(stmt.returningClause?.exprs).toBeDefined();
			expect(stmt.returningClause?.exprs).toHaveLength(2);
		});

		it('should handle multiple rows', () => {
			const ctx = createContext('tags');
			const state = createState();

			const config: UpsertConfig = {
				table: queryLocal('tags'),
				columns: ['name'].map(queryLocal),
				values: [['tag1'], ['tag2']],
				conflictTarget: { columns: [queryLocal('name')].map(queryLocal) },
				conflictAction: 'nothing',
			};

			const result = compileUpsert(config, ctx, state);
			const stmt = (result as any).InsertStmt;

			expect(stmt.selectStmt.SelectStmt.valuesLists).toHaveLength(2);
		});
	});

	describe('excludedRef', () => {
		// @ts-expect-error Mutation exports require an identifier that crossed authority.
		excludedRef('name');

		it('should create EXCLUDED.column reference', () => {
			const result = excludedRef(queryLocal('name')) as any;

			expect(result).toHaveProperty('ColumnRef');
			expect(result.ColumnRef.fields).toHaveLength(2);
			expect(result.ColumnRef.fields[0].String.sval).toBe('excluded');
			expect(result.ColumnRef.fields[1].String.sval).toBe('name');
		});
	});

	describe('conditionalUpdate', () => {
		it('should build COALESCE(EXCLUDED.col, table.col)', () => {
			const ctx = createContext('users');

			const result = conditionalUpdate(
				queryLocal('name'),
				queryLocal('users'),
				ctx,
			) as any;

			expect(result).toHaveProperty('FuncCall');
			expect(result.FuncCall.funcname[0].String.sval).toBe('coalesce');
			expect(result.FuncCall.args).toHaveLength(2);
		});
	});
});

describe('Alias-aware mutation RETURNING intent emission (#217)', () => {
	const adapter = createPgCompileOnlyAdapter({
		dbCasing: 'preserve',
		model: mutationBehaviorModel,
	});

	function expectReturningAlias(
		sql: string,
		table: string,
		source: string,
		output: string,
	): void {
		expect(sql).toContain(`RETURNING ${table}.${source} AS ${output}`);
	}

	it('threads returningItems through insert', () => {
		const { sql } = adapter.compileInsert({
			type: 'insert',
			table: queryLocal('users'),
			values: [{ email: 'a@example.com' }],
			returning: ['contact'],
			returningItems: [{ source: 'email', output: 'contact' }],
		});

		expectReturningAlias(sql, 'users', 'email', 'contact');
	});

	it('threads returningItems through insert-from', () => {
		const { sql } = adapter.compileInsertFrom({
			type: 'insert_from',
			table: queryLocal('archived_users'),
			source: 'users',
			returning: ['contact'],
			returningItems: [{ source: 'email', output: 'contact' }],
		});

		expectReturningAlias(sql, 'archived_users', 'email', 'contact');
	});

	it('threads returningItems through update', () => {
		const { sql } = adapter.compileUpdate({
			type: 'update',
			table: queryLocal('users'),
			set: { name: 'Jane' },
			allowAll: true,
			returning: ['contact'],
			returningItems: [{ source: 'email', output: 'contact' }],
		});

		expectReturningAlias(sql, 'users', 'email', 'contact');
	});

	it('threads returningItems through batch update', () => {
		const { sql } = adapter.compileBatchUpdate({
			type: 'batchUpdate',
			table: queryLocal('users'),
			matchColumns: ['id'],
			updates: [{ id: 1, name: 'Jane' }],
			returning: ['contact'],
			returningItems: [{ source: 'email', output: 'contact' }],
		});

		expectReturningAlias(sql, 'users', 'email', 'contact');
	});

	it('threads returningItems through delete', () => {
		const { sql } = adapter.compileDelete({
			type: 'delete',
			table: queryLocal('users'),
			allowAll: true,
			returning: ['contact'],
			returningItems: [{ source: 'email', output: 'contact' }],
		});

		expectReturningAlias(sql, 'users', 'email', 'contact');
	});

	it('threads returningItems through upsert', () => {
		const { sql } = adapter.compileUpsert({
			type: 'upsert',
			table: queryLocal('users'),
			values: [{ email: 'a@example.com', name: 'Alice' }],
			onConflict: { columns: ['email'].map(queryLocal) },
			action: { type: 'doNothing' },
			returning: ['contact'],
			returningItems: [{ source: 'email', output: 'contact' }],
		});

		expectReturningAlias(sql, 'users', 'email', 'contact');
	});

	it('threads returningItems through upsert-from', () => {
		const { sql } = adapter.compileUpsertFrom({
			type: 'upsert_from',
			table: queryLocal('users'),
			source: 'import_users',
			conflictColumns: ['email'],
			columns: ['email', 'name'].map(queryLocal),
			returning: ['contact'],
			returningItems: [{ source: 'email', output: 'contact' }],
		});

		expectReturningAlias(sql, 'users', 'email', 'contact');
	});

	it('refuses an upsert-from projection with nothing to update', () => {
		expect(() =>
			adapter.compileUpsertFrom({
				type: 'upsert_from',
				table: queryLocal('users'),
				source: 'import_users',
				conflictColumns: ['id'],
				columns: ['id'].map(queryLocal),
			}),
		).toThrow(
			'Invalid upsert: upsert-from has nothing to update: every column this statement inserts is a conflict column; for rows without conflicts use insert-from with a source projecting the target columns, or the fluent builder with doNothing()',
		);
		expect(() =>
			adapter.compileUpsertFrom({
				type: 'upsert_from',
				table: queryLocal('users'),
				source: 'import_users',
				conflictColumns: ['id'],
				columns: [],
			}),
		).toThrow(
			'Invalid upsert: upsert-from columns must name at least one column; omit columns to insert every column of the target',
		);
	});

	it('quotes hostile forged output aliases instead of concatenating raw SQL', () => {
		const output = 'bad"; DROP TABLE users; --';
		const { sql } = adapter.compileInsert({
			type: 'insert',
			table: queryLocal('users'),
			values: [{ email: 'a@example.com' }],
			returning: [output],
			returningItems: [{ source: 'email', output }],
		});

		expect(sql).toContain('AS "bad""; DROP TABLE users; --"');
	});

	it('rejects post-naming duplicate mutation RETURNING outputs', () => {
		expect(() =>
			adapter.compileInsert({
				type: 'insert',
				table: queryLocal('users'),
				values: [{ email: 'a@example.com' }],
				returning: ['x', 'x'],
				returningItems: [
					{ source: 'email', output: 'x' },
					{ source: 'email', output: 'x' },
				],
			}),
		).toThrow("Duplicate mutation RETURNING output: 'x' from 'x' and 'x'.");
	});
});

// ============================================================================
// DELETE-NOT-EXISTS: notExists() / exists() on DELETE mutations (P1 hotfix)
// ============================================================================

describe('DELETE with notExists / exists WHERE (DELETE-NOT-EXISTS)', () => {
	const adapter = createPgCompileOnlyAdapter({
		model: mutationBehaviorModel,
	});

	it('DELETE ... WHERE NOT EXISTS compiles correctly', () => {
		const intent = {
			type: 'delete' as const,
			table: queryLocal('embeddings'),
			where: notExists('symbol'),
		};
		const { sql, parameters } = adapter.compileDelete(intent);
		expect(sql).toMatch(/NOT.*EXISTS/i);
		expect(sql).toMatch(/SELECT 1 FROM/i);
		expect(sql).toMatch(/symbol/i);
		expect(parameters).toEqual([]);
	});

	it('DELETE ... WHERE NOT EXISTS with RETURNING compiles correctly', () => {
		const intent = {
			type: 'delete' as const,
			table: queryLocal('embeddings'),
			where: notExists('symbol'),
			returning: ['id'] as readonly string[],
		};
		const { sql, parameters } = adapter.compileDelete(intent);
		expect(sql).toMatch(/NOT.*EXISTS/i);
		expect(sql).toMatch(/RETURNING/i);
		expect(parameters).toEqual([]);
	});

	it('DELETE ... WHERE EXISTS compiles correctly', () => {
		const intent = {
			type: 'delete' as const,
			table: queryLocal('posts'),
			where: exists('comments'),
		};
		const { sql } = adapter.compileDelete(intent);
		expect(sql).toMatch(/EXISTS/i);
		expect(sql).not.toMatch(/NOT EXISTS/i);
		expect(sql).toMatch(/comment/i);
	});

	it('refuses a DELETE compiled without a model (compile-only mode)', () => {
		const adapterNoModel = createPgCompileOnlyAdapter();

		const intent = {
			type: 'delete' as const,
			table: 'embeddings',
			where: notExists('symbols'),
		};
		expect(() => adapterNoModel.compileDelete(intent)).toThrow(
			new Error(
				'PgAdapter compilation requires a ModelIR; pass { model } to the adapter or to the compile options.',
			),
		);
	});
});

describe('whole-table authorization of direct intents (#1686)', () => {
	const database = schemaFn({
		orders: { id: { type: 'integer', primaryKey: true }, status: 'text' },
	});
	const adapter = createPgCompileOnlyAdapter({ model: database.model });
	const fix =
		'WHERE clause required. Add `where` to the intent, or `allowAll: true` to write every row.';
	const remove: DeleteIntent = { type: 'delete', table: 'orders' };
	const update: UpdateIntent = {
		type: 'update',
		table: 'orders',
		set: { status: 'closed' },
	};
	const compile = {
		direct: (intent: DeleteIntent | UpdateIntent) =>
			intent.type === 'delete'
				? adapter.compileDelete(intent)
				: adapter.compileUpdate(intent),
		bundle: (intent: DeleteIntent | UpdateIntent) =>
			adapter.compile({ mutation: intent }, { model: database.model }),
	};

	it.each([
		['direct', 'delete', remove],
		['direct', 'update', update],
		['bundle', 'delete', remove],
		['bundle', 'update', update],
	] as const)(
		'refuses a %s %s without where unless allowAll is true',
		(entry, operation, intent) => {
			const refusal = expect.objectContaining({
				name: 'UnsafeOperationError',
				message: `Unsafe ${operation}: ${fix}`,
				operation,
				fix,
				code: 'DBSP_E006',
			});
			for (const refused of [intent, { ...intent, allowAll: false }]) {
				expect(() => compile[entry](refused)).toThrow(UnsafeOperationError);
				expect(() => compile[entry](refused)).toThrow(refusal);
			}
		},
	);

	it.each(['direct', 'bundle'] as const)(
		'compiles a %s intent that says it writes every row',
		(entry) => {
			const deleted = compile[entry]({ ...remove, allowAll: true });
			expect([deleted.sql, deleted.parameters]).toEqual([
				'DELETE FROM orders',
				[],
			]);
			const updated = compile[entry]({ ...update, allowAll: true });
			expect([updated.sql, updated.parameters]).toEqual([
				'UPDATE orders SET status = $1',
				['closed'],
			]);
		},
	);

	it.each([
		['direct', {}],
		['direct', { allowAll: false }],
		['direct', { allowAll: true }],
		['bundle', {}],
		['bundle', { allowAll: false }],
		['bundle', { allowAll: true }],
	] as const)(
		'keeps the filter of a %s intent with %o',
		(entry, authorization) => {
			const where = eq('id', 7);
			const deleted = compile[entry]({ ...remove, ...authorization, where });
			expect([deleted.sql, deleted.parameters]).toEqual([
				'DELETE FROM orders WHERE orders.id = $1',
				[7],
			]);
			const updated = compile[entry]({ ...update, ...authorization, where });
			expect([updated.sql, updated.parameters]).toEqual([
				'UPDATE orders SET status = $1 WHERE orders.id = $2',
				['closed', 7],
			]);
		},
	);

	it.each(['direct', 'bundle'] as const)(
		'compiles the filter it checked for a %s intent',
		(entry) => {
			const once = <T extends DeleteIntent | UpdateIntent>(intent: T): T => {
				const filters = [eq('id', 7)];
				return Object.defineProperty({ ...intent }, 'where', {
					enumerable: true,
					get: () => filters.shift(),
				});
			};
			expect(compile[entry](once(remove)).sql).toBe(
				'DELETE FROM orders WHERE orders.id = $1',
			);
			expect(compile[entry](once(update)).sql).toBe(
				'UPDATE orders SET status = $1 WHERE orders.id = $2',
			);
		},
	);
});

// ============================================================================
// DELETE-NOTEXISTS-ALIAS: relation name resolved to actual table name via ModelIR
// ============================================================================

describe('DELETE-NOTEXISTS-ALIAS: notExists() resolves relation to real table name', () => {
	it('uses ModelIR to resolve relation "symbol" -> table "symbols" in NOT EXISTS subquery', async () => {
		const model = schemaFn({
			symbols: { id: 'integer' },
			embeddings: {
				id: 'integer',
				symbolId: ref('symbols', { as: 'symbol', references: ['id'] }),
			},
		}).model;

		const { createPgCompileOnlyAdapter: createAdapter } = await import(
			'../pgsql-adapter.js'
		);
		const adapterWithModel = createAdapter({ model });

		const intent = {
			type: 'delete' as const,
			table: queryLocal('embeddings'),
			where: notExists('symbol'),
		};
		const { sql } = adapterWithModel.compileDelete(intent);

		// Must reference "symbols" table (not just "symbol")
		expect(sql).toContain('symbols'); // table resolved via ModelIR
		expect(sql).not.toMatch(/\bsymbol\b(?!s)/); // not bare relation name
		expect(sql).toMatch(/NOT.*EXISTS/i);
	});

	it('resolves caller-supplied declared table names from the complete model', () => {
		const adapterWithModel = createPgCompileOnlyAdapter({
			model: mutationBehaviorModel,
		});

		const intent = {
			type: 'delete' as const,
			table: queryLocal('embeddings'),
			where: notExists('symbol'),
		};
		const { sql } = adapterWithModel.compileDelete(intent);
		expect(sql).toMatch(/NOT.*EXISTS/i);
		expect(sql).toMatch(/symbols/i);
	});
});

// ============================================================================
// #1096: non-comma-delimiter types and binary cells route to VALUES
// ============================================================================

describe('batch INSERT/UPSERT strategy for cells unnest cannot carry (#1096)', () => {
	const adapterFor = (columns: Record<string, unknown>) =>
		createPgCompileOnlyAdapter({
			model: schemaFn({
				t: { id: { type: 'integer', primaryKey: true }, ...columns },
			} as never).model,
		});
	const rows = (n: number, cells: () => Record<string, unknown>) =>
		Array.from({ length: n }, (_, i) => ({ id: i + 1, ...cells() }));
	/** `($1, $2), ($3, $4), …` for `n` rows of `width` cells. */
	const valuesList = (n: number, width: number) =>
		Array.from(
			{ length: n },
			(_, row) =>
				`(${Array.from({ length: width }, (_, cell) => `$${row * width + cell + 1}`).join(', ')})`,
		).join(', ');

	it('inserts a box column through VALUES above the threshold', () => {
		const adapter = adapterFor({ b: { type: 'text', dbType: 'box' } });
		const box = () => ({ b: '(1,1),(0,0)' });
		expect(
			adapter.compileInsert({
				type: 'insert',
				table: 't',
				values: rows(51, box),
			}).sql,
		).toBe(`INSERT INTO t (id, b) VALUES ${valuesList(51, 2)}`);
		expect(
			adapter.compileInsert(
				{ type: 'insert', table: 't', values: rows(2, box) },
				{ batchThreshold: 0 },
			).sql,
		).toBe('INSERT INTO t (id, b) VALUES ($1, $2), ($3, $4)');
	});

	it('upserts non-comma-delimiter columns through VALUES above the threshold', () => {
		const upsert = (dbType: string) =>
			adapterFor({ b: { type: 'text', dbType } }).compileUpsert({
				type: 'upsert',
				table: 't',
				values: rows(51, () => ({ b: 'x' })),
				onConflict: { columns: ['id'] },
				action: { type: 'doUpdate' },
			}).sql;
		const tail = ' ON CONFLICT (id) DO UPDATE SET b = excluded.b';
		for (const dbType of [
			'geometry',
			'public.geometry(Point,4326)',
			'Geometry',
			'"public"."geography"',
			'pg_catalog.box',
			'spatial.geometry(Point,4326)',
		]) {
			expect(upsert(dbType)).toBe(
				`INSERT INTO t (id, b) VALUES ${valuesList(51, 2)}${tail}`,
			);
		}
		expect(upsert('"Box"')).toBe(
			`INSERT INTO t (id, b) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS "Box"[])) AS b${tail}`,
		);
		expect(upsert('app.box')).toBe(
			`INSERT INTO t (id, b) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS app.box[])) AS b${tail}`,
		);
		const doUpdateOnly = adapterFor({
			b: { type: 'text', dbType: 'box' },
			w: 'text',
		}).compileUpsert({
			type: 'upsert',
			table: 't',
			values: rows(51, () => ({ w: 'x' })),
			onConflict: { columns: ['id'] },
			action: { type: 'doUpdate', set: { b: '(1,1),(0,0)' } },
		});
		expect(doUpdateOnly.sql).toBe(
			'INSERT INTO t (id, w) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS w ON CONFLICT (id) DO UPDATE SET b = $3',
		);
	});

	it('routes a box column named __proto__ through VALUES', () => {
		const adapter = createPgCompileOnlyAdapter({
			model: schemaFn({
				t: JSON.parse(
					'{"id":{"type":"integer","primaryKey":true},"__proto__":{"type":"text","dbType":"box"}}',
				),
			}).model,
		});
		const values = [1, 2].map((id) =>
			JSON.parse(`{"id":${id},"__proto__":"(1,1),(0,0)"}`),
		);
		expect(
			adapter.compileInsert(
				{ type: 'insert', table: 't', values },
				{ batchThreshold: 0 },
			).sql,
		).toBe('INSERT INTO t (id, __proto__) VALUES ($1, $2), ($3, $4)');
	});

	it('keeps unnest for comma-delimited types above the threshold', () => {
		const adapter = adapterFor({ w: 'text', n: 'integer' });
		expect(
			adapter.compileInsert({
				type: 'insert',
				table: 't',
				values: rows(51, () => ({ w: 'x', n: 1 })),
			}).sql,
		).toBe(
			'INSERT INTO t (id, w, n) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS w, pg_catalog.unnest(CAST($3 AS pg_catalog.int4[])) AS n',
		);
	});

	it('inserts binary cells outside a bytea column through VALUES', () => {
		const adapter = adapterFor({
			w: 'text',
			v: { type: 'text', dbType: 'bytea' },
		});
		for (const cell of [
			Buffer.from('a'),
			new Uint8Array([97]),
			param(Buffer.from('a')),
		]) {
			for (const [count, options] of [
				[51, undefined],
				[2, { batchThreshold: 0 }],
			] as const) {
				const text = rows(count, () => ({ w: cell }));
				const bytes = rows(count, () => ({ v: cell }));
				expect(
					adapter.compileInsert(
						{ type: 'insert', table: 't', values: text },
						options,
					).sql,
				).toBe(`INSERT INTO t (id, w) VALUES ${valuesList(count, 2)}`);
				expect(
					adapter.compileUpsert(
						{
							type: 'upsert',
							table: 't',
							values: text,
							onConflict: { columns: ['id'] },
							action: { type: 'doNothing' },
						},
						options,
					).sql,
				).toBe(
					`INSERT INTO t (id, w) VALUES ${valuesList(count, 2)} ON CONFLICT (id) DO NOTHING`,
				);
				expect(
					adapter.compileInsert(
						{ type: 'insert', table: 't', values: bytes },
						options,
					).sql,
				).toBe(
					'INSERT INTO t (id, v) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS bytea[])) AS v',
				);
				expect(
					adapter.compileUpsert(
						{
							type: 'upsert',
							table: 't',
							values: bytes,
							onConflict: { columns: ['id'] },
							action: { type: 'doNothing' },
						},
						options,
					).sql,
				).toBe(
					'INSERT INTO t (id, v) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS bytea[])) AS v ON CONFLICT (id) DO NOTHING',
				);
			}
		}
	});

	it('refuses DO UPDATE without a conflict target (#1137)', () => {
		const adapter = createPgCompileOnlyAdapter({
			model: schemaFn({
				posts: {
					id: { type: 'integer', primaryKey: true },
					title: 'text',
					score: 'integer',
				},
			}).model,
		});
		const upsert = (
			action:
				| { type: 'doNothing' }
				| { type: 'doUpdate'; set?: Record<string, unknown> },
			options?: { batchThreshold: number },
		) =>
			adapter.compileUpsert(
				{
					type: 'upsert',
					table: 'posts',
					values: [
						{ id: 1, title: 'x', score: 1 },
						{ id: 2, title: 'y', score: 2 },
					],
					onConflict: { columns: [] },
					action,
				},
				options,
			);
		for (const options of [undefined, { batchThreshold: 0 }]) {
			for (const action of [
				{ type: 'doUpdate' as const, set: { score: 3 } },
				{ type: 'doUpdate' as const },
			])
				expect(() => upsert(action, options)).toThrow(
					'Invalid upsert: ON CONFLICT DO UPDATE needs a conflict target: name the conflict columns or a constraint, or use doNothing()',
				);
		}
		expect(upsert({ type: 'doNothing' }).sql).toBe(
			'INSERT INTO posts (id, title, score) VALUES ($1, $2, $3), ($4, $5, $6) ON CONFLICT DO NOTHING',
		);
		expect(() =>
			adapter.compileUpsertFrom({
				type: 'upsert_from',
				table: 'posts',
				source: 'posts',
				conflictColumns: [],
				columns: ['id', 'title'],
			}),
		).toThrow(
			'Invalid upsert: upsert-from needs at least one conflict column: ON CONFLICT DO UPDATE requires a conflict target',
		);
	});

	it('refuses an upsert whose DO UPDATE has no assignment', () => {
		const adapter = createPgCompileOnlyAdapter({
			model: schemaFn({
				posts: {
					id: { type: 'integer', primaryKey: true },
					title: 'text',
					score: 'integer',
				},
			}).model,
		});
		const message =
			'Invalid upsert: ON CONFLICT DO UPDATE has nothing to assign: the explicit set is empty, or every column this statement inserts is a conflict column; use doNothing() or name a column to update';
		for (const options of [undefined, { batchThreshold: 0 }]) {
			expect(() =>
				adapter.compileUpsert(
					{
						type: 'upsert',
						table: 'posts',
						values: [{ id: 1 }, { id: 2 }],
						onConflict: { columns: ['id'] },
						action: { type: 'doUpdate' },
					},
					options,
				),
			).toThrow(message);
			expect(() =>
				adapter.compileUpsert(
					{
						type: 'upsert',
						table: 'posts',
						values: [
							{ id: 1, score: 1 },
							{ id: 2, score: 2 },
						],
						onConflict: { columns: ['id'] },
						action: { type: 'doUpdate', set: {} },
					},
					options,
				),
			).toThrow(message);
		}
		expect(
			adapter.compileUpsert({
				type: 'upsert',
				table: 'posts',
				values: [{ id: 1 }],
				onConflict: { constraint: 'pk_posts' },
				action: { type: 'doUpdate' },
			}).sql,
		).toBe(
			'INSERT INTO posts (id) VALUES ($1) ON CONFLICT ON CONSTRAINT pk_posts DO UPDATE SET id = excluded.id',
		);
	});

	it('refuses a VALUES-routed box batch above the parameter limit', () => {
		const adapter = adapterFor({
			b: { type: 'text', dbType: 'box' },
			w: 'text',
		});
		expect(() =>
			adapter.compileInsert({
				type: 'insert',
				table: 't',
				values: rows(21_846, () => ({ b: '(1,1),(0,0)', w: 'x' })),
			}),
		).toThrow(
			'Invalid insert: insert: batch requires 65538 parameters, exceeding PostgreSQL limit 65535',
		);
	});
});

// ============================================================================
// #1139: insert/upsert from a binding inserts the binding's columns
// ============================================================================

describe('insert-from and upsert-from a binding (#1139)', () => {
	const adapter = createPgCompileOnlyAdapter({
		model: schemaFn({
			users: { id: 'integer', name: 'text', email: 'text' },
			archived_users: { id: 'integer', name: 'text', email: 'text' },
			posts: { id: 'integer', title: 'text' },
		}).model,
	});
	const bound = (fields: string[]) => ({
		type: 'select' as const,
		from: 'users',
		select: { type: 'fields' as const, fields },
	});

	it('inserts only the columns the binding projects', () => {
		expect(
			adapter.compileInsertFrom({
				type: 'insert_from',
				table: 'archived_users',
				source: 'ids',
				sourceQuery: bound(['id']),
			}).sql,
		).toBe(
			'WITH __dbsp_write_source_1 AS (SELECT users.id FROM users) INSERT INTO archived_users (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1',
		);
		expect(
			adapter.compileUpsertFrom({
				type: 'upsert_from',
				table: 'archived_users',
				source: 'ids',
				sourceQuery: bound(['id', 'name']),
				conflictColumns: ['id'],
			}).sql,
		).toBe(
			'WITH __dbsp_write_source_1 AS (SELECT users.id, users.name FROM users) INSERT INTO archived_users (id, name) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.name AS name FROM __dbsp_write_source_1 ON CONFLICT (id) DO UPDATE SET name = excluded.name',
		);
	});

	it('names an aliased expression column of the binding', () => {
		const compiled = adapter.compileInsertFrom({
			type: 'insert_from',
			table: 'archived_users',
			source: 'ids',
			sourceQuery: {
				type: 'select',
				from: 'users',
				select: {
					type: 'expressions',
					columns: [
						{ kind: 'column', column: 'id' },
						{
							kind: 'function',
							name: 'lower',
							args: ['name'],
							as: 'name',
						},
					],
				},
			},
		});
		expect([compiled.sql, compiled.parameters]).toStrictEqual([
			'WITH __dbsp_write_source_1 AS (SELECT users.id, lower(users.name) AS name FROM users) INSERT INTO archived_users (id, name) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.name AS name FROM __dbsp_write_source_1',
			[],
		]);
	});

	it('refuses a binding column the target does not have', () => {
		expect(() =>
			adapter.compileInsertFrom({
				type: 'insert_from',
				table: 'posts',
				source: 'ids',
				sourceQuery: bound(['id', 'email']),
			}),
		).toThrow(
			"Invalid insert: insert-from source 'ids' projects 'email', which table 'posts' does not have",
		);
		expect(() =>
			adapter.compileUpsertFrom({
				type: 'upsert_from',
				table: 'posts',
				source: 'ids',
				sourceQuery: bound(['id', 'email']),
				conflictColumns: ['id'],
			}),
		).toThrow(
			"Invalid upsert: upsert-from source 'ids' projects 'email', which table 'posts' does not have",
		);
	});

	it('keeps a table source inserting every column', () => {
		expect(
			adapter.compileInsertFrom({
				type: 'insert_from',
				table: 'archived_users',
				source: 'users',
			}).sql,
		).toBe('INSERT INTO archived_users SELECT * FROM users');
	});

	it('names every missing binding column in the refusal', () => {
		expect(() =>
			adapter.compileInsertFrom({
				type: 'insert_from',
				table: 'posts',
				source: 'ids',
				sourceQuery: bound(['id', 'email', 'name']),
			}),
		).toThrow(
			"Invalid insert: insert-from source 'ids' projects 'email', 'name', which table 'posts' does not have",
		);
	});

	describe('through orm.nql', () => {
		const nqlSchema = schemaFn({
			users: { id: 'integer', name: 'text' },
			src: {
				id: 'integer',
				createdAt: 'text',
				authorId: ref('users', { as: 'author' }),
			},
			dst: { id: 'integer', createdAt: 'text', authorId: 'integer' },
			narrow: { id: 'integer', createdAt: 'text' },
		});
		const nqlOrm = (dbCasing: 'preserve' | 'snake_case') =>
			createOrm({
				model: nqlSchema.model,
				adapter: createPgCompileOnlyAdapter({
					model: nqlSchema.model,
					dbCasing,
				}),
			});
		const insertTail = (sql: string) => sql.slice(sql.indexOf('INSERT'));

		it('reads each binding column by the label its CTE emits', () => {
			const sql = nqlOrm('snake_case').nql`src | select id, createdAt | bind b
insert into narrow from b`.dump().sql;
			expect(sql).toBe(
				'WITH __dbsp_write_source_1 AS (SELECT src.id, src.created_at FROM src) INSERT INTO narrow (id, created_at) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.created_at AS created_at FROM __dbsp_write_source_1',
			);
		});

		it('inserts a repeated binding column once', () => {
			const sql = nqlOrm('preserve').nql`src | select id, id | bind b
insert into narrow from b`.dump().sql;
			expect(insertTail(sql)).toBe(
				'INSERT INTO narrow (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1',
			);
		});

		it('refuses inferred write columns for an open binding', () => {
			expect(() =>
				nqlOrm('preserve').nql`src | where id > 0 | bind b
insert into dst from b`.dump(),
			).toThrow(
				"insert-from source 'b' has an open star; provide explicit columns before writing",
			);
			expect(
				() =>
					nqlOrm('preserve').nql`src | select id, createdAt, authorId | bind b
upsert into narrow on id from b`.dump().sql,
			).toThrow(
				"Invalid upsert: upsert-from source 'b' projects 'authorId', which table 'narrow' does not have",
			);
		});

		it('refuses a relation column projected with its default label', () => {
			expect(
				() =>
					nqlOrm('preserve').nql`src | select id, author.name | flat | bind b
upsert into dst on id from b`.dump().sql,
			).toThrow(
				"Invalid upsert: upsert-from source 'b' projects 'author.name', which table 'dst' does not have",
			);
		});

		it('refuses an upsert-from whose binding projects only the conflict column', () => {
			expect(
				() =>
					nqlOrm('preserve').nql`src | select id | bind b
upsert into narrow on id from b`.dump().sql,
			).toThrow(
				'Invalid upsert: upsert-from has nothing to update: every column this statement inserts is a conflict column; for rows without conflicts use insert-from with a source projecting the target columns, or the fluent builder with doNothing()',
			);
		});
	});
});

// ============================================================================
// #1135, #1130: a JavaScript array in a json/jsonb column binds JSON text
// ============================================================================

describe('JavaScript arrays in json columns (#1135)', () => {
	const jsonSchema = schemaFn({
		d: {
			k: { type: 'integer', primaryKey: true },
			j: { type: 'json', nullable: true },
			jb: { type: 'jsonb', nullable: true },
		},
	});
	const orm = createOrm({
		model: jsonSchema.model,
		adapter: createPgCompileOnlyAdapter({ model: jsonSchema.model }),
	});
	const arrays: readonly (readonly [unknown, string])[] = [
		[[], '[]'],
		[[1, 2], '[1,2]'],
		[[{ a: 1 }], '[{"a":1}]'],
		[[[1], [2]], '[[1],[2]]'],
		[param([1, 2]), '[1,2]'],
	];

	it('binds a JavaScript array in a json column as JSON text', () => {
		for (const column of ['j', 'jb']) {
			for (const [value, text] of arrays) {
				const cell = { [column]: value } as never;
				expect(
					orm
						.insert('d')
						.values({ k: 1, ...(cell as object) } as never)
						.dump().params,
				).toEqual([1, text]);
				expect(
					orm.update('d').set(cell).where(eq('k', 1)).dump().params,
				).toEqual([text, 1]);
				expect(
					orm
						.upsert('d')
						.values({ k: 1, ...(cell as object) } as never)
						.onConflict(['k'])
						.doNothing()
						.dump().params,
				).toEqual([1, text]);
				expect(
					orm
						.upsert('d')
						.values({ k: 1 })
						.onConflict(['k'])
						.doUpdate(cell)
						.dump().params,
				).toEqual([1, text]);
			}
		}
		expect(
			orm
				.insert('d')
				.values({
					k: 1,
					jb: param([
						undefined,
						Number.NaN,
						Number.POSITIVE_INFINITY,
						new Date(0),
					]),
				} as never)
				.dump().params,
		).toEqual([1, '[null,null,null,"1970-01-01T00:00:00.000Z"]']);
		// A bare array is the value, whatever own properties it carries.
		const shaped = Object.assign([7], { kind: 'param', value: [9] });
		expect(
			orm
				.insert('d')
				.values({ k: 1, jb: shaped } as never)
				.dump().params,
		).toEqual([1, '[7]']);
	});

	it('binds an interpolated array of an NQL mutation as JSON text', () => {
		expect(
			orm.nql`insert into d set k = ${1}, jb = ${[1, 2]}`.dump(),
		).toMatchObject({
			sql: 'INSERT INTO d (k, jb) VALUES ($1, $2)',
			params: [1, '[1,2]'],
		});
		expect(
			orm.nql`upsert into d on k set k = ${1}, jb = ${[1, 2]}`.dump(),
		).toMatchObject({
			sql: 'INSERT INTO d (k, jb) VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET k = $3, jb = $4',
			params: [1, '[1,2]', 1, '[1,2]'],
		});
		expect(
			orm.nql`update d set jb = ${[1, 2]} where k = ${1}`.dump(),
		).toMatchObject({
			sql: 'UPDATE d SET jb = $1 WHERE d.k = $2',
			params: ['[1,2]', 1],
		});
		expect(
			orm.nql`insert into d set k = ${1}, jb = ${[{ x: Number.NaN, y: undefined }]}`.dump(),
		).toMatchObject({ params: [1, '[{"x":null}]'] });
	});

	it('binds json array cells of a batch as JSON text', () => {
		const two = [
			{ k: 1, j: [1, 2], jb: [] },
			{ k: 2, j: param([3]), jb: [4] },
		];
		expect(
			orm.insert('d').values(two).dump({ batchThreshold: 0 }),
		).toMatchObject({
			sql: 'INSERT INTO d (k, j, jb) VALUES ($1, $2, $3), ($4, $5, $6)',
			params: [1, '[1,2]', '[]', 2, '[3]', '[4]'],
		});
		expect(
			orm
				.upsert('d')
				.values(two)
				.onConflict(['k'])
				.doNothing()
				.dump({ batchThreshold: 0 }),
		).toMatchObject({
			sql: 'INSERT INTO d (k, j, jb) VALUES ($1, $2, $3), ($4, $5, $6) ON CONFLICT (k) DO NOTHING',
			params: [1, '[1,2]', '[]', 2, '[3]', '[4]'],
		});
		const many = Array.from({ length: 51 }, (_, i) => ({ k: i, jb: [i] }));
		const { sql, params } = orm.insert('d').values(many).dump();
		expect(sql).toBe(
			`INSERT INTO d (k, jb) VALUES ${many.map((_, i) => `($${2 * i + 1}, $${2 * i + 2})`).join(', ')}`,
		);
		expect(params).toEqual(many.flatMap((row) => [row.k, `[${row.k}]`]));
		expect(
			orm
				.upsert('d')
				.values([{ k: 1 }, { k: 2 }])
				.onConflict(['k'])
				.doUpdate({ jb: param([1, 2]) })
				.dump({ batchThreshold: 0 }),
		).toMatchObject({
			sql: 'INSERT INTO d (k) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS k ON CONFLICT (k) DO UPDATE SET jb = $2',
			params: [[1, 2], '[1,2]'],
		});
	});

	it('keeps strings and objects in a json column', () => {
		const adapter = createPgCompileOnlyAdapter({ model: jsonSchema.model });
		for (const value of ['[1,2]', { a: [1] }]) {
			const cell = { j: value } as never;
			expect(
				orm
					.upsert('d')
					.values({ k: 1, j: value } as never)
					.onConflict(['k'])
					.doNothing()
					.dump().params,
			).toEqual([1, value]);
			expect(
				orm.upsert('d').values({ k: 1 }).onConflict(['k']).doUpdate(cell).dump()
					.params,
			).toEqual([1, value]);
			expect(
				orm
					.insert('d')
					.values([
						{ k: 1, j: value },
						{ k: 2, j: value },
					] as never)
					.dump({ batchThreshold: 0 }).params,
			).toEqual([
				[1, 2],
				[value, value],
			]);
			expect(
				adapter.compileBatchUpdate({
					type: 'batchUpdate',
					table: 'd',
					matchColumns: ['k'],
					updates: [{ k: 1, jb: value }],
					scalarSet: { j: value },
				}).parameters,
			).toEqual([[1], [value], value]);
			expect(
				orm
					.insert('d')
					.values({ k: 1, j: value } as never)
					.dump().params,
			).toEqual([1, value]);
			expect(
				orm
					.update('d')
					.set({ j: value } as never)
					.where(eq('k', 1))
					.dump().params,
			).toEqual([value, 1]);
		}
		// null compiles to a NULL literal, as before.
		expect(orm.insert('d').values({ k: 1, j: null }).dump()).toMatchObject({
			sql: 'INSERT INTO d (k, j) VALUES ($1, NULL)',
			params: [1],
		});
		const paramShaped = { kind: 'param', value: [1, 2] };
		expect(
			orm
				.insert('d')
				.values({ k: 1, j: param(paramShaped) } as never)
				.dump().params,
		).toEqual([1, paramShaped]);
		expect(
			orm
				.update('d')
				.set({ j: param(paramShaped) } as never)
				.where(eq('k', 1))
				.dump().params,
		).toEqual([paramShaped, 1]);
		expect(
			orm
				.upsert('d')
				.values({ k: 1, j: param(paramShaped) } as never)
				.onConflict(['k'])
				.doNothing()
				.dump().params,
		).toEqual([1, paramShaped]);
		expect(
			orm
				.upsert('d')
				.values({ k: 1 })
				.onConflict(['k'])
				.doUpdate({ j: param(paramShaped) } as never)
				.dump().params,
		).toEqual([1, paramShaped]);
		const toJsonText = Object.assign([1], { toJSON: () => '[1]' });
		expect(
			orm
				.insert('d')
				.values({ k: 1, j: toJsonText } as never)
				.dump().params,
		).toEqual([1, '"[1]"']);
		expect(
			orm
				.update('d')
				.set({ jb: fn('to_jsonb', cast(param([1, 2]), 'int4[]')) } as never)
				.where(eq('k', 1))
				.dump(),
		).toMatchObject({
			sql: 'UPDATE d SET jb = to_jsonb(CAST($1 AS int4[])) WHERE d.k = $2',
			params: [[1, 2], 1],
		});
	});

	it('refuses an array JSON cannot serialise', () => {
		const bigint =
			"column 'jb': the array cannot be serialised as JSON (Do not know how to serialize a BigInt); pass JSON text";
		const cases: [string, () => unknown][] = [
			[
				'insert',
				() =>
					orm
						.insert('d')
						.values({ k: 1, jb: param([1n]) } as never)
						.dump(),
			],
			[
				'update',
				() =>
					orm
						.update('d')
						.set({ jb: param([1n]) } as never)
						.where(eq('k', 1))
						.dump(),
			],
			[
				'upsert',
				() =>
					orm
						.upsert('d')
						.values({ k: 1, jb: param([1n]) } as never)
						.onConflict(['k'])
						.doNothing()
						.dump(),
			],
			[
				'upsert',
				() =>
					orm
						.upsert('d')
						.values({ k: 1 })
						.onConflict(['k'])
						.doUpdate({ jb: [1n] } as never)
						.dump(),
			],
			[
				'upsert',
				() =>
					orm
						.upsert('d')
						.values({ k: 1 })
						.onConflict(['k'])
						.doUpdate({ jb: param([1n]) } as never)
						.dump(),
			],
		];
		for (const [operation, compile] of cases)
			expect(compile).toThrow(`Invalid ${operation}: ${bigint}`);
		const cyclic: unknown[] = [];
		cyclic.push(cyclic);
		const undefinedJson = Object.assign([1], { toJSON: () => undefined });
		const throwsString = Object.assign([1], {
			toJSON: () => {
				throw 'no JSON here';
			},
		});
		const throwsBare = Object.assign([1], {
			toJSON: () => {
				throw Object.create(null);
			},
		});
		const unreadable = new Error('hidden');
		Object.defineProperty(unreadable, 'message', {
			get: () => {
				throw new Error('unavailable');
			},
		});
		const throwsUnreadable = Object.assign([1], {
			toJSON: () => {
				throw unreadable;
			},
		});
		const refused = (value: unknown) => () =>
			orm
				.insert('d')
				.values({ k: 1, jb: value } as never)
				.dump();
		expect(refused(cyclic)).toThrow(
			/^Invalid insert: column 'jb': the array cannot be serialised as JSON \(Converting circular structure to JSON[^)]*\); pass JSON text$/s,
		);
		expect(refused(undefinedJson)).toThrow(
			"Invalid insert: column 'jb': the array cannot be serialised as JSON (JSON.stringify did not return text); pass JSON text",
		);
		expect(refused(throwsString)).toThrow(
			"Invalid insert: column 'jb': the array cannot be serialised as JSON (no JSON here); pass JSON text",
		);
		const symbolMessage = new Error('hidden');
		Object.defineProperty(symbolMessage, 'message', { value: Symbol('m') });
		const throwsSymbol = Object.assign([1], {
			toJSON: () => {
				throw symbolMessage;
			},
		});
		expect(refused(throwsSymbol)).toThrow(
			"Invalid insert: column 'jb': the array cannot be serialised as JSON (Symbol(m)); pass JSON text",
		);
		for (const value of [throwsBare, throwsUnreadable])
			expect(refused(value)).toThrow(
				"Invalid insert: column 'jb': the array cannot be serialised as JSON (a value that cannot be shown); pass JSON text",
			);
	});

	describe('json column predicate', () => {
		type Column = {
			readonly type: string;
			readonly originalDbType?: string;
			readonly originalDbTypeSchema?: string;
		};
		const modelWith = (column: Column): ModelIR => {
			const table = {
				name: 'd',
				columns: [
					{ name: 'k', type: 'integer', nullable: false },
					{ name: 'v', nullable: true, ...column },
				],
				relations: [],
				primaryKey: 'k',
				foreignKeys: [],
				indexes: [],
			} as unknown as TableIR;
			const tables = new Map([['d', table]]);
			return {
				tables,
				relations: new Map(),
				getTable: (name: string) => tables.get(name),
				getRelation: () => undefined,
				getRelationsFrom: () => [],
				getRelationsTo: () => [],
				isAmbiguous: () => ({ ambiguous: false }),
			} as unknown as ModelIR;
		};
		const insertDump = (column: Column, value: unknown = [1, 2]) => {
			const model = modelWith(column);
			return createOrm({
				model,
				adapter: createPgCompileOnlyAdapter({ model }),
			})
				.insert('d' as never)
				.values({ k: 1, v: value } as never)
				.dump();
		};
		const insertParams = (column: Column, value?: unknown) =>
			insertDump(column, value).params;

		it('serialises catalog JSON arrays offline and defers custom types', () => {
			const serialised: Column[] = [
				{ type: 'json' },
				{ type: 'jsonb', originalDbType: 'JSONB' },
				{ type: 'json', originalDbType: 'pg_catalog.json' },
				{ type: 'jsonb', originalDbType: 'pg_catalog."jsonb"' },
				{
					type: 'jsonb',
					originalDbType: 'jsonb',
					originalDbTypeSchema: 'pg_catalog',
				},
				{ type: 'jsonb', originalDbType: '' },
				{ type: 'jsonb', originalDbType: 'jsonb', originalDbTypeSchema: '' },
			];
			for (const column of serialised)
				expect(insertParams(column), JSON.stringify(column)).toEqual([
					1,
					'[1,2]',
				]);
			const unchanged: Column[] = [
				{ type: 'json', originalDbType: 'jsonb[]' },
				{ type: 'text', originalDbType: 'jsonb' },
				{ type: 'text', originalDbType: '"text"' },
				{
					type: 'text',
					originalDbType: 'jsonb',
					originalDbTypeSchema: 'public',
				},
				{ type: 'jsonb', originalDbType: '_int4' },
				{ type: 'jsonb', originalDbType: '"_doc.v2"' },
				{ type: 'jsonb', originalDbType: 'app."_doc.v2"' },
				{ type: 'integer', originalDbType: 'integer[]' },
			];
			for (const column of unchanged)
				expect(insertParams(column), JSON.stringify(column)).toEqual([
					1,
					[1, 2],
				]);
			const candidates: Column[] = [
				{ type: 'jsonb', originalDbType: 'app_doc' },
				{
					type: 'jsonb',
					originalDbType: 'text',
					originalDbTypeSchema: 'app',
				},
				{
					type: 'jsonb',
					originalDbType: 'jsonb',
					originalDbTypeSchema: 'app',
				},
				{ type: 'jsonb', originalDbType: 'app.jsonb' },
				{ type: 'jsonb', originalDbType: '"JsonB"' },
				{ type: 'json', originalDbType: 'text' },
				{
					type: 'jsonb',
					originalDbType: 'jsonb',
					originalDbTypeSchema: ' pg_catalog ',
				},
			];
			for (const column of candidates)
				expect(insertDump(column), JSON.stringify(column)).toMatchObject({
					sql: 'INSERT INTO d (k, v) VALUES ($1, $2)\n/* The adapter resolves domain array bind types when executing this compiled mutation. */',
					params: [1, [1, 2]],
				});
		});

		it('checks collection assignments to catalog JSON and declared logical JSON domains', () => {
			const collection = new Set([1, 2]);
			expect(() =>
				insertParams(
					{ type: 'jsonb', originalDbType: '"pg_catalog"."jsonb"' },
					collection,
				),
			).toThrow("column 'v' requires JSON data");
			expect(() =>
				insertParams(
					{
						type: 'jsonb',
						originalDbType: 'jsonb',
						originalDbTypeSchema: 'pg_catalog',
					},
					collection,
				),
			).toThrow("column 'v' requires JSON data");
			expect(() =>
				insertParams(
					{
						type: 'jsonb',
						originalDbType: 'jsonb',
						originalDbTypeSchema: 'app',
					},
					collection,
				),
			).toThrow("column 'v' requires JSON data");
			expect(() =>
				insertParams(
					{ type: 'jsonb', originalDbType: 'app.document' },
					collection,
				),
			).toThrow("column 'v' requires JSON data");
			expect(
				insertParams({ type: 'text', originalDbType: 'jsonb' }, collection),
			).toEqual([1, collection]);
		});

		it('resolves the column by its logical name', () => {
			const casing = schemaFn({
				events: {
					id: { type: 'integer', primaryKey: true },
					eventData: { type: 'jsonb', nullable: true },
				},
			});
			const writer = createOrm({
				model: casing.model,
				adapter: createPgCompileOnlyAdapter({
					model: casing.model,
					dbCasing: 'snake_case',
				}),
			});
			expect(
				writer
					.insert('events')
					.values({ id: 1, eventData: [1, 2] } as never)
					.dump(),
			).toMatchObject({
				sql: 'INSERT INTO events (id, event_data) VALUES ($1, $2)',
				params: [1, '[1,2]'],
			});
			expect(() =>
				writer
					.insert('events')
					.values({ id: 1, eventData: new Set([1, 2]) } as never)
					.dump(),
			).toThrow(
				"column 'eventData' requires JSON data. Set has no JSON representation. Pass [...value] as JSON data.",
			);
		});
	});
});

describe('insert_select and upsert_select at the adapter (#1189)', () => {
	const selectDb = schemaFn({
		posts: {
			id: { type: 'integer', primaryKey: true },
			score: 'integer',
			title: 'text',
		},
		archive: {
			id: { type: 'integer', primaryKey: true },
			score: 'integer',
			title: 'text',
		},
		embeddings: {
			symbol_id: { type: 'integer', primaryKey: true },
			model: { type: 'text', primaryKey: true },
		},
		shapes: {
			id: { type: 'integer', primaryKey: true },
			score: { type: 'text', dbType: 'box' },
		},
	});
	const model = selectDb.model;
	const adapter = createPgCompileOnlyAdapter({ model });
	const orm = createOrm({
		schema: selectDb,
		adapter,
	}) as any;
	const bb = orm.batchValues(
		[
			[1, 2],
			[5, 6],
		],
		['id', 'score'],
		['integer', 'integer'],
	);
	const columns = ['id', 'score'];
	// `buildRelationalReadIntent` is internal to QueryBuilderImpl; the fixture
	// reaches the registered read through it.
	const issue = (builder: unknown) =>
		(
			builder as { buildRelationalReadIntent(path: string): never }
		).buildRelationalReadIntent('x');
	const issued = (cols: readonly string[], batch = bb) =>
		issue(orm.from(batch).columns([...cols]));
	const literalRead = (overrides: Record<string, unknown> = {}) => ({
		type: 'select',
		from: 'batch',
		select: { type: 'fields', fields: ['id', 'score'] },
		batchValuesSource: {
			data: [
				[1, 2],
				[5, 6],
			],
			columns: ['id', 'score'],
			types: ['integer', 'integer'],
			alias: 'batch',
			ordinality: false,
		},
		...overrides,
	});
	const forms = [
		{
			prefix: 'Invalid insert: ',
			label: 'insert_select',
			compile: (select: unknown, cols = columns, table = 'archive') =>
				adapter.compileInsertSelect(
					{
						type: 'insert_select',
						table,
						select: select as never,
						columns: cols,
					},
					{ model },
				),
		},
		{
			prefix: 'Invalid upsert: ',
			label: 'upsert_select',
			compile: (select: unknown, cols = columns, table = 'archive') =>
				adapter.compileUpsertSelect(
					{
						type: 'upsert_select',
						table,
						select: select as never,
						columns: cols,
						onConflict: { columns: ['id'] },
						action: { type: 'doNothing' },
					},
					{ model },
				),
		},
	];

	it('refuses a malformed insert_select or upsert_select', () => {
		for (const { prefix, label, compile } of forms) {
			const refuses = (select: unknown, text: string, cols = columns) =>
				expect(() => compile(select, cols)).toThrow(prefix + text);
			const needsList = `${label} needs the select to list the inserted columns`;
			refuses(issue(orm.from(bb)), needsList);
			refuses(
				issued(['score', 'id']),
				`${label} select field 'score' is not the inserted column 'id' at position 1`,
			);
			refuses(
				issue(
					orm
						.from(bb)
						.columns([
							fn('generate_series', literal(1), literal(3)).as('id'),
							'score',
						]),
				),
				needsList,
			);
			const onlyBatch = `${label} reads only a batch, with a where`;
			refuses(issue(orm.from(bb).columns(columns).limit(1)), onlyBatch);
			refuses(issue(orm.from(bb).columns(columns).distinct()), onlyBatch);
			refuses(issue(orm.select('posts').columns(columns)), onlyBatch);
			const replaced = issued(['score', 'id']) as { select: unknown };
			replaced.select = { type: 'fields', fields: ['id', 'score'] };
			refuses(
				replaced,
				`${label} select field 'score' is not the inserted column 'id' at position 1`,
			);
			refuses(
				issued(['id']),
				`${label} select lists 1 fields for 2 inserted columns`,
			);
			refuses(
				issued(
					['id', 'score'],
					orm.batchValues([[1], [2]], ['id', 'score'], ['integer', 'integer'], {
						alias: 'posts',
					}),
				),
				"the batch alias 'posts' names a model table; give the batch another alias",
			);
			refuses(
				literalRead({ from: 'other' }),
				`${label} select reads 'other' but its batch is 'batch'`,
			);
			refuses(
				literalRead({
					batchValuesSource: {
						data: [[1, 2]],
						columns: ['id', 'score'],
						types: ['integer', 'integer'],
						alias: 'batch',
						ordinality: false,
					},
				}),
				`${label} batch 'batch' has 2 columns, 1 arrays and 2 types`,
			);
			refuses(
				literalRead({
					batchValuesSource: {
						data: [[1], [2]],
						columns: ['id', 'score'],
						types: ['integer', ''],
						alias: 'batch',
						ordinality: false,
					},
				}),
				`${label} batch 'batch' column 'score' has no type`,
			);
			refuses(
				literalRead({ select: { type: 'fields', fields: [] } }),
				needsList,
			);
			refuses(
				literalRead({
					batchValuesSource: {
						data: [[1, 2], 'ab'],
						columns: ['id', 'score'],
						types: ['integer', 'integer'],
						alias: 'batch',
						ordinality: false,
					},
				}),
				`${label} batch 'batch' has 2 columns, 1 arrays and 2 types`,
			);
			refuses(
				Object.defineProperty(literalRead(), 'lock', {
					value: { strength: 'update' },
					enumerable: false,
				}),
				`${label} reads only a batch, with a where`,
			);
			refuses(
				literalRead({
					select: { type: 'fields', fields: ['id', 'score', 'id'] },
				}),
				`${label} select lists 3 fields for 2 inserted columns`,
			);
			const geometry = (data: unknown[][], types = ['integer', 'integer']) =>
				literalRead({
					batchValuesSource: {
						data,
						columns: ['id', 'score'],
						types,
						alias: 'batch',
						ordinality: false,
					},
				});
			refuses(geometry([[], []]), "the batch 'batch' has no rows");
			refuses(
				geometry([[1, 2], [3]]),
				"the batch 'batch' has arrays of unequal length (2, 1)",
			);
			refuses(
				geometry([[[1, 2]], [3]]),
				"the batch column 'id' holds an array cell; unnest would flatten it, give one value per row",
			);
			refuses(
				geometry([[1], [Buffer.from('a')]]),
				"the batch column 'score' holds a binary cell outside a bytea column",
			);
			refuses(
				geometry([[1], [{ toPostgres: () => null }]]),
				"the batch column 'score' holds a cell an array cannot carry; use values() for it",
			);
			expect(() =>
				compile(
					geometry([[1], ['(1,1),(2,2)']], ['integer', 'box']),
					columns,
					'shapes',
				),
			).toThrow(
				`${prefix}the batch column 'score' has type box, whose array literal unnest cannot carry`,
			);
			refuses(
				literalRead({
					select: { type: 'fields', fields: ['id'] },
					batchValuesSource: {
						data: [[1], [5]],
						columns: ['id', 'score'],
						types: ['integer', 'integer'],
						alias: 'batch',
						ordinality: false,
					},
				}),
				"the batch column 'score' is not inserted; an insert batch holds only the inserted columns",
				['id'],
			);
			refuses(
				geometry([[1], [5]], ['integer', 'bigint']),
				"the batch column 'score' has type bigint, but archive.score is integer",
			);
		}
	});

	it('takes the compile options default filters for an unregistered read', () => {
		const read = orm
			.from(bb)
			.columns(columns)
			.where(
				existsSubquery(
					new SubqueryExpression({
						type: 'select',
						from: 'posts',
						where: eq('score', 1),
					}),
				),
			)
			.buildIntent(false);
		const compiled = adapter.compileUpsertSelect(
			{
				type: 'upsert_select',
				table: 'archive',
				select: read,
				columns,
				onConflict: { columns: ['id'] },
				action: { type: 'doNothing' },
			},
			{ model, defaultFilters: { posts: eq('score', 0) } },
		);
		expect([compiled.sql, compiled.parameters]).toEqual([
			'INSERT INTO archive (id, score) SELECT batch.id, batch.score FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id, pg_catalog.unnest(CAST($2 AS integer[])) AS score) AS batch WHERE EXISTS (SELECT 1 FROM posts AS posts_sq WHERE posts_sq.score = $3 AND posts_sq.score = $4) ON CONFLICT (id) DO NOTHING',
			[[1, 2], [5, 6], 1, 0],
		]);
	});

	it('compiles returningItems on insert_select', () => {
		const eb = orm.batchValues(
			[[1], ['m']],
			['symbol_id', 'model'],
			['integer', 'text'],
		);
		const compiled = adapter.compileInsertSelect(
			{
				type: 'insert_select',
				table: 'embeddings',
				select: issued(['symbol_id', 'model'], eb),
				columns: ['symbol_id', 'model'],
				returning: ['sid'],
				returningItems: [{ source: 'symbol_id', output: 'sid' }],
			},
			{ model },
		);
		expect(compiled.sql).toBe(
			'INSERT INTO embeddings (symbol_id, model) SELECT batch.symbol_id, batch.model FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS symbol_id, pg_catalog.unnest(CAST($2 AS text[])) AS model) AS batch RETURNING embeddings.symbol_id AS sid',
		);
	});
});

describe('a chain insert_select at the adapter (#1212)', () => {
	const chainDb = schemaFn({
		posts: {
			id: { type: 'integer', primaryKey: true },
			score: 'integer',
			title: 'text',
		},
		archive: {
			id: { type: 'integer', primaryKey: true },
			score: 'integer',
			title: 'text',
		},
	});
	const model = chainDb.model;
	const adapter = createPgCompileOnlyAdapter({ model });
	const orm = createOrm({
		schema: chainDb,
		adapter,
	}) as any;
	const columns = ['id', 'score'];
	const unnest = (
		name = 'c',
		cols: Record<string, unknown> = { id: [1], score: [2] },
	) => ({
		kind: 'unnestCte',
		name,
		columns: cols,
		types: { id: 'int4', score: 'int4' },
	});
	// A chain insert issued by the builder, the intent the adapter receives.
	const chainIntent = (cols = columns) =>
		orm
			.withCte('c')
			.fromUnnest({ id: [1], score: [2] }, { id: 'int4', score: 'int4' })
			.query((db: any) => db.insert('archive').from('c', { columns: cols }))
			.dump().intent;
	const forms = [
		{
			prefix: 'Invalid insert: ',
			label: 'insert_select',
			compile: (intent: Record<string, unknown>, options: object = {}) =>
				adapter.compileInsertSelect(
					{ ...chainIntent(), ...intent, type: 'insert_select' } as never,
					{ model, ...options },
				),
		},
		{
			prefix: 'Invalid upsert: ',
			label: 'upsert_select',
			compile: (intent: Record<string, unknown>, options: object = {}) =>
				adapter.compileUpsertSelect(
					{
						...chainIntent(),
						...intent,
						type: 'upsert_select',
						onConflict: { columns: ['id'] },
						action: { type: 'doNothing' },
					} as never,
					{ model, ...options },
				),
		},
	];
	const read = (builder: any) =>
		builder.buildRelationalReadIntent('insert source', ['c'], ['c']);
	const lock =
		'a lock on a CTE read does not lock its source rows; put the lock in the body that reads the table';

	it('compiles the issued intent', () => {
		expect(adapter.compileInsertSelect(chainIntent(), { model }).sql).toBe(
			'INSERT INTO archive (id, score) WITH c AS (SELECT t.id AS id, t.score AS score FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS score) AS t) SELECT c.id, c.score FROM c',
		);
	});

	it('refuses a malformed chain insert_select', () => {
		for (const { prefix, label, compile } of forms) {
			const suffix =
				label === 'upsert_select' ? ' ON CONFLICT (id) DO NOTHING' : '';
			const refuses = (
				intent: Record<string, unknown>,
				text: string,
				options?: object,
			) => expect(() => compile(intent, options)).toThrow(prefix + text);
			const oneCte = `${label} reads one CTE of its chain, with a where`;
			refuses({ select: read(orm.select('posts').columns(columns)) }, oneCte);
			refuses(
				{ select: read(orm.select('c').columns(columns).limit(1)) },
				oneCte,
			);
			refuses(
				{ select: read(orm.select('c').columns(['score', 'id'])) },
				`${label} select field 'score' is not the inserted column 'id' at position 1`,
			);
			refuses(
				{ select: read(orm.select('c').columns(['id'])) },
				`${label} select lists 1 fields for 2 inserted columns`,
			);
			refuses(
				{ select: read(orm.select('c')) },
				`${label} select lists 0 fields for 2 inserted columns`,
			);
			refuses(
				{ columns: [] },
				`${label} columns must name at least one column`,
			);
			refuses(
				{
					columns: ['id', 'id'],
					select: read(orm.select('c').columns(['id', 'id'])),
				},
				`${label} columns name 'id' twice`,
			);
			refuses(
				{ ctes: [unnest(), unnest()] },
				`${label} declares the CTE 'c' twice`,
			);
			refuses(
				{ ctes: [{ kind: 'rawCte', name: 'r' }, unnest()] },
				`${label} CTE 'r' is a 'rawCte'; a chain insert takes unnestCte and simpleCte`,
			);
			refuses({ ctes: [unnest('c', {})] }, `${label} CTE 'c' has no columns`);
			refuses(
				{ ctes: [unnest('e', {}), unnest()] },
				`${label} CTE 'e' has no columns`,
			);
			refuses(
				{ ctes: [unnest('c', { id: 1, score: [2] })] },
				`${label} CTE 'c' has a column that is not an array`,
			);
			refuses(
				{ ctes: [unnest('c', { id: [1, 2], score: [2] })] },
				`${label} CTE 'c' has columns of unequal length (2, 1)`,
			);
			const batch = orm.batchValues([[1, 2]], ['id'], ['integer']);
			const batchBody = () =>
				orm
					.from(batch)
					.columns(['id'])
					.buildRelationalReadIntent('CTE', ['c'], ['c']);
			const batchRead = {
				select: read(orm.select('src').columns(['id'])),
				columns: ['id'],
			};
			refuses(
				{
					...batchRead,
					ctes: [
						unnest(),
						{ kind: 'simpleCte', name: 'src', query: batchBody() },
					],
				},
				`${label} CTE 'src' reads a batch; insert a batch with from(batch)`,
			);
			const unmarked = batchBody();
			delete unmarked.batchValuesSource;
			refuses(
				{
					...batchRead,
					ctes: [unnest(), { kind: 'simpleCte', name: 'src', query: unmarked }],
				},
				`${label} CTE 'src' reads a batch; insert a batch with from(batch)`,
			);
			refuses(
				{
					select: read(
						orm
							.select('c')
							.columns(columns)
							.where(
								eq('id', orm.select('c').columns(['id']).limit(1).forUpdate()),
							),
					),
				},
				lock,
			);
			const body = (builder: any) => ({
				...batchRead,
				select: read(orm.select('d').columns(['id'])),
				ctes: [
					unnest(),
					{
						kind: 'simpleCte',
						name: 'd',
						query: builder.buildRelationalReadIntent('CTE', ['c'], ['c']),
					},
				],
			});
			refuses(
				body(
					orm
						.select('c')
						.columns(['id'])
						.join('posts', { as: 'p', on: eq('c.id', 1) })
						.forUpdate(),
				),
				lock,
			);
			refuses(
				{},
				'maxBatchSize applies to values() rows or a batch source; a CTE source has no row count when compiled',
				{ maxBatchSize: 10 },
			);
			// The emitted read matches the columns; its registered plan does not.
			const issued = orm
				.withCte('c')
				.fromUnnest({ id: [1], score: [2] }, { id: 'int4', score: 'int4' })
				.query((db: any) =>
					db.insert('archive').from('c', { columns: ['score', 'id'] }),
				)
				.dump().intent;
			issued.select.select = { type: 'fields', fields: ['id', 'score'] };
			refuses(
				{ ctes: issued.ctes, select: issued.select, columns: ['id', 'score'] },
				`${label} select field 'score' is not the inserted column 'id' at position 1`,
			);
			// Accepted: a body that joins a batch, a table root locked beside a CTE.
			expect(
				compile({
					...batchRead,
					ctes: [
						unnest(),
						{
							kind: 'simpleCte',
							name: 'src',
							query: orm
								.select('posts')
								.join(batch, { as: 'ids', on: eq('posts.id', 1) })
								.columns(['id'])
								.buildRelationalReadIntent('CTE', ['c'], ['c']),
						},
					],
				}).sql,
			).toBe(
				'INSERT INTO archive (id) WITH c AS (SELECT t.id AS id, t.score AS score FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS score) AS t), src AS (SELECT posts.id FROM posts JOIN (SELECT pg_catalog.unnest(CAST($3 AS integer[])) AS id) AS ids ON posts.id = $4) SELECT src.id FROM src' +
					suffix,
			);
			expect(
				compile(
					body(
						orm
							.select('posts')
							.columns(['id'])
							.join('c', { as: 'cc', on: eq('posts.id', 1) })
							.forUpdate(),
					),
				).sql,
			).toBe(
				'INSERT INTO archive (id) WITH c AS (SELECT t.id AS id, t.score AS score FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS score) AS t), d AS (SELECT posts.id FROM posts JOIN c AS cc ON posts.id = $3 FOR UPDATE) SELECT d.id FROM d' +
					suffix,
			);
		}
	});
});
