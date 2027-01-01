/**
 * Issue #762 — declared names use the physical model; SQL-local names do not.
 *
 * This is deliberately a PostgreSQL round trip: compile-only assertions cannot
 * detect a FROM alias whose declaration and later reference differ by casing.
 */

import {
	batchValues,
	createOrm,
	eq,
	InvalidOperationError,
	isInsertIntent,
	plan,
	schema,
} from '@dbsp/core';
import { supportsExecution } from '@dbsp/core/internal';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
	createPgAdapter,
	createPgCompileOnlyAdapter,
	PgAdapter,
} from '../../packages/adapter-pgsql/src/pgsql-adapter.js';
import { InvalidIdentifierError } from '../../packages/adapter-pgsql/src/validate.js';
import { compile } from '../../packages/nql/src/index.js';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	getTestPool,
} from './testkit/index.js';
import { sql } from './testkit/sql.js';

const SCHEMA = 'issue_762_query_local_names';

const issue762Schema = schema(
	{
		camelWidgets: {
			id: { type: 'integer', primaryKey: true, autoIncrement: true },
			displayName: 'string',
			coverLabel: { type: 'string', nullable: true },
		},
	},
	{
		camelWidgets: {
			indexes: [
				{ name: 'camelWidgetsDisplayNameIdx', columns: ['displayName'] },
			],
		},
	},
);

function adapterForTest(pool: Awaited<ReturnType<typeof getTestPool>>) {
	return createPgAdapter(pool, {
		schemaName: SCHEMA,
		dbCasing: 'snake_case',
		model: issue762Schema.model,
	});
}

describe('Issue #762 — query-local names', () => {
	beforeAll(async () => {
		await dropSchema(SCHEMA);
		await createSchema(SCHEMA);
		const pool = await getTestPool();
		await sql`
			CREATE TABLE ${sql.ref(SCHEMA)}.camel_widgets (
				id SERIAL PRIMARY KEY,
				display_name TEXT NOT NULL,
				cover_label TEXT
			)
		`.execute(pool);
	});

	afterAll(async () => {
		await dropSchema(SCHEMA);
		await closeTestDb();
	});

	async function resetCamelWidgets(...displayNames: string[]) {
		const pool = await getTestPool();
		await sql`
			TRUNCATE ${sql.ref(SCHEMA)}.camel_widgets RESTART IDENTITY
		`.execute(pool);
		for (const displayName of displayNames) {
			await sql`
				INSERT INTO ${sql.ref(SCHEMA)}.camel_widgets (display_name)
				VALUES (${displayName})
			`.execute(pool);
		}
		return pool;
	}

	it('executes a CTE output alias with its exact camelCase spelling', async () => {
		const pool = await resetCamelWidgets('seed');
		const parsed = compile(
			'with t as (camelWidgets | select displayName as postTitle) t | select postTitle',
			issue762Schema.model,
		);
		if (!parsed.success || !parsed.ast?.cteQuery) {
			throw new Error(
				`NQL CTE compilation failed: ${parsed.errors.map((error) => error.message).join(', ')}`,
			);
		}

		const compiled = adapterForTest(pool).compileCteQuery(parsed.ast.cteQuery, {
			model: issue762Schema.model,
		});
		expect(compiled.sql).toContain('SELECT t."postTitle" FROM t');
		const result = await pool.query(
			compiled.sql,
			compiled.parameters as unknown[],
		);
		expect(result.rows).toEqual([{ postTitle: 'seed' }]);
	});

	it('reads a declared column through chained CTEs by its physical label (#1210)', async () => {
		const pool = await resetCamelWidgets('seed');
		const orm = createOrm({
			schema: issue762Schema,
			adapter: adapterForTest(pool),
		});
		const chained = orm.nql`with raw as (camelWidgets | select id, displayName), named as (raw | select displayName) named | select displayName`;
		expect(chained.dump().sql).toBe(
			`WITH raw AS (SELECT camel_widgets.id, camel_widgets.display_name FROM ${SCHEMA}.camel_widgets), named AS (SELECT raw.display_name FROM raw) SELECT named.display_name FROM named`,
		);
		expect(await chained.all()).toEqual([{ displayName: 'seed' }]);
		const single = orm.nql`with raw as (camelWidgets | select id, displayName) raw | select displayName`;
		expect(await single.all()).toEqual([{ displayName: 'seed' }]);
		// An explicit alias keeps the label it writes, at every hop.
		const aliased = orm.nql`with raw as (camelWidgets | select id, displayName), named as (raw | select displayName as displayName), last as (named | select displayName) last | select displayName`;
		expect(aliased.dump().sql).toBe(
			`WITH raw AS (SELECT camel_widgets.id, camel_widgets.display_name FROM ${SCHEMA}.camel_widgets), named AS (SELECT raw.display_name AS "displayName" FROM raw), last AS (SELECT named."displayName" FROM named) SELECT last."displayName" FROM last`,
		);
		expect(await aliased.all()).toEqual([{ displayName: 'seed' }]);
	});

	it('round-trips camelCase declared columns and a camelCase RETURNING label', async () => {
		const pool = await resetCamelWidgets();
		const adapter = adapterForTest(pool);
		const insertParsed = compile(
			"insert into camelWidgets set displayName = 'inserted' | select displayName as returnedName",
			issue762Schema.model,
		);
		if (!insertParsed.success || !insertParsed.ast?.mutation) {
			throw new Error(
				`NQL insert compilation failed: ${insertParsed.errors.map((error) => error.message).join(', ')}`,
			);
		}
		if (!isInsertIntent(insertParsed.ast.mutation)) {
			throw new Error(`Expected insert, got ${insertParsed.ast.mutation.type}`);
		}
		const inserted = adapter.compileInsert(insertParsed.ast.mutation, {
			model: issue762Schema.model,
		});
		expect(inserted.sql).toContain('camel_widgets');
		expect(inserted.sql).toContain('display_name');
		expect(inserted.sql).toContain('AS "returnedName"');
		expect(
			(await pool.query(inserted.sql, inserted.parameters as unknown[])).rows,
		).toEqual([{ returnedName: 'inserted' }]);

		const selectParsed = compile(
			"camelWidgets | where displayName = 'inserted' | select displayName",
			issue762Schema.model,
		);
		if (!selectParsed.success || !selectParsed.ast?.query) {
			throw new Error(
				`NQL select compilation failed: ${selectParsed.errors.map((error) => error.message).join(', ')}`,
			);
		}
		const selected = adapter.compile(
			plan(selectParsed.ast.query, issue762Schema.model),
			{ model: issue762Schema.model },
		);
		expect(
			(await pool.query(selected.sql, selected.parameters as unknown[])).rows,
		).toEqual([{ display_name: 'inserted' }]);
	});

	it('runs table helpers with declared logical names', async () => {
		const pool = await resetCamelWidgets('seed');
		const adapter = adapterForTest(pool);
		const orm = createOrm({
			schema: issue762Schema,
			adapter,
		});

		await orm.tables.camelWidgets!.indexes.create({
			name: 'camelWidgetsDisplayNameIdx',
			columns: ['displayName'],
		});
		expect(
			(await orm.tables.camelWidgets!.indexes.list()).map(
				(index) => index.name,
			),
		).toContain('camel_widgets_display_name_idx');
		expect(
			await orm.tables.camelWidgets!.indexes.exists(
				'camelWidgetsDisplayNameIdx',
			),
		).toBe(true);
		await orm.tables.camelWidgets!.indexes.drop('camelWidgetsDisplayNameIdx');
		await orm.tables.camelWidgets!.alterColumn('displayName', {
			setNotNull: true,
		});
		await pool.query(
			`CREATE INDEX idx_embeddings_vector_fixture ON "${SCHEMA}".camel_widgets (id)`,
		);
		await pool.query(
			`CREATE INDEX "native label" ON "${SCHEMA}".camel_widgets (display_name)`,
		);
		await orm.transaction(async (tx) => {
			const table = tx.tables.camelWidgets!;
			await table.truncate();
			const names = (await table.indexes.list()).map((index) => index.name);
			expect(names).toContain('idx_embeddings_vector_fixture');
			expect(names).toContain('native label');
			await table.indexes.drop('idx_embeddings_vector_fixture', {
				ifExists: true,
			});
			await table.indexes.drop('native label', { ifExists: true });
		});
		const remaining = (await orm.tables.camelWidgets!.indexes.list()).map(
			(index) => index.name,
		);
		expect(remaining).toEqual(['camel_widgets_pkey']);
		expect(await orm.select('camelWidgets').all()).toEqual([]);
	});

	describe('transfers a table with declared names', () => {
		/** An adapter that has its schema and its casing, and no model. */
		const adapterWithoutModel = (
			pool: Awaited<ReturnType<typeof getTestPool>>,
		) => createPgAdapter(pool, { schemaName: SCHEMA, dbCasing: 'snake_case' });

		async function fileOf(csv: AsyncIterable<Uint8Array>) {
			const chunks: Uint8Array[] = [];
			for await (const chunk of csv) chunks.push(Uint8Array.from(chunk));
			return Buffer.concat(chunks);
		}

		it('exports and imports the table of the adapter schema under its declared column names', async () => {
			const pool = await resetCamelWidgets('first', 'second');
			const { camelWidgets } = createOrm({
				schema: issue762Schema,
				adapter: adapterWithoutModel(pool),
			}).tables;
			const file = await fileOf(camelWidgets.exportCsv());
			// The contract lets an export put any cell between quotes.
			const [header, ...records] = file
				.toString('utf8')
				.replaceAll('"', '')
				.split('\n');
			expect(header).toBe('id,displayName,coverLabel');
			expect(records.sort()).toEqual(['', '1,first,', '2,second,']);

			await resetCamelWidgets();
			expect(await camelWidgets.importCsv([file])).toBe(2);
			expect(
				(
					await pool.query(
						`SELECT * FROM "${SCHEMA}".camel_widgets ORDER BY id`,
					)
				).rows,
			).toEqual([
				{ id: 1, display_name: 'first', cover_label: null },
				{ id: 2, display_name: 'second', cover_label: null },
			]);
		});

		it('writes a declared name of 70 characters whole in the header, and reads it back', async () => {
			const long =
				'measuredTemperatureOfTheOutsideAirAtTheNorthernWeatherStationInCelsius';
			expect(long).toHaveLength(70);
			const pool = await getTestPool();
			// PostgreSQL cuts this name to 63 characters.
			await pool.query(`
				CREATE TABLE "${SCHEMA}".weather_reports (
					id integer,
					measured_temperature_of_the_outside_air_at_the_northern_weather_station_in_celsius text
				);
				INSERT INTO "${SCHEMA}".weather_reports VALUES (1, 'cold')
			`);
			try {
				const { weatherReports } = createOrm({
					schema: schema({
						weatherReports: {
							id: 'integer',
							measuredTemperatureOfTheOutsideAirAtTheNorthernWeatherStationInCelsius:
								'text',
						},
					}),
					adapter: adapterWithoutModel(pool),
				}).tables;
				const file = await fileOf(weatherReports.exportCsv());
				expect(file.toString('utf8').replaceAll('"', '')).toBe(
					`id,${long}\n1,cold\n`,
				);

				await pool.query(`TRUNCATE "${SCHEMA}".weather_reports`);
				expect(await weatherReports.importCsv([file])).toBe(1);
				expect(
					(
						await pool.query(
							`SELECT t.*::text AS row FROM "${SCHEMA}".weather_reports t`,
						)
					).rows,
				).toEqual([{ row: '(1,cold)' }]);
			} finally {
				await pool.query(`DROP TABLE "${SCHEMA}".weather_reports`);
			}
		});
	});

	describe('table helpers of an adapter created without a model (#2347)', () => {
		const NOTES_SCHEMA = 'issue_2347_helper_names';
		const notesSchema = schema(
			{ userNotes: { id: 'integer', createdAt: 'date' } },
			{
				userNotes: {
					indexes: [{ name: 'userNotesCreatedAtIdx', columns: ['createdAt'] }],
				},
			},
		);

		/** `user_notes`, the table the ORM reads, beside one named as declared. */
		async function notesFixture() {
			await dropSchema(NOTES_SCHEMA);
			await createSchema(NOTES_SCHEMA);
			const pool = await getTestPool();
			for (const statement of [
				'CREATE TABLE s.user_notes (id integer NOT NULL, created_at date)',
				'CREATE TABLE s."userNotes" (id integer NOT NULL, "createdAt" date)',
				"INSERT INTO s.user_notes SELECT n, '2027-01-01' FROM generate_series(1, 1000) n",
				`INSERT INTO s."userNotes" VALUES (7, '2027-01-02')`,
			])
				await pool.query(statement.replaceAll('s.', `"${NOTES_SCHEMA}".`));
			const counts = async () =>
				(
					await pool.query(
						`SELECT (SELECT count(*)::int FROM "${NOTES_SCHEMA}".user_notes) AS read,
							(SELECT count(*)::int FROM "${NOTES_SCHEMA}"."userNotes") AS other`,
					)
				).rows[0];
			const indexes = async () =>
				(
					await pool.query<{ index: string }>(
						`SELECT tablename || '.' || indexname AS index FROM pg_indexes
						WHERE schemaname = $1 ORDER BY indexname COLLATE "C"`,
						[NOTES_SCHEMA],
					)
				).rows.map((row) => row.index);
			const orm = createOrm({
				schema: notesSchema,
				adapter: createPgAdapter(pool, {
					schemaName: NOTES_SCHEMA,
					dbCasing: 'snake_case',
				}),
			});
			return { pool, orm, counts, indexes };
		}

		afterAll(() => dropSchema(NOTES_SCHEMA));

		it('truncate() empties only the table that the ORM reads', async () => {
			const { orm, counts } = await notesFixture();
			expect(await counts()).toEqual({ read: 1000, other: 1 });
			await orm.tables.userNotes.truncate();
			expect(await orm.select('userNotes').all()).toEqual([]);
			expect(await counts()).toEqual({ read: 0, other: 1 });
		});

		it('truncate() keeps that table through withSchema()', async () => {
			const { pool, counts } = await notesFixture();
			const orm = createOrm({
				schema: notesSchema,
				adapter: createPgAdapter(pool, { dbCasing: 'snake_case' }),
			}).withSchema(NOTES_SCHEMA);
			await orm.tables.userNotes.truncate();
			expect(await counts()).toEqual({ read: 0, other: 1 });
		});

		it('truncate() keeps that table in a transaction', async () => {
			const { orm, counts } = await notesFixture();
			await orm.transaction((tx) => tx.tables.userNotes.truncate());
			expect(await counts()).toEqual({ read: 0, other: 1 });
		});

		it('storageSize(), vacuum() and alterColumn() reach that table', async () => {
			const { pool, orm } = await notesFixture();
			const notes = orm.tables.userNotes;
			const { rows } = await pool.query<{ size: number }>(
				`SELECT pg_total_relation_size('"${NOTES_SCHEMA}".user_notes')::int AS size`,
			);
			expect(rows[0]!.size).toBeGreaterThan(8192);
			expect(await notes.storageSize()).toBe(rows[0]!.size);

			await notes.alterColumn('createdAt', { setNotNull: true });
			const nullable = await pool.query(
				`SELECT column_name, is_nullable FROM information_schema.columns
				WHERE table_schema = $1 AND lower(replace(column_name, '_', '')) = 'createdat'
				ORDER BY column_name COLLATE "C"`,
				[NOTES_SCHEMA],
			);
			expect(nullable.rows).toEqual([
				{ column_name: 'createdAt', is_nullable: 'YES' },
				{ column_name: 'created_at', is_nullable: 'NO' },
			]);

			// VACUUM FULL gives the table it rewrites a new file.
			const files = async () =>
				(
					await pool.query(
						`SELECT pg_relation_filenode('"${NOTES_SCHEMA}".user_notes') AS read,
							pg_relation_filenode('"${NOTES_SCHEMA}"."userNotes"') AS other`,
					)
				).rows[0];
			const before = await files();
			await notes.vacuum({ full: true });
			const after = await files();
			expect(after.read).not.toBe(before.read);
			expect(after.other).toBe(before.other);
		});

		it('the index helpers reach that table and its declared index', async () => {
			const { pool, orm, indexes } = await notesFixture();
			const { indexes: helpers } = orm.tables.userNotes;
			await pool.query(
				`CREATE INDEX unrelated ON "${NOTES_SCHEMA}"."userNotes" (id)`,
			);
			const create = () =>
				helpers.create({
					name: 'userNotesCreatedAtIdx',
					columns: ['createdAt'],
				});

			await create();
			const created = [
				'userNotes.unrelated',
				'user_notes.user_notes_created_at_idx',
			];
			expect((await indexes()).sort()).toEqual(created);
			const listed = await helpers.list();
			expect(listed.map((index) => index.definition)).toEqual([
				`CREATE INDEX user_notes_created_at_idx ON ${NOTES_SCHEMA}.user_notes USING btree (created_at)`,
			]);
			expect(await helpers.exists('userNotesCreatedAtIdx')).toBe(true);
			expect(await helpers.exists('unrelated')).toBe(false);

			await helpers.drop('userNotesCreatedAtIdx');
			expect(await indexes()).toEqual(['userNotes.unrelated']);

			await create();
			const [entry] = await helpers.list();
			await helpers.drop(entry!);
			expect(await indexes()).toEqual(['userNotes.unrelated']);

			await create();
			await orm.ddl.dropIndex('userNotesCreatedAtIdx');
			expect(await indexes()).toEqual(['userNotes.unrelated']);
		});

		it('keeps taking the database name of a column that the schema does not declare', async () => {
			const { pool, orm } = await notesFixture();
			await pool.query(
				`ALTER TABLE "${NOTES_SCHEMA}".user_notes ADD COLUMN archived_at date, ADD COLUMN "archivedAt" date`,
			);
			const { indexes: helpers } = orm.tables.userNotes;
			await helpers.create({ name: 'ArchivedIdx', columns: ['archivedAt'] });
			expect(await helpers.exists('ArchivedIdx')).toBe(true);
			expect((await helpers.list()).map((index) => index.definition)).toEqual([
				`CREATE INDEX "ArchivedIdx" ON ${NOTES_SCHEMA}.user_notes USING btree ("archivedAt")`,
			]);
		});
	});

	describe('the index that a removal addresses (#1704)', () => {
		const INDEX_SCHEMA = 'issue_1704_index_removal';
		const indexSchema = schema(
			{
				widget: { id: 'integer', title: 'string' },
				neighbor: { id: 'integer', title: 'string' },
			},
			{
				widget: { indexes: [{ name: 'WidgetTitleIdx', columns: ['title'] }] },
				neighbor: {
					indexes: [{ name: 'NeighborTitleIdx', columns: ['title'] }],
				},
			},
		);

		async function indexFixture(
			dbCasing: 'snake_case' | undefined,
			...statements: string[]
		) {
			await dropSchema(INDEX_SCHEMA);
			await createSchema(INDEX_SCHEMA);
			const pool = await getTestPool();
			for (const statement of [
				'CREATE TABLE s.widget (id integer NOT NULL, title text NOT NULL)',
				'CREATE TABLE s.neighbor (id integer NOT NULL, title text NOT NULL)',
				...statements,
			]) {
				await pool.query(statement.replaceAll('s.', `"${INDEX_SCHEMA}".`));
			}
			const adapter = createPgAdapter(pool, {
				model: indexSchema.model,
				...(dbCasing && { dbCasing }),
			});
			const orm = createOrm({ schema: indexSchema, adapter }).withSchema(
				INDEX_SCHEMA,
			);
			const live = async () =>
				(
					await pool.query<{ index: string }>(
						`SELECT tablename || '.' || indexname AS index FROM pg_indexes
						WHERE schemaname = $1 ORDER BY indexname COLLATE "C"`,
						[INDEX_SCHEMA],
					)
				).rows.map((row) => row.index);
			return { pool, orm, live, widget: orm.tables.widget! };
		}

		afterAll(() => dropSchema(INDEX_SCHEMA));

		it.each(['snake_case', undefined] as const)(
			'removes the index that create() and list() name (dbCasing: %s)',
			async (dbCasing) => {
				const { widget, live } = await indexFixture(dbCasing);
				const physical = dbCasing ? 'widget_title_idx' : 'WidgetTitleIdx';
				const create = () =>
					widget.indexes.create({ name: 'WidgetTitleIdx', columns: ['title'] });

				await create();
				await widget.indexes.drop('WidgetTitleIdx');
				expect(await live()).toEqual([]);

				await create();
				await widget.indexes.drop(physical);
				expect(await live()).toEqual([]);

				await create();
				const [entry] = await widget.indexes.list();
				expect(entry!.name).toBe(physical);
				await widget.indexes.drop(entry!);
				expect(await live()).toEqual([]);
			},
		);

		it('refuses a name that designates two indexes, and removes the listed one', async () => {
			const { widget, orm, live } = await indexFixture(
				'snake_case',
				'CREATE INDEX "WidgetTitleIdx" ON s.widget (id)',
				'CREATE INDEX widget_title_idx ON s.widget (title)',
			);
			const both = ['widget.WidgetTitleIdx', 'widget.widget_title_idx'];

			for (const options of [undefined, { ifExists: true }]) {
				await expect(
					widget.indexes.drop('WidgetTitleIdx', options),
				).rejects.toThrow(
					`Invalid dropIndex: "WidgetTitleIdx" designates two indexes of schema "${INDEX_SCHEMA}": "WidgetTitleIdx" on table "widget", which has that exact name, and "widget_title_idx" on table "widget", which the schema declares under it. Nothing was removed. Pass the entry that indexes.list() returns to indexes.drop().`,
				);
				await expect(
					orm.ddl.dropIndex('WidgetTitleIdx', options),
				).rejects.toThrow(
					'"WidgetTitleIdx" on table "widget", which has that exact name, and "widget_title_idx" on table "widget", which the schema declares under it.',
				);
			}
			expect(await live()).toEqual(both);

			const listed = await widget.indexes.list();
			await widget.indexes.drop(
				listed.find((index) => index.name === 'WidgetTitleIdx')!,
			);
			expect(await live()).toEqual(['widget.widget_title_idx']);
			await widget.indexes.drop('WidgetTitleIdx');
			expect(await live()).toEqual([]);
		});

		it.each(['snake_case', undefined] as const)(
			'keeps the index of another table (dbCasing: %s)',
			async (dbCasing) => {
				const { widget, live } = await indexFixture(
					dbCasing,
					'CREATE INDEX extra ON s.neighbor (id)',
				);
				await expect(widget.indexes.drop('extra')).rejects.toThrow(
					`Invalid dropIndex: table "${INDEX_SCHEMA}"."widget" has no index "extra". Table "${INDEX_SCHEMA}"."neighbor" holds the index "extra". Nothing was removed.`,
				);
				await widget.indexes.drop('extra', { ifExists: true });
				expect(await widget.indexes.exists('extra')).toBe(false);
				expect(await live()).toEqual(['neighbor.extra']);
			},
		);

		it('removes the declared index when another table holds the exact name', async () => {
			const { widget, live } = await indexFixture(
				'snake_case',
				'CREATE INDEX widget_title_idx ON s.widget (title)',
				'CREATE INDEX "WidgetTitleIdx" ON s.neighbor (id)',
			);
			await widget.indexes.drop('WidgetTitleIdx');
			expect(await live()).toEqual(['neighbor.WidgetTitleIdx']);
		});

		it('finds an index by its exact name when its declared name has none', async () => {
			const { widget, orm, live } = await indexFixture(
				'snake_case',
				'CREATE INDEX "WidgetTitleIdx" ON s.widget (id)',
				'CREATE INDEX "NeighborTitleIdx" ON s.neighbor (id)',
			);
			expect(await widget.indexes.exists('WidgetTitleIdx')).toBe(true);
			await widget.indexes.drop('WidgetTitleIdx');
			await orm.ddl.dropIndex('NeighborTitleIdx');
			expect(await live()).toEqual([]);
		});

		it('refuses an index that does not exist unless ifExists is set', async () => {
			const { widget, orm, live } = await indexFixture(
				undefined,
				'CREATE INDEX kept ON s.widget (id)',
			);
			await expect(widget.indexes.drop('missing')).rejects.toThrow(
				`Invalid dropIndex: table "${INDEX_SCHEMA}"."widget" has no index "missing".`,
			);
			await expect(orm.ddl.dropIndex('missing')).rejects.toThrow(
				`Invalid dropIndex: schema "${INDEX_SCHEMA}" has no index "missing".`,
			);
			for (const refused of [
				() => widget.indexes.drop('missing'),
				() => orm.ddl.dropIndex('missing'),
			])
				await expect(refused()).rejects.toBeInstanceOf(InvalidOperationError);
			await widget.indexes.drop('missing', { ifExists: true });
			await orm.ddl.dropIndex('missing', { ifExists: true });
			expect(await live()).toEqual(['widget.kept']);
		});

		it('looks in the scoped schema and never in search_path', async () => {
			const { pool, live } = await indexFixture(undefined);
			const elsewhere = `${INDEX_SCHEMA}_elsewhere`;
			await dropSchema(elsewhere);
			await createSchema(elsewhere);
			const client = await pool.connect();
			try {
				await client.query(
					`CREATE TABLE "${elsewhere}".widget (id integer, title text)`,
				);
				await client.query(
					`CREATE INDEX kept ON "${elsewhere}".widget (title)`,
				);
				await client.query(`SET search_path TO "${elsewhere}"`);
				const scoped = createOrm({
					schema: indexSchema,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						model: indexSchema.model,
					}),
				}).withSchema(INDEX_SCHEMA);
				await expect(scoped.ddl.dropIndex('kept')).rejects.toThrow(
					'has no index "kept"',
				);
				await expect(
					scoped.tables.widget!.indexes.drop('kept'),
				).rejects.toThrow('has no index "kept"');
				expect(await scoped.tables.widget!.indexes.exists('kept')).toBe(false);
				expect(
					(await client.query(`SELECT to_regclass('kept') IS NOT NULL AS kept`))
						.rows,
				).toEqual([{ kept: true }]);
				expect(await live()).toEqual([]);

				// The same name in both schemas: only the one of the scope goes.
				for (const drop of [
					() => scoped.ddl.dropIndex('kept'),
					() => scoped.tables.widget!.indexes.drop('kept'),
				]) {
					await client.query(
						`CREATE INDEX kept ON "${INDEX_SCHEMA}".widget (title)`,
					);
					await drop();
					expect(await live()).toEqual([]);
				}
				expect(
					(await client.query(`SELECT to_regclass('kept') IS NOT NULL AS kept`))
						.rows,
				).toEqual([{ kept: true }]);
			} finally {
				await client.query('RESET search_path');
				client.release();
				await dropSchema(elsewhere);
			}
		});

		it('designates one index by the entry that lists it', async () => {
			const { pool, orm, live, widget } = await indexFixture(
				undefined,
				'CREATE INDEX extra ON s.neighbor (id)',
			);
			const elsewhere = `${INDEX_SCHEMA}_elsewhere`;
			await dropSchema(elsewhere);
			await createSchema(elsewhere);
			try {
				await pool.query(
					`CREATE TABLE "${elsewhere}".widget (id integer, title text)`,
				);
				await pool.query(`CREATE INDEX same ON "${elsewhere}".widget (id)`);
				const [ofNeighbor] = await orm.tables.neighbor!.indexes.list();
				const [ofElsewhere] = await orm
					.withSchema(elsewhere)
					.tables.widget!.indexes.list();
				const refuse = async () => {
					for (const options of [undefined, { ifExists: true }]) {
						await expect(
							widget.indexes.drop(ofNeighbor!, options),
						).rejects.toThrow(
							`Invalid dropIndex: the listed index "extra" belongs to table "${INDEX_SCHEMA}"."neighbor", not to table "${INDEX_SCHEMA}"."widget". Nothing was removed.`,
						);
						await expect(
							widget.indexes.drop(ofElsewhere!, options),
						).rejects.toThrow(
							`Invalid dropIndex: the listed index "same" belongs to table "${elsewhere}"."widget", not to table "${INDEX_SCHEMA}"."widget". Nothing was removed.`,
						);
					}
				};
				await refuse();
				await pool.query(`CREATE INDEX same ON "${INDEX_SCHEMA}".widget (id)`);
				await refuse();
			} finally {
				await dropSchema(elsewhere);
			}
			const [listed] = await widget.indexes.list();
			await pool.query(`DROP INDEX "${INDEX_SCHEMA}".same`);
			await pool.query(`CREATE INDEX same ON "${INDEX_SCHEMA}".widget (id)`);
			await expect(widget.indexes.drop(listed!)).rejects.toThrow(
				'Invalid dropIndex: the listed index "same" no longer exists. Nothing was removed.',
			);
			await widget.indexes.drop(listed!, { ifExists: true });
			expect(await live()).toEqual(['neighbor.extra', 'widget.same']);
		});

		it('keeps an entry valid when PostgreSQL prints its index differently', async () => {
			const { pool, live } = await indexFixture(
				undefined,
				'CREATE FUNCTION s.normalized(text) RETURNS text IMMUTABLE LANGUAGE sql AS $$ SELECT lower($1) $$',
				'CREATE INDEX by_function ON s.widget (s.normalized(title))',
			);
			const client = await pool.connect();
			try {
				const { indexes } = createOrm({
					schema: indexSchema,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						model: indexSchema.model,
					}),
				}).withSchema(INDEX_SCHEMA).tables.widget!;
				await client.query(`SET search_path TO "${INDEX_SCHEMA}"`);
				const [entry] = await indexes.list();
				await client.query('RESET search_path');
				await client.query('SET quote_all_identifiers = on');
				const [printed] = await indexes.list();
				expect(printed!.definition).not.toBe(entry!.definition);
				await indexes.drop(entry!);
			} finally {
				await client.query('RESET ALL');
				client.release();
			}
			expect(await live()).toEqual([]);
		});

		it('removes the attached indexes of a partitioned index only', async () => {
			const { orm, live } = await indexFixture(
				undefined,
				'CREATE TABLE s.parted (id integer) PARTITION BY RANGE (id)',
				'CREATE TABLE s.part PARTITION OF s.parted FOR VALUES FROM (0) TO (9)',
				'CREATE INDEX part_own ON s.part (id)',
				'CREATE INDEX part_other ON s.part ((id + 1))',
				'CREATE INDEX parted_idx ON s.parted (id)',
			);
			await orm.ddl.dropIndex('parted_idx');
			expect(await live()).toEqual(['part.part_other']);
		});

		it('keeps the declared table of an index in ddl.dropIndex()', async () => {
			const { orm, live, pool } = await indexFixture(
				'snake_case',
				'CREATE INDEX widget_title_idx ON s.neighbor (id)',
			);
			const refused = orm.ddl.dropIndex('WidgetTitleIdx');
			await expect(refused).rejects.toBeInstanceOf(InvalidOperationError);
			await expect(refused).rejects.toThrow(
				`Invalid dropIndex: schema "${INDEX_SCHEMA}" has no index "WidgetTitleIdx", nor "widget_title_idx" on table "widget". Table "${INDEX_SCHEMA}"."neighbor" holds the index "widget_title_idx". Nothing was removed.`,
			);
			// The declaration of another table is not a name of this table's index.
			await expect(
				orm.tables.neighbor!.indexes.drop('WidgetTitleIdx'),
			).rejects.toThrow('has no index "WidgetTitleIdx"');
			expect(await orm.tables.neighbor!.indexes.exists('WidgetTitleIdx')).toBe(
				false,
			);
			expect(await live()).toEqual(['neighbor.widget_title_idx']);
			await pool.query(
				`CREATE INDEX "WidgetTitleIdx" ON "${INDEX_SCHEMA}".neighbor (id)`,
			);
			await orm.ddl.dropIndex('WidgetTitleIdx');
			expect(await live()).toEqual(['neighbor.widget_title_idx']);

			await pool.query(`DROP INDEX "${INDEX_SCHEMA}".widget_title_idx`);
			await pool.query(
				`CREATE INDEX widget_title_idx ON "${INDEX_SCHEMA}".widget (title)`,
			);
			await pool.query(
				`CREATE INDEX "WidgetTitleIdx" ON "${INDEX_SCHEMA}".neighbor (id)`,
			);
			for (const options of [undefined, { ifExists: true }])
				await expect(
					orm.ddl.dropIndex('WidgetTitleIdx', options),
				).rejects.toThrow(
					`"WidgetTitleIdx" designates two indexes of schema "${INDEX_SCHEMA}": "WidgetTitleIdx" on table "neighbor", which has that exact name, and "widget_title_idx" on table "widget", which the schema declares under it.`,
				);
			expect(await live()).toEqual([
				'neighbor.WidgetTitleIdx',
				'widget.widget_title_idx',
			]);
		});

		it('answers exists() with the same matching', async () => {
			const { pool, widget } = await indexFixture('snake_case');
			const exists = () => widget.indexes.exists('WidgetTitleIdx');
			const on = (statement: string) =>
				pool.query(statement.replace('s.', `"${INDEX_SCHEMA}".`));
			expect(await exists()).toBe(false);
			await on('CREATE INDEX widget_title_idx ON s.widget (title)');
			expect(await exists()).toBe(true);
			await on('CREATE INDEX "WidgetTitleIdx" ON s.widget (id)');
			expect(await exists()).toBe(true);
			await on('CREATE INDEX extra ON s.widget (id)');
			expect(await widget.indexes.exists('extra')).toBe(true);
		});

		it('reads and removes on the borrowed client, inside its transaction', async () => {
			const { pool, live } = await indexFixture('snake_case');
			const client = await pool.connect();
			try {
				// A relation of the session cannot stand in for the catalogue.
				await client.query(
					'CREATE TEMP TABLE pg_indexes (schemaname text, tablename text, indexname text, indexdef text)',
				);
				await client.query('CREATE TEMP TABLE text (id integer)');
				await client.query('CREATE TEMP TABLE widget (id integer)');
				await client.query('CREATE INDEX scratch_idx ON pg_temp.widget (id)');
				await client.query('CREATE INDEX temp_idx ON pg_temp.widget (id)');
				await client.query('BEGIN');
				await client.query(
					`CREATE INDEX "with ""quote" ON "${INDEX_SCHEMA}".widget (id)`,
				);
				const orm = createOrm({
					schema: indexSchema,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						dbCasing: 'snake_case',
						model: indexSchema.model,
					}),
				});
				const { indexes } = orm.withSchema(INDEX_SCHEMA).tables.widget!;
				const [entry] = await indexes.list();
				expect(entry!.name).toBe('with "quote');
				expect(await indexes.exists('with "quote')).toBe(true);
				await client.query('SAVEPOINT before');
				await indexes.drop(entry!);
				expect(await indexes.list()).toEqual([]);
				await client.query('ROLLBACK TO before');
				expect(await indexes.list()).toEqual([entry]);
				await indexes.drop('with "quote');
				const temporary = orm.withSchema('pg_temp');
				await temporary.ddl.dropIndex('scratch_idx');
				await temporary.tables.widget!.indexes.drop('temp_idx');
				expect(
					(
						await client.query(
							`SELECT to_regclass('pg_temp.scratch_idx') IS NULL AND to_regclass('pg_temp.temp_idx') IS NULL AS gone`,
						)
					).rows,
				).toEqual([{ gone: true }]);
				await client.query('COMMIT');
			} finally {
				await client.query('ROLLBACK');
				await client.query('DISCARD TEMP');
				client.release();
			}
			expect(await live()).toEqual([]);
		});

		it('reads and removes inside a managed transaction', async () => {
			const { orm, live } = await indexFixture(undefined);
			const undo = new Error('undo');
			await orm.tables.neighbor!.indexes.create({
				name: 'stays',
				columns: ['id'],
			});
			await expect(
				orm.transaction(async (tx) => {
					const { indexes } = tx.withSchema(INDEX_SCHEMA).tables.widget!;
					await indexes.create({ name: 'uncommitted', columns: ['id'] });
					await indexes.drop('uncommitted');
					expect(await indexes.list()).toEqual([]);
					await tx.ddl.dropIndex('stays');
					throw undo;
				}),
			).rejects.toBe(undo);
			expect(await live()).toEqual(['neighbor.stays']);
		});

		it('keeps the meaning of cascade and concurrently', async () => {
			const { pool, orm, widget, live } = await indexFixture(
				'snake_case',
				'CREATE UNIQUE INDEX widget_title_idx ON s.widget (title)',
				'CREATE TABLE s.child (title text REFERENCES s.widget (title))',
				'CREATE INDEX neighbor_title_idx ON s.neighbor (title)',
			);
			await expect(widget.indexes.drop('WidgetTitleIdx')).rejects.toMatchObject(
				{ code: '2BP01' },
			);
			expect(await live()).toEqual([
				'neighbor.neighbor_title_idx',
				'widget.widget_title_idx',
			]);
			await widget.indexes.drop('WidgetTitleIdx', { cascade: true });
			expect(
				(
					await pool.query(
						`SELECT count(*)::integer AS foreign_keys FROM pg_constraint
						WHERE contype = 'f' AND connamespace = $1::regnamespace`,
						[INDEX_SCHEMA],
					)
				).rows,
			).toEqual([{ foreign_keys: 0 }]);

			await orm.ddl.dropIndex('NeighborTitleIdx', {
				concurrently: true,
				ifExists: true,
			});
			expect(await live()).toEqual([]);
			// PostgreSQL has no concurrent removal for the index of a partitioned table.
			for (const statement of [
				'CREATE TABLE s.parted (id integer) PARTITION BY RANGE (id)',
				'CREATE INDEX parted_idx ON s.parted (id)',
				'CREATE UNIQUE INDEX referenced_idx ON s.neighbor (id)',
				'CREATE TABLE s.grandchild (id integer REFERENCES s.neighbor (id))',
			])
				await pool.query(statement.replaceAll('s.', `"${INDEX_SCHEMA}".`));
			await expect(
				orm.ddl.dropIndex('parted_idx', { concurrently: true }),
			).rejects.toMatchObject({ code: '0A000' });
			await orm.ddl.dropIndex('parted_idx');
			await orm.ddl.dropIndex('referenced_idx', { cascade: true });
			expect(await live()).toEqual([]);
			await expect(
				orm.transaction((tx) =>
					tx.ddl.dropIndex('NeighborTitleIdx', { concurrently: true }),
				),
			).rejects.toThrow('cannot run inside a transaction block');
		});
	});

	it.each([
		['truncate', 'generateTruncate'],
		['vacuum', 'generateVacuum'],
		['alterColumn', 'generateAlterColumn'],
		['table drop', 'dropIndex'],
		['global drop', 'dropIndex'],
	] as const)(
		'refuses %s without %s before PostgreSQL sees DDL',
		async (operation, member) => {
			const pool = await resetCamelWidgets('seed');
			const physicalSchema = schema({
				camel_widgets: {
					id: { type: 'integer', primaryKey: true },
					display_name: 'string',
				},
			});
			const adapter = createPgAdapter(pool, {
				schemaName: SCHEMA,
				model: physicalSchema.model,
			});
			Reflect.set(adapter, member, undefined);
			const executeDDL = vi.spyOn(adapter, 'executeDDL');
			const orm = createOrm({ schema: physicalSchema, adapter });
			const table = orm.tables.camel_widgets!;
			const commands = {
				truncate: () => table.truncate(),
				vacuum: () => table.vacuum(),
				alterColumn: () =>
					table.alterColumn('display_name', { setNotNull: true }),
				'table drop': () => table.indexes.drop('missing_generator_test_idx'),
				'global drop': () => orm.ddl.dropIndex('missing_generator_test_idx'),
			};
			await pool.query(
				`CREATE INDEX missing_generator_test_idx ON "${SCHEMA}".camel_widgets (id)`,
			);
			try {
				if (operation === 'alterColumn') {
					await pool.query(
						`ALTER TABLE "${SCHEMA}".camel_widgets ALTER COLUMN display_name DROP NOT NULL`,
					);
				}
				await expect(commands[operation]()).rejects.toThrow(member);
				expect(executeDDL).not.toHaveBeenCalled();
				const receipt = await pool.query(
					`SELECT to_regclass($1) IS NOT NULL AS "indexPresent",
					(SELECT attnotnull FROM pg_attribute
					WHERE attrelid = $2::regclass AND attname = 'display_name') AS required,
					(SELECT count(*)::integer FROM "${SCHEMA}".camel_widgets) AS rows`,
					[`${SCHEMA}.missing_generator_test_idx`, `${SCHEMA}.camel_widgets`],
				);
				expect(receipt.rows).toEqual([
					{
						indexPresent: true,
						required: operation !== 'alterColumn',
						rows: 1,
					},
				]);
			} finally {
				await pool.query(
					`DROP INDEX IF EXISTS "${SCHEMA}".missing_generator_test_idx`,
				);
				await pool.query(
					`ALTER TABLE "${SCHEMA}".camel_widgets ALTER COLUMN display_name SET NOT NULL`,
				);
			}
		},
	);

	it('carries nested PostgreSQL index options into the native catalog', async () => {
		const pool = await resetCamelWidgets();
		const orm = createOrm({
			schema: issue762Schema,
			adapter: adapterForTest(pool),
		});
		const table = orm.tables.camelWidgets!;
		try {
			const options = {
				name: 'opaque_index_test_idx',
				columns: ['displayName'],
				unique: true,
				ifNotExists: true,
				dialectOptions: {
					method: 'btree',
					include: ['coverLabel'],
					opclass: { displayName: 'text_pattern_ops' },
					with: { fillfactor: 70 },
					where: 'id > 0',
					nullsNotDistinct: true,
				},
			};
			await table.indexes.create(options);
			await table.indexes.create(options);
			await table.indexes.create({
				name: 'expression_index_test_idx',
				columns: [
					{
						expression: 'lower(display_name)',
						dialectOptions: { opclass: 'text_pattern_ops' },
					},
				],
			});
			await table.indexes.create({
				name: 'hash_index_test_idx',
				columns: ['displayName'],
				dialectOptions: {
					method: 'hash',
					concurrently: undefined,
					where: undefined,
				},
			});
			const extended = await pool.query(
				`SELECT c.relname AS name, am.amname AS method,
					pg_get_expr(i.indexprs, i.indrelid) AS expression, opc.opcname AS opclass,
					i.indnatts AS attributes
				FROM pg_index i
				JOIN pg_class c ON c.oid = i.indexrelid
				JOIN pg_am am ON am.oid = c.relam
				JOIN pg_opclass opc ON opc.oid = i.indclass[0]
				WHERE i.indexrelid IN ($1::regclass, $2::regclass)
				ORDER BY c.relname`,
				[
					`${SCHEMA}.expression_index_test_idx`,
					`${SCHEMA}.hash_index_test_idx`,
				],
			);
			expect(extended.rows).toEqual([
				{
					name: 'expression_index_test_idx',
					method: 'btree',
					expression: 'lower(display_name)',
					opclass: 'text_pattern_ops',
					attributes: 1,
				},
				{
					name: 'hash_index_test_idx',
					method: 'hash',
					expression: null,
					opclass: 'text_ops',
					attributes: 1,
				},
			]);
			const index = await pool.query(
				`SELECT i.indnkeyatts AS keys, i.indnatts AS attributes,
					c.reloptions AS storage, pg_get_expr(i.indpred, i.indrelid) AS predicate,
					i.indnullsnotdistinct AS "unifiedNulls", opc.opcname AS opclass,
					pg_get_indexdef(i.indexrelid, 2, true) AS "includedColumn"
				FROM pg_index i
				JOIN pg_class c ON c.oid = i.indexrelid
				JOIN pg_opclass opc ON opc.oid = i.indclass[0]
				WHERE i.indexrelid = $1::regclass`,
				[`${SCHEMA}.opaque_index_test_idx`],
			);
			expect(index.rows).toEqual([
				{
					keys: 1,
					attributes: 2,
					storage: ['fillfactor=70'],
					predicate: '(id > 0)',
					unifiedNulls: true,
					opclass: 'text_pattern_ops',
					includedColumn: 'cover_label',
				},
			]);
		} finally {
			await pool.query(
				`DROP INDEX IF EXISTS "${SCHEMA}".opaque_index_test_idx,
				"${SCHEMA}".expression_index_test_idx,
				"${SCHEMA}".hash_index_test_idx`,
			);
		}
	});

	it('preserves flat JavaScript expression options and ignores an inherited method', async () => {
		const pool = await resetCamelWidgets();
		const orm = createOrm({
			schema: issue762Schema,
			adapter: adapterForTest(pool),
		});
		const legacy = {
			name: 'legacy_index_test_idx',
			columns: [
				{ expression: 'lower(display_name)', opclass: 'text_pattern_ops' },
			],
			include: ['coverLabel'],
		};
		Object.setPrototypeOf(legacy, { method: 'hash' });
		try {
			await orm.tables.camelWidgets!.indexes.create(legacy);
			const observed = await pool.query(
				`SELECT am.amname AS method, pg_get_expr(i.indexprs, i.indrelid) AS expression,
					opc.opcname AS opclass, pg_get_indexdef(i.indexrelid, 2, true) AS included
				FROM pg_index i
				JOIN pg_class c ON c.oid = i.indexrelid
				JOIN pg_am am ON am.oid = c.relam
				JOIN pg_opclass opc ON opc.oid = i.indclass[0]
				WHERE i.indexrelid = $1::regclass`,
				[`${SCHEMA}.legacy_index_test_idx`],
			);
			expect(observed.rows).toEqual([
				{
					method: 'btree',
					expression: 'lower(display_name)',
					opclass: 'text_pattern_ops',
					included: 'cover_label',
				},
			]);
		} finally {
			await pool.query(
				`DROP INDEX IF EXISTS "${SCHEMA}".legacy_index_test_idx`,
			);
		}
	});

	it('preserves flat JavaScript index options in the native catalog', async () => {
		const pool = await resetCamelWidgets();
		const orm = createOrm({
			schema: issue762Schema,
			adapter: adapterForTest(pool),
		});
		const indexes = orm.tables.camelWidgets!.indexes;
		const unique = {
			name: 'legacy_unique_idx',
			columns: ['displayName'],
			unique: true,
			nullsNotDistinct: true,
			opclass: { displayName: 'text_pattern_ops' },
			with: { fillfactor: 70 },
			where: 'id > 0',
		};
		const hash = {
			name: 'legacy_hash_idx',
			columns: ['displayName'],
			method: 'hash',
			where: 'id > 0',
		};
		try {
			await indexes.create(unique);
			await indexes.create(hash);
			const catalog = await pool.query(
				`SELECT c.relname AS name, am.amname AS method, c.reloptions AS storage,
					pg_get_expr(i.indpred, i.indrelid) AS predicate, i.indnullsnotdistinct AS "unifiedNulls",
					opc.opcname AS opclass
				FROM pg_index i
				JOIN pg_class c ON c.oid = i.indexrelid
				JOIN pg_am am ON am.oid = c.relam
				JOIN pg_opclass opc ON opc.oid = i.indclass[0]
				WHERE i.indexrelid IN ($1::regclass, $2::regclass)
				ORDER BY c.relname`,
				[`${SCHEMA}.legacy_unique_idx`, `${SCHEMA}.legacy_hash_idx`],
			);
			expect(catalog.rows).toEqual([
				{
					name: 'legacy_hash_idx',
					method: 'hash',
					storage: null,
					predicate: '(id > 0)',
					unifiedNulls: false,
					opclass: 'text_ops',
				},
				{
					name: 'legacy_unique_idx',
					method: 'btree',
					storage: ['fillfactor=70'],
					predicate: '(id > 0)',
					unifiedNulls: true,
					opclass: 'text_pattern_ops',
				},
			]);
		} finally {
			await pool.query(
				`DROP INDEX IF EXISTS "${SCHEMA}".legacy_unique_idx, "${SCHEMA}".legacy_hash_idx`,
			);
		}
	});

	it.each([
		[{ nullsNotDistinct: 'true' }, /nullsNotDistinct.*boolean/],
		[{ concurrently: 'false' }, /concurrently.*boolean/],
		[{ method: 1 }, /method.*string/],
		[{ include: 'id' }, /include.*array of strings/],
		[{ include: ['id', 1] }, /include.*array of strings/],
		[{ with: [] }, /with.*object/],
		[{ where: 3 }, /where.*string/],
		[{ wher: 'id > 0' }, /unknown.*wher/i],
		[null, /dialectOptions.*object/],
		[[], /dialectOptions.*object/],
	] as const)(
		'refuses invalid PostgreSQL index options before DDL',
		async (dialectOptions, diagnostic) => {
			const pool = await resetCamelWidgets();
			const adapter = adapterForTest(pool);
			const executeDDL = vi.spyOn(adapter, 'executeDDL');
			const orm = createOrm({ schema: issue762Schema, adapter });
			try {
				await expect(
					orm.tables.camelWidgets!.indexes.create({
						name: 'invalid_opaque_test_idx',
						columns: ['id'],
						unique: true,
						dialectOptions,
					}),
				).rejects.toThrow(diagnostic);
				expect(executeDDL).not.toHaveBeenCalled();
				const observed = await pool.query('SELECT to_regclass($1) AS name', [
					`${SCHEMA}.invalid_opaque_test_idx`,
				]);
				expect(observed.rows).toEqual([{ name: null }]);
			} finally {
				await pool.query(
					`DROP INDEX IF EXISTS "${SCHEMA}".invalid_opaque_test_idx`,
				);
			}
		},
	);

	it('detects an executing port without accessing its raw connection handle', async () => {
		const pool = await resetCamelWidgets('seed');
		const adapter = adapterForTest(pool);
		Reflect.set(adapter, 'executionAvailable', undefined);
		const readPool = vi.fn(() => () => {
			throw new Error('The adapter does not expose a raw pool');
		});
		Object.defineProperty(adapter, 'getPoolInstance', { get: readPool });
		const orm = createOrm({ schema: issue762Schema, adapter });
		expect(
			await orm.select('camelWidgets').columns(['displayName']).all(),
		).toEqual([{ displayName: 'seed' }]);
		expect(supportsExecution(adapter)).toBe(true);
		expect(readPool).not.toHaveBeenCalled();
	});

	it('uses PostgreSQL identifier diagnostics for scoped reads and named mutations', async () => {
		const pool = await resetCamelWidgets('seed');
		const adapter = adapterForTest(pool);
		const validator = adapter.validateIdentifier.bind(adapter);
		const validate = vi.spyOn(adapter, 'validateIdentifier');
		const withSchema = vi.spyOn(adapter, 'withSchema');
		const execute = vi.spyOn(adapter, 'execute');
		const orm = createOrm({ schema: issue762Schema, adapter });
		const refusal = new Error('Rejected by this adapter');
		validate.mockImplementation((name, role) => {
			if (name === SCHEMA && role === 'schema') throw refusal;
			validator(name, role);
		});
		const select = () =>
			orm.withSchema(SCHEMA).select('camelWidgets').columns(['displayName']);
		expect(() => select().dump()).toThrow(refusal);
		await expect(async () => select().all()).rejects.toBe(refusal);
		expect(validate.mock.calls).toContainEqual([SCHEMA, 'schema']);
		expect(withSchema).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();
		validate.mockImplementation(validator);
		expect(await select().all()).toEqual([{ displayName: 'seed' }]);

		const invalidTable = 'bad name' as 'camelWidgets'; // JavaScript can supply an undeclared name.
		for (const method of [
			'insert',
			'upsert',
			'update',
			'updateAll',
			'delete',
			'deleteAll',
		] as const) {
			expect(() => orm[method](invalidTable)).toThrow(InvalidIdentifierError);
		}
		expect(
			validate.mock.calls.filter(([name]) => name === invalidTable),
		).toEqual([
			['bad name', 'table'],
			['bad name', 'table'],
			['bad name', 'table'],
			['bad name', 'table'],
			['bad name', 'table'],
			['bad name', 'table'],
		]);
		await orm
			.insert('camelWidgets')
			.values({ displayName: 'inserted' })
			.execute();
		expect(
			await orm
				.select('camelWidgets')
				.columns(['displayName'])
				.orderBy('id')
				.all(),
		).toEqual([{ displayName: 'seed' }, { displayName: 'inserted' }]);
	});

	it('refuses mixed, malformed expression, and non-unique NULL options before DDL', async () => {
		const pool = await resetCamelWidgets();
		const adapter = adapterForTest(pool);
		const executeDDL = vi.spyOn(adapter, 'executeDDL');
		const orm = createOrm({ schema: issue762Schema, adapter });
		const indexes = orm.tables.camelWidgets!.indexes;
		const base = { name: 'invalid_opaque_test_idx', columns: ['id'] };
		const mixed = {
			...base,
			method: 'btree',
			dialectOptions: { where: 'id > 0' },
		};
		const mixedInherited = { ...base, dialectOptions: { where: 'id > 0' } };
		Object.setPrototypeOf(mixedInherited, { include: ['id'] });
		const cases = [
			[mixed, /legacy|flat/i],
			[mixedInherited, /include.*legacy|legacy.*include/i],
			[
				{
					...base,
					name: 'invalid_opclass_test_idx',
					dialectOptions: {
						opclass: Object.defineProperty({}, 'id', { value: 42 }),
					},
				},
				/opclass.*string values/,
			],
			[
				{
					...base,
					columns: [{ expression: 'lower(display_name)', dialectOptions: [] }],
				},
				/columns\[0\]\.dialectOptions.*object/,
			],
			[
				{
					...base,
					columns: [
						{
							expression: 'lower(display_name)',
							dialectOptions: { extra: 'text_ops' },
						},
					],
				},
				/columns\[0\]\.dialectOptions.*unknown.*extra/,
			],
			[
				{
					...base,
					columns: [
						{
							expression: 'lower(display_name)',
							dialectOptions: { opclass: 5 },
						},
					],
				},
				/columns\[0\]\.dialectOptions\.opclass.*string/,
			],
			[
				{
					...base,
					columns: [
						{
							expression: 'lower(display_name)',
							opclass: 'text_pattern_ops',
							dialectOptions: { opclass: 'text_ops' },
						},
					],
				},
				/columns\[0\]\.dialectOptions\.opclass.*legacy/,
			],
			[
				{ ...base, dialectOptions: { nullsNotDistinct: true } },
				/NULLS NOT DISTINCT is only valid for UNIQUE/,
			],
		] as const;
		try {
			for (const [options, diagnostic] of cases) {
				await expect.soft(indexes.create(options)).rejects.toThrow(diagnostic);
			}
			expect(executeDDL).not.toHaveBeenCalled();
		} finally {
			await pool.query(
				`DROP INDEX IF EXISTS "${SCHEMA}".invalid_opaque_test_idx, "${SCHEMA}".invalid_opclass_test_idx`,
			);
		}
	});

	it('uses the same covering column for validation and SQL generation', async () => {
		const pool = await resetCamelWidgets();
		const orm = createOrm({
			schema: issue762Schema,
			adapter: adapterForTest(pool),
		});
		const readColumn = vi
			.fn()
			.mockReturnValueOnce('coverLabel')
			.mockReturnValue('displayName');
		const include = Object.defineProperty(['coverLabel'], '0', {
			get: readColumn,
		});
		try {
			await orm.tables.camelWidgets!.indexes.create({
				name: 'cover_snapshot_idx',
				columns: ['id'],
				dialectOptions: { include },
			});
			const observed = await pool.query(
				'SELECT pg_get_indexdef($1::regclass, 2, true) AS included',
				[`${SCHEMA}.cover_snapshot_idx`],
			);
			expect.soft(observed.rows).toEqual([{ included: 'cover_label' }]);
			expect(readColumn).toHaveBeenCalledOnce();
		} finally {
			await pool.query(`DROP INDEX IF EXISTS "${SCHEMA}".cover_snapshot_idx`);
		}
	});

	it('checks concurrent creation at execution in managed and caller-owned transactions', async () => {
		const pool = await resetCamelWidgets('seed');
		const orm = createOrm({
			schema: issue762Schema,
			adapter: adapterForTest(pool),
		});
		const ddl = vi.spyOn(PgAdapter.prototype, 'executeDDL');
		const concurrent = {
			name: 'concurrent_scope_idx',
			columns: ['id'],
			dialectOptions: { concurrently: true },
		};
		const legacyConcurrent = {
			name: 'concurrent_scope_idx',
			columns: ['id'],
			concurrently: true,
		};
		const refusal =
			'CREATE INDEX CONCURRENTLY cannot run inside a transaction block';
		const concurrentSQL = `CREATE INDEX CONCURRENTLY "concurrent_scope_idx" ON "${SCHEMA}"."camel_widgets" ("id")`;
		try {
			await orm.transaction(async (tx) => {
				const indexes = tx.tables.camelWidgets!.indexes;
				await expect(indexes.create(concurrent)).rejects.toThrow(refusal);
				await expect(indexes.create(legacyConcurrent)).rejects.toThrow(refusal);
				expect(ddl).not.toHaveBeenCalled();
				expect(
					await tx.select('camelWidgets').columns(['displayName']).all(),
				).toEqual([{ displayName: 'seed' }]);
				await indexes.create({
					...concurrent,
					name: 'ordinary_scope_idx',
					dialectOptions: { concurrently: false },
				});
			});
			expect(ddl.mock.calls.map(([statement]) => statement)).toEqual([
				`CREATE INDEX "ordinary_scope_idx" ON "${SCHEMA}"."camel_widgets" ("id")`,
			]);
			ddl.mockClear();
			const client = await pool.connect();
			try {
				const borrowed = createPgAdapter(client, {
					borrowedClient: true,
					schemaName: SCHEMA,
					dbCasing: 'snake_case',
					model: issue762Schema.model,
				});
				const borrowedOrm = createOrm({
					schema: issue762Schema,
					adapter: borrowed,
				});
				await client.query('BEGIN');
				expect(
					borrowed.generateCreateIndex('camelWidgets', SCHEMA, concurrent),
				).toBe(concurrentSQL);
				await expect(
					borrowedOrm.tables.camelWidgets!.indexes.create(concurrent),
				).rejects.toThrow(refusal);
				await expect(
					borrowedOrm.tables.camelWidgets!.indexes.create(legacyConcurrent),
				).rejects.toThrow(refusal);
				expect(ddl).not.toHaveBeenCalled();
				expect((await client.query('SELECT 1 AS alive')).rows).toEqual([
					{ alive: 1 },
				]);
			} finally {
				try {
					await client.query('ROLLBACK');
				} finally {
					client.release();
				}
			}
			const readConcurrent = vi
				.fn()
				.mockReturnValueOnce(true)
				.mockReturnValue(false);
			await orm.tables.camelWidgets!.indexes.create({
				...concurrent,
				dialectOptions: {
					get concurrently() {
						return readConcurrent();
					},
				},
			});
			expect(readConcurrent).toHaveBeenCalledOnce();
			expect(ddl.mock.calls.map(([statement]) => statement)).toEqual([
				concurrentSQL,
			]);
			expect(
				(
					await pool.query('SELECT to_regclass($1) IS NOT NULL AS present', [
						`${SCHEMA}.concurrent_scope_idx`,
					])
				).rows,
			).toEqual([{ present: true }]);
		} finally {
			ddl.mockRestore();
			await pool.query(
				`DROP INDEX IF EXISTS "${SCHEMA}".ordinary_scope_idx, "${SCHEMA}".concurrent_scope_idx`,
			);
		}
	});

	it.each(['connected', 'compile-only'] as const)(
		'refuses a manual join alias through the %s PostgreSQL adapter',
		async (mode) => {
			const pool = await resetCamelWidgets('seed');
			const adapter =
				mode === 'connected'
					? adapterForTest(pool)
					: createPgCompileOnlyAdapter({
							schemaName: SCHEMA,
							model: issue762Schema.model,
						});
			const refusal = new Error('The dialect refuses this alias');
			const validator = adapter.validateIdentifier.bind(adapter);
			const validate = vi
				.spyOn(adapter, 'validateIdentifier')
				.mockImplementation((name, role) => {
					if (name === 'dialect_denied') throw refusal;
					validator(name, role);
				});
			const execute = vi.spyOn(adapter, 'execute');
			const orm = createOrm({ schema: issue762Schema, adapter });
			const query = () =>
				orm
					.select('camelWidgets')
					.join('camelWidgets', {
						as: 'dialect_denied',
						on: eq('camelWidgets.id', 1),
					})
					.columns(['id']);
			expect(() => query().dump()).toThrow(refusal);
			await expect(async () => query().all()).rejects.toThrow(refusal);
			expect(validate.mock.calls).toContainEqual(['dialect_denied', 'alias']);
			expect(execute).not.toHaveBeenCalled();
		},
	);

	it.each([
		['camelWidgets', 'table', 'connected'],
		['camelWidgets', 'table', 'compile-only'],
		['batch_input', 'alias', 'connected'],
		['batch_id', 'column', 'connected'],
		['batch_override', 'alias', 'connected'],
	] as const)(
		'uses the adapter decision for join identifier %s with role %s in %s mode',
		async (name, role, mode) => {
			const pool = await resetCamelWidgets('seed');
			const adapter =
				mode === 'compile-only'
					? createPgCompileOnlyAdapter({
							schemaName: SCHEMA,
							model: issue762Schema.model,
						})
					: adapterForTest(pool);
			const refusal = new Error('Rejected by this adapter');
			const validator = adapter.validateIdentifier.bind(adapter);
			const validate = vi
				.spyOn(adapter, 'validateIdentifier')
				.mockImplementation((input, inputRole) => {
					if (input === name && inputRole === role) throw refusal;
					validator(input, inputRole);
				});
			const execute = vi.spyOn(adapter, 'execute');
			const orm = createOrm({ schema: issue762Schema, adapter });
			const source =
				name === 'camelWidgets'
					? 'camelWidgets'
					: batchValues([[1]], ['batch_id'], ['int4'], {
							alias: 'batch_input',
						});
			const joined = () => {
				const selection = orm.select('camelWidgets');
				const options = { as: 'batch_override', on: eq('camelWidgets.id', 1) };
				const join =
					typeof source === 'string'
						? selection.join(source, options)
						: selection.join(source, options);
				return join.columns(['id']);
			};
			expect(() => joined().dump()).toThrow(refusal);
			await expect(async () => joined().all()).rejects.toThrow(refusal);
			expect(validate.mock.calls).toContainEqual([name, role]);
			expect(execute).not.toHaveBeenCalled();
		},
	);

	it.each(['connected', 'compile-only'] as const)(
		'uses the %s adapter for DDL names before generation',
		async (mode) => {
			const pool = await resetCamelWidgets('seed');
			const adapter =
				mode === 'compile-only'
					? createPgCompileOnlyAdapter({
							schemaName: SCHEMA,
							model: issue762Schema.model,
						})
					: adapterForTest(pool);
			const validator = adapter.validateIdentifier.bind(adapter);
			const refusal = new Error('Rejected by this adapter');
			const validate = vi.spyOn(adapter, 'validateIdentifier');
			const alter = vi.spyOn(adapter, 'generateAlterColumn');
			const drop = vi.spyOn(adapter, 'dropIndex');
			const execute = vi.spyOn(adapter, 'executeDDL');
			const orm = createOrm({ schema: issue762Schema, adapter });
			const alterDisplayName = () =>
				orm.tables.camelWidgets!.alterColumn('displayName', {
					setNotNull: true,
				});
			const cases = [
				['camelWidgets', 'table', alterDisplayName],
				['displayName', 'column', alterDisplayName],
				[
					'fixture_idx',
					'index',
					() => orm.ddl.dropIndex('fixture_idx', { ifExists: true }),
				],
				[SCHEMA, 'schema', alterDisplayName],
			] as const;
			for (const [name, role, operation] of cases) {
				validate.mockImplementation((input, inputRole) => {
					if (input === name && inputRole === role) throw refusal;
					validator(input, inputRole);
				});
				await expect(operation()).rejects.toBe(refusal);
				expect(validate.mock.calls).toContainEqual([name, role]);
			}
			validate.mockImplementation(validator);
			const invalidIndex = orm.ddl.dropIndex('bad name');
			await expect(invalidIndex).rejects.toBeInstanceOf(InvalidIdentifierError);
			await expect(invalidIndex).rejects.toMatchObject({
				identifier: 'bad name',
				identifierType: 'index',
			});
			expect(alter).not.toHaveBeenCalled();
			expect(drop).not.toHaveBeenCalled();
			expect(execute).not.toHaveBeenCalled();
		},
	);

	it('hydrates a truncated physical label and executes an NQL bind query', async () => {
		const longColumn =
			'extremelyLongCamelCaseColumnNameThatExceedsPostgresqlIdentifierLimitByFar';
		const longSchema = schema({ records: { [longColumn]: 'string' } });
		const pool = await resetCamelWidgets('bound');
		await sql`
			DROP TABLE IF EXISTS ${sql.ref(SCHEMA)}.records
		`.execute(pool);
		await sql`
			CREATE TABLE ${sql.ref(SCHEMA)}.records (
				${sql.ref(longColumn.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`).slice(0, 63))} TEXT NOT NULL
			)
		`.execute(pool);
		await sql`
			INSERT INTO ${sql.ref(SCHEMA)}.records VALUES ('long value')
		`.execute(pool);
		const adapter = createPgAdapter(pool, {
			schemaName: SCHEMA,
			dbCasing: 'snake_case',
			model: longSchema.model,
		});
		const selected = adapter.compile(
			plan(
				{
					type: 'select',
					from: 'records',
					select: { type: 'fields', fields: [longColumn] },
				},
				longSchema.model,
			),
			{ model: longSchema.model },
		);
		expect(await adapter.execute(selected)).toEqual([
			{ [longColumn]: 'long value' },
		]);

		const bound = compile(
			'camelWidgets | select displayName | bind widgets\nwidgets | select displayName',
			issue762Schema.model,
		);
		if (!bound.success || !bound.ast)
			throw new Error('NQL bind compilation failed');
		const compiled = adapterForTest(pool).compile(bound.ast, {
			model: issue762Schema.model,
		});
		expect(await adapterForTest(pool).execute(compiled)).toEqual([
			{ displayName: 'bound' },
		]);
	});
});
