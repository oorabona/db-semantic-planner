import {
	createHookManager,
	createOrm,
	eq,
	exprRef,
	fn,
	param,
	schema,
} from '@dbsp/core';
import { compiledQueryFromProjection } from '@dbsp/types/adapter-sdk';
import {
	issueValue,
	NQL_BINDING_PRODUCER,
	type NqlBindingProducer,
} from '@dbsp/types/internal';
import { type Connection, Pool, type PoolClient, Query, types } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
	createPgAdapter,
	PgAdapter,
} from '../../packages/adapter-pgsql/src/pgsql-adapter.js';
import {
	finalizeEnvelope,
	fromOutputDescriptors,
} from '../../packages/adapter-pgsql/src/projection-envelope.js';
import { parseExpression } from '../../packages/adapter-pgsql/src/raw-expression-parser.js';

function submittedSql(statement: unknown): string | undefined {
	if (typeof statement === 'string') return statement;
	if (
		statement &&
		typeof statement === 'object' &&
		'text' in statement &&
		typeof statement.text === 'string'
	)
		return statement.text;
	return undefined;
}

// These receipts compare the statement, binds and prepared name. The
// prepared-statements suite also checks the actual driver row mode.
function statementCalls(calls: readonly (readonly unknown[])[]): unknown[][] {
	return calls.map((call) => {
		const [statement, ...rest] = call;
		if (!statement || typeof statement !== 'object' || !('text' in statement))
			return [...call];
		const { text, values, name } = statement as {
			text: string;
			values?: unknown;
			name?: string;
		};
		const trailing = rest.slice(rest[0] === undefined ? 1 : 0);
		return name === undefined
			? [text, values, ...trailing]
			: [{ text, values, name }, ...trailing];
	});
}

function observeMutationMetadata(
	matches: (sql: string) => boolean,
	producer?: NqlBindingProducer,
) {
	const commands: [string | undefined, number][] = [];
	const execute = PgAdapter.prototype.executeWithMeta;
	const spy = vi
		.spyOn(PgAdapter.prototype, 'executeWithMeta')
		.mockImplementation(async function (this: PgAdapter, query) {
			const matched = matches(query.sql);
			if (matched && producer !== undefined)
				issueValue(query, NQL_BINDING_PRODUCER, producer);
			const metadata = await execute.call(this, query);
			if (matched) commands.push([metadata.command, metadata.rowCount]);
			return metadata;
		});
	return { commands, restore: () => spy.mockRestore() };
}

/** The rows of a bind, read from the one parameter that carries them. */
function boundRows(value: unknown): Record<string, unknown>[] {
	return typeof value === 'string' && value.startsWith('[{"c0":')
		? JSON.parse(value)
		: [];
}

describe('known native array parameters (#1338)', () => {
	const nativeArray = (value: unknown[]): string => value as unknown as string;
	it.each([
		['snapshot', 'LATIN1', false],
		['returning', 'LATIN1', false],
		['snapshot', 'LATIN1', true],
		['returning', 'LATIN1', true],
		['returning', 'UTF8', true],
		['returning', 'UTF8', false],
	] as const)(
		'checks array proof with a %s producer starting at %s and a consumer UTF8 trigger of %s (#1391)',
		async (producer, startEncoding, restoreUtf8) => {
			const parser = vi.fn<(text: string) => void>();
			const pool = new Pool({
				connectionString: process.env.DATABASE_URL,
				max: 1,
				types: {
					getTypeParser(oid, format) {
						const decode = types.getTypeParser(oid, format);
						return Number(oid) === 1009 && format === 'text'
							? (text: string) => {
									parser(text);
									return decode(text);
								}
							: decode;
					},
				},
			});
			const scope = `array_binding_encoding_${producer}`;
			try {
				await pool.query(String.raw`
					CREATE SCHEMA ${scope};
					CREATE TABLE ${scope}.source (id integer PRIMARY KEY, label text, tags text[]);
					CREATE TABLE ${scope}.copied (id integer PRIMARY KEY, tags text[], label text);
					CREATE TABLE ${scope}.audit (id integer PRIMARY KEY, label text);
					INSERT INTO ${scope}.source VALUES
						(1, 'old', U&'[0:0]={\00e9}'), (2, 'old', U&'[-1:-1]={\00c3\00a9}');
					INSERT INTO ${scope}.audit VALUES (1, 'old');
					CREATE FUNCTION ${scope}.return_under_latin1() RETURNS trigger LANGUAGE plpgsql AS $$
					BEGIN PERFORM pg_catalog.set_config('client_encoding', 'LATIN1', true); RETURN null; END $$;
					CREATE FUNCTION ${scope}.restore_utf8() RETURNS trigger LANGUAGE plpgsql AS $$
					BEGIN PERFORM pg_catalog.set_config('client_encoding', 'UTF8', true); RETURN null; END $$;
					CREATE TRIGGER return_under_latin1 AFTER UPDATE ON ${scope}.source
						FOR EACH STATEMENT EXECUTE FUNCTION ${scope}.return_under_latin1();
				`);
				if (restoreUtf8) {
					await pool.query(`CREATE TRIGGER restore_utf8 BEFORE INSERT ON ${scope}.copied
						FOR EACH STATEMENT EXECUTE FUNCTION ${scope}.restore_utf8()`);
				}
				const id = { type: 'integer', primaryKey: true } as const;
				const tags = { type: 'text', dbType: 'text[]' } as const;
				const model = schema({
					source: { id, tags, label: 'text' },
					copied: { id, tags, label: { type: 'text', nullable: true } },
					audit: { id, label: 'text' },
				});
				const db = createOrm({
					schema: model,
					adapter: createPgAdapter(pool, {
						model: model.model,
						schemaName: scope,
					}),
				}).withSchema(scope);
				const client = await pool.connect();
				const connection = (client as PoolClient & { connection: Connection })
					.connection;
				const sent = vi.spyOn(client, 'query');
				let encoding: string = startEncoding;
				const encodingChanges: string[] = [];
				const onStatus = (status: {
					parameterName: string;
					parameterValue: string;
				}) => {
					if (status.parameterName === 'client_encoding') {
						encoding = status.parameterValue;
						encodingChanges.push(encoding);
					}
				};
				const bindEncodings: string[] = [];
				const boundProofs: unknown[] = [];
				const originalBind = connection.bind.bind(connection);
				const bind = vi
					.spyOn(connection, 'bind')
					.mockImplementation((config, more) => {
						const proofs = (config?.values ?? [])
							.flatMap(boundRows)
							.flatMap((row) => Object.values(row).filter(Array.isArray));
						if (proofs.length > 0) {
							bindEncodings.push(encoding);
							boundProofs.push(...proofs);
						}
						return originalBind(config, more);
					});
				connection.on('parameterStatus', onStatus);
				client.release();
				const copy = () =>
					producer === 'returning'
						? db.nql`update source set label = 'touched' where id > 0 | select * | bind saved
insert into copied from saved | select id`.all()
						: db.nql`source | select id, tags | bind saved
update audit set label = 'touched' where id = 1 | select id | bind touched
insert into copied from saved | select id`.all();
				const replayEncoding = restoreUtf8 ? 'UTF8' : 'LATIN1';
				const refused = replayEncoding !== startEncoding;
				try {
					await pool.query(`SET client_encoding TO '${startEncoding}'`);
					const binary = await pool.query<{ proof: string }>(
						`SELECT encode(record_send(ROW(tags)), 'base64') AS proof FROM ${scope}.source ORDER BY id`,
					);
					sent.mockClear();
					if (refused) {
						await expect(copy()).rejects.toMatchObject({
							code: '22P02',
							message: `invalid input syntax for type integer: "NQL binding saved.tags: PostgreSQL client encoding differs from the producer; producer=${startEncoding}, consumer=${replayEncoding}"`,
						});
					} else {
						await expect(copy()).resolves.toStrictEqual([{ id: 1 }, { id: 2 }]);
					}
					expect(bindEncodings).toStrictEqual(['LATIN1']);
					expect(boundProofs).toStrictEqual([
						['WzA6MF09e8OpfQ==', binary.rows[0]!.proof, startEncoding],
						['Wy0xOi0xXT17w4PCqX0=', binary.rows[1]!.proof, startEncoding],
					]);
					expect(parser.mock.calls).toStrictEqual([
						['[0:0]={�}'],
						['[-1:-1]={é}'],
					]);
					if (producer === 'snapshot' && !restoreUtf8) {
						expect(encodingChanges).toStrictEqual(['LATIN1']);
						expect(
							sent.mock.calls.map(([statement]) => submittedSql(statement)),
						).toStrictEqual([
							'BEGIN',
							expect.stringContaining('__dbsp_binding_cells'),
							expect.stringContaining(`UPDATE ${scope}.audit`),
							expect.stringContaining(`INSERT INTO ${scope}.copied`),
							'COMMIT',
						]);
					}
				} finally {
					sent.mockRestore();
					connection.removeListener('parameterStatus', onStatus);
					bind.mockRestore();
				}
				if (refused) {
					expect(
						(await pool.query(`SELECT id FROM ${scope}.copied`)).rows,
					).toStrictEqual([]);
					expect(
						(await pool.query(`SELECT label FROM ${scope}.source ORDER BY id`))
							.rows,
					).toStrictEqual([{ label: 'old' }, { label: 'old' }]);
					expect(
						(await pool.query(`SELECT label FROM ${scope}.audit`)).rows,
					).toStrictEqual([{ label: 'old' }]);
					if (producer === 'snapshot') {
						await pool.query(
							`UPDATE ${scope}.source SET tags = '[0:0]={ASCII}'`,
						);
						const proofSql = `SELECT id, encode(record_send(ROW(tags)), 'hex') AS proof FROM ${scope}.source ORDER BY id`;
						const asciiProof =
							'00000001000003f10000001d0000000100000000000000190000000100000000000000054153434949';
						const expectedProofs = [
							{ id: 1, proof: asciiProof },
							{ id: 2, proof: asciiProof },
						];
						expect((await pool.query(proofSql)).rows).toStrictEqual(
							expectedProofs,
						);
						await pool.query('SET client_encoding TO UTF8');
						expect((await pool.query(proofSql)).rows).toStrictEqual(
							expectedProofs,
						);
						await pool.query('SET client_encoding TO LATIN1');
						await expect(copy()).rejects.toMatchObject({
							code: '22P02',
							message: expect.stringContaining(
								'NQL binding saved.tags: PostgreSQL client encoding differs from the producer',
							),
						});
					}
					await pool.query(`ALTER TABLE ${scope}.source DISABLE TRIGGER return_under_latin1;
						UPDATE ${scope}.source SET tags = NULL;
						ALTER TABLE ${scope}.source ENABLE TRIGGER return_under_latin1;
						SET client_encoding TO '${startEncoding}'`);
					parser.mockClear();
					await expect(copy()).resolves.toStrictEqual([{ id: 1 }, { id: 2 }]);
					expect(parser).not.toHaveBeenCalled();
					expect(
						(
							await pool.query(
								`SELECT id, tags::text FROM ${scope}.copied ORDER BY id`,
							)
						).rows,
					).toStrictEqual([
						{ id: 1, tags: null },
						{ id: 2, tags: null },
					]);
					return;
				}
				const stored =
					await pool.query(`SELECT id, pg_catalog.array_dims(tags) AS dimensions,
					pg_catalog.encode(pg_catalog.convert_to(tags::text, 'UTF8'), 'hex') AS text_hex
					FROM ${scope}.copied ORDER BY id`);
				expect(stored.rows).toStrictEqual([
					{ id: 1, dimensions: '[0:0]', text_hex: '5b303a305d3d7bc3a97d' },
					{
						id: 2,
						dimensions: '[-1:-1]',
						text_hex: '5b2d313a2d315d3d7bc383c2a97d',
					},
				]);
			} finally {
				await pool.query(
					`RESET client_encoding; DROP SCHEMA IF EXISTS ${scope} CASCADE`,
				);
				await pool.end();
			}
		},
	);

	it.each(
		(['snapshot', 'returning'] as const).flatMap((producer) => [
			{ producer, declared: 'date[]', element: '2025-01-02' },
			{
				producer,
				declared: 'timestamp[]',
				element: '2025-01-02 12:34:56.123456',
			},
			{
				producer,
				declared: 'timestamptz[]',
				element: '2025-01-02 12:34:56.123456-06',
			},
			{
				producer,
				declared: 'array_binding_dates.wrapped[]',
				element: '2025-01-02 12:34:56.123456-06',
			},
		]),
	)(
		'stores an array of dates as PostgreSQL returned it ($producer, $declared) (#1645)',
		async ({ producer, declared, element }) => {
			const pool = new Pool({
				connectionString: process.env.DATABASE_URL,
				max: 1,
			});
			const scope = 'array_binding_dates';
			try {
				await pool.query(`CREATE SCHEMA ${scope};
					CREATE DOMAIN ${scope}.original AS timestamptz;
					CREATE DOMAIN ${scope}.wrapped AS ${scope}.original;
					CREATE TABLE ${scope}.source(id integer PRIMARY KEY, label text, dates ${declared});
					CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, dates ${declared});
					CREATE TABLE ${scope}.audit(id integer PRIMARY KEY, label text);
					INSERT INTO ${scope}.source VALUES
						(1, 'old', '[0:0]={"${element}"}'),
						(2, 'old', '{"${element}",NULL,infinity}'),
						(3, 'old', '{}'),
						(4, 'old', NULL);
					INSERT INTO ${scope}.audit VALUES (1, 'old');
					CREATE FUNCTION ${scope}.move_zone() RETURNS trigger LANGUAGE plpgsql AS $$
					BEGIN PERFORM pg_catalog.set_config('TimeZone', 'Asia/Shanghai', true); RETURN null; END $$;
					CREATE TRIGGER move_zone AFTER UPDATE ON ${scope}.audit
						FOR EACH STATEMENT EXECUTE FUNCTION ${scope}.move_zone();
					SET TimeZone = 'UTC'`);
				const id = { type: 'integer', primaryKey: true } as const;
				const dates = {
					type: 'text',
					dbType: declared,
					nullable: true,
				} as const;
				const model = schema({
					source: { id, label: 'text', dates },
					copied: { id, dates },
					audit: { id, label: 'text' },
				});
				const db = createOrm({
					schema: model,
					adapter: createPgAdapter(pool, {
						model: model.model,
						schemaName: scope,
					}),
				}).withSchema(scope);
				const copy =
					producer === 'snapshot'
						? db.nql`source | select id, dates | bind saved
update audit set label = 'moved' where id = 1 | select id | bind moved
insert into copied from saved | select id`
						: db.nql`update source set label = 'touched' where id > 0 | select id, dates | bind saved
update audit set label = 'moved' where id = 1 | select id | bind moved
insert into copied from saved | select id`;
				expect(await copy.all()).toHaveLength(4);
				expect(
					(
						await pool.query(`SELECT id, s.dates IS NULL AS missing,
							pg_catalog.array_send(s.dates) IS NOT DISTINCT FROM pg_catalog.array_send(c.dates) AS equal
							FROM ${scope}.source s JOIN ${scope}.copied c USING (id) ORDER BY id`)
					).rows,
				).toStrictEqual([
					{ id: 1, missing: false, equal: true },
					{ id: 2, missing: false, equal: true },
					{ id: 3, missing: false, equal: true },
					{ id: 4, missing: true, equal: true },
				]);
			} finally {
				await pool.query(
					`RESET TimeZone; DROP SCHEMA IF EXISTS ${scope} CASCADE`,
				);
				await pool.end();
			}
		},
	);

	it('refuses an array of dates that a change of time zone gives another instant', async () => {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const scope = 'array_binding_zone';
		try {
			await pool.query(`CREATE SCHEMA ${scope};
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, dates timestamptz[]);
				CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, dates timestamptz[]);
				CREATE TABLE ${scope}.audit(id integer PRIMARY KEY, zone text);
				INSERT INTO ${scope}.source VALUES (1, '{"2025-02-03 12:00:00.123456+00"}');
				INSERT INTO ${scope}.audit VALUES (1, 'old');
				CREATE FUNCTION ${scope}.move_zone() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN PERFORM pg_catalog.set_config('TimeZone', NEW.zone, true); RETURN NEW; END $$;
				CREATE TRIGGER move_zone BEFORE UPDATE ON ${scope}.audit
					FOR EACH ROW EXECUTE FUNCTION ${scope}.move_zone();
				SET datestyle = 'SQL, MDY'`);
			const id = { type: 'integer', primaryKey: true } as const;
			const dates = { type: 'text', dbType: 'timestamptz[]' } as const;
			const model = schema({
				source: { id, dates },
				copied: { id, dates },
				audit: { id, zone: 'text' },
			});
			const db = createOrm({
				schema: model,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
			}).withSchema(scope);
			const copy = (zone: string) =>
				db.nql`source | select id, dates | bind saved
update audit set zone = ${zone} where id = 1 | select id | bind moved
insert into copied from saved | select id`.all();
			// CST is the abbreviation of both zones.
			await pool.query("SET TimeZone = 'Asia/Shanghai'");
			await expect(copy('America/Chicago')).rejects.toMatchObject({
				code: '22P02',
				message: expect.stringContaining(
					'NQL binding saved.dates: PostgreSQL did not replay the returned native array',
				),
			});
			expect(
				(
					await pool.query(`SELECT (SELECT zone FROM ${scope}.audit) AS zone,
						(SELECT count(*)::integer FROM ${scope}.copied) AS copied`)
				).rows,
			).toStrictEqual([{ zone: 'old', copied: 0 }]);
			// The same abbreviation, read back in the zone that wrote it.
			for (const zone of ['America/Chicago', 'UTC']) {
				await pool.query(`SET TimeZone = '${zone}'; TRUNCATE ${scope}.copied`);
				expect(await copy(zone)).toStrictEqual([{ id: 1 }]);
				expect(
					(
						await pool.query(`SELECT pg_catalog.array_send(s.dates) = pg_catalog.array_send(c.dates) AS equal
							FROM ${scope}.source s JOIN ${scope}.copied c USING (id)`)
					).rows,
				).toStrictEqual([{ equal: true }]);
			}
		} finally {
			await pool.query(
				`RESET datestyle; RESET TimeZone; DROP SCHEMA IF EXISTS ${scope} CASCADE`,
			);
			await pool.end();
		}
	});

	it('rejects a text-equal array that resolves to a different relation identity (#1641)', async () => {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const scope = 'array_binding_relation_identity';
		const sourceNamespace = `${scope}_source`;
		const shadowNamespace = `${scope}_shadow`;
		try {
			await pool.query(`CREATE SCHEMA ${scope}; CREATE SCHEMA ${sourceNamespace}; CREATE SCHEMA ${shadowNamespace};
				CREATE TABLE ${sourceNamespace}.same_name(id integer);
				CREATE TABLE ${shadowNamespace}.same_name(id integer);
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, refs regclass[]);
				CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, refs regclass[]);
				CREATE TABLE ${scope}.audit(id integer PRIMARY KEY, label text);
				INSERT INTO ${scope}.source VALUES (1, '[0:1]={${sourceNamespace}.same_name,NULL}');
				INSERT INTO ${scope}.audit VALUES (1, 'old');
				CREATE FUNCTION ${scope}.switch_visibility() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN PERFORM pg_catalog.set_config('search_path', '${shadowNamespace}, public', true); RETURN null; END $$;
				CREATE TRIGGER switch_visibility AFTER UPDATE ON ${scope}.audit
				FOR EACH STATEMENT EXECUTE FUNCTION ${scope}.switch_visibility();
				SET search_path TO ${sourceNamespace}, public`);
			const id = { type: 'integer', primaryKey: true } as const;
			const refs = { type: 'text', dbType: 'regclass[]' } as const;
			const model = schema({
				source: { id, refs },
				copied: { id, refs },
				audit: { id, label: 'text' },
			});
			const db = createOrm({
				schema: model,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
			}).withSchema(scope);
			const copy = () =>
				db.nql`source | select id, refs | bind saved
update audit set label = 'touched' where id = 1 | select id | bind written
insert into copied from saved | select id`.all();
			await expect(copy()).rejects.toMatchObject({
				code: '22P02',
				message: expect.stringContaining(
					'NQL binding saved.refs: PostgreSQL did not replay the returned native array',
				),
			});
			expect(
				(await pool.query(`SELECT label FROM ${scope}.audit`)).rows,
			).toStrictEqual([{ label: 'old' }]);
			expect(
				(await pool.query(`SELECT id FROM ${scope}.copied`)).rows,
			).toStrictEqual([]);
			await pool.query(
				`ALTER TABLE ${scope}.audit DISABLE TRIGGER switch_visibility`,
			);
			await expect(copy()).resolves.toStrictEqual([{ id: 1 }]);
			expect(
				(
					await pool.query(`SELECT id, refs::text AS image, array_dims(refs) AS bounds,
				refs[0] = '${sourceNamespace}.same_name'::regclass AS original,
				refs[0] = '${shadowNamespace}.same_name'::regclass AS shadow,
				refs[1] IS NULL AS null_cell FROM ${scope}.copied`)
				).rows,
			).toStrictEqual([
				{
					id: 1,
					image: '[0:1]={same_name,NULL}',
					bounds: '[0:1]',
					original: true,
					shadow: false,
					null_cell: true,
				},
			]);
		} finally {
			await pool.query(
				`RESET search_path; DROP SCHEMA IF EXISTS ${scope}, ${sourceNamespace}, ${shadowNamespace} CASCADE`,
			);
			await pool.end();
		}
	});

	it('refuses a PostgreSQL array whose element has no binary sender', async () => {
		let entriesOid: number | undefined;
		const parseEntries = vi.fn((_text: string) => 'parsed ACL entries');
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
			types: {
				getTypeParser(oid, format) {
					return Number(oid) === entriesOid && format === 'text'
						? parseEntries
						: types.getTypeParser(oid, format);
				},
			},
		});
		const scope = 'array_binding_missing_sender';
		try {
			await pool.query(`CREATE SCHEMA ${scope};
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, entries aclitem[]);
				CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, entries aclitem[]);
				CREATE TABLE ${scope}.audit(id integer PRIMARY KEY, label text);
				INSERT INTO ${scope}.audit VALUES (1, 'old');
				INSERT INTO ${scope}.source VALUES (1, ARRAY[pg_catalog.format('%I=r/%I', current_user, current_user)::aclitem])`);
			const [native] = (
				await pool.query<{ text: string; oid: number }>(
					`SELECT entries::text AS text, pg_typeof(entries)::oid AS oid FROM ${scope}.source`,
				)
			).rows;
			entriesOid = Number(native!.oid);
			const id = { type: 'integer', primaryKey: true } as const;
			const entries = { type: 'text', dbType: 'aclitem[]' } as const;
			const model = schema({
				source: { id, entries },
				copied: { id, entries },
				audit: { id, label: 'text' },
			});
			const db = createOrm({
				schema: model,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
			}).withSchema(scope);
			const client = await pool.connect();
			const sent = vi.spyOn(client, 'query');
			client.release();
			try {
				await expect(
					db.nql`source | select id, entries`.all(),
				).resolves.toStrictEqual([{ id: 1, entries: 'parsed ACL entries' }]);
				expect(parseEntries.mock.calls).toStrictEqual([[native!.text]]);
				expect(
					sent.mock.calls.map(([statement]) => submittedSql(statement)),
				).toStrictEqual([
					`SELECT source.id, source.entries FROM ${scope}.source`,
				]);
				await expect(
					db.nql`source | select id, entries | bind saved
update audit set label = 'touched' where id = 1 | select id | bind written
insert into copied from saved | select id`.all(),
				).rejects.toThrow(
					'Invalid NQL binding saved.entries: the PostgreSQL array element type lacks a binary send function',
				);
				expect(
					sent.mock.calls.some(([statement]) =>
						submittedSql(statement)?.includes(`INSERT INTO ${scope}.copied`),
					),
				).toBe(false);
			} finally {
				sent.mockRestore();
			}
		} finally {
			await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
			await pool.end();
		}
	});

	it.each(['snapshot', 'returning'] as const)(
		'uses the same evaluated array for the public hook and the runtime binding (%s)',
		async (producer) => {
			const pool = new Pool({
				connectionString: process.env.DATABASE_URL,
				max: 1,
			});
			const scope = 'array_binding_view_proof';
			try {
				await pool.query(`CREATE SCHEMA ${scope};
					CREATE TABLE ${scope}.base(id integer PRIMARY KEY, label text);
					INSERT INTO ${scope}.base VALUES (1, 'old');
					CREATE SEQUENCE ${scope}.tag_seq START 10;
					CREATE VIEW ${scope}.source AS SELECT id, label, ARRAY[nextval('${scope}.tag_seq')::text] AS tags,
						'physical note'::text AS physical_only FROM ${scope}.base;
					CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, label text, tags text[])`);
				const id = { type: 'integer', primaryKey: true } as const;
				const tags = { type: 'text', dbType: 'text[]' } as const;
				const model = schema({
					source: { id, label: 'text', tags },
					copied: { id, label: 'text', tags },
					base: { id, label: 'text' },
				});
				const receipts: unknown[] = [];
				const mutationIntents: unknown[] = [];
				const mutationCounts: unknown[] = [];
				const consumed: unknown[] = [];
				const hooks = createHookManager()
					.observeAfterQuery((context, rows) => {
						if (context.table === 'source')
							receipts.push(['observe', context.sql, context.parameters, rows]);
					})
					.afterQuery((context, rows) => {
						if (context.table === 'source')
							receipts.push(['after', context.sql, context.parameters, rows]);
					})
					.observeAfterMutation((context, rows) => {
						if (context.table === 'source') {
							receipts.push(['observe', context.sql, context.parameters, rows]);
							mutationIntents.push(context.intent);
							mutationCounts.push([context.operation, context.affectedRows]);
						}
					})
					.afterMutation((context, rows) => {
						if (context.table === 'copied')
							consumed.push([context.sql, context.parameters]);
						if (context.table === 'source') {
							receipts.push(['after', context.sql, context.parameters, rows]);
							mutationIntents.push(context.intent);
						}
					});
				const db = createOrm({
					schema: model,
					hooks,
					adapter: createPgAdapter(pool, {
						model: model.model,
						schemaName: scope,
					}),
				}).withSchema(scope);
				const client = await pool.connect();
				const connection = (client as PoolClient & { connection: Connection })
					.connection;
				const completed: string[] = [];
				const onComplete = (command: { text: string }) =>
					completed.push(command.text);
				connection.on('commandComplete', onComplete);
				const sent = vi.spyOn(client, 'query');
				client.release();
				const metadata = observeMutationMetadata((sql) =>
					sql.startsWith(`UPDATE ${scope}.source`),
				);
				try {
					const program =
						producer === 'snapshot'
							? db.nql`source | where id = 1 | select * | bind saved
update base set label = 'touched' where id = 1 | select id | bind written
insert into copied from saved | select id`
							: db.nql`update source set label = 'touched' where id = 1 | select * | bind saved
insert into copied from saved | select id`;
					await expect(program.all()).resolves.toStrictEqual([{ id: 1 }]);
					const submitted = sent.mock.calls.flatMap(([query]) => {
						const sql = submittedSql(query);
						return sql?.includes(`${scope}.source`) ? [sql] : [];
					});
					expect(submitted).toHaveLength(1);
					expect(submitted[0]).toContain('__dbsp_binding_cells');
					const parameters = producer === 'returning' ? ['touched', 1] : [1];
					const expected = [
						{
							id: 1,
							label: producer === 'snapshot' ? 'old' : 'touched',
							tags: ['10'],
							physical_only: 'physical note',
						},
					];
					expect(receipts).toStrictEqual([
						['observe', submitted[0], parameters, expected],
						['after', submitted[0], parameters, expected],
					]);
					const copies = (sent.mock.calls as readonly unknown[][])
						.map(([query]) => query as { text: string; values: unknown[] })
						.filter(
							(query) =>
								submittedSql(query)?.includes(`INSERT INTO ${scope}.copied`) ===
								true,
						);
					expect(consumed).toStrictEqual(
						copies.map(({ text, values }) => [text, values]),
					);
					expect(copies).toHaveLength(1);
					expect(copies[0]?.values).toHaveLength(1);
					expect(boundRows(copies[0]?.values[0])).toMatchObject([
						{ c0: '1', c1: producer === 'snapshot' ? 'old' : 'touched' },
					]);
					expect(completed.filter((tag) => tag === 'SELECT 1')).toStrictEqual([
						'SELECT 1',
					]);
					expect(mutationCounts).toStrictEqual(
						producer === 'returning' ? [['update', 1]] : [],
					);
					expect(metadata.commands).toStrictEqual(
						producer === 'returning' ? [['UPDATE', 1]] : [],
					);
					if (producer === 'returning') {
						const intent = expect.objectContaining({
							type: 'update',
							table: 'source',
							where: eq('id', 1),
							returning: ['*'],
							set: { label: 'touched' },
						});
						expect(mutationIntents).toStrictEqual([intent, intent]);
						await expect(
							db.nql`update source set label = 'touched' where id = 0 | select * | bind saved
insert into copied from saved | select id`.all(),
						).resolves.toStrictEqual([]);
						expect(metadata.commands).toStrictEqual([
							['UPDATE', 1],
							['UPDATE', 0],
						]);
						expect(mutationCounts).toStrictEqual([
							['update', 1],
							['update', 0],
						]);
					}
					expect(
						(
							await pool.query(
								`SELECT id, tags::text, (SELECT last_value FROM ${scope}.tag_seq) FROM ${scope}.copied`,
							)
						).rows,
					).toStrictEqual([{ id: 1, tags: '{10}', last_value: '10' }]);
				} finally {
					metadata.restore();
					connection.removeListener('commandComplete', onComplete);
					sent.mockRestore();
				}
			} finally {
				await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
				await pool.end();
			}
		},
	);

	it('preserves ordered snapshot rows and keeps private sort positions out of hooks', async () => {
		const selected: number[] = [];
		const integerInputs: string[] = [];
		let readingProof = false;
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
			types: {
				getTypeParser(oid, format) {
					const decode = types.getTypeParser(oid, format);
					if (!readingProof) return decode;
					selected.push(Number(oid));
					return Number(oid) === 23 && format === 'text'
						? (value: string) => {
								integerInputs.push(value);
								return decode(value);
							}
						: decode;
				},
			},
		});
		const scope = 'array_binding_snapshot_order';
		let restore: (() => void) | undefined;
		try {
			await pool.query(`CREATE SCHEMA ${scope};
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, weight integer, tags text[]);
				INSERT INTO ${scope}.source VALUES (3,2,'{3}'), (1,NULL,'{1}'), (4,2,'{4}'), (2,3,'{2}'), (5,NULL,'{5}');
				CREATE TABLE ${scope}.audit(id integer PRIMARY KEY, label text);
				INSERT INTO ${scope}.audit VALUES (1,'old')`);
			const id = { type: 'integer', primaryKey: true } as const;
			const tags = { type: 'text', dbType: 'text[]' } as const;
			const model = schema({
				source: { id, weight: { type: 'integer', nullable: true }, tags },
				audit: { id, label: 'text' },
			});
			const snapshots: unknown[] = [];
			const readErrors: unknown[] = [];
			const received: unknown[] = [];
			const hooks = createHookManager()
				.observeAfterQuery((context, rows) => {
					if (context.table === 'source') snapshots.push([context.sql, rows]);
				})
				.afterQuery((context, rows) => {
					if (context.table === 'source') snapshots.push([context.sql, rows]);
				})
				.onError((context) => {
					readErrors.push([context.phase, context.sql]);
					received.push(context.error);
				});
			const db = createOrm({
				schema: model,
				hooks,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
			}).withSchema(scope);
			const plain = db.nql`source | select id, tags | order by weight desc, id desc | limit 3 | offset 1`;
			const expected = [
				{ id: 1, tags: ['1'] },
				{ id: 2, tags: ['2'] },
				{ id: 4, tags: ['4'] },
			];
			await expect(plain.all()).resolves.toStrictEqual(expected);
			snapshots.length = 0;
			const hiddenOrder = db.nql`source | select id, tags | order by weight desc, id desc | limit 3 | offset 1 | bind saved
update audit set label = 'touched' where id = 1 | select id | bind written
saved | select id`;
			const client = await pool.connect();
			const connection = (client as PoolClient & { connection: Connection })
				.connection;
			const sent = vi.spyOn(client, 'query');
			const capturedSql = () =>
				sent.mock.calls
					.map(([query]) => submittedSql(query))
					.find((sql) => sql?.includes('__dbsp_binding_cells'));
			const described = (row: { fields: readonly { name: string }[] }) => {
				readingProof = row.fields.at(-1)?.name === '__dbsp_binding_cells';
			};
			connection.prependListener('rowDescription', described);
			restore = () => {
				connection.removeListener('rowDescription', described);
				sent.mockRestore();
			};
			client.release();
			await hiddenOrder.all();
			const hiddenSql = capturedSql();
			expect(hiddenSql).toMatch(
				/ ORDER BY nql_binding_row\.nql_binding_order_2 DESC, nql_binding_row\.id DESC$/,
			);
			expect(snapshots).toStrictEqual([
				[hiddenSql, expected],
				[hiddenSql, expected],
			]);
			expect(selected).toStrictEqual([23, 1009]);
			expect(integerInputs).toStrictEqual(['1', '2', '4']);
			type Plan = {
				'Node Type': string;
				'Actual Loops': number;
				'Actual Rows': number;
				Plans?: Plan[];
			};
			const explained = await pool.query<{ 'QUERY PLAN': [{ Plan: Plan }] }>(
				`EXPLAIN (ANALYZE, FORMAT JSON, COSTS OFF) ${hiddenSql}`,
			);
			const plan = explained.rows[0]!['QUERY PLAN'][0].Plan;
			const catalogPasses = (node: Plan): number[] => [
				...(node['Node Type'] === 'Recursive Union'
					? [node['Actual Loops']]
					: []),
				...(node.Plans ?? []).flatMap(catalogPasses),
			];
			expect(plan['Actual Rows']).toBe(3);
			expect(catalogPasses(plan)).toStrictEqual([1]);
			snapshots.length = 0;
			sent.mockClear();
			await db.nql`source | select id as source_id, weight as id, tags | order by id desc, source.id desc | limit 3 | offset 1 | bind saved
update audit set label = 'touched' where id = 1 | select id | bind written
saved | select source_id`.all();
			const aliasRows = [
				{ source_id: 1, id: null, tags: ['1'] },
				{ source_id: 2, id: 3, tags: ['2'] },
				{ source_id: 4, id: 2, tags: ['4'] },
			];
			const aliasSql = capturedSql();
			expect(aliasSql).toMatch(
				/ ORDER BY nql_binding_row\.id DESC, nql_binding_row\.source_id DESC$/,
			);
			expect(snapshots).toStrictEqual([
				[aliasSql, aliasRows],
				[aliasSql, aliasRows],
			]);
			sent.mockClear();
			const refusal: unknown =
				await db.nql`source | select id, weight, tags | order by weight asc, id asc | limit 2 | for update | bind saved
update audit set label = 'touched' where id = 1 | select id | bind written
saved | select id`
					.all()
					.catch((error: unknown) => error);
			expect(refusal).toMatchObject({
				message: expect.stringContaining(
					'Invalid NQL binding saved.tags: cannot preserve the result order of a row-locking producer',
				),
			});
			expect(received).toHaveLength(1);
			expect(received[0]).toBe(refusal);
			expect(
				sent.mock.calls.some(([query]) =>
					submittedSql(query)?.includes(`${scope}.source`),
				),
			).toBe(false);
			expect(readErrors).toStrictEqual([
				[
					'execute',
					`SELECT source.id, source.weight, source.tags FROM ${scope}.source ORDER BY source.weight ASC, source.id ASC LIMIT 2 FOR UPDATE`,
				],
			]);
			await expect(
				db.nql`source | where id = 2 | select id, tags | for update | bind saved
update audit set label = 'touched' where id = 1 | select id | bind written
saved | select id`.all(),
			).resolves.toStrictEqual([{ id: 2 }]);
			expect(capturedSql()).toContain(
				`FROM ${scope}.source WHERE source.id = $1 FOR UPDATE`,
			);
		} finally {
			restore?.();
			await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
			await pool.end();
		}
	});

	it('reports actual producer and Describe SQL with the original hook parameters', async () => {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const scope = 'array_binding_sql_receipt';
		try {
			await pool.query(`CREATE SCHEMA ${scope};
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, tags text[]);
				CREATE TABLE ${scope}.audit(id integer PRIMARY KEY, label text);
				INSERT INTO ${scope}.source VALUES (1, '[0:0]={original}');
				INSERT INTO ${scope}.audit VALUES (1, 'old')`);
			const id = { type: 'integer', primaryKey: true } as const;
			const tags = { type: 'text', dbType: 'text[]' } as const;
			const filter = fn(
				'cardinality',
				fn('array_cat', exprRef('tags'), param(['fallback', null])),
			).gt(0);
			const model = schema(
				{
					source: { id, tags },
					missing: { id, tags },
					audit: { id, label: 'text' },
				},
				undefined,
				{ defaultFilters: { source: filter, missing: filter } },
			);
			const errors: [
				string | undefined,
				string | undefined,
				string | undefined,
				string,
			][] = [];
			const received: unknown[] = [];
			/** The rejection of a statement, which onError received once as the same object. */
			const rejection = async (statement: Promise<unknown>) => {
				const caught = await statement.then(
					() => {
						throw new Error('the statement did not fail');
					},
					(error: unknown) => error,
				);
				const reported = received.splice(0);
				expect(reported).toHaveLength(1);
				expect(reported[0]).toBe(caught);
				return caught;
			};
			const reads: unknown[] = [];
			const transformationFailure = new Error(
				'guarded producer transformation failed',
			);
			let failTransformation = false;
			const hooks = createHookManager()
				.observeAfterQuery((context, rows) => {
					if (context.table === 'source')
						reads.push([
							'observe',
							context.sql,
							context.parameters,
							context.intent.from,
							context.intent.select,
							rows,
						]);
				})
				.afterQuery((context, rows) => {
					if (failTransformation && context.table === 'source')
						throw transformationFailure;
					if (context.table === 'source')
						reads.push([
							'after',
							context.sql,
							context.parameters,
							context.intent.from,
							context.intent.select,
							rows,
						]);
				})
				.onError((context) => {
					received.push(context.error);
					const error = context.error as Error & {
						code?: string;
						position?: string;
					};
					errors.push([context.sql, error.code, error.position, context.phase]);
				});
			const db = createOrm({
				schema: model,
				hooks,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
			}).withSchema(scope);
			const client = await pool.connect();
			const connection = (client as PoolClient & { connection: Connection })
				.connection;
			const parse = vi.spyOn(connection, 'parse');
			const originalBind = connection.bind.bind(connection);
			const bind = vi.spyOn(connection, 'bind');
			const describe = vi.spyOn(connection, 'describe');
			const execute = vi.spyOn(connection, 'execute');
			const completed: string[] = [];
			const onComplete = (command: { text: string }) =>
				completed.push(command.text);
			connection.on('commandComplete', onComplete);
			const resetWire = () => {
				completed.length = 0;
				for (const spy of [parse, bind, describe, execute]) spy.mockClear();
			};
			const frameCounts = () =>
				[parse, bind, describe, execute].map((spy) => spy.mock.calls.length);
			client.release();
			const saved = () =>
				db.nql`source | select id, tags | bind saved
update audit set label = 'touched' where id = 1 | select id | bind written
saved | select id`.all();
			const projected = { type: 'fields', fields: ['id', 'tags'] };
			try {
				await pool.query('SET array_nulls TO on');
				resetWire();
				const ordinary = db.select('source').columns(['id', 'tags']);
				const compiled = ordinary.dump();
				await expect(ordinary.all()).resolves.toStrictEqual([
					{ id: 1, tags: ['original'] },
				]);
				expect(reads).toStrictEqual([
					[
						'observe',
						compiled.sql,
						compiled.params,
						'source',
						projected,
						[{ id: 1, tags: ['original'] }],
					],
					[
						'after',
						compiled.sql,
						compiled.params,
						'source',
						projected,
						[{ id: 1, tags: ['original'] }],
					],
				]);
				const parsed = () => parse.mock.calls.map(([message]) => message.text);
				const guardedInput =
					'array_cat: SQL NULL cells were bound as text; array_nulls must be on';
				expect(parsed()[2]).toContain(guardedInput);
				expect(frameCounts()).toStrictEqual([3, 2, 3, 2]);
				expect(
					bind.mock.calls.map(([settings]) => settings?.values),
				).toStrictEqual([[], [['fallback', null], 0]]);
				expect(completed).toStrictEqual(['SELECT 1', 'SELECT 1']);
				reads.length = 0;
				resetWire();
				await expect(saved()).resolves.toStrictEqual([{ id: 1 }]);
				expect(parsed()[0]).toContain('__dbsp_binding_cells');
				expect(parsed()[1]).toContain('pg_catalog.pg_type');
				expect(parsed()[2]).toContain(guardedInput);
				expect(frameCounts()).toStrictEqual([5, 4, 5, 4]);
				expect(completed).toStrictEqual([
					'BEGIN',
					'SELECT 1',
					'SELECT 1',
					'UPDATE 1',
					'SELECT 1',
					'COMMIT',
				]);
				expect(reads).toStrictEqual([
					[
						'observe',
						parsed()[2],
						[['fallback', null], 0],
						'source',
						projected,
						[{ id: 1, tags: ['original'] }],
					],
					[
						'after',
						parsed()[2],
						[['fallback', null], 0],
						'source',
						projected,
						[{ id: 1, tags: ['original'] }],
					],
				]);
				await pool.query('SET array_nulls TO off');
				resetWire();
				await expect(rejection(saved())).resolves.toMatchObject({
					code: '22P02',
				});
				expect(errors.splice(0)).toStrictEqual([
					[parsed()[2], '22P02', undefined, 'execute'],
				]);
				await pool.query('SET array_nulls TO on');
				parse.mockClear();
				await expect(
					rejection(
						db.nql`missing | select id, tags | bind saved
update audit set label = 'touched' where id = 1 | select id | bind written
saved | select id`.all(),
					),
				).resolves.toMatchObject({ code: '42P01' });
				const missingErrors = errors.splice(0);
				expect(missingErrors).toHaveLength(1);
				const [failedSql, code, position, phase] = missingErrors[0]!;
				expect([failedSql, code, phase]).toStrictEqual([
					parsed()[0],
					'42P01',
					'execute',
				]);
				expect(failedSql?.slice(Number(position) - 1)).toMatch(
					new RegExp(`^${scope}\\.missing\\b`),
				);

				parse.mockClear();
				bind.mockClear();
				bind.mockImplementationOnce((config, more) =>
					originalBind(
						{ ...config, values: ['unexpected catalog bind'] },
						more,
					),
				);
				await expect(rejection(saved())).resolves.toMatchObject({
					code: '08P01',
				});
				expect(bind.mock.calls[0]?.[0]?.values).toStrictEqual([]);
				expect(parsed()[1]).toContain('pg_catalog.pg_type');
				expect(errors.splice(0)).toStrictEqual([
					[parsed()[1], '08P01', undefined, 'execute'],
				]);
				parse.mockClear();
				const rejectedTypeList = vi.fn((row: { fields: (string | null)[] }) => {
					row.fields[0] = 'invalid array types';
				});
				connection.prependOnceListener('dataRow', rejectedTypeList);
				try {
					await expect(rejection(saved())).resolves.toBeInstanceOf(Error);
					expect(rejectedTypeList).toHaveBeenCalledTimes(1);
					expect(errors.splice(0)).toStrictEqual([
						[parsed()[0], undefined, undefined, 'execute'],
					]);
					expect(parsed()).toHaveLength(2);
				} finally {
					connection.removeListener('dataRow', rejectedTypeList);
				}
				const invalidValue = new Error('parameter cannot be serialized');
				const serialize = vi.fn(() => {
					throw invalidValue;
				});
				resetWire();
				await expect(
					rejection(
						db.nql`source | where id = ${{ toPostgres: serialize }} | select id, tags | bind saved
update audit set label = 'touched' where id = 1 | select id | bind written
saved | select id`.all(),
					),
				).resolves.toBe(invalidValue);
				expect(serialize).toHaveBeenCalledTimes(1);
				expect(parsed()).toHaveLength(3);
				expect(parsed()[2]).toContain(guardedInput);
				expect(errors.splice(0)).toStrictEqual([
					[parsed()[0], undefined, undefined, 'execute'],
				]);
				resetWire();
				failTransformation = true;
				await expect(rejection(saved())).resolves.toBe(transformationFailure);
				failTransformation = false;
				expect(completed).toContain('SELECT 1');
				expect(parsed()[2]).toContain(guardedInput);
				expect(errors.splice(0)).toStrictEqual([
					[parsed()[2], undefined, undefined, 'afterQuery'],
				]);
				await pool.query('SET array_nulls TO off');
				resetWire();
				await expect(rejection(ordinary.all())).resolves.toMatchObject({
					code: '22P02',
				});
				expect(frameCounts()).toStrictEqual([3, 2, 3, 2]);
				expect(completed).toStrictEqual(['SELECT 1']);
				expect(errors.splice(0)).toStrictEqual([
					[compiled.sql, '22P02', undefined, 'execute'],
				]);
			} finally {
				connection.removeListener('commandComplete', onComplete);
				parse.mockRestore();
				bind.mockRestore();
				describe.mockRestore();
				execute.mockRestore();
			}
		} finally {
			await pool.query(
				`RESET array_nulls; DROP SCHEMA IF EXISTS ${scope} CASCADE`,
			);
			await pool.end();
		}
	});

	it('retains a described array assignment guard inside captured RETURNING', async () => {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const scope = 'array_binding_guarded_returning';
		try {
			await pool.query(`CREATE SCHEMA ${scope};
				CREATE DOMAIN ${scope}.array_type AS text[];
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, tags text[], side ${scope}.array_type);
				CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, tags text[]);
				INSERT INTO ${scope}.source VALUES (1, '[0:0]={red}', '{old}'); SET array_nulls TO on`);
			const id = { type: 'integer', primaryKey: true } as const;
			const tags = { type: 'text', dbType: 'text[]' } as const;
			const side = { type: 'text', dbType: `${scope}.array_type` } as const;
			const model = schema({
				source: { id, tags, side },
				copied: { id, tags },
			});
			const writes: unknown[] = [];
			const hooks = createHookManager().observeAfterMutation(({ sql }) => {
				writes.push(sql);
			});
			const db = createOrm({
				schema: model,
				hooks,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
			}).withSchema(scope);
			const client = await pool.connect();
			const connection = (client as PoolClient & { connection: Connection })
				.connection;
			const parse = vi.spyOn(connection, 'parse');
			client.release();
			try {
				const write = () =>
					db.nql`update source set side = ${['ok', null]} where id = 1 | select id, tags | bind saved
insert into copied from saved | select id`.all();
				const guard =
					"column 'side': SQL NULL cells were bound as text; array_nulls must be on; array length 2";
				await expect(write()).resolves.toStrictEqual([{ id: 1 }]);
				expect(parse.mock.calls.map(([message]) => message.text)).toStrictEqual(
					[
						expect.stringContaining(`UPDATE ${scope}.source SET side = $1`),
						expect.stringContaining(
							'WITH RECURSIVE resolved(input_oid, oid, typbasetype, typsubscript)',
						),
						expect.stringContaining(
							"column ''side'': SQL NULL cells were bound as text; array_nulls must be on",
						),
						expect.stringContaining(`INSERT INTO ${scope}.copied`),
					],
				);
				expect(writes).toStrictEqual(
					[2, 3].map((index) => parse.mock.calls[index]?.[0].text),
				);
				expect(
					(await pool.query(`SELECT side::text FROM ${scope}.source`)).rows,
				).toStrictEqual([{ side: '{ok,NULL}' }]);
				await pool.query(
					`TRUNCATE ${scope}.copied; UPDATE ${scope}.source SET side = '{old}'; SET array_nulls TO off`,
				);
				parse.mockClear();
				await expect(write()).rejects.toMatchObject({
					code: '22P02',
					message: expect.stringContaining(guard),
				});
				expect(parse.mock.calls).toHaveLength(3);
				expect(
					(await pool.query(`SELECT side::text FROM ${scope}.source`)).rows,
				).toStrictEqual([{ side: '{old}' }]);
				expect(
					(await pool.query(`SELECT id FROM ${scope}.copied`)).rows,
				).toStrictEqual([]);
			} finally {
				parse.mockRestore();
			}
		} finally {
			await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
			await pool.end();
		}
	});

	it('reports logical mutation counts and delivers native rewrite-rule refusals', async () => {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const scope = 'array_binding_rewrite_rules';
		let metadata: ReturnType<typeof observeMutationMetadata> | undefined;
		try {
			await pool.query(`CREATE SCHEMA ${scope};
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, tags text[]);
				CREATE TABLE ${scope}.guarded(id integer PRIMARY KEY, label text, tags text[]);
				CREATE TABLE ${scope}.audit(id integer PRIMARY KEY, label text);
				CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, tags text[]);
				INSERT INTO ${scope}.source VALUES (1, '{a}');
				INSERT INTO ${scope}.guarded VALUES (1, 'old', '{b}');
				INSERT INTO ${scope}.audit VALUES (1, 'old');
				CREATE RULE instead_insert AS ON DELETE TO ${scope}.source DO INSTEAD
					INSERT INTO ${scope}.source VALUES (2, OLD.tags) RETURNING id, tags;
				CREATE RULE also_insert AS ON UPDATE TO ${scope}.guarded DO ALSO
					INSERT INTO ${scope}.audit VALUES (2, 'from rule')`);
			const deleting = await pool.query(
				`DELETE FROM ${scope}.source WHERE id=1 RETURNING id, tags`,
			);
			expect([
				deleting.command,
				deleting.rowCount,
				deleting.rows,
			]).toStrictEqual(['DELETE', 0, [{ id: 2, tags: ['a'] }]]);
			await pool.query(
				`TRUNCATE ${scope}.source; INSERT INTO ${scope}.source VALUES (1, '{a}')`,
			);
			const id = { type: 'integer', primaryKey: true } as const;
			const tags = { type: 'text', dbType: 'text[]' } as const;
			const model = schema({
				source: { id, tags },
				guarded: { id, label: 'text', tags },
				copied: { id, tags },
				audit: { id, label: 'text' },
			});
			const counted: unknown[] = [];
			const failures: unknown[] = [];
			const substitute = new Error('propagated rule rejection');
			let replaceFailure = false;
			const hooks = createHookManager()
				.observeAfterMutation((context, rows) => {
					if (context.table === 'source')
						counted.push([context.operation, context.affectedRows, rows]);
				})
				.onError((context) => {
					if (context.table === 'guarded') {
						failures.push((context.error as Error & { code?: string }).code);
						if (replaceFailure) return substitute;
					}
				});
			const adapter = createPgAdapter(pool, {
				model: model.model,
				schemaName: scope,
			});
			const db = createOrm({
				schema: model,
				hooks,
				adapter,
			}).withSchema(scope);
			metadata = observeMutationMetadata((sql) =>
				sql.startsWith(`DELETE FROM ${scope}.source`),
			);
			await expect(
				db.nql`delete from source where id = 1 | select id, tags | bind saved
insert into copied from saved | select id`.all(),
			).resolves.toStrictEqual([{ id: 2 }]);
			expect(counted).toStrictEqual([['delete', 1, [{ id: 2, tags: ['a'] }]]]);
			expect(metadata.commands).toStrictEqual([['DELETE', 1]]);
			expect(
				(await pool.query(`SELECT id FROM ${scope}.source ORDER BY id`)).rows,
			).toStrictEqual([{ id: 1 }, { id: 2 }]);
			await expect(
				db.nql`delete from source where id = -1 | select id, tags | bind saved
insert into copied from saved | select id`.all(),
			).resolves.toStrictEqual([]);
			expect(counted.at(-1)).toStrictEqual(['delete', 0, []]);
			expect(metadata.commands).toStrictEqual([
				['DELETE', 1],
				['DELETE', 0],
			]);
			const client = await pool.connect();
			const sent = vi.spyOn(client, 'query');
			client.release();
			metadata.restore();
			metadata = observeMutationMetadata(
				(sql) => sql.includes('ON CONFLICT (id) DO NOTHING'),
				{
					name: 'saved',
					schema: {
						columns: ['id', 'tags'],
						columnTypes: {
							tags: {
								kind: 'column',
								type: 'text',
								originalDbType: 'text[]',
							},
						},
					},
				},
			);
			const conflict = (insertId: number) =>
				db
					.upsert('source')
					.values({ id: insertId })
					.onConflict(['id'])
					.doNothing()
					.returning(['id', 'tags'])
					.execute();
			try {
				await expect(conflict(1)).resolves.toStrictEqual([]);
				await expect(conflict(3)).resolves.toStrictEqual([
					{ id: 3, tags: null },
				]);
				expect(metadata.commands).toStrictEqual([
					['INSERT', 0],
					['INSERT', 1],
				]);
				const wrapped = sent.mock.calls.flatMap(([query]) => {
					const sql = submittedSql(query);
					return sql?.includes('ON CONFLICT') ? [sql] : [];
				});
				expect(wrapped).toStrictEqual([
					expect.stringMatching(/^WITH nql_binding_returned AS \(INSERT/),
					expect.stringMatching(/^WITH nql_binding_returned AS \(INSERT/),
				]);
			} finally {
				sent.mockRestore();
			}
			await expect(
				db.nql`update guarded set label = 'ordinary' where id = 1 | select id`.all(),
			).resolves.toStrictEqual([{ id: 1 }]);
			expect(
				(await pool.query(`SELECT id, label FROM ${scope}.audit ORDER BY id`))
					.rows,
			).toStrictEqual([
				{ id: 1, label: 'old' },
				{ id: 2, label: 'from rule' },
			]);
			await pool.query(
				`DELETE FROM ${scope}.audit WHERE id = 2; TRUNCATE ${scope}.copied`,
			);
			const captured = () =>
				db.nql`update audit set label = 'earlier' where id = 1 | select id | bind written
update guarded set label = 'touched' where id = 1 | select id, tags | bind saved
insert into copied from saved | select id`.all();
			await expect(captured()).rejects.toMatchObject({
				code: '0A000',
				message:
					'DO ALSO rules are not supported for data-modifying statements in WITH',
			});
			expect(failures).toStrictEqual(['0A000']);
			replaceFailure = true;
			await expect(captured()).rejects.toBe(substitute);
			expect(failures).toStrictEqual(['0A000', '0A000']);
			expect(
				(await pool.query(`SELECT id, label FROM ${scope}.audit ORDER BY id`))
					.rows,
			).toStrictEqual([{ id: 1, label: 'old' }]);
			expect(
				(await pool.query(`SELECT id, label FROM ${scope}.guarded`)).rows,
			).toStrictEqual([{ id: 1, label: 'ordinary' }]);
			expect(
				(await pool.query(`SELECT id FROM ${scope}.copied`)).rows,
			).toStrictEqual([]);
		} finally {
			metadata?.restore();
			await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
			await pool.end();
		}
	});

	it('keeps the original parameterized source WITH inside a captured INSERT', async () => {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const scope = 'array_binding_inner_with';
		try {
			await pool.query(`CREATE SCHEMA ${scope};
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, tags text[]);
				CREATE TABLE ${scope}.stage(id integer PRIMARY KEY, tags text[]);
				CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, tags text[]);
				INSERT INTO ${scope}.source VALUES (1, '[1:1]={first}'), (2, '[0:0]={second}')`);
			const id = { type: 'integer', primaryKey: true } as const;
			const tags = { type: 'text', dbType: 'text[]' } as const;
			const model = schema({
				source: { id, tags },
				stage: { id, tags },
				copied: { id, tags },
			});
			const db = createOrm({
				schema: model,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
			}).withSchema(scope);
			const client = await pool.connect();
			const sent = vi.spyOn(client, 'query');
			client.release();
			try {
				await expect(
					db.nql`source | where id = ${2} | select id, tags | bind chosen
insert into stage from chosen | select id, tags | bind staged
insert into copied from staged | select id`.all(),
				).resolves.toStrictEqual([{ id: 2 }]);
				const stage = statementCalls(sent.mock.calls).filter(
					([text]) =>
						typeof text === 'string' &&
						text.includes(`INSERT INTO ${scope}.stage`),
				);
				expect(stage).toStrictEqual([
					[expect.stringMatching(/^WITH nql_binding_returned AS \(WITH /), [2]],
				]);
				expect(
					(await pool.query(`SELECT id, tags::text FROM ${scope}.copied`)).rows,
				).toStrictEqual([{ id: 2, tags: '[0:0]={second}' }]);
			} finally {
				sent.mockRestore();
			}
		} finally {
			await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
			await pool.end();
		}
	});

	it('keeps a JSON null apart from SQL NULL in a materialized binding (#1633)', async () => {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const scope = 'json_null_binding';
		try {
			await pool.query(`CREATE SCHEMA ${scope};
				CREATE DOMAIN ${scope}.payload AS jsonb;
				CREATE DOMAIN ${scope}.padded AS json CHECK (VALUE::text = ' null ');
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, label text, scalar jsonb, plain json, dom ${scope}.payload, pad ${scope}.padded, big bigint, tags text[]);
				CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, scalar jsonb, plain json, dom ${scope}.payload, pad ${scope}.padded, big bigint, tags text[]);
				INSERT INTO ${scope}.source VALUES
					(1, 'old', 'null', 'null', 'null', ' null ', 1, '{a,NULL}'),
					(2, 'old', NULL, NULL, NULL, NULL, NULL, NULL),
					(3, 'old', '{"a":null}', '"null"', '[null]', NULL, 3, '{}'),
					(4, 'old', 'null', NULL, NULL, ' null ', 4, '{b}')`);
			const cells = {
				id: { type: 'integer', primaryKey: true },
				scalar: { type: 'jsonb', nullable: true },
				plain: { type: 'json', nullable: true },
				dom: { type: 'jsonb', dbType: `${scope}.payload`, nullable: true },
				pad: { type: 'json', dbType: `${scope}.padded`, nullable: true },
				big: { type: 'bigint', js: 'bigint', nullable: true },
				tags: { type: 'text', dbType: 'text[]', nullable: true },
			} as const;
			const model = schema({
				source: { ...cells, label: 'text' },
				copied: cells,
			});
			let observed: unknown[] = [];
			const db = createOrm({
				schema: model,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
				hooks: createHookManager()
					.afterQuery((ctx, rows) => {
						if (ctx.table === 'source' && Array.isArray(rows))
							observed.push(...rows);
						return rows;
					})
					.afterMutation((ctx, rows) => {
						if (ctx.table === 'source' && Array.isArray(rows))
							observed.push(...rows);
						return rows;
					}),
			}).withSchema(scope);
			const stored = [
				{ id: 1, scalar: 'null', plain: 'null', dom: 'null', pad: ' null ' },
				{ id: 2, scalar: null, plain: null, dom: null, pad: null },
				{
					id: 3,
					scalar: '{"a": null}',
					plain: '"null"',
					dom: '[null]',
					pad: null,
				},
				{ id: 4, scalar: 'null', plain: null, dom: null, pad: ' null ' },
			];
			// The public decoder gives null for both.
			const decoded = [
				{ id: 1, scalar: null, plain: null, dom: null, pad: null },
				{ id: 2, scalar: null, plain: null, dom: null, pad: null },
				{ id: 3, scalar: { a: null }, plain: 'null', dom: [null], pad: null },
				{ id: 4, scalar: null, plain: null, dom: null, pad: null },
			];
			const byId = (rows: readonly unknown[]) =>
				[...(rows as { id: number }[])].sort((a, b) => a.id - b.id);
			const copied = async () =>
				(
					await pool.query(
						`SELECT id, scalar::text, plain::text, dom::text, pad::text FROM ${scope}.copied ORDER BY id`,
					)
				).rows;

			const returned =
				await db.nql`source | select id, scalar, plain, dom, pad | order by id | bind saved
update source set label = ${'touched'} where id = ${1} | select id | bind touched
insert into copied from saved | select id, scalar, plain, dom, pad`.all();
			expect(await copied()).toStrictEqual(stored);
			expect(byId(returned)).toStrictEqual(decoded);
			expect(observed).toStrictEqual([...decoded, { id: 1 }]);

			await pool.query(`TRUNCATE ${scope}.copied`);
			observed = [];
			await db.nql`update source set label = ${'touched'} where id > ${0} | select id, scalar, plain, dom, pad | bind saved
insert into copied from saved | select id`.all();
			expect(await copied()).toStrictEqual(stored);
			expect(byId(observed)).toStrictEqual(decoded);

			await pool.query(`TRUNCATE ${scope}.copied`);
			await db.nql`source | select id, scalar, plain, dom, pad, big, tags | order by id | bind saved
update source set label = ${'touched'} where id = ${1} | select id | bind touched
insert into copied from saved | select id`.all();
			expect(await copied()).toStrictEqual(stored);
			expect(
				(
					await pool.query(
						`SELECT big::text, tags::text FROM ${scope}.copied ORDER BY id`,
					)
				).rows,
			).toStrictEqual([
				{ big: '1', tags: '{a,NULL}' },
				{ big: null, tags: null },
				{ big: '3', tags: '{}' },
				{ big: '4', tags: '{b}' },
			]);

			expect(
				await db.nql`update source set label = ${'touched'} where id > ${0} | select id, scalar | bind saved
saved | where scalar is null | select id`.all(),
			).toStrictEqual([{ id: 2 }]);
		} finally {
			await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
			await pool.end();
		}
	});

	it.each([
		{ format: 'text', binary: false },
		{ format: 'binary', binary: true },
	])(
		'stores what PostgreSQL returned, whatever a configured decoder gives, on a $format pool (#1633)',
		async ({ format, binary }) => {
			const selected = vi.fn();
			const options: NonNullable<ConstructorParameters<typeof Pool>[0]> & {
				binary: boolean;
			} = {
				connectionString: process.env.DATABASE_URL,
				max: 1,
				binary,
				types: {
					getTypeParser(oid, requested) {
						const jsonb = Number(oid) === 3802;
						const text = Number(oid) === 25;
						if (
							(!jsonb && !text && Number(oid) !== 114) ||
							requested !== 'text'
						)
							return types.getTypeParser(oid, requested);
						selected(Number(oid));
						return (cell: string) => {
							if (text) return cell === 'null' ? null : cell;
							const value = JSON.parse(cell);
							if (value === null) {
								if (jsonb) return undefined;
								return cell === ' null ' ? null : { empty: true };
							}
							if (value.redacted) return null;
							return value.hidden ? undefined : value;
						};
					},
				},
			};
			const pool = new Pool(options);
			const scope = `json_null_${format}_decoder`;
			try {
				await pool.query(`CREATE SCHEMA ${scope};
				CREATE DOMAIN ${scope}.padded AS json CHECK (VALUE::text = ' null ');
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, label text, scalar jsonb, plain json, pad ${scope}.padded, note text);
				CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, scalar jsonb, plain json, pad ${scope}.padded, note text);
				INSERT INTO ${scope}.source VALUES
					(1, 'old', 'null', 'null', ' null ', 'null'),
					(2, 'old', '{"redacted":true}', '{"redacted":true}', NULL, 'kept'),
					(3, 'old', '{"hidden":true}', '{"hidden":true}', NULL, NULL),
					(4, 'old', NULL, NULL, NULL, NULL)`);
				const cells = {
					id: { type: 'integer', primaryKey: true },
					scalar: { type: 'jsonb', nullable: true },
					plain: { type: 'json', nullable: true },
					pad: { type: 'json', dbType: `${scope}.padded`, nullable: true },
					note: { type: 'text', nullable: true },
				} as const;
				const model = schema({
					source: { ...cells, label: 'text' },
					copied: cells,
				});
				const observed: unknown[] = [];
				const db = createOrm({
					schema: model,
					adapter: createPgAdapter(pool, {
						model: model.model,
						schemaName: scope,
					}),
					hooks: createHookManager().afterMutation((ctx, rows) => {
						if (ctx.table === 'source' && Array.isArray(rows))
							observed.push(...rows);
						return rows;
					}),
				}).withSchema(scope);
				const decoded = [
					{
						id: 1,
						scalar: undefined,
						plain: { empty: true },
						pad: null,
						note: null,
					},
					{ id: 2, scalar: null, plain: null, pad: null, note: 'kept' },
					{
						id: 3,
						scalar: undefined,
						plain: undefined,
						pad: null,
						note: null,
					},
					{ id: 4, scalar: null, plain: null, pad: null, note: null },
				];
				const byId = (rows: readonly unknown[]) =>
					[...(rows as { id: number }[])].sort((a, b) => a.id - b.id);

				const ordinary =
					await db.nql`update source set label = ${'touched'} where id > ${0} | select id, scalar, plain, pad, note`.all();
				expect(byId(ordinary)).toStrictEqual(decoded);

				observed.length = 0;
				selected.mockClear();
				await db.nql`update source set label = ${'touched'} where id > ${0} | select id, scalar, plain, pad, note | bind saved
insert into copied from saved | select id`.all();
				expect(new Set(selected.mock.calls.flat())).toStrictEqual(
					new Set([25, 114, 3802]),
				);
				expect(byId(observed)).toStrictEqual(decoded);
				expect(
					(
						await pool.query(
							`SELECT id, scalar::text::varchar AS scalar, plain::jsonb::text::varchar AS plain, pad::text = ' null ' AS padded, note::varchar AS note FROM ${scope}.copied ORDER BY id`,
						)
					).rows,
				).toStrictEqual([
					{
						id: 1,
						scalar: 'null',
						plain: 'null',
						padded: true,
						note: 'null',
					},
					{
						id: 2,
						scalar: '{"redacted": true}',
						plain: '{"redacted": true}',
						padded: null,
						note: 'kept',
					},
					{
						id: 3,
						scalar: '{"hidden": true}',
						plain: '{"hidden": true}',
						padded: null,
						note: null,
					},
					{ id: 4, scalar: null, plain: null, padded: null, note: null },
				]);
			} finally {
				await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
				await pool.end();
			}
		},
	);

	it.each([
		{ kind: 'a JSON null', slug: 'json', cells: { scalar: null } },
		{ kind: 'an array', slug: 'array', cells: { tags: ['a'] } },
		{ kind: 'both', slug: 'both', cells: { scalar: null, tags: ['a'] } },
	])(
		'copies a returned binding row holding $kind like any other document',
		async ({ slug, cells: held }) => {
			const pool = new Pool({
				connectionString: process.env.DATABASE_URL,
				max: 1,
			});
			const scope = `binding_row_document_${slug}`;
			try {
				await pool.query(`CREATE SCHEMA ${scope};
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, label text, scalar jsonb, tags text[]);
				CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, scalar jsonb, tags text[]);
				CREATE TABLE ${scope}.audit(id integer PRIMARY KEY, meta jsonb);
				INSERT INTO ${scope}.source VALUES (1, 'old', 'null', '{a}')`);
				const cells = {
					id: { type: 'integer', primaryKey: true },
					scalar: { type: 'jsonb', nullable: true },
					tags: { type: 'text', dbType: 'text[]', nullable: true },
				} as const;
				const model = schema({
					source: { ...cells, label: 'text' },
					copied: cells,
					audit: { id: cells.id, meta: 'jsonb' },
				});
				let saved: { id: number } | undefined;
				let edited: { id: number } | undefined;
				const rejected = new Error('rejected hook');
				const caught: unknown[] = [];
				const db = createOrm({
					schema: model,
					adapter: createPgAdapter(pool, {
						model: model.model,
						schemaName: scope,
					}),
					onHookError: (error) => {
						caught.push(error);
						return 'continue';
					},
					hooks: createHookManager()
						.afterMutation((ctx, rows) => {
							if (ctx.table === 'source' && Array.isArray(rows))
								saved = rows[0] as { id: number };
							return rows;
						})
						.beforeMutation((ctx) => {
							if (ctx.table !== 'audit') return;
							edited = (ctx.data as { meta: { id: number } }).meta;
							edited.id = 99;
							throw rejected;
						}),
				}).withSchema(scope);
				const statements = {
					json: () => db.nql`update source set label = ${'touched'} where id > ${0} | select id, scalar | bind saved
insert into copied from saved | select id`,
					array:
						() => db.nql`update source set label = ${'touched'} where id > ${0} | select id, tags | bind saved
insert into copied from saved | select id`,
					both: () => db.nql`update source set label = ${'touched'} where id > ${0} | select id, scalar, tags | bind saved
insert into copied from saved | select id`,
				};
				await statements[slug as keyof typeof statements]().all();
				expect(
					(
						await pool.query(
							`SELECT id, scalar::text, tags::text FROM ${scope}.copied`,
						)
					).rows,
				).toStrictEqual([
					{
						id: 1,
						scalar: 'scalar' in held ? 'null' : null,
						tags: 'tags' in held ? '{a}' : null,
					},
				]);
				await db
					.insert('audit')
					.values({ id: 1, meta: saved ?? null })
					.execute();
				expect(caught).toStrictEqual([rejected]);
				expect(edited).toStrictEqual({ id: 99, ...held });
				expect(saved).toStrictEqual({ id: 1, ...held });
				expect(
					(await pool.query(`SELECT meta FROM ${scope}.audit`)).rows,
				).toStrictEqual([{ meta: { id: 1, ...held } }]);
			} finally {
				await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
				await pool.end();
			}
		},
	);

	it('keeps ordinary array queries on their existing SQL and decoder', async () => {
		const parser = vi.fn((_text: string) => ['decoded by application']);
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
			types: {
				getTypeParser(oid, format) {
					return Number(oid) === 1009 && format === 'text'
						? parser
						: types.getTypeParser(oid, format);
				},
			},
		});
		const scope = 'array_binding_ordinary_result';
		let sent: ReturnType<typeof vi.spyOn> | undefined;
		try {
			await pool.query(`CREATE SCHEMA ${scope};
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, tags text[]);
				INSERT INTO ${scope}.source VALUES (1, '[0:0]={abc}'), (2, NULL)`);
			const model = schema({
				source: {
					id: { type: 'integer', primaryKey: true },
					tags: { type: 'text', dbType: 'text[]' },
				},
			});
			const db = createOrm({
				schema: model,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
			}).withSchema(scope);
			const client = await pool.connect();
			sent = vi.spyOn(client, 'query');
			client.release();
			expect(
				await db.select('source').columns(['id', 'tags']).orderBy('id').all(),
			).toStrictEqual([
				{ id: 1, tags: ['decoded by application'] },
				{ id: 2, tags: null },
			]);
			expect(parser.mock.calls).toStrictEqual([['[0:0]={abc}']]);
			expect(statementCalls(sent.mock.calls)).toStrictEqual([
				[
					`SELECT source.id, source.tags FROM ${scope}.source ORDER BY source.id ASC`,
					[],
				],
			]);
			expect(sent.mock.calls[0]?.[0]).not.toBeInstanceOf(Query);
		} finally {
			sent?.mockRestore();
			await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
			await pool.end();
		}
	});

	it('keeps private array cells by output position and submits one producer statement', async () => {
		const selected = vi.fn();
		const parser = vi.fn((text: string) =>
			text === '[0:0]={first}' ? null : ['decoded by application'],
		);
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
			types: {
				getTypeParser(oid, format) {
					selected(oid, format);
					return Number(oid) === 1009 && format === 'text'
						? parser
						: types.getTypeParser(oid, format);
				},
			},
		});
		const scope = 'array_binding_positions';
		try {
			await pool.query(`CREATE SCHEMA ${scope};
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, label text, first_cell text[], second_cell text[], amounts numeric[]);
				CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, a text[], b text[]);
				CREATE TABLE ${scope}.distinct_copy(amounts numeric[]);
				INSERT INTO ${scope}.source VALUES
					(1, 'old', '[0:0]={first}', '[-1:-1]={second}', '{1.0}'),
					(2, 'old', '{}', '{}', '{1.00}')`);
			const id = { type: 'integer', primaryKey: true } as const;
			const cell = { type: 'text', dbType: 'text[]' } as const;
			const model = schema({
				source: {
					id,
					label: 'text',
					first_cell: cell,
					second_cell: cell,
					amounts: { type: 'decimal', dbType: 'numeric[]' },
				},
				copied: { id, a: cell, b: cell },
				distinct_copy: { amounts: { type: 'decimal', dbType: 'numeric[]' } },
			});
			const hookRows: unknown[] = [];
			const readHookRows: unknown[] = [];
			const hooks = createHookManager()
				.afterMutation((context, rows) => {
					if (context.table !== 'source') return;
					hookRows.push(structuredClone(rows));
					const first = rows[0] as { id?: number; b?: string[] } | undefined;
					if (first?.id !== undefined) first.id = 99;
					first?.b?.push('changed by hook');
				})
				.afterQuery((context, rows) => {
					if (context.table !== 'source') return;
					readHookRows.push(structuredClone(rows));
					const first = (rows as readonly { id?: number; b?: string[] }[])[0];
					if (first?.id !== undefined) first.id = 99;
					first?.b?.push('changed by hook');
				});
			const db = createOrm({
				schema: model,
				hooks,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
			}).withSchema(scope);
			const client = await pool.connect();
			const connection = (client as PoolClient & { connection: Connection })
				.connection;
			const parse = vi.spyOn(connection, 'parse');
			const describe = vi.spyOn(connection, 'describe');
			const bind = vi.spyOn(connection, 'bind');
			const execute = vi.spyOn(connection, 'execute');
			const flush = vi.spyOn(connection, 'flush');
			const queries = vi.spyOn(connection, 'query');
			const submitted = vi.spyOn(client, 'query');
			const frames = [parse, describe, bind, execute, flush, queries];
			client.release();
			const frameCounts = () => frames.map((spy) => spy.mock.calls.length);
			const clear = () => {
				for (const spy of [...frames, submitted, selected, parser])
					spy.mockClear();
			};
			const stored = async () =>
				(await pool.query(`SELECT id, a::text, b::text FROM ${scope}.copied`))
					.rows;
			const parsedCells = [['[0:0]={first}'], ['[-1:-1]={second}']];
			const publicRows = [{ id: 1, a: null, b: ['decoded by application'] }];
			try {
				await db.nql`update source set label = 'touched' where id = 1 | select id | bind saved
saved | select id`.all();
				expect(frameCounts()).toStrictEqual([2, 2, 2, 2, 0, 2]);
				expect(parse.mock.calls.map(([message]) => message.text)).toStrictEqual(
					[
						`UPDATE ${scope}.source SET label = $1 WHERE source.id = $2 RETURNING source.id AS id`,
						'WITH saved(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL SELECT nql_binding_input.c0 AS c0 FROM pg_catalog.json_to_recordset(CAST($1 AS pg_catalog.json)) AS nql_binding_input(c0 integer)) SELECT saved.id FROM saved',
					],
				);
				expect(
					bind.mock.calls.map(([message]) => message?.values),
				).toStrictEqual([['touched', 1], ['[{"c0":"1"}]']]);
				expect(parser).not.toHaveBeenCalled();
				expect(
					submitted.mock.calls.some(
						([query]: readonly unknown[]) => query instanceof Query,
					),
				).toBe(false);
				clear();
				await db.nql`update source set label = 'touched' where id = 1 | select id, first_cell as a, second_cell as b | bind saved
insert into copied from saved | select id`.all();
				expect(frameCounts()).toStrictEqual([2, 2, 2, 2, 0, 2]);
				expect(hookRows).toStrictEqual([[{ id: 1 }], publicRows]);
				expect(parser.mock.calls).toStrictEqual(parsedCells);
				expect(selected.mock.calls).toStrictEqual([
					[23, 'text'],
					[1009, 'text'],
					[1009, 'text'],
					[23, 'text'],
				]);
				expect(await stored()).toStrictEqual([
					{ id: 1, a: '[0:0]={first}', b: '[-1:-1]={second}' },
				]);
				await pool.query(`TRUNCATE ${scope}.copied`);
				clear();
				await db.nql`source | where id = 1 | select id, first_cell as a, second_cell as b | bind saved
update source set label = 'snapshot' where id = 1 | select id | bind written
insert into copied from saved | select id`.all();
				expect(frameCounts()).toStrictEqual([3, 3, 3, 3, 0, 2]);
				expect(readHookRows).toStrictEqual([publicRows]);
				expect(parser.mock.calls).toStrictEqual(parsedCells);
				expect(selected.mock.calls).toStrictEqual([
					[23, 'text'],
					[1009, 'text'],
					[1009, 'text'],
					[23, 'text'],
					[23, 'text'],
				]);
				expect(await stored()).toStrictEqual([
					{ id: 1, a: '[0:0]={first}', b: '[-1:-1]={second}' },
				]);
				clear();
				await db.nql`update source set label = 'unused' where id = 1 | select first_cell | bind unused
source | select id`.all();
				expect(frameCounts()).toStrictEqual([1, 1, 1, 1, 0, 3]);
				expect(parser.mock.calls).toStrictEqual([['[0:0]={first}']]);
				expect(
					submitted.mock.calls.some(
						([query]: readonly unknown[]) => query instanceof Query,
					),
				).toBe(false);
				expect(parse.mock.calls.map(([message]) => message.text)).toStrictEqual(
					[
						`UPDATE ${scope}.source SET label = $1 WHERE source.id = $2 RETURNING source.first_cell AS first_cell`,
					],
				);
			} finally {
				for (const spy of [...frames, submitted]) spy.mockRestore();
			}
			const distinctRows =
				await db.nql`source | select distinct amounts | bind saved
update source set label = 'distinct' where id = 1 | select id | bind touched
insert into distinct_copy from saved | select amounts`.all();
			// DISTINCT keeps the text of one of the two equal values.
			expect([[{ amounts: ['1.0'] }], [{ amounts: ['1.00'] }]]).toContainEqual(
				distinctRows,
			);
			const { amounts } = distinctRows[0] as { amounts: string[] };
			const distinctStored = (
				await pool.query(`SELECT amounts::text FROM ${scope}.distinct_copy`)
			).rows;
			expect(distinctStored).toStrictEqual([{ amounts: `{${amounts[0]}}` }]);
		} finally {
			await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
			await pool.end();
		}
	});

	it('returns the exact elements of a binding and copies the arrays with their bounds', async () => {
		const pool = new Pool({ connectionString: process.env.DATABASE_URL });
		const scope = 'array_binding_exact';
		try {
			await pool.query(`CREATE SCHEMA ${scope};
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, ids bigint[], rates numeric[]);
				CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, ids bigint[], rates numeric[]);
				INSERT INTO ${scope}.source VALUES
					(1, '[0:1]={9007199254740993,NULL}', '[0:0]={1234567890.123456789010}')`);
			const cells = {
				id: { type: 'integer', primaryKey: true },
				ids: { type: 'bigint', dbType: 'int8[]' },
				rates: { type: 'decimal', dbType: 'numeric[]' },
			} as const;
			const model = schema({ source: cells, copied: cells });
			const db = createOrm({
				schema: model,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
			}).withSchema(scope);
			const row = {
				id: 1,
				ids: [9_007_199_254_740_993n, null],
				rates: ['1234567890.123456789010'],
			};
			expect(
				await db.nql`source | where id = 1 | select id, ids, rates | bind saved
insert into copied from saved | select id, ids, rates | bind written
saved | select id, ids, rates`.all(),
			).toStrictEqual([row]);
			expect(
				(
					await pool.query(
						`SELECT ids::text, rates::text FROM ${scope}.copied WHERE id = 1`,
					)
				).rows,
			).toStrictEqual([
				{
					ids: '[0:1]={9007199254740993,NULL}',
					rates: '[0:0]={1234567890.123456789010}',
				},
			]);
		} finally {
			await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
			await pool.end();
		}
	});

	it('reads an array of a binary pool with its text parser and keeps its private text cell', async () => {
		const selected = vi.fn();
		const parser = vi.fn((_value: string) => ['abc']);
		const options: NonNullable<ConstructorParameters<typeof Pool>[0]> & {
			binary: boolean;
		} = {
			connectionString: process.env.DATABASE_URL,
			max: 1,
			binary: true,
			types: {
				getTypeParser(oid, format) {
					if (Number(oid) === 1009 && format === 'text') {
						selected();
						return parser;
					}
					return types.getTypeParser(oid, format);
				},
			},
		};
		const pool = new Pool(options);
		const scope = 'array_binding_binary_result';
		try {
			await pool.query(`CREATE SCHEMA ${scope};
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, label text, tags text[]);
				CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, tags text[]);
				INSERT INTO ${scope}.source VALUES (1, 'old', '[0:0]={abc}'), (2, 'old', NULL)`);
			const id = { type: 'integer', primaryKey: true } as const;
			const tags = { type: 'text', dbType: 'text[]' } as const;
			const model = schema({
				source: { id, label: 'text', tags },
				copied: { id, tags },
			});
			const observed = vi.fn();
			const hooks = createHookManager().afterMutation((context, rows) => {
				if (context.table === 'source') observed(rows);
			});
			const db = createOrm({
				schema: model,
				hooks,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
			}).withSchema(scope);
			const ordinaryRows =
				await db.nql`update source set label = 'ordinary' where id > 0 | select id, tags`.all();
			const expected = [
				{ id: 1, tags: ['abc'] },
				{ id: 2, tags: null },
			];
			expect(ordinaryRows).toHaveLength(2);
			expect(ordinaryRows).toEqual(expect.arrayContaining(expected));
			await db.nql`update source set label = 'bound' where id > 0 | select id, tags | bind saved
insert into copied from saved | select id`.all();
			expect(observed.mock.calls).toStrictEqual([
				[expect.arrayContaining(expected)],
				[expect.arrayContaining(expected)],
			]);
			expect(observed.mock.calls.every(([rows]) => rows.length === 2)).toBe(
				true,
			);
			expect(selected).toHaveBeenCalledTimes(2);
			expect(parser.mock.calls).toStrictEqual([
				['[0:0]={abc}'],
				['[0:0]={abc}'],
			]);
			expect(
				(
					await pool.query(
						`SELECT id, tags::text FROM ${scope}.copied ORDER BY id`,
					)
				).rows,
			).toStrictEqual([
				{ id: 1, tags: '[0:0]={abc}' },
				{ id: 2, tags: null },
			]);
			selected.mockClear();
			parser.mockClear();
			await expect(
				db.nql`update source set label = 'ordinary NULL' where id = 2 | select id, tags`.all(),
			).resolves.toStrictEqual([{ id: 2, tags: null }]);
			expect(selected).toHaveBeenCalledTimes(1);
			expect(parser).not.toHaveBeenCalled();
			await pool.query(`TRUNCATE ${scope}.copied`);
			selected.mockClear();
			await expect(
				db.nql`update source set label = 'bound NULL' where id = 2 | select id, tags | bind saved
insert into copied from saved | select id`.all(),
			).resolves.toStrictEqual([{ id: 2 }]);
			expect(selected).toHaveBeenCalledTimes(1);
			expect(parser).not.toHaveBeenCalled();
			expect(
				(await pool.query(`SELECT id, tags::text FROM ${scope}.copied`)).rows,
			).toStrictEqual([{ id: 2, tags: null }]);
		} finally {
			await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
			await pool.end();
		}
	});

	it('refuses a binding producer without a readable projection before sending SQL', async () => {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const client = await pool.connect();
		const sent = vi.spyOn(client, 'query');
		try {
			const model = schema({
				source: {
					id: { type: 'integer', primaryKey: true },
					tags: { type: 'text', dbType: 'text[]' },
				},
			});
			const adapter = createPgAdapter(client, {
				model: model.model,
				borrowedClient: true,
			});
			const query = compiledQueryFromProjection({
				sql: "SELECT ARRAY['a'] AS tags",
				parameters: [],
				columnMetadata: new Map(),
			});
			const producer = {
				name: 'saved',
				schema: {
					columns: ['tags'],
					columnTypes: {
						tags: { kind: 'column', type: 'text', originalDbType: 'text[]' },
					},
				},
			} as const;
			issueValue(query, NQL_BINDING_PRODUCER, producer);
			await expect(adapter.executeWithMeta(query)).rejects.toThrow(
				'Invalid NQL binding saved.tags: cannot read PostgreSQL array text from the producer projection',
			);
			const missingTarget = finalizeEnvelope(
				fromOutputDescriptors({
					sql: 'SELECT 1 AS another_field',
					parameters: [],
					columns: ['another_field'],
					ast: {
						SelectStmt: {
							targetList: [
								{
									ResTarget: {
										name: 'another_field',
										val: parseExpression('1'),
									},
								},
							],
						},
					},
				}),
				'read',
			);
			issueValue(missingTarget, NQL_BINDING_PRODUCER, producer);
			await expect(adapter.executeWithMeta(missingTarget)).rejects.toThrow(
				'Invalid NQL binding saved.tags: cannot read PostgreSQL array text from the producer projection',
			);
			const fullWidth = [
				'tags',
				...Array.from({ length: 1663 }, (_, index) => `extra_${index}`),
			];
			const fullProjection = finalizeEnvelope(
				fromOutputDescriptors({
					sql: `SELECT ${fullWidth.map((name) => `1 AS ${name}`).join(', ')}`,
					parameters: [],
					columns: fullWidth,
					ast: {
						SelectStmt: {
							targetList: fullWidth.map((name) => ({
								ResTarget: { name, val: parseExpression('1') },
							})),
						},
					},
				}),
				'read',
			);
			issueValue(fullProjection, NQL_BINDING_PRODUCER, producer);
			await expect(adapter.executeWithMeta(fullProjection)).rejects.toThrow(
				'Invalid NQL binding saved.tags: cannot read PostgreSQL array text from the producer projection',
			);
			const calculated = finalizeEnvelope(
				fromOutputDescriptors({
					sql: "UPDATE nql_calculated_binding SET tags = tags RETURNING array_append(tags, concat('value-', nextval('pg_temp.nql_calculated_value'))) AS tags",
					parameters: [],
					columns: ['tags'],
					ast: {
						UpdateStmt: {
							relation: { relname: 'nql_calculated_binding' },
							targetList: [
								{ ResTarget: { name: 'tags', val: parseExpression('tags') } },
							],
							returningClause: {
								exprs: [
									{
										ResTarget: {
											name: 'tags',
											val: parseExpression(
												"array_append(tags, concat('value-', nextval('pg_temp.nql_calculated_value')))",
											),
										},
									},
								],
							},
						},
					},
				}),
				'write',
			);
			issueValue(calculated, NQL_BINDING_PRODUCER, producer);
			const binding = issueValue(
				{
					...producer.schema,
					rows: [{ tags: ['decoded by application'] }],
				},
				NQL_BINDING_PRODUCER,
				producer,
			);
			expect(() =>
				adapter.compile({
					query: { type: 'select', from: 'saved' },
					bindings: new Map([['saved', { type: 'select', from: 'source' }]]),
					runtimeBindings: new Map([[producer.name, binding]]),
				}),
			).toThrow(
				'Invalid NQL binding saved.tags: PostgreSQL array text evidence is missing or inconsistent',
			);
			expect(sent).not.toHaveBeenCalled();
			await client.query(
				"CREATE TEMP SEQUENCE nql_calculated_value; CREATE TEMP TABLE nql_calculated_binding(tags text[]); INSERT INTO nql_calculated_binding VALUES ('{original}')",
			);
			const result = await adapter.executeWithMeta(calculated);
			expect(result).toMatchObject({
				rows: [{ tags: ['original', 'value-1'] }],
				command: 'UPDATE',
				rowCount: 1,
			});
			const capturedBinding = issueValue(
				{
					...producer.schema,
					rows: result.rows as readonly Readonly<Record<string, unknown>>[],
				},
				NQL_BINDING_PRODUCER,
				producer,
			);
			const readBinding = adapter.compile({
				query: { type: 'select', from: 'saved' },
				bindings: new Map([['saved', { type: 'select', from: 'source' }]]),
				runtimeBindings: new Map([[producer.name, capturedBinding]]),
			});
			await expect(adapter.execute(readBinding)).resolves.toStrictEqual([
				{ tags: ['original', 'value-1'] },
			]);
			expect(
				(await client.query('SELECT last_value::int FROM nql_calculated_value'))
					.rows,
			).toStrictEqual([{ last_value: 1 }]);
			await client.query(
				'ALTER TABLE nql_calculated_binding ADD COLUMN rank integer DEFAULT 1',
			);
			const sortedProjection = (width: number) => {
				const columns = fullWidth.slice(0, width);
				const projection = finalizeEnvelope(
					fromOutputDescriptors({
						sql: `SELECT tags, ${columns
							.slice(1)
							.map((name) => `1 AS ${name}`)
							.join(', ')} FROM nql_calculated_binding ORDER BY rank`,
						parameters: [],
						columns,
						ast: {
							SelectStmt: {
								targetList: columns.map((name, index) => ({
									ResTarget: {
										name,
										val: parseExpression(index === 0 ? 'tags' : '1'),
									},
								})),
								fromClause: [
									{ RangeVar: { relname: 'nql_calculated_binding' } },
								],
								sortClause: [{ SortBy: { node: parseExpression('rank') } }],
							},
						},
					}),
					'read',
				);
				return issueValue(projection, NQL_BINDING_PRODUCER, producer);
			};
			const sorted = await adapter.executeWithMeta(sortedProjection(1662));
			expect(sorted.rows[0]).toMatchObject({ tags: ['original'] });
			expect(Object.keys(sorted.rows[0]!)).toHaveLength(1662);
			sent.mockClear();
			await expect(
				adapter.executeWithMeta(sortedProjection(1663)),
			).rejects.toThrow(
				'Invalid NQL binding saved.tags: cannot read PostgreSQL array text from the producer projection',
			);
			expect(sent).not.toHaveBeenCalled();
		} finally {
			sent.mockRestore();
			client.release();
			await pool.end();
		}
	});

	it.each(['cell', 'field'] as const)(
		'refuses the affected binding column when a result drops its array evidence (%s)',
		async (missing) => {
			const pool = new Pool({
				connectionString: process.env.DATABASE_URL,
				max: 1,
			});
			const scope = 'array_binding_incomplete_result';
			try {
				await pool.query(`CREATE SCHEMA ${scope};
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, label text, first_cell text[], second_cell text[]);
				CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, first_cell text[], second_cell text[]);
				INSERT INTO ${scope}.source VALUES (1, 'old', '[0:0]={first}', '[-1:-1]={second}')`);
				const id = { type: 'integer', primaryKey: true } as const;
				const cell = { type: 'text', dbType: 'text[]' } as const;
				const model = schema({
					source: { id, label: 'text', first_cell: cell, second_cell: cell },
					copied: { id, first_cell: cell, second_cell: cell },
				});
				const failures: unknown[] = [];
				const received: unknown[] = [];
				const hooks = createHookManager().onError((context) => {
					received.push(context.error);
					failures.push([
						context.operation,
						context.phase,
						context.sql,
						context.inTransaction,
					]);
				});
				const db = createOrm({
					schema: model,
					hooks,
					adapter: createPgAdapter(pool, {
						model: model.model,
						schemaName: scope,
					}),
				}).withSchema(scope);
				const client = await pool.connect();
				const connection = (client as PoolClient & { connection: Connection })
					.connection;
				const sent = vi.spyOn(client, 'query');
				const modified = vi.fn();
				const described = vi.fn();
				const removeField = (row: {
					fields: { name: string }[];
					fieldCount: number;
				}) => {
					if (
						missing !== 'field' ||
						row.fields.at(-1)?.name !== '__dbsp_binding_cells'
					)
						return;
					row.fields.pop();
					row.fieldCount--;
					described();
				};
				const removeCellProof = (row: {
					fields: (string | null)[];
					fieldCount: number;
				}) => {
					if (row.fields.length !== 4) return;
					if (missing === 'field') {
						row.fields.pop();
						row.fieldCount--;
					} else {
						const evidence: [unknown, unknown] = JSON.parse(row.fields[3]!);
						row.fields[3] = JSON.stringify([evidence[0], null]);
					}
					modified();
				};
				connection.prependListener('rowDescription', removeField);
				connection.prependListener('dataRow', removeCellProof);
				client.release();
				try {
					const copy =
						missing === 'field'
							? db.nql`source | select id, first_cell, second_cell | bind saved
update source set label = 'touched' where id = 1 | select id | bind touched
insert into copied from saved | select id`
							: db.nql`update source set label = 'touched' where id = 1 | select id, first_cell, second_cell | bind saved
insert into copied from saved | select id`;
					const refusal: unknown = await copy
						.all()
						.catch((error: unknown) => error);
					expect(refusal).toMatchObject({
						message: expect.stringContaining(
							`Invalid NQL binding saved.${missing === 'field' ? 'first_cell' : 'second_cell'}: cannot read PostgreSQL array text from the producer projection`,
						),
					});
					expect(received).toHaveLength(1);
					expect(received[0]).toBe(refusal);
					expect(modified).toHaveBeenCalledTimes(1);
					expect(described).toHaveBeenCalledTimes(missing === 'field' ? 1 : 0);
					// The private column is in the text sent, not in the compiled one.
					const executed = sent.mock.calls
						.map(([statement]) => submittedSql(statement))
						.find((sql) => sql?.includes('__dbsp_binding_cells'));
					expect(executed).toBeDefined();
					expect(failures).toStrictEqual([
						[
							missing === 'field' ? 'select' : 'update',
							'execute',
							executed,
							true,
						],
					]);
				} finally {
					sent.mockRestore();
					connection.removeListener('rowDescription', removeField);
					connection.removeListener('dataRow', removeCellProof);
				}
				expect(
					(await pool.query(`SELECT label FROM ${scope}.source`)).rows,
				).toStrictEqual([{ label: 'old' }]);
				expect(
					(await pool.query(`SELECT id FROM ${scope}.copied`)).rows,
				).toStrictEqual([]);
			} finally {
				await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
				await pool.end();
			}
		},
	);

	it('sends 20 000 native arrays in one parameter and reads them with one decoder', async () => {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const scope = 'array_binding_parameter_budget';
		let sent: ReturnType<typeof vi.spyOn> | undefined;
		try {
			await pool.query(`CREATE SCHEMA ${scope};
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, label text, tags text[]);
				CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, tags text[]);
				INSERT INTO ${scope}.source SELECT id, 'old', '[0:0]={a}' FROM generate_series(1, 20000) id`);
			const id = { type: 'integer', primaryKey: true } as const;
			const tags = { type: 'text', dbType: 'text[]' } as const;
			const model = schema({
				source: { id, label: 'text', tags },
				copied: { id, tags },
			});
			const db = createOrm({
				schema: model,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
			}).withSchema(scope);
			const client = await pool.connect();
			sent = vi.spyOn(client, 'query');
			client.release();
			const copy = (limit: number) =>
				db.nql`update source set label='touched' where id <= ${limit} | select id, tags | bind saved
insert into copied from saved | select id`.all();
			const configFor = () =>
				sent!.mock.calls.find(([query]: readonly unknown[]) =>
					submittedSql(query)?.includes(`INSERT INTO ${scope}.copied`),
				)?.[0] as { text: string; values: unknown[] };
			const arrayDecoders = async (config: {
				text: string;
				values: unknown[];
			}) => {
				const plan = await pool.query<{ 'QUERY PLAN': string }>(
					`EXPLAIN (COSTS OFF) ${config.text}`,
					config.values,
				);
				return plan.rows.filter((row) =>
					row['QUERY PLAN'].includes('Function Scan on json_to_recordset'),
				).length;
			};
			await copy(2);
			const twoRows = configFor();
			expect(twoRows.values).toHaveLength(1);
			expect(await arrayDecoders(twoRows)).toBe(1);
			await pool.query(`TRUNCATE ${scope}.copied`);
			sent.mockClear();
			// 32 000 values, then more.
			await copy(16000);
			expect(await arrayDecoders(configFor())).toBe(1);
			await pool.query(`TRUNCATE ${scope}.copied`);
			sent.mockClear();
			await copy(20000);
			const config = configFor();
			expect(config.values).toHaveLength(1);
			const sentRows = boundRows(config.values[0]);
			expect(sentRows).toHaveLength(20000);
			for (const id of ['1', '20000']) {
				expect(sentRows.find((row) => row.c0 === id)).toStrictEqual({
					c0: id,
					c1: [
						'WzA6MF09e2F9',
						'AAAAAQAAA/EAAAAZAAAAAQAAAAAAAAAZAAAAAQAAAAAAAAABYQ==',
						'UTF8',
					],
				});
			}
			expect(config.text).toBe(twoRows.text);
			expect(config.text.match(/pg_catalog\.convert_from/g)).toHaveLength(1);
			expect(await arrayDecoders(config)).toBe(1);
			expect(
				(
					await pool.query(`SELECT count(*)::integer AS rows,
						bool_and(tags::text IS NOT DISTINCT FROM '[0:0]={a}') AS all_tags FROM ${scope}.copied`)
				).rows,
			).toStrictEqual([{ rows: 20000, all_tags: true }]);
		} finally {
			sent?.mockRestore();
			await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
			await pool.end();
		}
	});

	it.each(['nchar', 'char', 'character', 'bpchar'])(
		'compares a bound %s value without the spaces that fill the column, and keeps its arrays whole',
		async (type) => {
			const pool = new Pool({
				connectionString: process.env.DATABASE_URL,
				max: 1,
			});
			const scope = 'nchar_binding';
			try {
				await pool.query(`CREATE SCHEMA ${scope};
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, label text, v ${type}(4), cells ${type}(4)[]);
				CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, v ${type}(4), cells ${type}(4)[]);
				INSERT INTO ${scope}.source VALUES (1, 'old', 'ab', '{ab,wxyz}')`);
				const cells = {
					id: { type: 'integer', primaryKey: true },
					v: { type: 'text', dbType: `${type}(4)` },
					cells: { type: 'text', dbType: `${type}(4)[]` },
				} as const;
				const db = createOrm({
					schema: schema({
						source: { ...cells, label: 'text' },
						copied: cells,
					}),
					adapter: createPgAdapter(pool),
				}).withSchema(scope);
				await expect(
					db.nql`update source set label='new' where id = 1 | select id, v, cells | bind saved
insert into copied from saved where v = 'ab' | select id`.all(),
				).resolves.toEqual([{ id: 1 }]);
				// A longer value is not cut to the length of the column.
				await expect(
					db.nql`update source set label='new' where id = 1 | select id, v | bind saved
saved | where v = 'abx' | select id`.all(),
				).resolves.toEqual([]);
				await expect(
					db.nql`update source set label='new' where id = 1 | select id, v | bind saved
saved | where v = ${'ab  x'} | select id`.all(),
				).resolves.toEqual([]);
				await expect(
					db.nql`source | where v = ${'ab  x'} | select id`.all(),
				).resolves.toEqual([]);
				expect(
					(await pool.query(`SELECT v, cells::text FROM ${scope}.copied`)).rows,
				).toEqual([{ v: 'ab  ', cells: '{"ab  ",wxyz}' }]);
			} finally {
				await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
				await pool.end();
			}
		},
	);

	it('checks the producer native type while retaining fixed-width array casts', async () => {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const scope = 'array_binding_type_proof';
		try {
			await pool.query(`CREATE SCHEMA ${scope};
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, label text, chars character(3)[], bits bit(3)[]);
				CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, chars character(3)[], bits bit(3)[]);
				INSERT INTO ${scope}.source VALUES (1, 'old', '[0:0]={a}', '[0:0]={101}'), (2, 'old', NULL, NULL)`);
			const id = { type: 'integer', primaryKey: true } as const;
			const cells = {
				chars: { type: 'text', dbType: 'character(3)[]' },
				bits: { type: 'text', dbType: 'bit(3)[]' },
			} as const;
			const model = schema({
				source: { id, label: 'text', ...cells },
				copied: { id, ...cells },
			});
			const db = createOrm({
				schema: model,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
			}).withSchema(scope);
			const copy = (key: number) =>
				db.nql`update source set label='touched' where id = ${key} | select id, chars, bits | bind saved
insert into copied from saved | select id`.all();
			const copied = async () =>
				(
					await pool.query(
						`SELECT id, chars::text, bits::text FROM ${scope}.copied`,
					)
				).rows;
			const expected = [{ id: 1, chars: '[0:0]={"a  "}', bits: '[0:0]={101}' }];
			await copy(1);
			expect(await copied()).toStrictEqual(expected);
			await pool.query(`TRUNCATE ${scope}.copied`);
			await expect(
				db.nql`source | where id = 1 | select id, chars, bits | bind saved
update source set label='touched' where id = 1 | select id | bind touched
insert into copied from saved | select id`.all(),
			).resolves.toStrictEqual([{ id: 1 }]);
			expect(await copied()).toStrictEqual(expected);
			await pool.query(`TRUNCATE ${scope}.copied; UPDATE ${scope}.source SET label='old';
				CREATE DOMAIN ${scope}.text AS pg_catalog.text;
				SET search_path TO ${scope}, pg_catalog`);
			try {
				expect(
					(
						await pool.query(
							'SELECT pg_typeof(NULL::text[]) = pg_typeof(NULL::pg_catalog.text[]) AS built_in',
						)
					).rows,
				).toStrictEqual([{ built_in: false }]);
				// The cast names the built-in type with its schema.
				await copy(1);
				expect(await copied()).toStrictEqual(expected);
			} finally {
				await pool.query('RESET search_path');
			}
			await pool.query(`TRUNCATE ${scope}.copied; UPDATE ${scope}.source SET label='old';
				ALTER TABLE ${scope}.source ALTER COLUMN chars TYPE varchar[] USING chars::varchar[]`);
			for (const key of [1, 2]) {
				await expect(copy(key)).rejects.toMatchObject({
					code: '22P02',
					message: expect.stringContaining(
						'NQL binding saved.chars: PostgreSQL did not replay the returned native array',
					),
				});
			}
			await pool.query(
				`ALTER TABLE ${scope}.source ALTER COLUMN chars TYPE text USING chars::text`,
			);
			const client = await pool.connect();
			const sent = vi.spyOn(client, 'query');
			client.release();
			try {
				for (const key of [1, 2]) {
					await expect(copy(key)).rejects.toThrow(
						'Invalid NQL binding saved.chars: PostgreSQL returned a scalar where a native array was declared',
					);
				}
				expect(
					sent.mock.calls.some(([statement]) =>
						submittedSql(statement)?.includes(`INSERT INTO ${scope}.copied`),
					),
				).toBe(false);
			} finally {
				sent.mockRestore();
			}
			expect(
				(await pool.query(`SELECT id, label FROM ${scope}.source ORDER BY id`))
					.rows,
			).toStrictEqual([
				{ id: 1, label: 'old' },
				{ id: 2, label: 'old' },
			]);
			expect(
				(await pool.query(`SELECT id FROM ${scope}.copied`)).rows,
			).toStrictEqual([]);
		} finally {
			await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
			await pool.end();
		}
	});

	it.each(['snapshot', 'returning'] as const)(
		'resolves a domain made visible before runtime replay (%s, #1657)',
		async (producer) => {
			const pool = new Pool({
				connectionString: process.env.DATABASE_URL,
				max: 1,
			});
			const scope = 'array_binding_late_domain';
			try {
				await pool.query(`CREATE SCHEMA ${scope};
					CREATE DOMAIN ${scope}.element AS text;
					CREATE TABLE ${scope}.source(id integer PRIMARY KEY, label text, tags ${scope}.element[]);
					CREATE TABLE ${scope}.audit(id integer PRIMARY KEY, label text);
					CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, tags ${scope}.element[]);
					INSERT INTO ${scope}.source VALUES (1, 'old', '[-2:-2]={red}');
					INSERT INTO ${scope}.audit VALUES (1, 'old');
					CREATE FUNCTION ${scope}.expose_domain() RETURNS trigger LANGUAGE plpgsql AS $$
					BEGIN PERFORM pg_catalog.set_config('search_path', '${scope}, pg_catalog', true); RETURN null; END $$;
					CREATE TRIGGER expose_domain AFTER UPDATE ON ${scope}.source
						FOR EACH STATEMENT EXECUTE FUNCTION ${scope}.expose_domain();
					CREATE TRIGGER expose_domain AFTER UPDATE ON ${scope}.audit
						FOR EACH STATEMENT EXECUTE FUNCTION ${scope}.expose_domain();
					SET search_path TO public, pg_catalog`);
				const id = { type: 'integer', primaryKey: true } as const;
				const tags = { type: 'text', dbType: 'element[]' } as const;
				const model = schema({
					source: { id, label: 'text', tags },
					audit: { id, label: 'text' },
					copied: { id, tags },
				});
				const db = createOrm({
					schema: model,
					adapter: createPgAdapter(pool, {
						model: model.model,
						schemaName: scope,
					}),
				}).withSchema(scope);
				expect(
					(await pool.query("SELECT to_regtype('element[]') AS visible")).rows,
				).toStrictEqual([{ visible: null }]);
				const program =
					producer === 'snapshot'
						? db.nql`source | select id, tags | bind saved
update audit set label = 'touched' where id = 1 | select id | bind touched
insert into copied from saved | select id`
						: db.nql`update source set label = 'touched' where id = 1 | select id, tags | bind saved
insert into copied from saved | select id`;
				await expect(program.all()).resolves.toStrictEqual([{ id: 1 }]);
				expect(
					(await pool.query(`SELECT id, tags::text FROM ${scope}.copied`)).rows,
				).toStrictEqual([{ id: 1, tags: '[-2:-2]={red}' }]);
			} finally {
				await pool.query(
					`RESET search_path; DROP SCHEMA IF EXISTS ${scope} CASCADE`,
				);
				await pool.end();
			}
		},
	);

	it('returns the checked array when a domain check changes array_nulls during the cast', async () => {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const scope = 'array_binding_checked_cast';
		try {
			await pool.query(`CREATE SCHEMA ${scope};
				CREATE FUNCTION ${scope}.toggle(value text) RETURNS boolean LANGUAGE plpgsql AS $$
				BEGIN IF value IS NULL THEN PERFORM pg_catalog.set_config('array_nulls', 'off', true); END IF; RETURN true; END $$;
				CREATE DOMAIN ${scope}.element AS text CHECK (${scope}.toggle(VALUE));
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, label text, tags ${scope}.element[]);
				INSERT INTO ${scope}.source VALUES (1, 'old', '{NULL,a}'); SET array_nulls = on`);
			const model = schema({
				source: {
					id: { type: 'integer', primaryKey: true },
					label: 'text',
					tags: { type: 'text', dbType: `${scope}.element[]` },
				},
			});
			const db = createOrm({
				schema: model,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
			}).withSchema(scope);
			expect(
				await db.nql`update source set label='touched' where id = 1 | select id, tags | bind saved
saved | select id, tags`.all(),
			).toStrictEqual([{ id: 1, tags: '{NULL,a}' }]);
		} finally {
			await pool.query(
				`RESET array_nulls; DROP SCHEMA IF EXISTS ${scope} CASCADE`,
			);
			await pool.end();
		}
	});

	it('uses PostgreSQL array output despite application casts between arrays and text', async () => {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const scope = 'array_binding_native_io';
		try {
			await pool.query(`CREATE SCHEMA ${scope};
				CREATE TYPE ${scope}.element AS ENUM ('a', 'b');
				CREATE TABLE ${scope}.cast_calls(marker text);
				CREATE FUNCTION ${scope}.app_output(${scope}.element[]) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT '{b}'::text $$;
				CREATE FUNCTION ${scope}.app_input(text) RETURNS ${scope}.element[] LANGUAGE sql IMMUTABLE AS $$ SELECT '{b}'::${scope}.element[] $$;
				CREATE FUNCTION ${scope}.app_varchar(varchar) RETURNS ${scope}.element[] LANGUAGE plpgsql VOLATILE AS $$
				BEGIN
					INSERT INTO ${scope}.cast_calls VALUES ('application cast');
					RETURN '[0:0]={a}'::${scope}.element[];
				END $$;
				CREATE CAST (${scope}.element[] AS text) WITH FUNCTION ${scope}.app_output(${scope}.element[]);
				CREATE CAST (text AS ${scope}.element[]) WITH FUNCTION ${scope}.app_input(text);
				CREATE CAST (varchar AS ${scope}.element[]) WITH FUNCTION ${scope}.app_varchar(varchar);
				CREATE TABLE ${scope}.source(id integer PRIMARY KEY, label text, tags ${scope}.element[]);
				CREATE TABLE ${scope}.copied(id integer PRIMARY KEY, tags ${scope}.element[]);
				INSERT INTO ${scope}.source VALUES (1, 'old', '[0:0]={a}')`);
			const id = { type: 'integer', primaryKey: true } as const;
			const tags = { type: 'text', dbType: `${scope}.element[]` } as const;
			const model = schema({
				source: { id, label: 'text', tags },
				copied: { id, tags },
			});
			const db = createOrm({
				schema: model,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
			}).withSchema(scope);
			await db.nql`update source set label = 'touched' where id=1 | select id, tags | bind saved
insert into copied from saved | select id`.all();
			expect(
				(
					await pool.query(`SELECT id, tags[0] AS first, pg_catalog.array_dims(tags) AS dimensions,
				tags::text AS application_text FROM ${scope}.copied`)
				).rows,
			).toStrictEqual([
				{ id: 1, first: 'a', dimensions: '[0:0]', application_text: '{b}' },
			]);
			expect(
				(await pool.query(`SELECT marker FROM ${scope}.cast_calls`)).rows,
			).toStrictEqual([]);
		} finally {
			await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
			await pool.end();
		}
	});

	it.each(['snapshot', 'returning'] as const)(
		'copies a wide binding within the PostgreSQL column budget with %s',
		async (producer) => {
			const pool = new Pool({
				connectionString: process.env.DATABASE_URL,
				max: 1,
			});
			const scope = `array_binding_wide_${producer}`;
			const names = Array.from({ length: 898 }, (_, index) => `tags_${index}`);
			const last = names.at(-1)!;
			try {
				await pool.query(`CREATE SCHEMA ${scope};
					CREATE TABLE ${scope}.source(id integer PRIMARY KEY, label text,
						${names.map((name) => `${name} text[]`).join(', ')});
					CREATE TABLE ${scope}.copied(LIKE ${scope}.source);
					INSERT INTO ${scope}.source(id, label, tags_0, tags_301, tags_602, ${last})
					VALUES (1, 'old', '[0:0]={a}', '[2:3]={mid,NULL}', '[-3:-3]={"NULL"}', '[-1:-1]={last}')`);
				const cell = { type: 'text', dbType: 'text[]' } as const;
				const columns = {
					id: { type: 'integer', primaryKey: true },
					label: 'text',
					...Object.fromEntries(names.map((name) => [name, cell])),
				} as const;
				const model = schema({ source: columns, copied: columns });
				const db = createOrm({
					schema: model,
					adapter: createPgAdapter(pool, {
						model: model.model,
						schemaName: scope,
					}),
				}).withSchema(scope);
				const copy = () =>
					producer === 'returning'
						? db.nql`update source set label = 'touched' where id = 1 | select * | bind saved
insert into copied from saved | select id`.all()
						: db.nql`source | select * | bind saved
update source set label = 'touched' where id = 1 | select id | bind written
insert into copied from saved | select id`.all();
				const client = await pool.connect();
				const sent = vi.spyOn(client, 'query');
				client.release();
				try {
					await expect(copy()).resolves.toStrictEqual([{ id: 1 }]);
					const captured = sent.mock.calls.flatMap(([query]) => {
						const sql = submittedSql(query);
						return sql?.includes('__dbsp_binding_cells') ? [sql] : [];
					});
					expect(captured).toHaveLength(1);
					expect(
						captured[0]?.match(/WITH RECURSIVE element_base/g),
					).toHaveLength(1);
				} finally {
					sent.mockRestore();
				}
				expect(
					(
						await pool.query(`SELECT id, tags_0::text AS first, tags_301::text AS middle,
							tags_602::text AS later, ${last}::text AS last,
					${names
						.slice(1, -1)
						.filter((name) => name !== 'tags_301' && name !== 'tags_602')
						.map((name) => `${name} IS NULL`)
						.join(' AND ')} AS other_cells_null
					FROM ${scope}.copied`)
					).rows,
				).toStrictEqual([
					{
						id: 1,
						first: '[0:0]={a}',
						middle: '[2:3]={mid,NULL}',
						later: '[-3:-3]={"NULL"}',
						last: '[-1:-1]={last}',
						other_cells_null: true,
					},
				]);
			} finally {
				await pool.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE`);
				await pool.end();
			}
		},
	);

	it.each(['snapshot', 'returning'] as const)(
		'preserves JSON null kinds and native array dimensions with %s (#1204)',
		async (producer) => {
			const pool = new Pool({
				connectionString: process.env.DATABASE_URL,
				max: 1,
			});
			const scope = `array_binding_json_${producer}`;
			try {
				await pool.query(`CREATE SCHEMA ${scope};
					CREATE TABLE ${scope}.source (id integer PRIMARY KEY, label text, json_cells json[], jsonb_cells jsonb[]);
					CREATE TABLE ${scope}.copied (id integer PRIMARY KEY, json_cells json[], jsonb_cells jsonb[]);
					CREATE TABLE ${scope}.audit (id integer PRIMARY KEY, label text);
					INSERT INTO ${scope}.source VALUES
						(1, 'old', '{"null",NULL}', '{"null",NULL}'),
						(2, 'old', '{{1,2}}', '{{1,2}}'),
						(3, 'old', '{"[1,2]"}', '{"[1,2]"}'),
						(4, 'old', '{}', '{}'), (5, 'old', NULL, NULL),
						(6, 'old', '[0:0]={"null"}', '[0:0]={"null"}');
					INSERT INTO ${scope}.audit VALUES (1, 'old');`);
				const id = { type: 'integer', primaryKey: true } as const;
				const cells = {
					json_cells: { type: 'json', dbType: 'json[]' },
					jsonb_cells: { type: 'jsonb', dbType: 'jsonb[]' },
				} as const;
				const model = schema({
					source: { id, label: 'text', ...cells },
					copied: { id, ...cells },
					audit: { id, label: 'text' },
				});
				const db = createOrm({
					schema: model,
					adapter: createPgAdapter(pool, {
						model: model.model,
						schemaName: scope,
					}),
				}).withSchema(scope);
				const copy = (minimum: number) =>
					producer === 'returning'
						? db.nql`update source set label = 'touched' where id >= ${minimum} | select id, json_cells, jsonb_cells | bind saved
insert into copied from saved | select id`.all()
						: db.nql`source | where id >= ${minimum} | select id, json_cells, jsonb_cells | bind saved
update audit set label = 'touched' where id = 1 | select id | bind touched
insert into copied from saved | select id`.all();
				const stored = async () =>
					(
						await pool.query(`SELECT id, json_cells::text AS json, jsonb_cells::text AS jsonb,
					array_dims(json_cells) AS json_dims, array_dims(jsonb_cells) AS jsonb_dims
					FROM ${scope}.copied ORDER BY id`)
					).rows;
				await copy(1);
				expect(await stored()).toStrictEqual([
					{
						id: 1,
						json: '{"null",NULL}',
						jsonb: '{"null",NULL}',
						json_dims: '[1:2]',
						jsonb_dims: '[1:2]',
					},
					{
						id: 2,
						json: '{{1,2}}',
						jsonb: '{{1,2}}',
						json_dims: '[1:1][1:2]',
						jsonb_dims: '[1:1][1:2]',
					},
					{
						id: 3,
						json: '{"[1,2]"}',
						jsonb: '{"[1, 2]"}',
						json_dims: '[1:1]',
						jsonb_dims: '[1:1]',
					},
					{ id: 4, json: '{}', jsonb: '{}', json_dims: null, jsonb_dims: null },
					{ id: 5, json: null, jsonb: null, json_dims: null, jsonb_dims: null },
					{
						id: 6,
						json: '[0:0]={"null"}',
						jsonb: '[0:0]={"null"}',
						json_dims: '[0:0]',
						jsonb_dims: '[0:0]',
					},
				]);
				await pool.query(
					`TRUNCATE ${scope}.copied; UPDATE ${scope}.audit SET label='old'; UPDATE ${scope}.source SET label='old'; SET array_nulls = off`,
				);
				for (const [invalid, control] of [
					['json_cells', 'jsonb_cells'],
					['jsonb_cells', 'json_cells'],
				]) {
					await pool.query(`SET array_nulls = on;
						UPDATE ${scope}.source SET ${invalid} = '{"null",NULL}', ${control} = '{"null"}' WHERE id = 1;
						SET array_nulls = off`);
					await expect(copy(1)).rejects.toMatchObject({ code: '22P02' });
					expect(await stored()).toStrictEqual([]);
					expect(
						(
							await pool.query(`SELECT (SELECT label FROM ${scope}.audit WHERE id=1) AS audit,
						(SELECT label FROM ${scope}.source WHERE id=1) AS source`)
						).rows,
					).toStrictEqual([{ audit: 'old', source: 'old' }]);
				}
				await copy(6);
				expect(await stored()).toStrictEqual([
					{
						id: 6,
						json: '[0:0]={"null"}',
						jsonb: '[0:0]={"null"}',
						json_dims: '[0:0]',
						jsonb_dims: '[0:0]',
					},
				]);
			} finally {
				await pool.query(
					`RESET array_nulls; DROP SCHEMA IF EXISTS ${scope} CASCADE`,
				);
				await pool.end();
			}
		},
	);

	it('guards native JavaScript arrays rebound from an NQL read and write', async () => {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const scope = 'array_guard_1338_nql_binding';
		let sends: ReturnType<typeof vi.spyOn> | undefined;
		try {
			await pool.query(
				`CREATE SCHEMA ${scope}; CREATE TABLE ${scope}.records (id integer PRIMARY KEY, label text, tags text[]); CREATE TABLE ${scope}.copied (id integer PRIMARY KEY, tags text[]); INSERT INTO ${scope}.records VALUES (1, 'old', '[0:2]={a,NULL,"NULL"}')`,
			);
			const model = schema({
				records: {
					id: { type: 'integer', primaryKey: true },
					label: 'text',
					tags: { type: 'text', dbType: 'text[]' },
				},
				copied: {
					id: { type: 'integer', primaryKey: true },
					tags: { type: 'text', dbType: 'text[]' },
				},
			});
			const db = createOrm({
				schema: model,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
			}).withSchema(scope);
			const instrumented = await pool.connect();
			sends = vi.spyOn(instrumented, 'query');
			instrumented.release();
			const fromRead = db.nql`records | select id, tags | bind saved
update records set label = 'read' where id = 1 | select id | bind written
insert into copied from saved | select id, tags`;
			const fromWrite = db.nql`update records set label = 'write' where id = 1 | select id, tags | bind saved
insert into copied from saved | select id, tags`;
			const stored = () =>
				pool.query(`
				SELECT c.tags::text AS text, pg_catalog.array_dims(c.tags) AS dimensions,
					c.tags[1] IS NULL AS is_null, c.tags[2] AS literal
				FROM ${scope}.copied AS c WHERE c.id = 1`);
			const expected = {
				text: '[0:2]={a,NULL,"NULL"}',
				dimensions: '[0:2]',
				is_null: true,
				literal: 'NULL',
			};
			await pool.query('SET array_nulls = on');
			expect(await fromRead.all()).toStrictEqual([
				{ id: 1, tags: ['a', null, 'NULL'] },
			]);
			expect((await stored()).rows).toStrictEqual([expected]);
			await pool.query(`DELETE FROM ${scope}.copied`);
			expect(await fromWrite.all()).toStrictEqual([
				{ id: 1, tags: ['a', null, 'NULL'] },
			]);
			expect((await stored()).rows).toStrictEqual([expected]);
			await pool.query(
				`DELETE FROM ${scope}.copied; UPDATE ${scope}.records SET label = 'old'; SET array_nulls = off`,
			);
			const source = () =>
				pool.query(`SELECT label FROM ${scope}.records WHERE id = 1`);
			const diagnostic = {
				code: '22P02',
				message: expect.stringContaining(
					'NQL binding saved.tags: PostgreSQL did not replay the returned native array; array_nulls=off',
				),
			};
			await expect(fromRead.all()).rejects.toMatchObject(diagnostic);
			expect((await stored()).rows).toStrictEqual([]);
			expect((await source()).rows).toStrictEqual([{ label: 'old' }]);
			await expect(fromWrite.all()).rejects.toMatchObject(diagnostic);
			expect((await stored()).rows).toStrictEqual([]);
			expect((await source()).rows).toStrictEqual([{ label: 'old' }]);
			const proof =
				"CAST(pg_catalog.jsonb_extract_path_text(nql_binding_replayed.cell_proofs, 'c1') AS pg_catalog.jsonb)";
			const cell = 'nql_binding_replayed.c1';
			const producerText = `pg_catalog.jsonb_extract_path_text(${proof}, '0')`;
			const producerEncoding = `pg_catalog.jsonb_extract_path_text(${proof}, '2')`;
			const binary = `pg_catalog.decode(pg_catalog.jsonb_extract_path_text(${proof}, '1'), 'base64')`;
			const textBytes = `pg_catalog.decode(${producerText}, 'base64')`;
			const reboundSql = [
				'WITH __dbsp_write_source_1(id, tags) AS (SELECT NULL::integer AS id, NULL::text[] AS tags WHERE false UNION ALL',
				`SELECT nql_binding_replayed.c0, CASE WHEN ${producerText} IS NULL AND ${cell} IS NULL OR pg_catalog.current_setting('client_encoding') OPERATOR(pg_catalog.=) ${producerEncoding} THEN`,
				`CASE WHEN CAST(pg_catalog.pg_typeof(${cell}) AS pg_catalog.oid) OPERATOR(pg_catalog.=) '1009'::pg_catalog.oid`,
				`AND pg_catalog.record_send(ROW(${cell})) OPERATOR(pg_catalog.=) ${binary} THEN ${cell}`,
				`WHEN CAST(pg_catalog.concat('NQL binding saved.tags: PostgreSQL did not replay the returned native array; array_nulls=', pg_catalog.current_setting('array_nulls'), '; bytes=', pg_catalog.octet_length(${textBytes})) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 THEN ${cell} END`,
				`WHEN CAST(pg_catalog.concat('NQL binding saved.tags: PostgreSQL client encoding differs from the producer; producer=', ${producerEncoding}, ', consumer=', pg_catalog.current_setting('client_encoding')) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 THEN ${cell} END`,
				"FROM (SELECT nql_binding_input.c0 AS c0, (SELECT typed_array.cell FROM pg_catalog.jsonb_to_record(pg_catalog.jsonb_build_object('cell', pg_catalog.convert_from(pg_catalog.decode(pg_catalog.jsonb_extract_path_text(CAST(nql_binding_input.c1 AS pg_catalog.jsonb), '0'), 'base64'), 'UTF8'))) AS typed_array(cell text[])) AS c1, pg_catalog.jsonb_object(ARRAY['c1'], ARRAY[nql_binding_input.c1]) AS cell_proofs FROM pg_catalog.json_to_recordset(CAST($1 AS pg_catalog.json)) AS nql_binding_input(c0 integer, c1 pg_catalog.text) OFFSET 0) AS nql_binding_replayed)",
				'INSERT INTO array_guard_1338_nql_binding.copied (id, tags)',
				'SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.tags AS tags FROM __dbsp_write_source_1',
				'RETURNING copied.id AS id, copied.tags AS tags',
			].join(' ');
			const rebound =
				'[{"c0":"1","c1":["WzA6Ml09e2EsTlVMTCwiTlVMTCJ9","AAAAAQAAA/EAAAAlAAAAAQAAAAEAAAAZAAAAAwAAAAAAAAABYf////8AAAAETlVMTA==","UTF8"]}]';
			expect(
				statementCalls(sends.mock.calls).filter(
					(call: unknown[]) =>
						typeof call[0] === 'string' && call[0].includes('saved'),
				),
			).toStrictEqual([
				[reboundSql, [rebound]],
				[reboundSql, [rebound]],
				[reboundSql, [rebound]],
				[reboundSql, [rebound]],
			]);
		} finally {
			sends?.mockRestore();
			await pool.query(
				`RESET array_nulls; DROP SCHEMA IF EXISTS ${scope} CASCADE`,
			);
			await pool.end();
		}
	});

	it.each([
		['retains the server text array rebind boundary tracked by #1391', 'auto'],
		[
			'checks domain and box array text replay under force_generic_plan (#1391)',
			'force_generic_plan',
		],
		[
			'checks domain and box array text replay under force_custom_plan (#1391)',
			'force_custom_plan',
		],
	] as const)('%s', async (_name, mode) => {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			options: `-c plan_cache_mode=${mode}`,
			max: 1,
		});
		const scope = 'array_guard_1338_rebind';
		let sends: ReturnType<typeof vi.spyOn> | undefined;
		try {
			await pool.query(
				`CREATE SCHEMA ${scope}; CREATE DOMAIN ${scope}.text_element_1338 AS text;
				CREATE TABLE ${scope}.source_1338 (id integer PRIMARY KEY, tags ${scope}.text_element_1338[], label text DEFAULT 'old');
				CREATE TABLE ${scope}.box_source_1338 (id integer PRIMARY KEY, boxes box[], label text DEFAULT 'old');
				CREATE TABLE ${scope}.native_1338 (id integer PRIMARY KEY, tags text[], label text DEFAULT 'old');
				INSERT INTO ${scope}.source_1338 (id, tags) VALUES (1, '[0:0][-2:0]={{NULL,"NULL",a}}');
				INSERT INTO ${scope}.box_source_1338 (id, boxes) VALUES (1, '[0:1]={(1,1),(0,0);NULL}');
				INSERT INTO ${scope}.native_1338 (id, tags) VALUES (1, ARRAY['old','saved'])`,
			);
			const model = schema({
				source_1338: {
					id: { type: 'integer', primaryKey: true },
					tags: { type: 'text', dbType: `${scope}.text_element_1338[]` },
					label: 'text',
				},
				box_source_1338: {
					id: { type: 'integer', primaryKey: true },
					boxes: { type: 'text', dbType: 'box[]' },
					label: 'text',
				},
				native_1338: {
					id: { type: 'integer', primaryKey: true },
					tags: { type: 'text', dbType: 'text[]' },
					label: 'text',
				},
			});
			const adapter = createPgAdapter(pool, {
				model: model.model,
				schemaName: scope,
			});
			const instrumented = await pool.connect();
			sends = vi.spyOn(instrumented, 'query');
			instrumented.release();
			const errors: string[] = [];
			const hooks = createHookManager().onError((context) => {
				errors.push(context.error.message);
			});
			const db = createOrm({ schema: model, adapter, hooks }).withSchema(scope);
			const program = db.nql`source_1338 | select id, tags | bind saved
update native_1338 set label = 'touched' where id = 1 | select id | bind written
saved | select id, tags`;
			const boxes = db.nql`box_source_1338 | select id, boxes | bind saved
update native_1338 set label = 'boxes copied' where id = 1 | select id | bind written
saved | select id, boxes`;
			const writtenArray = db.nql`update source_1338 set label = 'touched' where id = 1 | select id, tags | bind saved
saved | select id, tags`;
			const writtenBoxes = db.nql`update box_source_1338 set label = 'boxes returned' where id = 1 | select id, boxes | bind saved
saved | select id, boxes`;
			const labels = async () =>
				(
					await pool.query(`
					SELECT (SELECT label FROM ${scope}.native_1338) AS snapshot,
						(SELECT label FROM ${scope}.source_1338) AS domain,
						(SELECT label FROM ${scope}.box_source_1338) AS box`)
				).rows;
			const programDump = program.dump();
			const boxesDump = boxes.dump();
			const writtenBoxesDump = writtenBoxes.dump();
			expect([programDump.sql, programDump.params]).toStrictEqual([
				'WITH saved(id, tags) AS (SELECT NULL::integer AS id, NULL::array_guard_1338_rebind.text_element_1338[] AS tags WHERE false) SELECT saved.id, saved.tags FROM saved',
				[],
			]);
			expect([boxesDump.sql, boxesDump.params]).toStrictEqual([
				'WITH saved(id, boxes) AS (SELECT NULL::integer AS id, NULL::box[] AS boxes WHERE false) SELECT saved.id, saved.boxes FROM saved',
				[],
			]);
			expect([writtenBoxesDump.sql, writtenBoxesDump.params]).toStrictEqual([
				'WITH saved(id, boxes) AS (SELECT NULL::integer AS id, NULL::box[] AS boxes WHERE false) SELECT saved.id, saved.boxes FROM saved',
				[],
			]);
			await pool.query('SET array_nulls = on');
			for (const bound of [program, writtenArray]) {
				expect(await bound.all()).toStrictEqual([
					{ id: 1, tags: '[0:0][-2:0]={{NULL,"NULL",a}}' },
				]);
			}
			expect(await labels()).toStrictEqual([
				{ snapshot: 'touched', domain: 'touched', box: 'old' },
			]);
			for (const bound of [boxes, writtenBoxes]) {
				expect(await bound.all()).toStrictEqual([
					{ id: 1, boxes: '[0:1]={(1,1),(0,0);NULL}' },
				]);
			}
			expect(await labels()).toStrictEqual([
				{
					snapshot: 'boxes copied',
					domain: 'touched',
					box: 'boxes returned',
				},
			]);
			await pool.query(
				`UPDATE ${scope}.native_1338 SET label = 'old'; UPDATE ${scope}.source_1338 SET label = 'old'; UPDATE ${scope}.box_source_1338 SET label = 'old'; SET array_nulls = off`,
			);
			for (const bound of [program, writtenArray]) {
				await expect(bound.all()).rejects.toMatchObject({
					code: '22P02',
					message:
						'invalid input syntax for type integer: "NQL binding saved.tags: PostgreSQL did not replay the returned native array; array_nulls=off; bytes=29"',
				});
			}
			expect(await labels()).toStrictEqual([
				{ snapshot: 'old', domain: 'old', box: 'old' },
			]);
			const boxError = 'invalid input syntax for type box: "NULL"';
			for (const bound of [boxes, writtenBoxes]) {
				const previousErrors = errors.length;
				await expect(bound.all()).rejects.toMatchObject({
					code: '22P02',
					message: boxError,
				});
				expect(errors.slice(previousErrors)).toStrictEqual([boxError]);
				expect(await labels()).toStrictEqual([
					{ snapshot: 'old', domain: 'old', box: 'old' },
				]);
			}
			await pool.query(`UPDATE ${scope}.source_1338 SET tags = '[0:0][-2:0]={{"NULL",NULLx,x-NULL}}';
				UPDATE ${scope}.box_source_1338 SET boxes = '[0:0]={(1,1),(0,0)}'`);
			for (const bound of [program, writtenArray]) {
				expect(await bound.all()).toStrictEqual([
					{ id: 1, tags: '[0:0][-2:0]={{"NULL",NULLx,x-NULL}}' },
				]);
			}
			expect(await labels()).toStrictEqual([
				{ snapshot: 'touched', domain: 'touched', box: 'old' },
			]);
			for (const bound of [boxes, writtenBoxes]) {
				expect(await bound.all()).toStrictEqual([
					{ id: 1, boxes: '[0:0]={(1,1),(0,0)}' },
				]);
			}
			expect(await labels()).toStrictEqual([
				{
					snapshot: 'boxes copied',
					domain: 'touched',
					box: 'boxes returned',
				},
			]);
			expect(
				sends.mock.calls.flatMap(([query, values]: readonly unknown[]) => {
					if (!submittedSql(query)?.startsWith('WITH saved(')) return [];
					const sentValues = (
						typeof query === 'string'
							? values
							: (query as { values?: unknown }).values
					) as unknown[];
					expect(sentValues).toHaveLength(1);
					return boundRows(sentValues[0]).map(({ c0, c1 }) => {
						const [text, binary, encoding] = c1 as string[];
						expect(typeof binary).toBe('string');
						expect(encoding).toBe('UTF8');
						return [c0, text];
					});
				}),
			).toStrictEqual([
				['1', 'WzA6MF1bLTI6MF09e3tOVUxMLCJOVUxMIixhfX0='],
				['1', 'WzA6MF1bLTI6MF09e3tOVUxMLCJOVUxMIixhfX0='],
				['1', 'WzA6MV09eygxLDEpLCgwLDApO05VTEx9'],
				['1', 'WzA6MV09eygxLDEpLCgwLDApO05VTEx9'],
				['1', 'WzA6MF1bLTI6MF09e3tOVUxMLCJOVUxMIixhfX0='],
				['1', 'WzA6MF1bLTI6MF09e3tOVUxMLCJOVUxMIixhfX0='],
				['1', 'WzA6MV09eygxLDEpLCgwLDApO05VTEx9'],
				['1', 'WzA6MV09eygxLDEpLCgwLDApO05VTEx9'],
				['1', 'WzA6MF1bLTI6MF09e3siTlVMTCIsTlVMTHgseC1OVUxMfX0='],
				['1', 'WzA6MF1bLTI6MF09e3siTlVMTCIsTlVMTHgseC1OVUxMfX0='],
				['1', 'WzA6MF09eygxLDEpLCgwLDApfQ=='],
				['1', 'WzA6MF09eygxLDEpLCgwLDApfQ=='],
			]);
			await expect(
				db
					.update('native_1338')
					.where(eq('id', 1))
					.set({ tags: nativeArray(['a', null]) })
					.execute(),
			).rejects.toMatchObject({ code: '22P02' });
		} finally {
			sends?.mockRestore();
			await pool.query(
				`RESET array_nulls; DROP SCHEMA IF EXISTS ${scope} CASCADE`,
			);
			await pool.end();
		}
	});
});
