/**
 * #261/#262 — introspection originalDbType fidelity (real PostgreSQL).
 *
 * Verifies against a live database (what mocked unit tests cannot):
 * 1. introspect() sources originalDbType from format_type(), preserving every
 *    typmod (temporal precision, bit length, numeric precision, vector dims).
 * 2. A WHERE cast against an introspected schema emits a truncation-safe target
 *    (varchar(120) -> CAST(... AS varchar)), not the bounded type.
 * 3. introspect -> compareSchemata is idempotent (no spurious drift).
 */

import {
	comparePgDatabaseSchema,
	createPgAdapter,
	createPgPhysicalModel,
	generateMigrationSQL as generatePhysicalMigrationSQL,
	migratePg,
} from '@dbsp/adapter-pgsql';
import {
	compareSchemata,
	generateDDL,
	generateMigrationSQL,
} from '@dbsp/adapter-pgsql/internal';
import {
	createOrm,
	eq,
	getSchemaFromDb,
	ModelIRImpl,
	rangeOverlaps,
	schema,
} from '@dbsp/core';
import type { ExtensionIR } from '@dbsp/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	closeTestDb,
	createPgsqlAdapterForSchema,
	createSchema,
	dropSchema,
	getTestPool,
} from './testkit/index.js';

const SCHEMA = 'dbtype_fidelity_test';
const TENANT_SCHEMA = 'tenant_1';
const PUBLIC_ENUM_TYPE = 'dbsp_285_status';
const PUBLIC_TABLE = 'dbsp_285_public_status_holder';

// pgvector is present in the project's -full test image but not in a stock
// PostgreSQL image; gate the vector column so the suite still runs without it.
let hasVector = false;

describe('#261 introspection originalDbType fidelity (real PG)', () => {
	beforeAll(async () => {
		await dropSchema(SCHEMA);
		await createSchema(SCHEMA);
		const pool = await getTestPool();
		await pool.query(`DROP SCHEMA IF EXISTS ${TENANT_SCHEMA} CASCADE`);
		await pool.query(`CREATE SCHEMA ${TENANT_SCHEMA}`);
		await pool.query(`DROP TABLE IF EXISTS public.${PUBLIC_TABLE}`);
		await pool.query(`DROP TYPE IF EXISTS public.${PUBLIC_ENUM_TYPE} CASCADE`);
		try {
			await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
			hasVector = true;
		} catch {
			hasVector = false;
		}
		await pool.query(`CREATE TYPE ${SCHEMA}.mood AS ENUM ('happy', 'sad')`);
		await pool.query(
			`CREATE TABLE ${SCHEMA}.fidelity (
				id integer PRIMARY KEY,
				ts timestamptz(3),
				bits bit(8),
				vbits varbit(16),
				name varchar(120),
				amount numeric(10,2),
				code char(5),
				when_local time(3) without time zone,
				note text,
				tags integer[],
				labels text[],
				feeling ${SCHEMA}.mood
			)`,
		);
		if (hasVector) {
			await pool.query(
				`ALTER TABLE ${SCHEMA}.fidelity ADD COLUMN embedding vector(768)`,
			);
		}
		await pool.query(
			`CREATE TYPE ${TENANT_SCHEMA}.status AS ENUM ('active', 'inactive')`,
		);
		await pool.query(
			`CREATE TYPE public.${PUBLIC_ENUM_TYPE} AS ENUM ('active', 'inactive')`,
		);
		await pool.query(
			`CREATE TABLE ${TENANT_SCHEMA}.enum_identity (
				id integer PRIMARY KEY,
				state ${TENANT_SCHEMA}.status NOT NULL,
				history ${TENANT_SCHEMA}.status[] NOT NULL,
				public_state public.${PUBLIC_ENUM_TYPE} NOT NULL,
				public_history public.${PUBLIC_ENUM_TYPE}[] NOT NULL
			)`,
		);
		await pool.query(
			`CREATE TABLE public.${PUBLIC_TABLE} (
				id integer PRIMARY KEY,
				state public.${PUBLIC_ENUM_TYPE} NOT NULL,
				history public.${PUBLIC_ENUM_TYPE}[] NOT NULL
			)`,
		);
	});

	afterAll(async () => {
		const pool = await getTestPool();
		await pool.query(`DROP SCHEMA IF EXISTS ${TENANT_SCHEMA} CASCADE`);
		await pool.query(`DROP TABLE IF EXISTS public.${PUBLIC_TABLE}`);
		await pool.query(`DROP TYPE IF EXISTS public.${PUBLIC_ENUM_TYPE} CASCADE`);
		await dropSchema(SCHEMA);
		await closeTestDb();
	});

	it('captures faithful originalDbType via format_type', async () => {
		const adapter = await createPgsqlAdapterForSchema(SCHEMA);
		const model = await adapter.introspect({ schema: SCHEMA });
		const table = model.getTable('fidelity');
		expect(table).toBeDefined();
		const byName = new Map(
			(table?.columns ?? []).map((c) => [c.name, c.originalDbType]),
		);
		const byColumn = new Map((table?.columns ?? []).map((c) => [c.name, c]));

		expect(byName.get('ts')).toBe('timestamp(3) with time zone');
		expect(byName.get('bits')).toBe('bit(8)');
		expect(byName.get('vbits')).toBe('bit varying(16)');
		expect(byName.get('name')).toBe('character varying(120)');
		expect(byName.get('amount')).toBe('numeric(10,2)');
		expect(byName.get('code')).toBe('character(5)');
		expect(byName.get('when_local')).toBe('time(3) without time zone');
		expect(byName.get('note')).toBe('text');
		// Array columns are sourced from format_type (finding 6): integer[], not the
		// internal _int4 udt_name.
		expect(byName.get('tags')).toBe('integer[]');
		expect(byName.get('labels')).toBe('text[]');
		// Custom type schema identity is stored structurally, while the SQL type
		// spelling remains bare.
		expect(byName.get('feeling')).toBe('mood');
		expect(byColumn.get('feeling')).toMatchObject({
			originalDbTypeSchema: SCHEMA,
			originalDbTypeSchemaScope: 'target',
		});
		if (hasVector) {
			expect(byName.get('embedding')).toBe('vector(768)');
		}
	});

	it('captures structural custom scalar/array types and protects enum array drops', async () => {
		const adapter = await createPgsqlAdapterForSchema(SCHEMA);
		const tenantModel = await adapter.introspect({ schema: TENANT_SCHEMA });
		const table = tenantModel.getTable('enum_identity');
		expect(table).toBeDefined();
		const byName = new Map(
			(table?.columns ?? []).map((c) => [c.name, c.originalDbType]),
		);
		const byColumn = new Map((table?.columns ?? []).map((c) => [c.name, c]));

		expect(byName.get('state')).toBe('status');
		expect(byName.get('history')).toBe('status[]');
		expect(byColumn.get('state')).toMatchObject({
			originalDbTypeSchema: TENANT_SCHEMA,
			originalDbTypeSchemaScope: 'target',
		});
		expect(byColumn.get('history')).toMatchObject({
			originalDbTypeSchema: TENANT_SCHEMA,
			originalDbTypeSchemaScope: 'target',
		});
		expect(byName.get('public_state')).toBe(PUBLIC_ENUM_TYPE);
		expect(byName.get('public_history')).toBe(`${PUBLIC_ENUM_TYPE}[]`);
		expect(byColumn.get('public_state')).toMatchObject({
			originalDbTypeSchema: 'public',
			originalDbTypeSchemaScope: 'absolute',
		});
		expect(byColumn.get('public_history')).toMatchObject({
			originalDbTypeSchema: 'public',
			originalDbTypeSchemaScope: 'absolute',
		});
		expect(tenantModel.enums?.get('status')).toEqual({
			name: 'status',
			schema: TENANT_SCHEMA,
			values: ['active', 'inactive'],
		});
		expect(() => generateDDL(tenantModel)).toThrow(
			/schemaName: this model is schema-scoped .*"tenant_1"/,
		);

		const createEnum = `CREATE TYPE "${TENANT_SCHEMA}"."status" AS ENUM ('active', 'inactive');`;
		const createTable = `CREATE TABLE "${TENANT_SCHEMA}"."enum_identity" (
  "id" INT4 NOT NULL,
  "state" "${TENANT_SCHEMA}".status NOT NULL,
  "history" "${TENANT_SCHEMA}".status[] NOT NULL,
  "public_state" "public".${PUBLIC_ENUM_TYPE} NOT NULL,
  "public_history" "public".${PUBLIC_ENUM_TYPE}[] NOT NULL,
  CONSTRAINT "enum_identity_pkey" PRIMARY KEY ("id")
);`;
		expect(
			generateDDL(tenantModel, { schemaName: TENANT_SCHEMA }).filter(
				(stmt) => stmt === createEnum || stmt === createTable,
			),
		).toEqual([createEnum, createTable]);

		const withoutEnum = new ModelIRImpl(
			new Map(tenantModel.tables),
			new Map(tenantModel.relations),
			new Map(),
		);
		const diff = compareSchemata(withoutEnum, tenantModel, {
			ignoreUnmanagedExtensions: true,
		});
		// Both columns still declare the enum: they are not converted, and
		// PostgreSQL refuses the removal.
		const dropEnum = `DROP TYPE "${TENANT_SCHEMA}"."status";`;
		expect(generateMigrationSQL(diff, { schemaName: TENANT_SCHEMA })).toEqual([
			dropEnum,
		]);
		await expect((await getTestPool()).query(dropEnum)).rejects.toMatchObject({
			code: '2BP01',
			detail: expect.stringContaining('column history of table'),
		});
	});

	it('retargets target-scoped custom types while preserving absolute public references', async () => {
		const adapter = await createPgsqlAdapterForSchema(SCHEMA);
		const tenantModel = await adapter.introspect({ schema: TENANT_SCHEMA });

		const createEnum = `CREATE TYPE "tenant_2"."status" AS ENUM ('active', 'inactive');`;
		const createTable = `CREATE TABLE "tenant_2"."enum_identity" (
  "id" INT4 NOT NULL,
  "state" "tenant_2".status NOT NULL,
  "history" "tenant_2".status[] NOT NULL,
  "public_state" "public".${PUBLIC_ENUM_TYPE} NOT NULL,
  "public_history" "public".${PUBLIC_ENUM_TYPE}[] NOT NULL,
  CONSTRAINT "enum_identity_pkey" PRIMARY KEY ("id")
);`;
		expect(
			generateDDL(tenantModel, { schemaName: 'tenant_2' }).filter(
				(stmt) => stmt === createEnum || stmt === createTable,
			),
		).toEqual([createEnum, createTable]);
	});

	it('introspects public custom types by their bare name and generates them with their schema', async () => {
		const adapter = await createPgsqlAdapterForSchema('public');
		const publicModel = await adapter.introspect({
			schema: 'public',
			include: [PUBLIC_TABLE],
		});
		const table = publicModel.getTable(PUBLIC_TABLE);
		expect(table).toBeDefined();
		const byName = new Map(
			(table?.columns ?? []).map((c) => [c.name, c.originalDbType]),
		);

		expect(byName.get('state')).toBe(PUBLIC_ENUM_TYPE);
		expect(byName.get('history')).toBe(`${PUBLIC_ENUM_TYPE}[]`);

		const createEnum = `CREATE TYPE "public"."${PUBLIC_ENUM_TYPE}" AS ENUM ('active', 'inactive');`;
		const createTable = `CREATE TABLE "public"."${PUBLIC_TABLE}" (
  "id" INT4 NOT NULL,
  "state" "public".${PUBLIC_ENUM_TYPE} NOT NULL,
  "history" "public".${PUBLIC_ENUM_TYPE}[] NOT NULL,
  CONSTRAINT "${PUBLIC_TABLE}_pkey" PRIMARY KEY ("id")
);`;
		expect(() => generateDDL(publicModel)).toThrow(
			'generateDDL requires an explicit schemaName',
		);
		expect(
			generateDDL(publicModel, { schemaName: 'public' }).filter(
				(stmt) => stmt === createEnum || stmt === createTable,
			),
		).toEqual([createEnum, createTable]);
	});

	it('casts a batch to the public type of its column, named with or without its schema', async () => {
		const pool = await getTestPool();
		const target = 'dbsp_285_batch_target';
		const table = 'dbsp_285BatchTarget';
		const shadow = 'dbsp_285_batch_shadow';
		const reset = `DROP TABLE IF EXISTS public.${target}; DROP DOMAIN IF EXISTS public.dbsp_285_short; DROP SCHEMA IF EXISTS ${shadow} CASCADE;`;
		await pool.query(`${reset}
			CREATE SCHEMA ${shadow};
			CREATE DOMAIN public.dbsp_285_short AS text;
			CREATE DOMAIN ${shadow}.dbsp_285_short AS varchar(2);
			CREATE TABLE public.${target} (id integer PRIMARY KEY, state public.${PUBLIC_ENUM_TYPE} NOT NULL, code public.dbsp_285_short NOT NULL)`);
		const client = await pool.connect();
		try {
			await client.query(`SET search_path = ${shadow}, public`);
			const introspected = await getSchemaFromDb(
				await createPgsqlAdapterForSchema('public'),
				{ schema: 'public', tables: [target] },
			);
			const orm = createOrm({
				schema: introspected,
				adapter: createPgAdapter(client, {
					borrowedClient: true,
					dbCasing: 'snake_case',
				}),
			});
			const batch = (id: number, types: readonly string[]) =>
				orm.batchValues(
					[[id], ['active'], ['long']],
					['id', 'state', 'code'],
					['integer', ...types],
				);
			const insert = (id: number, types: readonly string[]) =>
				orm.insert(table).from(batch(id, types));
			const upsert = (id: number, types: readonly string[]) =>
				orm
					.upsert(table)
					.from(batch(id, types))
					.onConflict(['id'])
					.doNothing();
			const bare = [PUBLIC_ENUM_TYPE, 'dbsp_285_short'];
			const qualified = bare.map((type) => `public.${type}`);
			const body = (schema: string) =>
				`INSERT INTO ${target} (id, state, code) SELECT batch.id, batch.state, batch.code FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id, pg_catalog.unnest(CAST($2 AS ${schema}.${bare[0]}[])) AS state, pg_catalog.unnest(CAST($3 AS ${schema}.${bare[1]}[])) AS code) AS batch`;
			const nothing = ' ON CONFLICT (id) DO NOTHING';
			expect(insert(1, bare).dump().sql).toBe(body('"public"'));
			expect(upsert(1, bare).dump().sql).toBe(`${body('"public"')}${nothing}`);
			expect(insert(1, qualified).dump().sql).toBe(body('public'));
			expect(upsert(1, qualified).dump().sql).toBe(
				`${body('public')}${nothing}`,
			);
			for (const foreign of [
				`${shadow}.dbsp_285_short`,
				'pg_catalog.dbsp_285_short',
				'dbsp_285_other',
			]) {
				const types = [PUBLIC_ENUM_TYPE, foreign];
				const refusal = `the batch column 'code' has type ${foreign}, but ${table}.code is public.dbsp_285_short`;
				expect(() => insert(9, types).dump()).toThrow(refusal);
				expect(() => upsert(9, types).dump()).toThrow(refusal);
			}
			await insert(1, bare).execute();
			await orm
				.insert(table)
				.from(
					orm.batchValues(
						[
							[5, 6],
							['active', 'inactive'],
							['kept', 'left'],
						],
						['id', 'state', 'code'],
						['integer', ...bare],
					),
				)
				.where(eq('code', 'kept'))
				.execute();
			await upsert(2, bare).execute();
			await insert(3, qualified).execute();
			await upsert(4, qualified).execute();
			// The homonym on the search_path holds two characters and refuses `long`.
			expect(
				(
					await pool.query(
						`SELECT id, state, code FROM public.${target} ORDER BY id`,
					)
				).rows,
			).toEqual(
				[1, 2, 3, 4, 5].map((id) => ({
					id,
					state: 'active',
					code: id === 5 ? 'kept' : 'long',
				})),
			);
		} finally {
			// Discarded, so its search_path cannot reach another test.
			client.release(true);
			await pool.query(reset);
		}
	});

	it('builds a range value with the public range type of its column', async () => {
		const pool = await getTestPool();
		const target = 'dbsp_285_ranges';
		const shadow = 'dbsp_285_range_shadow';
		const reset = `DROP TABLE IF EXISTS public.${target}; DROP TYPE IF EXISTS public.dbsp_285_span; DROP SCHEMA IF EXISTS ${shadow} CASCADE;`;
		await pool.query(`${reset}
			CREATE SCHEMA ${shadow};
			CREATE TYPE ${shadow}.dbsp_285_span AS RANGE (subtype = integer);
			CREATE TYPE public.dbsp_285_span AS RANGE (subtype = integer);
			CREATE TABLE public.${target} (id integer PRIMARY KEY, span public.dbsp_285_span NOT NULL);
			INSERT INTO public.${target} VALUES (1, '[1,5)'), (2, '[7,9)')`);
		const client = await pool.connect();
		try {
			await client.query(`SET search_path = ${shadow}, public`);
			const orm = createOrm({
				schema: await getSchemaFromDb(
					await createPgsqlAdapterForSchema('public'),
					{ schema: 'public', tables: [target] },
				),
				adapter: createPgAdapter(client, {
					borrowedClient: true,
					dbCasing: 'snake_case',
				}),
			});
			const query = orm
				.select('dbsp_285Ranges')
				.columns(['id'])
				.where(rangeOverlaps('span', { lower: 4, upper: 6 }));
			expect(query.dump().sql).toBe(
				`SELECT ${target}.id FROM ${target} WHERE ${target}.span && public.dbsp_285_span($1, $2, '[)')`,
			);
			expect(await query.all()).toEqual([{ id: 1 }]);
		} finally {
			// Discarded, so its search_path cannot reach another test.
			client.release(true);
			await pool.query(reset);
		}
	});

	it('uses the bounded column’s comparison context without truncating the parameter', async () => {
		const adapter = await createPgsqlAdapterForSchema(SCHEMA);
		const schema = await getSchemaFromDb(adapter, { schema: SCHEMA });
		const orm = createOrm({ schema, adapter });
		const dump = orm.select('fidelity').where(eq('name', 'x')).dump();

		// varchar(120) must cast to the unbounded base, never the length-bounded type.
		expect(dump.sql).toBe(
			`SELECT fidelity.* FROM ${SCHEMA}.fidelity WHERE fidelity.name = $1`,
		);
		expect(dump.params).toEqual(['x']);
	});

	it('introspect -> compareSchemata is idempotent (no spurious drift)', async () => {
		const adapter = await createPgsqlAdapterForSchema(SCHEMA);
		const a = await adapter.introspect({ schema: SCHEMA });
		const b = await adapter.introspect({ schema: SCHEMA });
		const diff = compareSchemata(a, b);
		expect(
			diff.changes.filter((c) => c.kind === 'alter_column_type'),
		).toHaveLength(0);
	});

	it.each([
		'dbsp_type_home.shade',
		'"dbsp_type_home"."shade"',
		'public.dbsp_type_shade',
		'"public".dbsp_type_shade',
	])('creates and keeps a column declared %s', async (dbType) => {
		const target = 'dbsp_type_home';
		const pool = await getTestPool();
		const dropPublicType = () =>
			pool.query('DROP DOMAIN IF EXISTS public.dbsp_type_shade CASCADE');
		await dropSchema(target);
		await dropPublicType();
		await createSchema(target);
		try {
			await pool.query(`CREATE DOMAIN ${target}.shade AS text`);
			await pool.query('CREATE DOMAIN public.dbsp_type_shade AS text');
			const physical = createPgPhysicalModel({
				mode: 'logical',
				schema: target,
				model: schema({
					paint: {
						id: { type: 'integer', primaryKey: true },
						tint: { type: 'string', dbType },
					},
				}).model,
			});
			const migrate = async () =>
				(
					await migratePg(
						pool,
						{ physical },
						{ mode: 'apply', initialize: 'pristine' },
					)
				).kind;
			expect(await migrate()).toBe('applied');
			expect(await migrate()).toBe('no-drift');
			const adapter = await createPgsqlAdapterForSchema(target);
			const compare = async () =>
				generatePhysicalMigrationSQL(
					await comparePgDatabaseSchema(adapter, physical, {}),
				);
			expect(await compare()).toEqual([]);

			// A type of the same name in another schema is still a change.
			await pool.query(`DROP SCHEMA IF EXISTS ${TENANT_SCHEMA}_types CASCADE`);
			await pool.query(`CREATE SCHEMA ${TENANT_SCHEMA}_types`);
			const name = dbType.includes('public') ? 'dbsp_type_shade' : 'shade';
			await pool.query(`CREATE DOMAIN ${TENANT_SCHEMA}_types.${name} AS text`);
			await pool.query(
				`ALTER TABLE ${target}.paint ALTER COLUMN tint TYPE ${TENANT_SCHEMA}_types.${name}`,
			);
			expect(await compare()).toEqual([
				`ALTER TABLE "dbsp_type_home"."paint" ALTER COLUMN "tint" TYPE ${dbType};`,
			]);
		} finally {
			await dropSchema(`${TENANT_SCHEMA}_types`);
			await dropSchema(target);
			await dropPublicType();
		}
	});

	it('converges with or without a declaration of the implicit plpgsql extension', async () => {
		const target = 'dbsp_implicit_plpgsql';
		await createSchema(target);
		try {
			const pool = await getTestPool();
			const adapter = await createPgsqlAdapterForSchema(target);
			const catalogue = () =>
				pool.query(
					"SELECT oid, extname FROM pg_catalog.pg_extension WHERE extname = 'plpgsql'",
				);
			const before = (await catalogue()).rows;
			expect(before).toEqual([{ oid: expect.any(Number), extname: 'plpgsql' }]);
			const otherExtensions =
				(await adapter.introspect({ schema: target })).extensions ?? [];
			const desired = (extensions: readonly ExtensionIR[]) =>
				createPgPhysicalModel({
					mode: 'logical',
					schema: target,
					model: schema(
						{ widgets: { id: { type: 'integer', primaryKey: true } } },
						undefined,
						undefined,
						{ extensions },
					).model,
				});
			const compare = (extensions: readonly ExtensionIR[]) =>
				comparePgDatabaseSchema(adapter, desired(extensions));
			const declared = [
				...otherExtensions,
				{ name: 'plpgsql', schema: 'pg_catalog' },
			];
			const statements = generatePhysicalMigrationSQL(await compare(declared));
			expect(statements).toEqual([
				'CREATE TABLE "dbsp_implicit_plpgsql"."widgets" (\n  "id" INTEGER NOT NULL,\n  CONSTRAINT "pk_widgets" PRIMARY KEY ("id")\n);',
			]);
			for (const statement of statements) await pool.query(statement);
			for (const extensions of [declared, [...otherExtensions]]) {
				const diff = await compare(extensions);
				expect(diff.changes).toEqual([]);
				expect(generatePhysicalMigrationSQL(diff)).toEqual([]);
			}
			expect((await catalogue()).rows).toEqual(before);
		} finally {
			await dropSchema(target);
		}
	});
});
