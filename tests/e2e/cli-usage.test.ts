import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import fileSystem, {
	chmod,
	link,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	rm,
	stat,
	symlink,
	writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { type AddressInfo, connect, createServer, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { runPgReinitializePreflight } from '@dbsp/adapter-pgsql';
import { ref, schema } from '@dbsp/core';
import pg, { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	introspect as introspectSqliteDatabase,
	migrateSqlite,
	openSqliteDatabase,
} from '../../packages/adapter-sqlite/src/index.js';
import type { AssertionSummary } from '../../packages/cli/src/repl/assertion-runner.js';
import {
	type BatchResult,
	mapEventsToBatchResult,
} from '../../packages/cli/src/repl/batch.js';
import {
	createDbConnection,
	type ExecutionResult,
} from '../../packages/cli/src/repl/db-connection.js';
import type { EngineEvent } from '../../packages/cli/src/repl/engine/engine-types.js';
import { ReplEngine } from '../../packages/cli/src/repl/engine/repl-engine.js';
import { createSchema, dropSchema, getTestPool } from './testkit/index.js';

/** What the first statement after a lost connection answers. */
const NEW_CONNECTION =
	'The connection to PostgreSQL was lost, and with it the settings of the session, such as a SET ROLE. ' +
	'Nothing was run. A new connection is open, with the role of --db: ' +
	'set what you need, then enter the statement again.';

const schemas: string[] = [];
const directories: string[] = [];
const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));

function testSchema(): string {
	return `cli_usage_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

function quoteIdent(value: string): string {
	return `"${value.replaceAll('"', '""')}"`;
}

function execute(
	directory: string,
	args: readonly string[],
	timeZone?: string,
	terminals: readonly ('stdout' | 'stderr')[] = [],
	preload?: string,
) {
	const cliPath = fileURLToPath(
		new URL('../../packages/cli/src/index.ts', import.meta.url),
	);
	const imports = ['tsx'];
	for (const stream of terminals)
		imports.push(`data:text/javascript,process.${stream}.isTTY=true`);
	if (preload !== undefined) imports.push(preload);
	return spawnSync(
		process.execPath,
		[...imports.flatMap((name) => ['--import', name]), cliPath, ...args],
		{
			cwd: directory,
			encoding: 'utf8',
			env: {
				...process.env,
				FORCE_COLOR: '0',
				NO_COLOR: undefined,
				...(timeZone && { TZ: timeZone }),
			},
		},
	);
}

/**
 * `dbsp repl` in a terminal of its own. Its home is the directory. `setup` is
 * JavaScript that runs in it first.
 */
function openTerminal(directory: string, database: string, setup = '') {
	const preload = `data:text/javascript,${encodeURIComponent(`
		import os from 'node:os';
		import { syncBuiltinESMExports } from 'node:module';
		os.homedir = () => process.env.DBSP_REPL_TEST_HOME;
		syncBuiltinESMExports();
		${setup}
	`)}`;
	const terminal = spawn(
		'script',
		[
			'--quiet',
			'--return',
			'--flush',
			'--command',
			`stty cols 150 rows 40 || exit 1
				initial_mode=$(stty -g) || exit 1
				"$DBSP_REPL_TEST_NODE" --import tsx --import "$DBSP_REPL_TEST_PRELOAD" "$DBSP_REPL_TEST_CLI" repl --db "$DBSP_REPL_TEST_DATABASE"
				status=$?
				current_mode=$(stty -g) || exit 1
				test "$initial_mode" = "$current_mode" || exit 1
				echo 'Terminal input mode restored'
				exit "$status"`,
			'/dev/null',
		],
		{
			cwd: directory,
			env: {
				...process.env,
				CI: undefined,
				GITHUB_ACTIONS: undefined,
				DBSP_REPL_TEST_NODE: process.execPath,
				DBSP_REPL_TEST_CLI: fileURLToPath(
					new URL('../../packages/cli/src/index.ts', import.meta.url),
				),
				DBSP_REPL_TEST_PRELOAD: preload,
				DBSP_REPL_TEST_DATABASE: database,
				DBSP_REPL_TEST_HOME: directory,
			},
		},
	);
	let output = '';
	let consumed = 0;
	let spawnError: Error | undefined;
	const closed = new Promise<void>((resolve) =>
		terminal.once('close', () => resolve()),
	);
	terminal.on('error', (error) => {
		spawnError = error;
	});
	for (const stream of [terminal.stdout, terminal.stderr]) {
		stream.setEncoding('utf8');
		stream.on('data', (data: string) => {
			output += data;
		});
	}
	const waitForText = async (value: string) => {
		await vi.waitFor(
			() => {
				if (spawnError) throw spawnError;
				const plain = stripVTControlCharacters(output).replaceAll('\r', '');
				const index = plain.indexOf(value, consumed);
				expect(index, plain.slice(-8000)).toBeGreaterThanOrEqual(0);
				consumed = index + value.length;
			},
			{ timeout: 8000, interval: 30 },
		);
	};
	const submit = async (value: string) => {
		const paste = value.startsWith('\x1b[200~')
			? value
			: `\x1b[200~${value}\x1b[201~`;
		terminal.stdin.write(paste);
		await delay(60);
		terminal.stdin.write('\r');
	};
	return {
		terminal,
		waitForText,
		submit,
		shown: () => output,
		async end() {
			if (terminal.exitCode === null && terminal.signalCode === null)
				terminal.kill('SIGTERM');
			await closed;
		},
	};
}

afterEach(async () => {
	const pool = await getTestPool();
	for (const schema of schemas.splice(0)) await dropSchema(schema);
	for (const directory of directories.splice(0))
		await rm(directory, { recursive: true, force: true });
	await pool.query('RESET search_path');
});

describe('OBL-CLI5 executable CLI usage guide', { concurrent: false }, () => {
	it('shows only the user, host, port and database of the connection', async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		directories.push(directory);
		const schema = testSchema();
		schemas.push(schema);
		await createSchema(schema);
		await writeFile(
			join(directory, 'dbsp.schema.ts'),
			"import { schema } from '@dbsp/core';\nexport default schema({});\n",
		);
		const url = new URL(databaseUrl);
		const shown = `${url.protocol}//${url.username}@${url.host}${url.pathname}`;
		url.searchParams.set('application_name', 'kept_private');
		const connection = url.toString();

		const introspected = execute(directory, [
			'introspect',
			'--db',
			connection,
			'--schema-name',
			schema,
			'--out',
			'generated.ts',
		]);
		expect(introspected.status, introspected.stderr).toBe(0);
		expect(introspected.stdout.split('\n')[0]).toBe(
			`🔍 Introspecting database: ${shown}`,
		);
		const generated = await readFile(join(directory, 'generated.ts'), 'utf8');
		expect(generated.split('\n').slice(0, 3)).toEqual([
			'/**',
			' * Auto-generated by: dbsp introspect',
			` * Source: ${shown}`,
		]);

		const verified = execute(directory, [
			'verify',
			'--db',
			connection,
			'--schema-name',
			schema,
		]);
		expect(verified.status, verified.stderr).toBe(0);
		expect(verified.stdout.split('\n')[1]).toBe(`   Database: ${shown}`);

		const address = 'host.example:5432/db';
		const refusal =
			'Invalid connection URL: must start with postgres:// or postgresql://';
		const refused = execute(directory, [
			'introspect',
			'--db',
			address,
			'--out',
			'refused.ts',
		]);
		expect(refused.status).toBe(1);
		expect(refused.stdout.split('\n')[0]).toBe(
			'🔍 Introspecting database: (connection string not shown)',
		);
		expect(refused.stderr.trim()).toBe(`❌ ${refusal}`);
		expect(existsSync(join(directory, 'refused.ts'))).toBe(false);

		const unverified = execute(directory, ['verify', '--db', address]);
		expect(unverified.status).toBe(1);
		expect(unverified.stdout.split('\n')[1]).toBe(
			'   Database: (connection string not shown)',
		);
		expect(unverified.stderr.trim()).toBe(`❌ Error: ${refusal}`);

		const json = execute(directory, ['verify', '--db', address, '--json']);
		expect(json.status).toBe(1);
		expect(JSON.parse(json.stdout)).toMatchObject({ error: refusal });
	}, 120_000);

	it('counts the rows that raw SQL writes, and keeps an empty error', async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		directories.push(directory);
		const schema = testSchema();
		schemas.push(schema);
		await createSchema(schema);
		const table = `${quoteIdent(schema)}.employees`;
		await (await getTestPool()).query(
			`CREATE TABLE ${table} (id integer PRIMARY KEY)`,
		);

		const connection = await createDbConnection(databaseUrl);
		try {
			const run = async (sql: string) => {
				const { executionTimeMs: _, ...result } =
					await connection.executeRaw(sql);
				return result;
			};
			expect(await run(`INSERT INTO ${table} VALUES (1), (2)`)).toMatchObject({
				rows: [],
				columns: [],
				affectedRows: 2,
			});
			expect(
				(await run(`DO $$ BEGIN DELETE FROM ${table} WHERE id = 2; END $$`))
					.affectedRows,
			).toBeUndefined();
			expect(
				await run(`UPDATE ${table} SET id = id + 10 WHERE id = 1`),
			).toMatchObject({ affectedRows: 1 });
			expect(
				await run(
					`MERGE INTO ${table} t USING (VALUES (11, 1)) AS v(old, new) ON t.id = v.old WHEN MATCHED THEN UPDATE SET id = v.new`,
				),
			).toMatchObject({ affectedRows: 1 });
			// The rows of the read do not stay when the last statement returns none.
			expect(
				await run(
					`SELECT id FROM ${table}; UPDATE ${table} SET id = id WHERE id = 9`,
				),
			).toMatchObject({ rows: [], columns: [], affectedRows: 0 });
			expect(await run(`SELECT id FROM ${table} WHERE id = 9`)).toMatchObject({
				rows: [],
				columns: ['id'],
				rowCount: 0,
			});
			expect(
				await run(
					`INSERT INTO ${table} VALUES (3), (4); DELETE FROM ${table} WHERE id = 1; SELECT id FROM ${table} ORDER BY id`,
				),
			).toMatchObject({
				rows: [{ id: 3 }, { id: 4 }],
				columns: ['id'],
				rowCount: 2,
				affectedRows: 3,
			});
			expect(
				await run("DO $$ BEGIN RAISE EXCEPTION USING MESSAGE = ''; END $$"),
			).toEqual({ rows: [], columns: [], rowCount: 0, error: '' });
		} finally {
			await connection.close();
		}

		await writeFile(
			join(directory, 'dbsp.schema.ts'),
			"import { schema } from '@dbsp/core';\nexport default schema({ employees: { id: { type: 'integer', primaryKey: true } } });\n",
		);
		await writeFile(
			join(directory, 'rows.sql'),
			'INSERT INTO employees VALUES (5), (6);\nINSERT INTO employees VALUES (7);\n',
		);
		await writeFile(
			join(directory, 'none.sql'),
			'DELETE FROM employees WHERE id = 9;\n',
		);
		await writeFile(
			join(directory, 'table.sql'),
			'CREATE TABLE projects (id integer);\n',
		);
		const imported = execute(directory, [
			'repl',
			'--db',
			databaseUrl,
			'--use',
			schema,
			'--import',
			'rows.sql',
			'none.sql',
			'table.sql',
			'--eval',
			'.tables',
		]);
		expect(imported.status, imported.stderr).toBe(0);
		expect(
			imported.stdout.split('\n').filter((line) => line.includes('Imported:')),
		).toEqual([
			`✅ Imported: rows.sql (3 rows affected) (schema: ${schema})`,
			`✅ Imported: none.sql (0 rows affected) (schema: ${schema})`,
			`✅ Imported: table.sql (schema: ${schema})`,
		]);
	}, 60_000);

	/** A session on a table of its own, with these parameters in its URL. */
	async function open(parameters: Record<string, string> = {}) {
		if (!process.env.DATABASE_URL)
			throw new Error('DATABASE_URL is required for CLI E2E');
		const databaseUrl = new URL(process.env.DATABASE_URL);
		for (const [name, value] of Object.entries(parameters))
			databaseUrl.searchParams.set(name, value);
		const scope = testSchema();
		schemas.push(scope);
		await createSchema(scope);
		const observer = await getTestPool();
		const table = `${quoteIdent(scope)}.employees`;
		await observer.query(`CREATE TABLE ${table} (id integer PRIMARY KEY)`);

		const model = schema({
			employees: { id: { type: 'integer', primaryKey: true } },
		});
		const engine = new ReplEngine({
			schema: { definition: model, model: model.model } as never,
			schemaPath: 'dbsp.schema.ts',
			databaseUrl: databaseUrl.href,
			initialExecMode: true,
		});
		const results: ExecutionResult[] = [];
		const messages: string[] = [];
		engine.on((event) => {
			if (event.type === 'execution-result') results.push(event.result);
			if (event.type === 'error' || event.type === 'info')
				messages.push(event.message);
		});
		await engine.init();
		return {
			engine,
			scope,
			table,
			insert: `!INSERT INTO ${table} VALUES (1)`,
			submit: async (input: string) => {
				const before = results.length;
				await engine.submit(input);
				expect(results).toHaveLength(before + 1);
				return results[before] as ExecutionResult;
			},
			command: async (input: string) => {
				const before = messages.length;
				await engine.submit(input);
				expect(messages).toHaveLength(before + 1);
				return messages[before];
			},
			stored: async () =>
				(await observer.query(`SELECT id FROM ${table} ORDER BY id`)).rows,
			observer,
		};
	}

	describe('a transaction opened by a raw BEGIN (#2184)', () => {
		it.each([
			['!COMMIT', [{ id: 1 }]],
			['!ROLLBACK', []],
		])('holds its write over a pause, until %s', async (end, kept) => {
			const { engine, insert, submit, stored } = await open();
			try {
				vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
				try {
					await submit('!BEGIN');
					await vi.advanceTimersByTimeAsync(3_600_000);
					expect((await submit(insert)).affectedRows).toBe(1);
					await vi.advanceTimersByTimeAsync(3_600_000);
				} finally {
					vi.useRealTimers();
				}
				expect(await stored()).toEqual([]);
				expect((await submit(end)).error).toBeUndefined();
				expect(await stored()).toEqual(kept);
			} finally {
				await engine.destroy();
			}
		});

		it('says that a COMMIT after an error rolled the transaction back (#2188)', async () => {
			const { engine, insert, submit, stored } = await open();
			const reason =
				'PostgreSQL rolled the transaction back because one of its statements failed';
			try {
				for (const [end, error] of [
					['!COMMIT', reason],
					[
						`!COMMIT; ${insert.slice(1)}`,
						`${reason}. The statements after it in the same text ran`,
					],
				] as const) {
					await submit('!BEGIN');
					await submit(insert);
					expect((await submit('!SELECT nope')).error).toBe(
						'column "nope" does not exist',
					);
					expect((await submit(end)).error).toBe(error);
				}
				expect(await stored()).toEqual([{ id: 1 }]);
			} finally {
				await engine.destroy();
			}
		});

		it('refuses every statement once its connection is lost, until .rollback', async () => {
			const { engine, insert, submit, stored, observer } = await open();
			try {
				await submit('!BEGIN');
				const { rows } = await submit('!SELECT pg_backend_pid() AS pid');
				await observer.query('SELECT pg_terminate_backend($1::integer, 5000)', [
					rows[0]?.pid,
				]);
				// The loss is seen before the first statement or by it. The second
				// one is refused without being sent.
				expect((await submit(insert)).error).toMatch(
					/terminating connection due to administrator command\. The transaction is lost: no statement runs before \.rollback\.$/,
				);
				expect((await submit(insert)).error).toBe(
					'PostgreSQL connection lost while dbsp held it: terminating connection due to administrator command. The transaction is lost: no statement runs before .rollback.',
				);
				expect(await stored()).toEqual([]);
				await engine.submit('.rollback');
				expect((await submit(insert)).error).toBe(NEW_CONNECTION);
				expect((await submit(insert)).affectedRows).toBe(1);
				expect(await stored()).toEqual([{ id: 1 }]);
			} finally {
				await engine.destroy();
			}
		});

		it.each([
			['its first statement', []],
			['a later statement', ['!BEGIN']],
		])(
			'closes while %s runs, and refuses the one that waits',
			async (_, before) => {
				const { engine, table, submit, stored, observer, insert } =
					await open();
				const lock = 2184;
				let running: Promise<unknown> | undefined;
				const holder = await observer.connect();
				await holder.query('SELECT pg_advisory_lock($1)', [lock]);
				try {
					for (const text of before) await submit(text);
					const text = `${before.length ? '' : 'BEGIN; '}INSERT INTO ${table} VALUES (2); SELECT pg_advisory_lock(${lock})`;
					running = submit(`!${text}`).then(() => submit(insert));
					await vi.waitFor(async () => {
						const { rows } = await observer.query(
							"SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query = $1",
							[text],
						);
						expect(rows).toHaveLength(1);
					});
				} finally {
					const closed = engine.destroy();
					await holder.query('SELECT pg_advisory_unlock($1)', [lock]);
					holder.release();
					await closed;
					await running;
				}
				expect(await stored()).toEqual([]);
			},
			10_000,
		);

		it('ends the transaction when .commit gets no answer in time', async () => {
			const { engine, table, submit, command, stored, observer } = await open({
				query_timeout: '300',
			});
			const refusal = table.replace('employees', 'refusal');
			try {
				await observer.query(`
					CREATE FUNCTION ${refusal}() RETURNS trigger LANGUAGE plpgsql AS
						$$ BEGIN PERFORM pg_sleep(1); RAISE EXCEPTION 'refused'; END $$;
					CREATE CONSTRAINT TRIGGER slow_refusal AFTER INSERT ON ${table}
						DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${refusal}()`);
				await submit('!BEGIN');
				await submit(`!INSERT INTO ${table} VALUES (1)`);
				expect(await command('.commit')).toMatch(/Query read timeout/);
				expect(await command('.commit')).toMatch(/No active transaction/);
				expect(await stored()).toEqual([]);
			} finally {
				await engine.destroy();
			}
		});
	});

	describe('the connection of a session (#2378)', () => {
		const currentUser = '!SELECT current_user AS name';
		const searchPath = "!SELECT current_setting('search_path') AS path";

		/** Ends the connection of the session, from PostgreSQL. */
		async function endBackend({
			submit,
			observer,
		}: Awaited<ReturnType<typeof open>>) {
			const { rows } = await submit('!SELECT pg_backend_pid() AS pid');
			await observer.query('SELECT pg_terminate_backend($1::integer, 5000)', [
				rows[0]?.pid,
			]);
		}

		it('keeps its role over a pause', async () => {
			const { engine, submit } = await open();
			try {
				vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
				try {
					await submit('!SET ROLE pg_monitor');
					await vi.advanceTimersByTimeAsync(3_600_000);
				} finally {
					vi.useRealTimers();
				}
				expect((await submit(currentUser)).rows).toEqual([
					{ name: 'pg_monitor' },
				]);
			} finally {
				await engine.destroy();
			}
		});

		it.each(['pg_terminate_backend', 'idle_session_timeout'])(
			'refuses one statement after %s, before it runs with other rights',
			async (cause) => {
				const opened = await open();
				const { engine, insert, submit, stored, observer } = opened;
				try {
					await submit('!SET ROLE pg_monitor');
					if (cause === 'pg_terminate_backend') await endBackend(opened);
					else {
						const { rows } = await submit('!SELECT pg_backend_pid() AS pid');
						await submit('!SET idle_session_timeout = 50');
						await vi.waitFor(async () =>
							expect(
								(
									await observer.query(
										'SELECT 1 FROM pg_stat_activity WHERE pid = $1',
										[rows[0]?.pid],
									)
								).rows,
							).toEqual([]),
						);
					}
					// The driver sees the loss before the first statement, or by it.
					const first = (await submit(insert)).error;
					if (first !== NEW_CONNECTION) {
						expect(first).toMatch(/terminat/i);
						expect((await submit(insert)).error).toBe(NEW_CONNECTION);
					}
					expect(await stored()).toEqual([]);
					expect((await submit(insert)).affectedRows).toBe(1);
					expect(await stored()).toEqual([{ id: 1 }]);
				} finally {
					await engine.destroy();
				}
			},
		);

		it('refuses the first statement when the connection ends before it', async () => {
			const name = `first_${randomUUID()}`;
			const { engine, insert, submit, stored, observer } = await open({
				application_name: name,
			});
			try {
				const ended = await observer.query(
					'SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE application_name = $1',
					[name],
				);
				expect(ended.rows).toEqual([{ pg_terminate_backend: true }]);
				const first = (await submit(insert)).error;
				if (first !== NEW_CONNECTION) {
					expect(first).toMatch(/terminat/i);
					expect((await submit(insert)).error).toBe(NEW_CONNECTION);
				}
				expect(await stored()).toEqual([]);
				expect((await submit(insert)).affectedRows).toBe(1);
			} finally {
				await engine.destroy();
			}
		});

		it('keeps a connection that answers again after a timeout', async () => {
			const { engine, submit, command } = await open({ query_timeout: '1000' });
			try {
				await submit('!SET ROLE pg_monitor');
				await submit('!BEGIN');
				// Neither this statement nor the question after it gets an answer in time.
				expect((await submit('!SELECT pg_sleep(2.4)')).error).toBe(
					'Query read timeout',
				);
				expect(await command('.commit')).toContain('committed');
				expect((await submit('!SELECT 1/0')).error).toBe('division by zero');
				expect((await submit(currentUser)).rows).toEqual([
					{ name: 'pg_monitor' },
				]);
			} finally {
				await engine.destroy();
			}
		});

		it('refuses a .begin and a program in the same way', async () => {
			const opened = await open();
			const { engine, scope, submit, command, stored } = opened;
			const program =
				'insert into employees set id = 2 | select id | bind added\nemployees | select id!';
			const settle = async (run: () => Promise<string | undefined>) => {
				const first = await run();
				return first?.includes(NEW_CONNECTION) ? first : run();
			};
			try {
				await command(`.use ${scope}`);
				await endBackend(opened);
				expect(await settle(() => command('.begin'))).toContain(NEW_CONNECTION);
				expect(await command('.begin')).toContain('Transaction started');
				await command('.rollback');
				await endBackend(opened);
				expect(await settle(async () => (await submit(program)).error)).toBe(
					NEW_CONNECTION,
				);
				expect(await stored()).toEqual([]);
				expect((await submit(program)).affectedRows).toBe(1);
			} finally {
				await engine.destroy();
			}
		});

		it.each(['.dump', '.load'])(
			'refuses a %s in the same way',
			async (name) => {
				const opened = await open();
				const { engine, scope, command, stored } = opened;
				try {
					const directory = await mkdtemp(
						join(repositoryRoot, '.dbsp-cli-usage-'),
					);
					directories.push(directory);
					const file = join(directory, 'rows.csv');
					if (name === '.load') await writeFile(file, 'id\n1\n');
					const transfer = `${name} employees ${file}`;
					await command(`.use ${scope}`);
					await endBackend(opened);
					const first = await command(transfer);
					if (!first?.includes(NEW_CONNECTION))
						expect(await command(transfer)).toContain(NEW_CONNECTION);
					expect(await stored()).toEqual([]);
					expect(await readdir(directory)).toEqual(
						name === '.load' ? ['rows.csv'] : [],
					);
					expect(await command(transfer)).toMatch(
						/^✅ (Dumped 0|Loaded 1) rows?\b/,
					);
				} finally {
					await engine.destroy();
				}
			},
		);

		it('refuses the first statement after the .rollback of a lost transaction', async () => {
			const opened = await open();
			const { engine, insert, submit, command, stored } = opened;
			try {
				await submit('!SET ROLE pg_monitor');
				await submit('!BEGIN');
				await endBackend(opened);
				expect((await submit(insert)).error).toMatch(
					/The transaction is lost: no statement runs before \.rollback\.$/,
				);
				// It commits nothing, and does not take the place of .rollback.
				expect(await command('.commit')).toMatch(
					/^❌ Commit failed: .*no statement runs before \.rollback\.$/,
				);
				expect((await submit(insert)).error).toMatch(/before \.rollback\.$/);
				await engine.submit('.rollback');
				expect((await submit(insert)).error).toBe(NEW_CONNECTION);
				expect(await stored()).toEqual([]);
			} finally {
				await engine.destroy();
			}
		});

		it('says after an .import what the search_path is', async () => {
			const { engine, scope, submit, command, stored } = await open();
			const note =
				'the search_path of the session is now the one of this import. ' +
				'To go back to the one of the connection: !RESET search_path';
			const path = async () => (await submit(searchPath)).rows[0]?.path;
			try {
				const directory = await mkdtemp(
					join(repositoryRoot, '.dbsp-cli-usage-'),
				);
				directories.push(directory);
				const load = async (sql: string) => {
					await writeFile(join(directory, 'file.sql'), sql);
					return command(`.import ${join(directory, 'file.sql')}`);
				};
				const initial = await path();
				expect(await load('SELECT 1')).not.toContain('search_path');

				await command(`.use ${scope}`);
				expect(
					(await load('INSERT INTO employees VALUES (1)'))?.split('\n'),
				).toEqual([expect.stringContaining('✅ Imported'), `Note: ${note}`]);
				expect(await path()).toBe(`${scope}, public`);
				await submit('!RESET search_path');
				expect(await path()).toBe(initial);

				expect(
					await load(
						'BEGIN; INSERT INTO employees VALUES (2); COMMIT; SELECT 1/0',
					),
				).toBe(
					`❌ Import failed: division by zero\nIf the file committed before the error, ${note}`,
				);
				expect(await path()).toBe(`${scope}, public`);

				expect(
					await load('SELECT pg_terminate_backend(pg_backend_pid())'),
				).toContain('❌ Import failed: terminating connection');
				expect(await load('INSERT INTO employees VALUES (3)')).toBe(
					`❌ Import failed: ${NEW_CONNECTION}`,
				);
				expect(await stored()).toEqual([{ id: 1 }, { id: 2 }]);
			} finally {
				await engine.destroy();
			}
		});

		/** `dbsp repl` in a terminal, connected, with exec mode on and a role. */
		async function terminalOn(database: URL, setup?: string) {
			const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
			directories.push(directory);
			await writeFile(
				join(directory, 'dbsp.schema.ts'),
				"import { schema } from '@dbsp/core';\nexport default schema({ employees: { id: { type: 'integer', primaryKey: true } } });\n",
			);
			const opened = openTerminal(directory, database.href, setup);
			const { waitForText } = opened;
			/** Types an input, and waits until the terminal takes the next one. */
			const submit = async (input: string) => {
				await opened.submit(input);
				await waitForText(input);
				await waitForText('Enter query');
				// The prompt is shown before it listens again.
				await delay(500);
			};
			try {
				await waitForText('Connected to database');
				await submit('.exec on');
				await submit('!SET ROLE pg_monitor');
			} catch (error) {
				await opened.end();
				throw error;
			}
			/** Waits for a text anywhere in what the terminal showed. */
			const sees = (text: RegExp) =>
				vi.waitFor(
					() =>
						expect(
							stripVTControlCharacters(opened.shown()).replaceAll('\r', ''),
						).toMatch(text),
					{ timeout: 15_000, interval: 50 },
				);
			return { ...opened, submit, sees };
		}

		it('keeps the role of a terminal over a pause', async () => {
			// The pauses of half a minute or more last a tenth of a second here.
			const { submit, sees, end } = await terminalOn(
				new URL(process.env.DATABASE_URL as string),
				`const wait = globalThis.setTimeout;
				globalThis.setTimeout = (run, ms, ...rest) => wait(run, ms >= 30000 ? 100 : ms, ...rest);`,
			);
			try {
				await submit("!SELECT 'set' || 'tled' AS state");
				await sees(/settled/);
				await delay(1000);
				await submit("!SELECT 'role=' || current_user AS state");
				await sees(/role=pg_monitor/);
			} finally {
				await end();
			}
		}, 60_000);

		it('drops what waits in a terminal whose connection is lost', async () => {
			const { engine, table, stored } = await open();
			await engine.destroy();
			const url = new URL(process.env.DATABASE_URL as string);
			url.searchParams.set('query_timeout', '3000');
			const { submit, sees, end } = await terminalOn(url);
			try {
				await submit('!SELECT pg_sleep(8)');
				for (const id of [1, 2, 3])
					await submit(`!INSERT INTO ${table} VALUES (${id})`);
				await sees(/Query read timeout/);
				await sees(/The connection to PostgreSQL was lost/);
				for (const id of [2, 3])
					await sees(
						new RegExp(
							`VALUES \\(${id}\\)\\s+[^\\w\\s]*\\s*Not run: the connection was lost before this input\\.`,
						),
					);
				expect(await stored()).toEqual([]);
				await submit(`!INSERT INTO ${table} VALUES (4)`);
				await vi.waitFor(
					async () => expect(await stored()).toEqual([{ id: 4 }]),
					8000,
				);
			} finally {
				await end();
			}
		}, 60_000);

		it('ends a terminal that is left while it connects', async () => {
			if (!process.env.DATABASE_URL)
				throw new Error('DATABASE_URL is required for CLI E2E');
			const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
			directories.push(directory);
			await writeFile(
				join(directory, 'dbsp.schema.ts'),
				"import { schema } from '@dbsp/core';\nexport default schema({ employees: { id: { type: 'integer', primaryKey: true } } });\n",
			);
			const target = new URL(process.env.DATABASE_URL);
			// A server that answers only once the terminal is left.
			const waiting: Socket[] = [];
			const server = createServer((socket) => {
				socket.on('error', () => {});
				waiting.push(socket);
			});
			await once(server.listen(0, '127.0.0.1'), 'listening');
			const slow = new URL(target);
			slow.hostname = '127.0.0.1';
			slow.port = String((server.address() as AddressInfo).port);
			const { terminal, waitForText, end } = openTerminal(directory, slow.href);
			try {
				await waitForText('Enter query');
				await vi.waitFor(() => expect(waiting).toHaveLength(1), 8000);
				terminal.stdin.write('\x03');
				await delay(500);
				const [socket] = waiting;
				const upstream = connect(Number(target.port || 5432), target.hostname);
				upstream.on('error', () => {});
				let answer = '';
				upstream.on('data', (bytes) => {
					answer += bytes;
				});
				socket?.pipe(upstream).pipe(socket);
				// Before, the process stayed for the 30 seconds of an idle connection.
				await waitForText('Terminal input mode restored');
				// The session was open, and it is closed.
				expect(answer).toContain('server_version');
				expect(upstream.closed).toBe(true);
			} finally {
				await end();
				for (const socket of waiting) socket.destroy();
				server.close();
			}
		}, 60_000);

		async function batch(
			lines: string[],
			{
				parameters = {},
				sql = 'SELECT 1',
				user,
			}: {
				parameters?: Record<string, string>;
				sql?: string;
				user?: string;
			} = {},
			args = ['--input', 'input.dbsp'],
		) {
			if (!process.env.DATABASE_URL)
				throw new Error('DATABASE_URL is required for CLI E2E');
			const url = new URL(process.env.DATABASE_URL);
			for (const [name, value] of Object.entries(parameters))
				url.searchParams.set(name, value);
			if (user) url.username = user;
			const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
			directories.push(directory);
			for (const [name, text] of [
				[
					'dbsp.schema.ts',
					"import { schema } from '@dbsp/core';\nexport default schema({});\n",
				],
				['import.sql', sql],
				['input.dbsp', lines.join('\n')],
			] as const)
				await writeFile(join(directory, name), text);
			const { status, stdout } = execute(directory, [
				'repl',
				'--db',
				url.href,
				...args,
				'--format',
				'json',
			]);
			const { queries } = JSON.parse(stdout) as { queries: BatchResult[] };
			return { status, queries };
		}
		const cut = 'SELECT pg_terminate_backend(pg_backend_pid())';

		it.each([
			['its connection is lost', cut, {}, 'terminating connection due to'],
			[
				'a statement gets no answer in time',
				'SELECT pg_sleep(3)',
				{ query_timeout: '1000' },
				'Query read timeout',
			],
		])(
			'stops a batch when %s',
			async (_, statement, parameters, reason) => {
				const { engine, table, stored } = await open();
				await engine.destroy();
				const { status, queries } = await batch(
					[
						`!INSERT INTO ${table} VALUES (1)`,
						`!${statement}`,
						`!INSERT INTO ${table} VALUES (2)`,
						`!INSERT INTO ${table} VALUES (3)`,
					],
					{ parameters },
				);
				expect(queries.map((query) => query.status)).toEqual([
					'executed',
					'failed',
					'failed',
					'not-run',
				]);
				expect(queries[1]?.error).toContain(`Database error: ${reason}`);
				expect(queries[2]?.error).toBe(`Database error: ${NEW_CONNECTION}`);
				expect(status).toBe(1);
				expect(await stored()).toEqual([{ id: 1 }]);
			},
			60_000,
		);

		it('stops a batch that cannot connect again, with the real error', async () => {
			const user = `cli_usage_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
			const observer = await getTestPool();
			const { password } = new URL(process.env.DATABASE_URL as string);
			await observer.query(
				`CREATE ROLE ${user} SUPERUSER LOGIN PASSWORD '${decodeURIComponent(password)}'`,
			);
			try {
				const { status, queries } = await batch(
					[
						`!ALTER ROLE ${user} NOLOGIN`,
						`!${cut}`,
						currentUser,
						'.use public',
						currentUser,
					],
					{ user },
				);
				expect(queries.map((query) => query.status)).toEqual([
					'executed',
					'failed',
					'failed',
					'not-run',
					'not-run',
				]);
				expect(queries[2]?.error).toBe(
					`Database error: role "${user}" is not permitted to log in`,
				);
				expect(status).toBe(1);
			} finally {
				await observer.query(`DROP ROLE ${user}`);
			}
		}, 60_000);

		it('does not run --eval after an --import that loses the connection', async () => {
			const { engine, table, stored } = await open();
			await engine.destroy();
			const { status, queries } = await batch([], { sql: cut }, [
				'--import',
				'import.sql',
				'--eval',
				`!INSERT INTO ${table} VALUES (1)`,
			]);
			expect(queries.map((query) => query.status)).toEqual([
				'failed',
				'failed',
			]);
			expect(queries[1]?.error).toBe(`Database error: ${NEW_CONNECTION}`);
			expect(status).toBe(1);
			expect(await stored()).toEqual([]);
		}, 60_000);

		it('keeps the search_path of an .import in a batch', async () => {
			const scope = testSchema();
			schemas.push(scope);
			await createSchema(scope);
			const { status, queries } = await batch([
				`.use ${scope}`,
				'.import import.sql',
				searchPath,
			]);
			expect(queries[2]?.rows).toEqual([{ path: `${scope}, public` }]);
			expect(status).toBe(0);
		}, 60_000);
	});

	it('exports and reports every row of a table larger than the interactive display', async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		directories.push(directory);
		const schema = testSchema();
		schemas.push(schema);
		await createSchema(schema);
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE ${quoteIdent(schema)}.employees AS SELECT i AS id FROM generate_series(1, 150) AS i`,
		);
		await writeFile(
			join(directory, 'dbsp.schema.ts'),
			"import { schema } from '@dbsp/core';\nexport default schema({ employees: { id: { type: 'integer', primaryKey: true } } });\n",
		);
		const ids = Array.from({ length: 150 }, (_, i) => String(i + 1));
		const read = `!SELECT id FROM ${quoteIdent(schema)}.employees ORDER BY id`;
		const run = async (lines: string[], ...options: string[]) => {
			await writeFile(join(directory, 'input.dbsp'), lines.join('\n'));
			const result = execute(directory, [
				'repl',
				'--db',
				databaseUrl,
				'--input',
				'input.dbsp',
				...options,
			]);
			expect(result.status, result.stderr).toBe(0);
			return result.stdout;
		};

		expect(await run([`.use ${schema}`, '.dump employees rows.csv'])).toContain(
			`✅ Dumped 150 rows, 1 columns from ${schema}.employees to rows.csv`,
		);
		const csv = await readFile(join(directory, 'rows.csv'), 'utf8');
		const [header, ...exported] = csv.trimEnd().split('\n');
		expect(header).toBe('id');
		// The export has no declared order.
		expect(exported.sort((a, b) => Number(a) - Number(b))).toEqual(ids);

		// The second read goes through NQL.
		const report = JSON.parse(
			await run(
				[`.use ${schema}`, read, 'employees | order by id'],
				'--format',
				'json',
			),
		);
		const rows = ids.map((id) => ({ id: Number(id) }));
		const reads = report.queries.filter(
			({ rowCount }: { rowCount?: number }) => rowCount !== undefined,
		);
		expect(reads).toHaveLength(2);
		for (const { rowCount, rows: reported, output } of reads) {
			expect(rowCount).toBe(150);
			expect(reported).toEqual(rows);
			// The rows follow the text of the statement.
			const start = output.search(/^\[$/m);
			expect(JSON.parse(output.slice(start))).toEqual(rows);
		}

		for (const [mode, lines] of [
			['csv', ['id', ...ids]],
			['table', ['id', '---', ...ids]],
		] as const) {
			const shown = (await run([`.output ${mode}`, read]))
				.split('\n')
				.map((line) => line.trim());
			const start = shown.indexOf('id');
			const end = shown.indexOf('', start);
			expect(shown.slice(start, end === -1 ? undefined : end)).toEqual(lines);
		}
	}, 120_000);

	it('reports the values of an included row as PostgreSQL wrote them (#2075)', async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		directories.push(directory);
		const schema = testSchema();
		schemas.push(schema);
		await createSchema(schema);
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${quoteIdent(schema)}.departments (id integer PRIMARY KEY, attributes jsonb, opened date);
			CREATE TABLE ${quoteIdent(schema)}.employees (id integer PRIMARY KEY, "departmentId" integer, amounts numeric[], department_json numeric[]);
			INSERT INTO ${quoteIdent(schema)}.departments VALUES (1, '{"n":9007199254740993}', '2025-01-02');
			INSERT INTO ${quoteIdent(schema)}.employees VALUES (7, 1, '{9007199254740993,1.50}', '{5}');
		`);
		await writeFile(
			join(directory, 'dbsp.schema.ts'),
			`import { ref, schema } from '@dbsp/core';
export default schema({
	departments: { id: { type: 'integer', primaryKey: true }, attributes: 'jsonb', opened: 'date' },
	employees: { id: { type: 'integer', primaryKey: true }, departmentId: ref('departments', { inverse: 'employees' }), amounts: 'numeric[]' },
});
`,
		);
		const read =
			'employees | select id, department.opened, department.attributes';
		await writeFile(
			join(directory, 'input.dbsp'),
			[
				`.use ${schema}`,
				'.output csv',
				read,
				// This column has the name that an included relation would have.
				'employees | select id, amounts as department_json, department.opened | flat',
				'.output table',
				read,
				'.output json',
				read,
				// The table has a column of this name, which the schema does not declare.
				'employees | select *, department.opened, department.attributes',
				'.output csv',
				'employees | select *, department.opened, department.attributes',
			].join('\n'),
		);
		const result = execute(directory, [
			'repl',
			'--db',
			databaseUrl,
			'--input',
			'input.dbsp',
		]);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain(
			'\nid,department_json\n7,"[{""opened"":""2025-01-02"",""attributes"":{""n"":9007199254740993}}]"\n',
		);
		expect(result.stdout).toContain(
			'\nid,department_json,department.opened\n7,"[9007199254740993,1.50]",2025-01-02\n',
		);
		expect(result.stdout).toContain(
			'\n7  | [{"opened":"2025-01-02","attributes":{"n":9007199254740993}}]\n',
		);
		expect(result.stdout.replace(/\s/g, '')).toContain(
			'[{"id":7,"department_json":[{"opened":"2025-01-02","attributes":{"n":9007199254740993}}]}]',
		);
		expect(result.stdout.replace(/\s/g, '')).toContain(
			'"amounts":[9007199254740993,1.50],"department_json":[{"opened":"2025-01-02","attributes":{"n":9007199254740993}}]}]',
		);
		expect(result.stdout).toContain(
			'\nid,departmentId,amounts,department_json,department_json\n7,1,"[9007199254740993,1.50]",[5],"[{""opened"":""2025-01-02"",""attributes"":{""n"":9007199254740993}}]"\n',
		);
	}, 60_000);

	describe.each(['Europe/Paris', 'America/New_York'])(
		'the values of PostgreSQL, with the time zone %s',
		(timeZone) => {
			// name, type, value, and the cells of a report by the name of their column
			const values: [string, string, string, Record<string, string>][] = [
				['day', 'date', '2026-01-02', { day: '2026-01-02' }],
				['no_end', 'date', 'infinity', { no_end: 'infinity' }],
				[
					'local',
					'timestamp',
					'2026-01-02 00:00:00.123456',
					{ local: '2026-01-02 00:00:00.123456' },
				],
				[
					'instant',
					'timestamptz',
					'2026-01-02 03:04:05.678901+00',
					{ instant: '2026-01-02 03:04:05.678901+00' },
				],
				['no_start', 'timestamptz', '-infinity', { no_start: '-infinity' }],
				['badge', 'bytea', '\\x00ff', { badge: '\\x00ff' }],
				[
					'leave',
					'interval',
					'1 day 02:00:00',
					{ leave_days: '1', leave_hours: '2' },
				],
				['no_leave', 'interval', '00:00:00', { no_leave: '00:00:00' }],
				['desk', 'point', '(1,2)', { desk_x: '1', desk_y: '2' }],
				['teams', 'integer[]', '{1,2}', { teams: '[1,2]' }],
				['names', 'text[]', '{a,"b,c"}', { names: '["a","b,c"]' }],
				[
					'days',
					'date[]',
					'{2026-01-02,infinity}',
					{ days: '{2026-01-02,infinity}' },
				],
				['badges', 'bytea[]', '{"\\\\x00ff"}', { badges: '{"\\\\x00ff"}' }],
				['active', 'boolean', 'true', { active: 'true' }],
				[
					'salary',
					'numeric',
					'12345678901234567890.10',
					{ salary: '12345678901234567890.10' },
				],
				['ratio', 'float8', 'Infinity', { ratio: 'Infinity' }],
				['attributes_tier', 'text', 'gold', { attributes_tier: 'gold' }],
				['attributes', 'jsonb', '{"tier": 1}', { attributes: '{"tier": 1}' }],
				['note', 'jsonb', '"text"', { note: 'text' }],
				['nothing', 'jsonb', '{}', { nothing: '{}' }],
				['unset', 'jsonb', 'null', { unset: 'null' }],
			];
			const run = async (lines: string[]) => {
				const databaseUrl = process.env.DATABASE_URL;
				if (!databaseUrl)
					throw new Error('DATABASE_URL is required for CLI E2E');
				const directory = await mkdtemp(
					join(repositoryRoot, '.dbsp-cli-usage-'),
				);
				directories.push(directory);
				await writeFile(
					join(directory, 'dbsp.schema.ts'),
					"import { schema } from '@dbsp/core';\nexport default schema({ employees: { id: 'integer' } });\n",
				);
				await writeFile(join(directory, 'input.dbsp'), lines.join('\n'));
				const result = execute(
					directory,
					['repl', '--db', databaseUrl, '--input', 'input.dbsp'],
					timeZone,
				);
				expect(result.status, result.stderr).toBe(0);
				return result.stdout;
			};

			it('are all in a CSV and in a table report', async () => {
				const read = `!SELECT ${values
					.map(([name, type, value]) => `'${value}'::${type} AS ${name}`)
					.join(', ')}`;
				const lines = (
					await run([
						'!SET TIME ZONE 0',
						'.output csv',
						read,
						'.output table',
						read,
					])
				).split('\n');
				const expected = Object.assign(
					{},
					...values.map(([, , , cells]) => cells),
				) as Record<string, string>;

				const cells = (line = '') => line.split('|').map((c) => c.trim());
				const table = lines.findIndex((line) => /^day +\|/.test(line));
				const header = cells(lines[table]);
				expect([...header].sort()).toEqual(Object.keys(expected).sort());
				const shown = cells(lines[table + 2]);
				expect(shown).toHaveLength(header.length);
				expect(
					Object.fromEntries(header.map((name, i) => [name, shown[i]])),
				).toEqual(expected);

				const csv = lines.indexOf(
					'day,no_end,local,instant,no_start,badge,no_leave,teams,names,days,badges,active,salary,ratio,attributes_tier,attributes,note,nothing,unset,leave_days,leave_hours,desk_x,desk_y',
				);
				expect(lines[csv + 1]).toBe(
					String.raw`2026-01-02,infinity,2026-01-02 00:00:00.123456,2026-01-02 03:04:05.678901+00,-infinity,\x00ff,00:00:00,"[1,2]","[""a"",""b,c""]","{2026-01-02,infinity}","{""\\x00ff""}",true,12345678901234567890.10,Infinity,gold,"{""tier"": 1}",text,{},null,1,2,1,2`,
				);
			}, 60_000);

			it('are all in the reports when columns have the same name (#2055)', async () => {
				const read = (sql: string) => [
					'.output csv',
					`!${sql}`,
					'.output table',
					`!${sql}`,
				];
				const report = await run([
					...read(
						"SELECT 1 AS id, DATE '2026-01-02' AS day, NULL AS id, 'infinity'::date AS day, true AS id",
					),
					...read(
						`SELECT '{"x":1}'::json AS id, 'hi' AS note, 2 AS id, NULL AS note`,
					),
					...read(`SELECT '{"a":1}'::json AS tag, 9 AS tag_a, 2 AS tag`),
					...read(
						`SELECT '{"ab\\u0000cd":1,"ab":2}'::json AS payload, 3 AS id, 4 AS id`,
					),
					...read(
						`SELECT 1 AS tag, 9 AS tag_a, '{"a":9007199254740993}'::json AS tag`,
					),
					...read("SELECT ARRAY['infinity'::date] AS list, ARRAY[1,2] AS list"),
					...read('SELECT 1 AS nothing, 2 AS nothing WHERE false'),
					'.output json',
					'!SELECT 1 AS "__proto__", 2 AS "__proto__"',
					"!SELECT 1 AS id, 'x' AS note, 2 AS id",
					'!SELECT 1 AS id, NULL AS id',
				]);
				for (const [csv, table] of [
					[
						['id,day,id,day,id', '1,2026-01-02,null,infinity,true'],
						[
							'id | day        | id   | day      | id  ',
							'---+------------+------+----------+-----',
							'1  | 2026-01-02 | null | infinity | true',
						],
					],
					[
						['id_x,note,id,note', '1,hi,2,null'],
						[
							'id_x | note | id | note',
							'-----+------+----+-----',
							'1    | hi   | 2  | null',
						],
					],
					[
						['tag,tag_a,tag', '"{""a"":1}",9,2'],
						[
							'tag     | tag_a | tag',
							'--------+-------+----',
							'{"a":1} | 9     | 2  ',
						],
					],
					[
						['payload_ab\0cd,payload_ab,id,id', '1,2,3,4'],
						[
							'payload_ab\0cd | payload_ab | id | id',
							'--------------+------------+----+---',
							'1             | 2          | 3  | 4 ',
						],
					],
					[
						['tag,tag_a,tag', '1,9,"{""a"":9007199254740993}"'],
						[
							'tag | tag_a | tag                   ',
							'----+-------+-----------------------',
							'1   | 9     | {"a":9007199254740993}',
						],
					],
					[
						['list,list', '{infinity},"[1,2]"'],
						['list       | list ', '-----------+------', '{infinity} | [1,2]'],
					],
				] as const) {
					expect(report).toContain(`\n${csv.join('\n')}\n`);
					expect(report).toContain(`\n${table.join('\n')}\n`);
				}
				expect(report).toContain(
					'[\n  {\n    "id": 2,\n    "note": "x"\n  }\n]',
				);
				expect(report).toContain('[\n  {\n    "id": null\n  }\n]');
				expect(report).toContain('[\n  {\n    "__proto__": 2\n  }\n]');
				expect(report).toContain('\n(empty result set)\n');
				expect(report).not.toMatch(/^nothing/m);
			}, 60_000);

			it('keep the numbers inside a JSON value or an array (#2075)', async () => {
				const read = `!SELECT '{"n":9007199254740993,"list":[1.50,{"x":-1e400}]}'::json AS a, '0.1234567890123456789'::jsonb AS b, ARRAY[[9007199254740993, NULL], [0.1234567890123456789, 2.50]] AS amounts, ARRAY['{"n": 9007199254740993}', NULL]::jsonb[] AS items, 1.5::float8 AS ratio`;
				const report = await run([
					'.output csv',
					read,
					'!SELECT 9007199254740993::numeric AS id, \'{"x":9007199254740993}\'::json AS id',
					"!SELECT ARRAY['NaN', 9007199254740993]::numeric[] AS unknown",
					"!SELECT i AS id, CASE WHEN i < 3 THEN ARRAY[9007199254740992 + i, 0.5] END AS amounts, ARRAY[json_build_object('n', 9007199254740992 + i)] AS items FROM generate_series(1, 3) AS i ORDER BY i",
					'.output table',
					read,
					"!SELECT ARRAY['Infinity', 9007199254740993]::numeric[] AS unknown",
					'.output json',
					'!SELECT \'{"x":1}\'::json AS id, 5 AS id',
					"!SELECT i AS id, ARRAY[json_build_object('n', 9007199254740992 + i, 's', '00123')] AS items, CASE WHEN i = 1 THEN ARRAY[]::numeric[] END AS amounts FROM generate_series(1, 2) AS i ORDER BY i",
					'!SELECT 5 AS id, \'{"x":9007199254740993}\'::json AS id',
					read,
				]);
				expect(report).toContain(
					`\n${[
						'id,amounts,items',
						'1,"[9007199254740993,0.5]","[{""n"":9007199254740993}]"',
						'2,"[9007199254740994,0.5]","[{""n"":9007199254740994}]"',
						'3,null,"[{""n"":9007199254740995}]"',
					].join('\n')}\n`,
				);
				expect(report).toMatch(
					/\nunknown +\n-+\n\{Infinity,9007199254740993\}\n/,
				);
				expect(report).toContain('[\n  {\n    "id": 5\n  }\n]');
				expect(report).toContain(
					'[\n  {\n    "id": {\n      "x": 9007199254740993\n    }\n  }\n]',
				);
				expect(report).toContain(
					`\n${[
						'b,amounts,items,ratio,a_n,a_list',
						'0.1234567890123456789,"[[9007199254740993,null],[0.1234567890123456789,2.50]]","[{""n"":9007199254740993},null]",1.5,9007199254740993,"[1.50,{""x"":-1e400}]"',
					].join('\n')}\n`,
				);
				expect(report).toContain(
					'\nid,id_x\n9007199254740993,9007199254740993\n',
				);
				expect(report).toContain('\nunknown\n"{NaN,9007199254740993}"\n');
				expect(report).toContain(
					'\n0.1234567890123456789 | [[9007199254740993,null],[0.1234567890123456789,2.50]] | [{"n":9007199254740993},null] | 1.5   | 9007199254740993 | [1.50,{"x":-1e400}]\n',
				);
				expect(report.replace(/\s/g, '')).toContain(
					'[{"id":1,"items":[{"n":9007199254740993,"s":"00123"}],"amounts":[]},{"id":2,"items":[{"n":9007199254740994,"s":"00123"}],"amounts":null}]',
				);
				const json = report.slice(report.lastIndexOf('[\n  {\n    "a"'));
				expect(json.slice(0, json.indexOf('\n]') + 2).replace(/\s/g, '')).toBe(
					'[{"a":{"n":9007199254740993,"list":[1.50,{"x":-1e400}]},"b":0.1234567890123456789,"amounts":[[9007199254740993,null],[0.1234567890123456789,2.50]],"items":[{"n":9007199254740993},null],"ratio":1.5}]',
				);
			}, 60_000);

			it('are all in the reports after the first 100 rows (#2055)', async () => {
				const report = await run([
					'.begin',
					'.output csv',
					'!SELECT i AS id, -i AS id FROM generate_series(1, 101) AS i ORDER BY i',
					'.output table',
					'!SELECT i AS id, -i AS id FROM generate_series(1, 101) AS i ORDER BY i',
					'.rollback',
				]);
				const numbers = Array.from({ length: 101 }, (_, i) => i + 1);
				expect(report).toContain(
					`\nid,id\n${numbers.map((i) => `${i},-${i}`).join('\n')}\n`,
				);
				expect(report).toContain(
					`\n${numbers.map((i) => `${`${i}`.padEnd(3)} | ${`-${i}`.padEnd(4)}`).join('\n')}\n`,
				);
			}, 60_000);

			it('keep the form of the driver in a JSON report', async () => {
				const report = await run([
					"!SELECT DATE '2026-01-02' AS day, 'infinity'::date AS no_end",
				]);
				const day = {
					'Europe/Paris': '2026-01-01T23:00:00.000Z',
					'America/New_York': '2026-01-02T05:00:00.000Z',
				}[timeZone];
				expect(report).toContain(
					`[\n  {\n    "day": "${day}",\n    "no_end": null\n  }\n]`,
				);
			}, 60_000);

			it('are the same for a read in a transaction, in another DateStyle, and past the 100th row', async () => {
				const dates = `!SELECT DATE '2026-01-02' - i AS day, CASE WHEN i = 1 THEN '{}' ELSE ARRAY[DATE '2026-01-02'] END AS days FROM generate_series(0, 101) AS i`;
				const lines = (
					await run([
						'.output csv',
						'.begin',
						dates,
						'.rollback',
						"!SET DateStyle TO 'SQL, DMY'",
						"!SET TIME ZONE 'UTC'",
						"!SELECT DATE '2026-01-02' AS british, ARRAY[DATE '2026-01-02'] AS list, ARRAY[TIMESTAMP '2026-01-02 03:04'] AS local, ARRAY[TIMESTAMPTZ '2026-01-02 03:04Z'] AS instant, ARRAY[NULL::date] AS unset",
					])
				).split('\n');
				const start = lines.indexOf('day,days');
				expect(lines.slice(start + 1, start + 3)).toEqual([
					'2026-01-02,{2026-01-02}',
					'2026-01-01,{}',
				]);
				expect(lines[start + 102]).toBe('2025-09-23,{2026-01-02}');
				expect(
					lines[lines.indexOf('british,list,local,instant,unset') + 1],
				).toBe(
					'02/01/2026,{02/01/2026},"{""02/01/2026 03:04:00""}","{""02/01/2026 03:04:00 UTC""}",{NULL}',
				);
			}, 60_000);
		},
	);

	it('writes control characters in a printable form on a terminal only', async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		directories.push(directory);
		const schema = testSchema();
		schemas.push(schema);
		await createSchema(schema);
		await (await getTestPool()).query(
			`CREATE TABLE ${quoteIdent(schema)}."t\u001b[2J" (id integer)`,
		);
		await writeFile(
			join(directory, 'dbsp.schema.ts'),
			"import { schema } from '@dbsp/core';\nexport default schema({});\n",
		);
		await writeFile(
			join(directory, 'input.dbsp'),
			[
				'.output csv',
				"!SELECT chr(27) || '[2J' || chr(155) || chr(9) || 'x' AS v",
				"!SELECT 'a' || chr(13) || 'b' || chr(127) || 'é' AS w",
				'.output json',
				"!SELECT chr(27) || '[2J' || chr(155) || chr(9) || 'x' AS v",
				"!DO $$ BEGIN RAISE EXCEPTION 'refused%', chr(27) || '[2J'; END $$",
			].join('\n'),
		);
		const repl = ['repl', '--db', databaseUrl, '--input', 'input.dbsp'];
		const shown = execute(directory, repl, undefined, ['stdout']);
		expect(shown.stdout).toContain('\nv\n\\u001b[2J\\u009b\tx\n');
		expect(shown.stdout).toContain('"v": "\\u001b[2J\\u009b\\tx"');
		expect(shown.stdout).toContain('a\\u000db\\u007fé');
		expect(shown.stdout).toContain('refused\\u001b[2J\n');
		expect(shown.stdout).not.toMatch(/[^\P{Cc}\n\t]/u);
		const piped = execute(directory, repl);
		expect(piped.stdout).toContain('\nv\n\u001b[2J\u009b\tx\n');
		expect(piped.stdout).toContain('"v": "\\u001b[2J\u009b\\tx"');
		expect(piped.stdout).toContain('a\rb\u007fé');
		expect(piped.stdout).toContain('refused\u001b[2J\n');

		const verify = ['verify', '--db', databaseUrl, '--schema-name', schema];
		const drift = execute(directory, verify, undefined, ['stdout']).stdout;
		expect(drift).toContain('Drop table "t\\u001b[2J"\n');
		expect(drift).not.toContain('\u001b');
		expect(execute(directory, verify, undefined, ['stderr']).stdout).toContain(
			'Drop table "t\u001b[2J"\n',
		);

		const missing = ['repl', '--input', 'none\u001b[2J.dbsp'];
		const refused = execute(directory, missing, undefined, ['stderr']);
		expect(refused.stderr).toContain('none\\u001b[2J.dbsp');
		expect(refused.stderr).not.toContain('\u001b');
		expect(execute(directory, missing, undefined, ['stdout']).stderr).toContain(
			'none\u001b[2J.dbsp',
		);
	}, 60_000);

	it('keeps the existing CLI target when the session defaults to a different schema', async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const database = testSchema();
		const administrator = await getTestPool();
		const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		directories.push(directory);
		await administrator.query(
			`CREATE DATABASE ${quoteIdent(database)} TEMPLATE template0`,
		);
		const url = new URL(databaseUrl);
		url.pathname = `/${database}`;
		const fixture = new Pool({ connectionString: url.toString() });
		try {
			await fixture.query(`
				CREATE SCHEMA tenant;
				CREATE TABLE public.items (id integer PRIMARY KEY);
				CREATE TABLE tenant.other (id integer PRIMARY KEY);
			`);
			const file = join(directory, 'dbsp.schema.ts');
			await writeFile(
				file,
				"import { schema } from '@dbsp/core';\nexport default schema({ items: { id: { type: 'integer', primaryKey: true } } });\n",
			);
			url.searchParams.set('options', '-c search_path=tenant,public');
			const command = ['verify', '--db', url.toString(), '--json'];
			const ordinary = execute(directory, command);
			expect(ordinary.status, ordinary.stderr).toBe(0);
			expect(JSON.parse(ordinary.stdout)).toMatchObject({
				valid: true,
				dbTables: ['items'],
			});
			const tenantCommand = new URL(url);
			tenantCommand.searchParams.set('options', '-c search_path=public,tenant');
			const tenant = execute(directory, [
				'verify',
				'--db',
				tenantCommand.toString(),
				'--json',
				'--schema-name',
				'tenant',
			]);
			expect(tenant.status, tenant.stderr).toBe(1);
			expect(JSON.parse(tenant.stdout)).toMatchObject({
				valid: false,
				dbTables: ['other'],
			});

			await fixture.query('DROP TABLE public.items');
			await writeFile(
				file,
				"import { schema } from '@dbsp/core';\nexport default schema({});\n",
			);
			const plan = execute(directory, [
				'plan',
				'./dbsp.schema.ts',
				'--db',
				url.toString(),
				'--dry-run',
				'--format',
				'json',
			]);
			expect(plan.status, plan.stderr).toBe(0);
			expect(JSON.parse(plan.stdout)).toMatchObject({
				compareKind: 'no-drift',
				proveKind: 'no-drift',
				persisted: false,
			});
		} finally {
			await fixture.end();
			await administrator.query(`DROP DATABASE ${quoteIdent(database)}`);
		}
	});

	it('uses the named schema, or public, whatever the search_path', async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const database = testSchema();
		const administrator = await getTestPool();
		const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		directories.push(directory);
		await administrator.query(
			`CREATE DATABASE ${quoteIdent(database)} TEMPLATE template0`,
		);
		const url = new URL(databaseUrl);
		url.pathname = `/${database}`;
		const fixture = new Pool({ connectionString: url.toString() });
		// PostgreSQL finds the tables of tenant_a first: no command may use them.
		url.searchParams.set('options', '-c search_path=tenant_a,public');
		const db = ['--db', url.toString()];
		const run = (...args: string[]) => {
			const { status, stdout, stderr } = execute(directory, args);
			return { status, stdout, output: `${stdout}\n${stderr}` };
		};
		const relations = async (schema: string) =>
			(
				await fixture.query<{ name: string }>(
					`SELECT c.relname AS name FROM pg_class c
					 WHERE c.relnamespace = $1::regnamespace AND c.relkind IN ('r', 'i')
					   AND c.relname NOT LIKE 'dbsp\\_ledger\\_%'
					 ORDER BY c.relname COLLATE "C"`,
					[schema],
				)
			).rows.map((row) => row.name);
		try {
			await fixture.query(`
				CREATE SCHEMA tenant_a;
				CREATE SCHEMA tenant_b;
				CREATE TABLE tenant_a.departments (id integer PRIMARY KEY);
				CREATE TABLE tenant_a.employees (id integer PRIMARY KEY, note text);
			`);
			await writeFile(
				join(directory, 'dbsp.schema.ts'),
				`import { ref, schema } from '@dbsp/core';
export default schema({
	departments: { id: { type: 'integer', primaryKey: true } },
	employees: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'string', index: true },
		department_id: ref('departments'),
	},
});
`,
			);

			for (const [target, option] of [
				['public', []],
				['tenant_b', ['tenant_b']],
			] as const) {
				const named = option.flatMap((name) => ['--schema', name]);
				const schemaName = option.flatMap((name) => ['--schema-name', name]);

				const generated = run('generate', 'ddl', ...schemaName);
				expect(generated.status, generated.output).toBe(0);
				expect(generated.stdout.trimEnd()).toBe(
					`CREATE TABLE "${target}"."departments" (
  "id" INTEGER NOT NULL,
  CONSTRAINT "pk_departments" PRIMARY KEY ("id")
);

CREATE TABLE "${target}"."employees" (
  "id" INTEGER NOT NULL,
  "name" VARCHAR(255) NOT NULL,
  "department_id" INTEGER NOT NULL,
  CONSTRAINT "pk_employees" PRIMARY KEY ("id")
);

ALTER TABLE "${target}"."employees" ADD CONSTRAINT "fk_employees_department_id" FOREIGN KEY ("department_id") REFERENCES "${target}"."departments" ("id");

CREATE INDEX "idx_employees_name" ON "${target}"."employees" ("name");

CREATE INDEX "idx_employees_department_id" ON "${target}"."employees" ("department_id");`,
				);

				await runPgReinitializePreflight({
					pool: fixture,
					schemas: [target],
					declarations: {
						version: 1,
						digest: `cli-schema-${target}`,
						declarations: [],
					},
					writeAdoptionFile: async () => {},
				});
				// Nothing is there yet, although the other schemas have the tables.
				const missing = run('verify', ...db, '--json', ...schemaName);
				expect(missing.status, missing.output).toBe(1);
				expect(JSON.parse(missing.stdout)).toMatchObject({
					valid: false,
					dbTables: [],
				});

				const migrate = [
					'migrate',
					'./dbsp.schema.ts',
					...db,
					'--format',
					'json',
				];
				const applied = run(...migrate, ...named);
				expect(applied.status, applied.output).toBe(0);
				expect(JSON.parse(applied.stdout)).toMatchObject({
					outcome: 'applied',
					schema: target,
				});
				expect(await relations(target)).toEqual([
					'departments',
					'employees',
					'idx_employees_department_id',
					'idx_employees_name',
					'pk_departments',
					'pk_employees',
				]);
				expect(
					(
						await fixture.query(
							`SELECT c.relnamespace::regnamespace::text AS schema, c.relname AS name
							 FROM pg_constraint k JOIN pg_class c ON c.oid = k.confrelid
							 WHERE k.contype = 'f' AND k.conrelid = $1::regclass`,
							[`${target}.employees`],
						)
					).rows,
				).toEqual([{ schema: target, name: 'departments' }]);
				const again = run(...migrate, ...named);
				expect(again.status, again.output).toBe(0);
				expect(JSON.parse(again.stdout)).toMatchObject({ outcome: 'no-drift' });

				const verified = run('verify', ...db, '--json', ...schemaName);
				expect(verified.status, verified.output).toBe(0);
				expect(JSON.parse(verified.stdout)).toMatchObject({
					valid: true,
					dbTables: ['departments', 'employees'],
				});

				const inspected = run(
					'inspect',
					'table:employees',
					...db,
					...named,
					'--format',
					'json',
				);
				expect(inspected.status, inspected.output).toBe(0);
				const { rows } = await fixture.query<{ oid: string }>(
					'SELECT $1::regclass::oid::text AS oid',
					[`${target}.employees`],
				);
				expect(JSON.parse(inspected.stdout)).toMatchObject({
					address: { schema: target, kind: 'table', name: 'employees' },
					ledger: { scope: 'schema', schema: target },
					projection: { ledger: { scope: 'schema', schema: target } },
					live: {
						kind: 'present',
						catalogueIdentity: { value: { oid: rows[0]?.oid } },
					},
				});
			}

			// Each release ends the management of its own table only.
			const release = ['release', 'table:employees', ...db, '--format', 'json'];
			for (const [option, outcome] of [
				[['--schema', 'tenant_b'], 'released'],
				[['--schema', 'tenant_b'], 'release-refused'],
				[[], 'released'],
				[[], 'release-refused'],
			] as const) {
				const released = run(...release, ...option);
				expect(JSON.parse(released.stdout), released.output).toMatchObject({
					outcome,
				});
			}

			expect(await relations('tenant_a')).toEqual([
				'departments',
				'departments_pkey',
				'employees',
				'employees_pkey',
			]);
			expect(
				(
					await fixture.query(
						"SELECT to_regclass('tenant_a.dbsp_ledger_event') AS ledger",
					)
				).rows,
			).toEqual([{ ledger: null }]);
		} finally {
			await fixture.end();
			await administrator.query(`DROP DATABASE ${quoteIdent(database)}`);
		}
	}, 240_000);

	it('uses the exact file path, with its repeated spaces', async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		directories.push(directory);
		const schema = testSchema();
		schemas.push(schema);
		await createSchema(schema);
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE ${quoteIdent(schema)}.employees (id integer PRIMARY KEY)`,
		);
		await writeFile(
			join(directory, 'dbsp.schema.ts'),
			"import { schema } from '@dbsp/core';\nexport default schema({ employees: { id: { type: 'integer', primaryKey: true } } });\n",
		);
		// The file with one space holds the ids that must not be stored.
		const insert = (id: number) => `INSERT INTO employees VALUES (${id});`;
		await writeFile(join(directory, 'by  option.sql'), insert(1));
		await writeFile(join(directory, 'by option.sql'), insert(91));
		await writeFile(join(directory, 'by  command.sql'), insert(2));
		await writeFile(join(directory, 'by command.sql'), insert(92));
		await writeFile(join(directory, 'on two  lines.sql'), insert(4));
		await writeFile(join(directory, 'on two lines.sql'), insert(94));
		await writeFile(join(directory, 'line\nbreak.sql'), insert(5));
		await writeFile(join(directory, 'line break.sql'), insert(95));
		await writeFile(join(directory, 'some  rows.csv'), 'id\n3\n');
		await writeFile(join(directory, 'some rows.csv'), 'id\n93\n');
		await writeFile(join(directory, 'all rows.csv'), 'untouched');
		await writeFile(
			join(directory, 'input.dbsp'),
			[
				'.import   by  command.sql  ',
				'.import on two  \\',
				'lines.sql',
				'.load  employees \t some  rows.csv',
				'.dump employees all  rows.csv',
			].join('\n'),
		);

		const result = execute(directory, [
			'repl',
			'--db',
			databaseUrl,
			'--use',
			schema,
			'--import',
			'by  option.sql',
			'line\nbreak.sql',
			'--input',
			'input.dbsp',
		]);

		expect(result.status, result.stderr).toBe(0);
		const { rows } = await pool.query(
			`SELECT id FROM ${quoteIdent(schema)}.employees ORDER BY id`,
		);
		expect(rows).toEqual([1, 2, 3, 4, 5].map((id) => ({ id })));
		expect(result.stdout).toContain('Imported: by  command.sql');
		expect(result.stdout).toContain(
			`✅ Dumped 5 rows, 1 columns from ${schema}.employees to all  rows.csv`,
		);
		const [header, ...exported] = (
			await readFile(join(directory, 'all  rows.csv'), 'utf8')
		)
			.trimEnd()
			.split('\n');
		expect(header).toBe('id');
		// The export has no declared order.
		expect(exported.sort()).toEqual(['1', '2', '3', '4', '5']);
		expect(await readFile(join(directory, 'all rows.csv'), 'utf8')).toBe(
			'untouched',
		);
	}, 60_000);

	it('executes every managed-workflow example as written', async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const schema = testSchema();
		const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		const pool = await getTestPool();
		schemas.push(schema);
		directories.push(directory);
		await createSchema(schema);
		await pool.query(
			`CREATE TYPE ${quoteIdent(schema)}.${quoteIdent('status')} AS ENUM ('active')`,
		);
		await runPgReinitializePreflight({
			pool,
			schemas: [schema],
			declarations: {
				version: 1,
				digest: `docs-${schema}`,
				declarations: [],
			},
			writeAdoptionFile: async () => {},
		});
		await writeFile(
			join(directory, 'schema.ts'),
			`import { ModelIRImpl, schema } from '@dbsp/core';\nconst base = schema({});\nexport default { ...base, model: new ModelIRImpl(new Map(), new Map(), new Map([['status', { name: 'status', schema: '${schema}', values: ['active', 'pending'] }]])) };\n`,
			'utf8',
		);

		// The shell expands the guide variables; pass their concrete values to the
		// executable rather than relying on a shell parser in the E2E suite.
		const planned = execute(directory, [
			'plan',
			'./schema.ts',
			'--db',
			databaseUrl,
			'--schema',
			schema,
		]);
		expect(planned.status, `${planned.stdout}\n${planned.stderr}`).toBe(0);
		const runId = /Run id: ([^\n]+)/.exec(planned.stdout)?.[1];
		const planDigest = /Plan digest: ([^\n]+)/.exec(planned.stdout)?.[1];
		if (!runId || !planDigest)
			throw new Error(
				`guide plan did not print a run id and digest: ${planned.stdout}`,
			);
		const applied = execute(directory, [
			'apply',
			runId,
			'--db',
			databaseUrl,
			'--plan-digest',
			planDigest,
			'--accept',
			'operation-pack-semantics',
			'--accept',
			'external-ddl-exclusion',
		]);
		expect(applied.status, `${applied.stdout}\n${applied.stderr}`).toBe(0);
		expect(applied.stdout).toContain('completed');
		const inspected = execute(directory, [
			'inspect',
			'table:users',
			'--db',
			databaseUrl,
			'--schema',
			schema,
			'--format',
			'json',
		]);
		expect(inspected.status, `${inspected.stdout}\n${inspected.stderr}`).toBe(
			0,
		);
		expect(JSON.parse(inspected.stdout)).toMatchObject({
			address: { schema, kind: 'table', name: 'users' },
		});
	});

	describe('relations that are not tables (#1722)', () => {
		const wrapper = `cli_usage_fdw_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		afterEach(async () => {
			const pool = await getTestPool();
			await pool.query(
				`DROP FOREIGN DATA WRAPPER IF EXISTS ${wrapper} CASCADE`,
			);
		});

		async function prepare(create: (schema: string) => readonly string[]) {
			const databaseUrl = process.env.DATABASE_URL;
			if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
			const schema = testSchema();
			const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
			const pool = await getTestPool();
			schemas.push(schema);
			directories.push(directory);
			await createSchema(schema);
			await runPgReinitializePreflight({
				pool,
				schemas: [schema],
				declarations: {
					version: 1,
					digest: `relation-${schema}`,
					declarations: [],
				},
				writeAdoptionFile: async () => {},
			});
			for (const sql of create(quoteIdent(schema))) await pool.query(sql);
			return { databaseUrl, schema, directory, pool };
		}

		const plan = (directory: string, databaseUrl: string, schema: string) =>
			execute(directory, [
				'plan',
				'./schema.ts',
				'--db',
				databaseUrl,
				'--schema',
				schema,
				'--dry-run',
				'--format',
				'json',
			]);

		const relations = [
			{
				name: 'a view',
				create: (s: string) => [`CREATE VIEW ${s}.other AS SELECT 1 AS x`],
			},
			{
				name: 'a foreign table',
				create: (s: string) => [
					`CREATE FOREIGN DATA WRAPPER ${wrapper}`,
					`CREATE SERVER ${wrapper}_server FOREIGN DATA WRAPPER ${wrapper}`,
					`CREATE FOREIGN TABLE ${s}.other (x integer) SERVER ${wrapper}_server`,
				],
			},
		];

		it.each(relations)(
			'plans, verifies and applies nothing for $name the schema does not declare',
			async ({ create }) => {
				const { databaseUrl, schema, directory, pool } = await prepare(create);
				await writeFile(
					join(directory, 'schema.ts'),
					"import { schema } from '@dbsp/core';\nexport default schema({});\n",
					'utf8',
				);

				const planned = plan(directory, databaseUrl, schema);
				expect(planned.status, `${planned.stdout}\n${planned.stderr}`).toBe(0);
				expect(JSON.parse(planned.stdout)).toMatchObject({
					compareKind: 'no-drift',
					proveKind: 'no-drift',
				});

				const verified = execute(directory, [
					'verify',
					'--db',
					databaseUrl,
					'--schema',
					'./schema.ts',
					'--schema-name',
					schema,
					'--json',
				]);
				expect(verified.status, `${verified.stdout}\n${verified.stderr}`).toBe(
					0,
				);
				expect(JSON.parse(verified.stdout)).toMatchObject({ issues: [] });

				const applied = execute(directory, [
					'apply',
					'--db',
					databaseUrl,
					'--schema-file',
					'./schema.ts',
					'--schema',
					schema,
					'--yes',
					'--format',
					'json',
				]);
				expect(applied.status, `${applied.stdout}\n${applied.stderr}`).toBe(0);
				expect(JSON.parse(applied.stdout)).toMatchObject({
					outcome: 'not-executable',
					exitCode: 0,
				});
				await expect(
					pool.query('SELECT to_regclass($1) IS NOT NULL AS kept', [
						`${quoteIdent(schema)}.other`,
					]),
				).resolves.toMatchObject({ rows: [{ kept: true }] });
			},
		);

		it.each(relations)(
			'still compares $name the schema declares',
			async ({ create }) => {
				const { databaseUrl, schema, directory } = await prepare(create);
				await writeFile(
					join(directory, 'schema.ts'),
					"import { schema } from '@dbsp/core';\nexport default schema({ other: { x: { type: 'string', nullable: true } } });\n",
					'utf8',
				);
				const planned = plan(directory, databaseUrl, schema);
				expect(JSON.parse(planned.stdout)).toMatchObject({
					compareKind: expect.not.stringMatching(/^no-drift$/),
					assessment: {
						reasons: [
							{
								changes: expect.arrayContaining([
									expect.objectContaining({ kind: 'column', name: 'x' }),
								]),
							},
						],
					},
				});
			},
		);

		it('still compares a foreign table that inherits from a declared table', async () => {
			const { databaseUrl, schema, directory } = await prepare((s) => [
				`CREATE TABLE ${s}.kept (x integer)`,
				`CREATE FOREIGN DATA WRAPPER ${wrapper}`,
				`CREATE SERVER ${wrapper}_server FOREIGN DATA WRAPPER ${wrapper}`,
				`CREATE FOREIGN TABLE ${s}.kept_remote () INHERITS (${s}.kept) SERVER ${wrapper}_server`,
			]);
			await writeFile(
				join(directory, 'schema.ts'),
				"import { schema } from '@dbsp/core';\nexport default schema({ kept: { x: { type: 'int', nullable: true } } });\n",
				'utf8',
			);
			const planned = plan(directory, databaseUrl, schema);
			expect(JSON.parse(planned.stdout)).toMatchObject({
				compareKind: expect.not.stringMatching(/^no-drift$/),
				assessment: {
					reasons: [
						{
							changes: expect.arrayContaining([
								expect.objectContaining({ kind: 'table', name: 'kept_remote' }),
							]),
						},
					],
				},
			});
		});
	});
});

describe('SQLite NQL batches in dbsp repl', () => {
	const filename = 'Project #%.db';
	const select = 'employees | select id, active, wide | order by id';
	const program = [
		"insert into employees set id = 4, name = 'Dee', active = true | select id | bind written",
		'update employees set active = false where id = 4 | select id | bind changed',
		'written | select id',
	];
	const programSql =
		'WITH "written" AS (SELECT NULL AS "id" WHERE 0) SELECT "written"."id" FROM "written"';
	const sequence = [
		{
			kind: 'mutation',
			bindName: 'written',
			sql: 'INSERT INTO "main"."employees" ("id", "name", "active") VALUES ($1, $2, $3) RETURNING "employees"."id" AS "id"',
			params: ['4', 'Dee', '1'],
		},
		{
			kind: 'mutation',
			bindName: 'changed',
			sql: 'UPDATE "main"."employees" SET "active" = $1 WHERE "employees"."id" = $2 RETURNING "employees"."id" AS "id"',
			params: ['0', '4'],
		},
		{ kind: 'query', sql: programSql, params: [] },
	];
	const complete = { executed: 1, compiled: 0, failed: 0, notRun: 0 };
	const preview = { executed: 0, compiled: 1, failed: 0, notRun: 0 };

	function seed(file: string, marker = 'Ada') {
		const database = new DatabaseSync(file);
		try {
			database.exec(
				'CREATE TABLE employees(id INTEGER PRIMARY KEY, name TEXT, active INTEGER, wide INTEGER)',
			);
			database
				.prepare('INSERT INTO employees VALUES (1, ?, 1, 9007199254740993)')
				.run(marker);
			database.exec("INSERT INTO employees VALUES (2,'Ben',0,NULL)");
		} finally {
			database.close();
		}
	}

	async function fixture(link = true) {
		const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		directories.push(directory);
		await writeFile(
			join(directory, 'dbsp.schema.ts'),
			`import { schema, eq } from '@dbsp/core';
			export default schema({ employees: { id: { type: 'integer', primaryKey: true }, name: 'text', active: 'boolean', wide: { type: 'bigint', nullable: true } } }, undefined, { defaultFilters: { employees: eq('active', true) } });`,
		);
		const packageParent = join(directory, 'node_modules', '@dbsp');
		await mkdir(packageParent, { recursive: true });
		const packagePath = join(packageParent, 'adapter-sqlite');
		if (link)
			await symlink(
				join(repositoryRoot, 'packages', 'adapter-sqlite'),
				packagePath,
				'junction',
			);
		const file = join(directory, filename);
		seed(file);
		return { directory, file, packagePath };
	}

	function run(directory: string, args: string[], status = 0) {
		const result = execute(directory, ['repl', ...args, '--format', 'json']);
		expect(result.status, result.stderr || result.stdout).toBe(status);
		return JSON.parse(result.stdout);
	}

	const db = ['--db', `sqlite:${filename}`];

	it.skipIf(process.platform !== 'linux')(
		'drives SQLite preview, execution, and Ctrl-C through the interactive CLI',
		async () => {
			const { directory, file } = await fixture();
			const fixtureTerminal = openTerminal(directory, `sqlite:${filename}`);
			const { terminal, waitForText, submit, shown } = fixtureTerminal;
			const readRows = (database: DatabaseSync) =>
				database
					.prepare('SELECT id, name FROM employees ORDER BY id')
					.all()
					.map((row) => ({ ...row }));
			const originalRows = [
				{ id: 1, name: 'Ada' },
				{ id: 2, name: 'Ben' },
			];
			const confirmedRows = [...originalRows, { id: 3, name: 'Cy' }];
			const mutation =
				"insert into employees set id = 3, name = 'Cy', active = false";
			try {
				await waitForText('Connected to SQLite: Project #%.db');
				await submit('.help');
				await waitForText('.tables');
				await waitForText('.exit / .quit');
				for (const absent of ['.import', '.strategy'])
					expect(stripVTControlCharacters(shown())).not.toContain(absent);
				await submit('employees | select wide');
				await waitForText('SELECT "employees"."wide" FROM "main"."employees"');
				await submit('.exec on');
				await waitForText('Execution mode: ON');
				expect(shown()).not.toContain('9007199254740993');
				await submit('employees | select wide');
				await waitForText('9007199254740993');
				await submit(mutation);
				await waitForText('DRY-RUN (add ! to execute)');
				const before = new DatabaseSync(file, { readOnly: true });
				try {
					expect(readRows(before)).toStrictEqual(originalRows);
				} finally {
					before.close();
				}
				await submit(`${mutation}!`);
				await waitForText('1 row affected');
				await submit('employees | where id = 999 | select name');
				await waitForText('Columns: name');
				await submit('.use main');
				await waitForText('.use is not available in the SQLite REPL.');
				await submit('.output csv');
				await waitForText('.output is not available in the SQLite REPL.');
				await submit(
					'!SELECT name AS field, wide AS field FROM employees WHERE id = 1',
				);
				await waitForText('Ada');
				await waitForText('9007199254740993');
				await submit('.show results');
				await waitForText('Tab↹ cycle');
				await waitForText('9007199254740993');
				await submit('.close');
				await waitForText('❯ .close');
				await submit(
					"!SELECT 'A' || char(10) || 'B | C' || char(9) || 'D' AS cell",
				);
				await waitForText('A\\nB \\u007c C\\tD');
				await submit('!SELECT 99 AS second, 10 + 423 AS scoped\u00a0');
				await waitForText('second | scoped\\u00a0');
				await waitForText('433');
				await submit('!SELECT 1 AS "last, first", 2 AS id WHERE 0');
				await waitForText('Columns: "last, first", id');
				await submit(
					'\x1b[200~# first line\r!SELECT 4100 + 15 AS recovered\x1b[201~',
				);
				await waitForText('4115');
				await submit('\x1b[200~.sql\nSELECT 112000 + 23\x1b[201~');
				await waitForText('Submit SQLite terminal commands one at a time.');
				expect(shown()).not.toContain('112023');
				await submit('.sql');
				await waitForText('Switched to SQL mode');
				terminal.stdin.write(
					'\x1b[200~SELECT 314000\n+ 159 AS result -- trailing \\\x1b[201~',
				);
				await waitForText('+ 159 AS result -- trailing');
				expect(shown()).not.toContain('314159');
				terminal.stdin.write('\r');
				await waitForText('314159');
				await submit("UPDATE employees SET name = 'absent' WHERE id = 999");
				await waitForText(
					"❯ UPDATE employees SET name = 'absent' WHERE id = 999",
				);
				await waitForText('Completed');
				await submit(
					"CREATE TEMP TABLE saved_paths AS SELECT 'C:\\temp' AS path",
				);
				await waitForText('Completed');
				await submit('SELECT path FROM saved_paths');
				await waitForText('❯ SELECT path FROM saved_paths');
				await waitForText('\n C:\\temp\n');
				await submit('.natural');
				await waitForText('Switched to natural query mode');
				const observer = new DatabaseSync(file, { timeout: 0 });
				try {
					await submit(
						"!WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<16000000) INSERT INTO employees (id,name,active,wide) SELECT 4,'Uncommitted',1,sum(i) FROM n",
					);
					await vi.waitFor(
						() => {
							let busy = false;
							try {
								observer.exec('BEGIN IMMEDIATE; ROLLBACK;');
							} catch (error) {
								if (
									!(error instanceof Error) ||
									!('errcode' in error) ||
									error.errcode !== 5
								)
									throw error;
								busy = true;
							}
							expect(busy).toBe(true);
						},
						{ timeout: 3000, interval: 20 },
					);
				} finally {
					observer.close();
				}
				terminal.stdin.write('\x03');
				await waitForText(
					'Waiting for the current statement. Press Ctrl-C again to stop now.',
				);
				expect(terminal.exitCode).toBeNull();
				terminal.stdin.write('x\x03');
				await waitForText('Terminal input mode restored');
				await vi.waitFor(
					() => expect(terminal.exitCode, shown().slice(-8000)).toBe(130),
					{ timeout: 1800, interval: 30 },
				);
				const reopened = new DatabaseSync(file);
				try {
					expect(readRows(reopened)).toStrictEqual(confirmedRows);
					expect(
						reopened.prepare('PRAGMA integrity_check').get()?.integrity_check,
					).toBe('ok');
				} finally {
					reopened.close();
				}
			} finally {
				await fixtureTerminal.end();
			}
		},
		60_000,
	);

	it('reports the typed rows and exact SQL of ordinary and composed reads', async () => {
		const { directory } = await fixture();
		const read = run(directory, [...db, '--eval', select]);
		expect(read.summary).toStrictEqual(complete);
		expect(read.queries).toMatchObject([
			{
				sql: 'SELECT "employees"."id", "employees"."active", "employees"."wide" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
				params: [],
				rowCount: 2,
				rows: [
					{ id: 1, active: true, wide: '9007199254740993' },
					{ id: 2, active: false, wide: null },
				],
			},
		]);
		expect(read.queries[0]).not.toHaveProperty('affectedRows');
		const composed = run(directory, [
			...db,
			'--eval',
			'with picked as (employees | where id = 2 | select id, active)\npicked | select id, active',
		]);
		expect(composed.queries).toMatchObject([
			{
				sql: 'WITH "picked" AS (SELECT "employees"."id", "employees"."active" FROM "main"."employees" WHERE "employees"."id" = $1) SELECT "picked"."id", "picked"."active" FROM "picked"',
				params: ['2'],
				rows: [{ id: 2, active: false }],
				rowCount: 1,
			},
		]);
	}, 120_000);

	it('asserts original parameter types and requires observed database results', async () => {
		const { directory, file } = await fixture();
		await writeFile(
			join(directory, 'observations.dbsp'),
			[
				'employees | where id = 999 | select id',
				"insert into employees set id = 1, name = 'Duplicate', active = false!",
				'employees | where id = 999 | select name',
				'employees | select missingColumn',
				'!SELECT 1',
			].join('\n'),
		);
		await writeFile(
			join(directory, 'observations.assert.dbsp'),
			[
				'--- query: 0',
				'params.type: ["bigint"]',
				'params.value: 999',
				'db.column.exists: id',
				'db.rows.equals: 0',
				'db.output:',
				'| id |',
				'--- query: 1',
				'db.success: false',
				'db.rows.equals: 0',
				'db.rows.min: 0',
				'db.rows.max: 0',
				'db.output:',
				'| id |',
				'db.output.contains: UNIQUE constraint failed',
				'--- query: 2',
				'db.output:',
				'| missing |',
				'--- query: 3',
				'db.rows.equals: 0',
				'--- query: 4',
				'db.rows.equals: 0',
			].join('\n'),
		);
		const observed = run(
			directory,
			[
				...db,
				'--input',
				'observations.dbsp',
				'--assert',
				'observations.assert.dbsp',
			],
			1,
		);
		expect(observed.queries).toMatchObject([
			{
				sql: 'SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" = $1',
				params: ['999'],
				rows: [],
				rowCount: 0,
				columns: ['id'],
			},
			{
				sql: 'INSERT INTO "main"."employees" ("id", "name", "active") VALUES ($1, $2, $3)',
				params: ['1', 'Duplicate', '0'],
				error: 'Database error: UNIQUE constraint failed: employees.id',
			},
			{
				sql: 'SELECT "employees"."name" FROM "main"."employees" WHERE "employees"."id" = $1',
				params: ['999'],
				rows: [],
				rowCount: 0,
				columns: ['name'],
			},
			{ status: 'failed', type: 'query' },
			{ status: 'failed', type: 'command' },
		]);
		expect(observed.queries[1]).not.toHaveProperty('rowCount');
		expect(observed.queries[0]).not.toHaveProperty('boundParameters');
		expect(observed.assertions).toMatchObject({
			total: 14,
			passed: 6,
			failed: 8,
			skipped: 0,
			results: [
				{ passed: true },
				{
					passed: false,
					assertions: [
						{ type: 'success', expected: false, passed: true },
						{ type: 'db.rows.equals', passed: false },
						{ type: 'db.rows.min', passed: false },
						{ type: 'db.rows.max', passed: false },
						{ type: 'db.output', passed: false },
						{ type: 'db.output.contains', passed: false },
					],
				},
				{
					passed: false,
					assertions: [
						{ type: 'db.output', passed: false, actual: 'columns: name' },
					],
				},
				{
					passed: false,
					assertions: [
						{
							type: 'db.rows.equals',
							passed: false,
							message: 'Database assertions require successful execution.',
						},
					],
				},
				{
					passed: false,
					assertions: [
						{
							type: 'db.rows.equals',
							passed: false,
							message: 'Database assertions require successful execution.',
						},
					],
				},
			],
		});
		const ordered = run(directory, [
			...db,
			'--eval',
			[
				...program.slice(0, 2),
				'employees | where id = 999 | select name!',
			].join('\n'),
		]);
		expect(ordered.queries).toMatchObject([
			{
				sql: 'SELECT "employees"."name" FROM "main"."employees" WHERE "employees"."id" = $1',
				params: ['999'],
				rows: [],
				rowCount: 0,
				columns: ['name'],
				affectedRows: 2,
			},
		]);
		await writeFile(
			join(directory, 'dbsp.schema.ts'),
			`import { schema, ref } from '@dbsp/core';
			export default schema({ employees: { id: { type: 'integer', primaryKey: true }, departmentId: ref('departments', { nullable: true }) }, departments: { id: { type: 'integer', primaryKey: true }, name: 'text' } });`,
		);
		const database = new DatabaseSync(file);
		try {
			database.exec(
				'CREATE TABLE departments (id INT PRIMARY KEY, name TEXT); ALTER TABLE employees ADD COLUMN departmentId INT REFERENCES departments(id)',
			);
		} finally {
			database.close();
		}
		const related = run(directory, [
			...db,
			'--eval',
			'employees | where id = 999 | select id, departmentId | bind staff\nstaff | select id, department.*',
		]);
		expect(related.queries).toMatchObject([
			{
				sql: `WITH "staff" AS (SELECT "employees"."id", "employees"."departmentId" FROM "main"."employees" WHERE "employees"."id" = $1) SELECT "staff"."id", COALESCE((SELECT "json_group_array"("json_object"('id', CASE "typeof"("__t__"."id") WHEN 'null' THEN "__t__"."id" WHEN 'integer' THEN "__t__"."id" ELSE "json_array"() END, 'name', "__t__"."name") ORDER BY "__t__"."id" ASC NULLS LAST) FROM "main"."departments" AS "__t__" WHERE "__t__"."id" = "staff"."departmentId"), '[]') AS "department_json" FROM "staff"`,
				params: ['999'],
				rows: [],
				rowCount: 0,
				columns: ['id', 'department'],
			},
		]);
	}, 120_000);

	it('reports the committed SQLite execution when its result cannot be shown', async () => {
		const { directory, file } = await fixture();
		await writeFile(
			join(directory, 'dbsp.schema.ts'),
			`import { schema } from '@dbsp/core';
			export default schema({ employees: { id: { type: 'integer', primaryKey: true }, name: 'text', active: 'boolean' }, documents: { id: { type: 'integer', primaryKey: true }, payload: { type: 'json', dbType: 'json' } } });`,
		);
		const database = new DatabaseSync(file);
		try {
			database.exec(
				'CREATE TABLE documents (id INT NOT NULL PRIMARY KEY, payload TEXT NOT NULL)',
			);
			database
				.prepare('INSERT INTO documents VALUES (1, ?)')
				.run(`${'['.repeat(3500)}0${']'.repeat(3500)}`);
		} finally {
			database.close();
		}
		await writeFile(
			join(directory, 'display.dbsp'),
			[
				"insert into employees set id = 3, name = 'Cy', active = true | select id | bind added \\",
				'documents | select id, payload!',
				'employees | select id | order by id',
			].join('\n'),
		);
		const result = run(directory, [...db, '--input', 'display.dbsp']);
		expect(result.summary).toStrictEqual({
			executed: 2,
			compiled: 0,
			failed: 0,
			notRun: 0,
		});
		expect(result.queries).toMatchObject([
			{
				sql: 'SELECT "documents"."id", "documents"."payload" FROM "main"."documents"',
				params: [],
				status: 'executed',
				dbSuccess: true,
				rowCount: 1,
				affectedRows: 1,
				columns: ['id', 'payload'],
				presentationError:
					'Executed, the result cannot be shown: Maximum call stack size exceeded',
			},
			{
				sql: 'SELECT "employees"."id" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
				params: [],
				rows: [{ id: 1 }, { id: 2 }, { id: 3 }],
			},
		]);
		expect(result.queries[0]).not.toHaveProperty('rows');
		expect(result.queries[0]).not.toHaveProperty('error');
	}, 120_000);

	it('previews unconfirmed writes and reports confirmed changes separately from the answer', async () => {
		const { directory } = await fixture();
		const dry = run(directory, [...db, '--eval', program.join('\n')]);
		expect(dry.summary).toStrictEqual(preview);
		expect(dry.queries).toMatchObject([
			{ requiresConfirmation: true, sql: programSql, params: [], sequence },
		]);
		expect(dry.queries[0]).not.toHaveProperty('affectedRows');
		const offline = run(directory, [
			'--dialect',
			'sqlite',
			'--eval',
			`${program.join('\n')}!`,
		]);
		expect(offline.summary).toStrictEqual(preview);
		expect(offline.queries).toMatchObject([
			{ sql: programSql, params: [], sequence },
		]);
		expect(offline.queries[0]).not.toHaveProperty('rows');
		await writeFile(
			join(directory, 'program.dbsp'),
			`${program.join(' \\\n')}!\n`,
		);
		const written = run(directory, [...db, '--input', 'program.dbsp']);
		expect(written.summary).toStrictEqual(complete);
		const evaluated = run((await fixture()).directory, [
			...db,
			'--eval',
			`${program.join('\n')}!`,
		]);
		expect(evaluated.summary).toStrictEqual(complete);
		for (const result of [written, evaluated])
			expect(result.queries).toMatchObject([
				{ sequence, rows: [{ id: 4 }], rowCount: 1, affectedRows: 2 },
			]);

		const updateSql =
			'UPDATE "main"."employees" SET "name" = $1 WHERE "employees"."id" = $2';
		const update = "update employees set name = 'Bea' where id = 2!";
		const text = execute(directory, ['repl', ...db, '--eval', update]);
		expect(text.status, text.stderr).toBe(0);
		expect(text.stdout).toContain(
			`${updateSql}\n\nParameters: ["Bea", "2"]\n\nRows: 0\nAffected rows: 1\n[]`,
		);
		await writeFile(
			join(directory, 'rollback.dbsp'),
			[
				"insert into employees set id = 5, name = 'Eve', active = true | select id | bind first \\",
				"insert into employees set id = 4, name = 'Duplicate', active = false | select id | bind second \\",
				'first | select id!',
				"update employees set name = 'Nobody' where id = 99!",
				'employees | select id, name, active | order by id',
			].join('\n'),
		);
		const rollback = run(directory, [...db, '--input', 'rollback.dbsp'], 1);
		expect(rollback.summary).toStrictEqual({
			executed: 2,
			compiled: 0,
			failed: 1,
			notRun: 0,
		});
		expect(rollback.queries).toMatchObject([
			{
				status: 'failed',
				error: 'Database error: UNIQUE constraint failed: employees.id',
			},
			{
				sql: updateSql,
				params: ['Nobody', '99'],
				rows: [],
				rowCount: 0,
				affectedRows: 0,
			},
			{
				rows: [
					{ id: 1, name: 'Ada', active: true },
					{ id: 2, name: 'Bea', active: false },
					{ id: 4, name: 'Dee', active: false },
				],
			},
		]);
		expect(rollback.queries[0]).not.toHaveProperty('affectedRows');
	}, 120_000);

	it('evaluates assertions only on observed database results', async () => {
		const { directory } = await fixture();
		const input = join(directory, 'asserted.dbsp');
		const asserts = join(directory, 'asserted.assert.dbsp');
		const args = [
			'--input',
			'asserted.dbsp',
			'--assert',
			'asserted.assert.dbsp',
		];
		await writeFile(input, `${select}\n`);
		await writeFile(
			asserts,
			'--- query: 0\ndb.value.equals: {"row":0,"column":"active","value":true}\n',
		);
		expect(run(directory, [...db, ...args]).assertions).toMatchObject({
			passed: 1,
			failed: 0,
			skipped: 0,
		});
		expect(
			run(directory, ['--dialect', 'sqlite', ...args]).assertions,
		).toMatchObject({ passed: 0, failed: 0, skipped: 1 });
		await writeFile(
			input,
			"insert into employees set id = 7, name = 'Dry', active = true\n",
		);
		await writeFile(asserts, '--- query: 0\ndb.rows.equals: 0\n');
		expect(run(directory, [...db, ...args], 1).assertions).toMatchObject({
			passed: 0,
			failed: 1,
			skipped: 0,
			results: [
				{
					assertions: [
						{
							passed: false,
							message:
								'Database assertions require execution. Add ! to confirm this mutation.',
						},
					],
				},
			],
		});
	}, 120_000);

	it('refuses missing databases, raw SQL, ledger routes and a broken adapter entry', async () => {
		const { directory, file, packagePath } = await fixture(false);
		const args = ['--dialect', 'sqlite', '--eval', select];
		// Vitest supplies the workspace's hoisted packages through NODE_PATH.
		vi.stubEnv('NODE_PATH', undefined);
		try {
			expect(run(directory, args, 1)).toMatchObject({
				error:
					'SQLite batches require @dbsp/adapter-sqlite in the invoking project.',
			});
		} finally {
			vi.unstubAllEnvs();
		}
		await mkdir(packagePath);
		await writeFile(join(packagePath, 'package.json'), '{"main":"index.mjs"}');
		await writeFile(
			join(packagePath, 'index.mjs'),
			'throw new Error("SQLite fixture failed to initialize");',
		);
		expect(run(directory, args, 1)).toMatchObject({
			error: 'SQLite fixture failed to initialize',
		});
		const conflict = execute(directory, [
			'repl',
			...db,
			'--dialect',
			'postgresql',
			'--eval',
			select,
		]);
		expect(conflict.status).toBe(1);
		expect(conflict.stderr).toBe(
			'❌ --dialect and --db select different databases.\n',
		);
		for (const [options, error] of [
			[
				[...db, '--dialect', 'postgresql'],
				'--dialect and --db select different databases.',
			],
			[
				['--dialect', 'sqlite', '--use', ''],
				'SQLite NQL batches do not accept --import or --use.',
			],
			[
				[...db, '--casing', 'snake'],
				'SQLite uses the schema names as written. Use --casing none.',
			],
		] as const) {
			expect(run(directory, [...options, '--eval', select], 1)).toStrictEqual({
				error,
				status: 'error',
			});
		}
		await rm(packagePath, { recursive: true });
		await symlink(
			join(repositoryRoot, 'packages', 'adapter-sqlite'),
			packagePath,
			'junction',
		);
		expect(
			run(directory, ['--db', 'sqlite:missing.db', '--eval', select], 1),
		).toMatchObject({ error: 'unable to open database file' });
		expect(existsSync(join(directory, 'missing.db'))).toBe(false);
		await writeFile(
			join(directory, 'blocked.dbsp'),
			[
				'!SELECT 1',
				'.import anything.sql',
				'\\',
				'.tables',
				'\\',
				'!SELECT 1',
				'.exit',
			].join('\n'),
		);
		const blocked = run(directory, [...db, '--input', 'blocked.dbsp'], 1);
		expect(blocked.summary).toStrictEqual({
			executed: 1,
			compiled: 0,
			failed: 4,
			notRun: 0,
		});
		expect(
			blocked.queries
				.slice(0, 4)
				.map(({ error, type }: { error: string; type: string }) => [
					type,
					error,
				]),
		).toStrictEqual(
			Array.from({ length: 4 }, () => [
				'command',
				'SQLite batch mode accepts NQL, .dump, .load, and .exit or .quit. Confirm NQL writes with a trailing !.',
			]),
		);
		const ledger = execute(directory, ['inspect', '--db', `sqlite:${file}`]);
		expect(ledger.status).toBe(1);
		expect(ledger.stderr).toContain(
			'This command requires a PostgreSQL ledger. For SQLite, use dbsp introspect --db sqlite:<path> --out <new-schema-file> with a new output path.',
		);
		const migration =
			'This command requires a PostgreSQL ledger. For SQLite, use dbsp migrate <schema-file> --db sqlite:<path> and add --apply when ready.';
		const digest = '0'.repeat(64);
		for (const [command, code, options] of [
			['apply', 29, ['--plan-digest', digest]],
			['apply', 29, []],
			['recover', 53, ['--plan-digest', digest]],
		] as const) {
			const rejection = execute(directory, [
				command,
				'sample-run',
				'--db',
				`sqlite:${file}`,
				...options,
			]);
			expect([
				rejection.status,
				rejection.stdout,
				rejection.stderr,
			]).toStrictEqual([code, '', `${migration}\n`]);
		}
		const reconciliation = execute(directory, [
			'reconcile',
			'sample-run',
			'--db',
			`sqlite:${file}`,
			'--format',
			'json',
		]);
		expect([reconciliation.status, reconciliation.stderr]).toStrictEqual([
			1,
			'',
		]);
		expect(JSON.parse(reconciliation.stdout)).toStrictEqual({
			outcome: 'reconcile-run-unavailable',
			runId: 'sample-run',
			addresses: [],
			detail: migration,
		});
		for (const command of [
			['plan', 'missing.ts'],
			['apply', '--schema-file', 'missing.ts'],
			['release', 'sample-run'],
			[
				'preflight',
				'--reinitialize',
				'--schema-file',
				'missing.ts',
				'--scope',
				'public',
				'--out',
				'adoption.json',
			],
		]) {
			const rejection = execute(directory, [
				...command,
				'--db',
				`sqlite:${file}`,
			]);
			expect(rejection.status).not.toBe(0);
			expect(rejection.stdout).toBe('');
			expect(rejection.stderr).toContain(migration);
		}
	}, 120_000);

	it.skipIf(process.platform === 'win32')(
		'opens the literal symlink path and closes its handle on success or error',
		async () => {
			const { directory, packagePath } = await fixture(false);
			const nested = join(directory, 'linked', 'inside');
			await mkdir(nested, { recursive: true });
			await symlink(nested, join(directory, 'ref'), 'dir');
			const punctuation = 'Project #?%.db';
			seed(join(directory, 'linked', punctuation), 'Filesystem');
			await mkdir(packagePath);
			await writeFile(
				join(packagePath, 'package.json'),
				'{"main":"index.mjs"}',
			);
			const adapterUrl = pathToFileURL(
				join(repositoryRoot, 'packages/adapter-sqlite/dist/index.js'),
			).href;
			await writeFile(
				join(packagePath, 'index.mjs'),
				`
			import { appendFileSync } from 'node:fs';
			import * as sqlite from ${JSON.stringify(adapterUrl)};
			export const { createSqliteAdapter, createSqliteCompileOnlyAdapter } = sqlite;
			export function openSqliteDatabase(uri) {
				appendFileSync('handle.log', uri + '\\n');
				const database = sqlite.openSqliteDatabase(uri);
				const close = database.close.bind(database);
				database.close = () => { close(); appendFileSync('handle.log', 'closed\\n'); };
				return database;
			}
		`,
			);
			const path = `sqlite:ref/../${punctuation}`;
			const query = 'employees | where id = 1 | select name';
			for (const invalid of [`missing-dir/../${filename}`, `${filename}/`])
				expect(
					run(directory, ['--db', `sqlite:${invalid}`, '--eval', query], 1),
				).toStrictEqual({
					error: 'unable to open database file',
					status: 'error',
				});
			expect(
				run(directory, ['--db', path, '--eval', query]).queries,
			).toMatchObject([
				{
					sql: 'SELECT "employees"."name" FROM "main"."employees" WHERE "employees"."id" = $1',
					params: ['1'],
					rows: [{ name: 'Filesystem' }],
				},
			]);
			await writeFile(join(directory, 'input.dbsp'), query);
			expect(
				run(
					directory,
					[
						'--db',
						path,
						'--input',
						'input.dbsp',
						'--assert',
						'absent.assert.dbsp',
					],
					1,
				),
			).toMatchObject({
				error: expect.stringContaining('Failed to read assertion file'),
			});
			const uri = `file://${directory}/linked/Project%20%23%3F%25.db?mode=rw`;
			expect(
				(await readFile(join(directory, 'handle.log'), 'utf8'))
					.trim()
					.split('\n'),
			).toStrictEqual([uri, 'closed', uri, 'closed']);
		},
		120_000,
	);
});

describe('SQLite schema commands in dbsp', () => {
	const definition = `import { schema, ref } from '@dbsp/core';
export default schema({ Departments: { id: { type: 'integer', primaryKey: true }, title: 'text' }, Employees: { id: { type: 'integer', primaryKey: true }, displayName: 'text', departmentID: ref('Departments', { nullable: true }) } });`;
	const expectedDdl = `CREATE TABLE "main"."Departments" (
  "id" INT NOT NULL,
  "title" TEXT NOT NULL,
  PRIMARY KEY ("id"),
  CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647))
);

CREATE TABLE "main"."Employees" (
  "id" INT NOT NULL,
  "displayName" TEXT NOT NULL,
  "departmentID" INT,
  PRIMARY KEY ("id"),
  FOREIGN KEY ("departmentID") REFERENCES "Departments" ("id"),
  CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647)),
  CONSTRAINT "dbsp_departmentID_type" CHECK ("departmentID" IS NULL OR (typeof("departmentID") = 'integer' AND "departmentID" BETWEEN -2147483648 AND 2147483647))
);

CREATE INDEX "main"."idx_Employees_departmentID" ON "Employees" ("departmentID");`;
	const tables = ['Departments', 'Employees'];
	const noChanges = {
		tables: { added: 0, dropped: 0 },
		columns: { added: 0, dropped: 0, altered: 0 },
		indexes: { added: 0, dropped: 0 },
		constraints: { added: 0, dropped: 0, altered: 0 },
	};
	const clean = {
		valid: true,
		issues: [],
		schemaTables: tables,
		dbTables: tables,
		summary: noChanges,
		hasDestructive: false,
		warnings: [],
		refusals: [],
	};
	const adapterPath = join(repositoryRoot, 'packages', 'adapter-sqlite');
	const adapterUrl = pathToFileURL(join(adapterPath, 'dist/index.js')).href;

	async function project(instrumented = false) {
		const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		directories.push(directory);
		const local = join(directory, 'node_modules', '@dbsp', 'adapter-sqlite');
		await mkdir(instrumented ? local : join(local, '..'), { recursive: true });
		if (instrumented) {
			await writeFile(join(local, 'package.json'), '{"main":"index.mjs"}');
			await writeFile(
				join(local, 'index.mjs'),
				`
import { appendFileSync } from 'node:fs';
import * as sqlite from ${JSON.stringify(adapterUrl)};
export const { compareSchemata, generateDDL, migrateSqlite, SqliteMigrateRefusalError } = sqlite;
export function createSqliteCompileOnlyAdapter() {
	const { schemaTranslation } = sqlite.createSqliteCompileOnlyAdapter();
	return process.env.DBSP_TEST_SQLITE_TYPES
		? { schemaTranslation: { ...schemaTranslation, columnType: ({ originalDbType }) => ({ dbType: originalDbType === 'text' ? 'varchar(77)' : originalDbType }) } }
		: { schemaTranslation };
}
const note = (line) => appendFileSync('receipt.log', line + '\\n');
export function openSqliteDatabase(uri) {
	const database = sqlite.openSqliteDatabase(uri);
	const mode = new URL(uri).searchParams.get('mode');
	if (mode === 'ro') {
		try { database.exec('CREATE TABLE guard_probe (id INT)'); }
		catch (error) {
			if (error.errcode !== 8) throw error;
			note('ro: read-only');
		}
	} else {
		note(mode);
	}
	const close = database.close.bind(database);
	database.close = () => {
		close();
		note('closed');
		if (process.env.DBSP_TEST_SQLITE_CLOSE_FAILURE) throw new Error('test close failure');
	};
	return database;
}
export function introspect(database, options) {
	note('observed');
	return sqlite.introspect(database, options);
}
`,
			);
		} else {
			await symlink(adapterPath, local, 'junction');
		}
		await writeFile(join(directory, 'dbsp.schema.ts'), definition);
		return directory;
	}

	function sqliteFile(directory: string, name: string, sql: string): void {
		const handle = new DatabaseSync(join(directory, name));
		try {
			handle.exec(sql);
		} finally {
			handle.close();
		}
	}

	function verifySqlite(
		directory: string,
		file: string,
		status = 0,
		extra: string[] = [],
	) {
		const queried = execute(directory, [
			'verify',
			'--db',
			`sqlite:${file}`,
			'--json',
			...extra,
		]);
		expect([queried.status, queried.stderr], queried.stdout).toStrictEqual([
			status,
			'',
		]);
		return JSON.parse(queried.stdout);
	}

	const simpleDefinition = `import { schema } from '@dbsp/core';
export default schema({ employees: { id: { type: 'integer', primaryKey: true }, name: 'text' } });`;
	const officeDefinition = `import { schema } from '@dbsp/core';
export default schema({ employees: { id: { type: 'integer', primaryKey: true }, name: 'text', office: { type: 'text', nullable: true } } });`;

	function sqliteMigrate(
		directory: string,
		file: string,
		schemaFile: string,
		status: number,
		...options: string[]
	) {
		const result = execute(directory, [
			'migrate',
			schemaFile,
			'--db',
			`sqlite:${file}`,
			'--format',
			'json',
			...options,
		]);
		expect([result.status, result.stderr], result.stdout).toStrictEqual([
			status,
			'',
		]);
		return JSON.parse(result.stdout);
	}

	it('checks and applies a SQLite migration while preserving existing rows and unmanaged tables', async () => {
		const directory = await project(true);
		const file = process.platform === 'win32' ? 'Team #%.db' : 'Team #?%.db';
		const absolute = join(directory, file);
		await writeFile(join(directory, 'base.ts'), simpleDefinition);
		await writeFile(join(directory, 'office.ts'), officeDefinition);
		expect(
			sqliteMigrate(directory, file, 'base.ts', 0, '--apply'),
		).toStrictEqual({
			outcome: 'applied',
			exitCode: 0,
			unmanagedTables: [],
			applied: ['create_table:employees'],
		});
		if (process.platform !== 'win32')
			expect((await stat(absolute)).mode & 0o777).toBe(0o600);
		sqliteFile(
			directory,
			file,
			"INSERT INTO employees (id, name) VALUES (1, 'Ada'); CREATE TABLE unmanaged (id INT); INSERT INTO unmanaged VALUES (9);",
		);
		const before = await readFile(absolute);
		const receiptPath = join(directory, 'receipt.log');
		await writeFile(receiptPath, '');
		expect(sqliteMigrate(directory, file, 'office.ts', 2)).toStrictEqual({
			outcome: 'would-apply',
			exitCode: 2,
			unmanagedTables: ['unmanaged'],
			planDigest:
				'975342359fb98d7ce6906bdd6f590d921dbcd582bd00a60f75153c00446df91c',
			steps: [
				{
					kind: 'add_column',
					table: 'employees',
					column: 'office',
					sql: 'ALTER TABLE "main"."employees" ADD COLUMN "office" TEXT;',
				},
			],
		});
		expect(await readFile(absolute)).toStrictEqual(before);
		expect(await readFile(receiptPath, 'utf8')).toBe('ro: read-only\nclosed\n');
		expect(
			sqliteMigrate(
				directory,
				file,
				'office.ts',
				0,
				'--apply',
				'--schema',
				'main',
			),
		).toStrictEqual({
			outcome: 'applied',
			exitCode: 0,
			unmanagedTables: ['unmanaged'],
			applied: ['add_column:employees.office'],
		});
		const clean = {
			outcome: 'no-drift',
			exitCode: 0,
			unmanagedTables: ['unmanaged'],
		};
		expect(
			sqliteMigrate(directory, file, 'office.ts', 0, '--check'),
		).toStrictEqual(clean);
		expect(
			sqliteMigrate(directory, file, 'office.ts', 0, '--apply'),
		).toStrictEqual(clean);
		const after = await readFile(absolute);
		const refused = {
			outcome: 'failed',
			exitCode: 1,
			code: 'unsupported-change',
			address: { table: 'employees', object: 'office' },
			error:
				'To remove SQLite column "office", name it in allowDropColumns. To keep it, declare it in the target schema.',
			hint: 'For changes that require allowances, an accepted plan digest or transactional application steps, use migrateSqlite from @dbsp/adapter-sqlite.',
		};
		for (const mode of ['--check', '--apply'])
			expect(sqliteMigrate(directory, file, 'base.ts', 1, mode)).toStrictEqual(
				refused,
			);
		expect(await readFile(absolute)).toStrictEqual(after);
		const handle = new DatabaseSync(absolute, { readOnly: true });
		try {
			expect({
				...handle.prepare('SELECT * FROM employees').get(),
			}).toStrictEqual({ id: 1, name: 'Ada', office: null });
			expect({
				...handle.prepare('SELECT * FROM unmanaged').get(),
			}).toStrictEqual({ id: 9 });
		} finally {
			handle.close();
		}
		expect(await readFile(receiptPath, 'utf8')).toBe(
			'ro: read-only\nclosed\nrw\nclosed\nro: read-only\nclosed\nrw\nclosed\nro: read-only\nclosed\nrw\nclosed\n',
		);
		await writeFile(
			join(directory, 'logging.ts'),
			`console.log('schema diagnostic %s', 'log'); console.info('schema diagnostic %s', 'info'); process.stdout.write('direct schema diagnostic\\n');\n${officeDefinition}`,
		);
		// The terminal guard formats arguments before calling the underlying console method.
		const observeStderr = `data:text/javascript,${encodeURIComponent(`
			const print = console.error;
			console.error = (...args) => {
				if (typeof args[0] === 'string' && args[0].startsWith('schema diagnostic ')) {
					process.stderr.write(args.length === 1 ? 'formatted: ' : 'original: ');
				}
				print(...args);
			};
		`)}`;
		for (const [terminal, route] of [
			['stderr', 'formatted'],
			['stdout', 'original'],
		] as const) {
			const logged = execute(
				directory,
				[
					'migrate',
					'logging.ts',
					'--db',
					`sqlite:${file}`,
					'--check',
					'--format',
					'json',
				],
				undefined,
				[terminal],
				observeStderr,
			);
			expect([logged.status, logged.stderr]).toStrictEqual([
				0,
				`${route}: schema diagnostic log\n${route}: schema diagnostic info\ndirect schema diagnostic\n`,
			]);
			expect(JSON.parse(logged.stdout)).toStrictEqual(clean);
		}
	}, 120_000);

	it('names the migration API if a foreign-key failure needs a transactional application step', async () => {
		const directory = await project();
		const tables =
			"{ Teams: { id: { type: 'integer', primaryKey: true } }, Badges: { id: { type: 'integer', primaryKey: true }, teamId: 'integer' } }";
		const dsl = (definition: string) =>
			`import { schema, ref } from '@dbsp/core'; export default schema(${definition});`;
		await writeFile(join(directory, 'base.ts'), dsl(tables));
		await writeFile(
			join(directory, 'with-key.ts'),
			dsl(tables.replace("teamId: 'integer'", "teamId: ref('Teams')")),
		);
		sqliteMigrate(directory, 'team.db', 'base.ts', 0, '--apply');
		sqliteFile(
			directory,
			'team.db',
			'INSERT INTO Teams VALUES (1); INSERT INTO Badges VALUES (7, 9);',
		);
		const before = await readFile(join(directory, 'team.db'));
		const failed = execute(directory, [
			'migrate',
			'with-key.ts',
			'--db',
			'sqlite:team.db',
			'--apply',
		]);
		expect([failed.status, failed.stdout, failed.stderr]).toStrictEqual([
			1,
			'',
			'SQLite migration: failed\nmigration-failed: Foreign-key check failed on SQLite table "Badges" (foreign key 0 referencing "Teams"). Write the child effects explicitly before commit.\nFor changes that require allowances, an accepted plan digest or transactional application steps, use migrateSqlite from @dbsp/adapter-sqlite.\n',
		]);
		expect(await readFile(join(directory, 'team.db'))).toStrictEqual(before);
	}, 120_000);

	it('names the migration API instead of rounding the decimals of a SQLite file', async () => {
		const directory = await project();
		for (const scale of [4, 2])
			await writeFile(
				join(directory, `scale${scale}.ts`),
				`import { schema } from '@dbsp/core'; export default schema({ prices: { id: { type: 'integer', primaryKey: true }, amount: { type: 'decimal', dbType: 'numeric(10,${scale})' } } });`,
			);
		sqliteMigrate(directory, 'shop.db', 'scale4.ts', 0, '--apply');
		sqliteFile(
			directory,
			'shop.db',
			"INSERT INTO prices VALUES (1, '1.2345');",
		);
		const before = await readFile(join(directory, 'shop.db'));
		expect(sqliteMigrate(directory, 'shop.db', 'scale2.ts', 2)).toMatchObject({
			outcome: 'would-apply',
			steps: [
				{
					kind: 'rebuild_table',
					losses: [
						{
							type: 'values',
							table: 'prices',
							name: 'amount',
							definition: '"amount" decimal_text(10,4) NOT NULL',
						},
					],
				},
			],
		});
		const refused = execute(directory, [
			'migrate',
			'scale2.ts',
			'--db',
			'sqlite:shop.db',
			'--apply',
		]);
		expect([refused.status, refused.stdout, refused.stderr]).toStrictEqual([
			1,
			'',
			'SQLite migration: failed\ndestructive-plan-not-accepted: This SQLite migration rounds the decimals of "prices"."amount". Run in check mode and pass its current planDigest as acceptedPlanDigest.\nFor changes that require allowances, an accepted plan digest or transactional application steps, use migrateSqlite from @dbsp/adapter-sqlite.\n',
		]);
		expect(
			sqliteMigrate(directory, 'shop.db', 'scale2.ts', 1, '--apply'),
		).toStrictEqual({
			outcome: 'failed',
			exitCode: 1,
			code: 'destructive-plan-not-accepted',
			error:
				'This SQLite migration rounds the decimals of "prices"."amount". Run in check mode and pass its current planDigest as acceptedPlanDigest.',
			hint: 'For changes that require allowances, an accepted plan digest or transactional application steps, use migrateSqlite from @dbsp/adapter-sqlite.',
		});
		expect(await readFile(join(directory, 'shop.db'))).toStrictEqual(before);
	}, 120_000);

	it('refuses invalid SQLite migration options and paths before opening or creating a file', async () => {
		const directory = await project(true);
		await writeFile(join(directory, 'base.ts'), simpleDefinition);
		await writeFile(
			join(directory, 'renaming.ts'),
			`${simpleDefinition}\nexport const dbCasing = 'snake_case';`,
		);
		const fail = (error: string) => ({ outcome: 'failed', exitCode: 1, error });
		expect(sqliteMigrate(directory, 'absent.db', 'base.ts', 1)).toStrictEqual(
			fail('unable to open database file'),
		);
		for (const [options, error] of [
			[['--check', '--apply'], 'Choose exactly one of --check and --apply.'],
			[['--schema', 'aux'], 'SQLite schema "aux" is unsupported. Use main.'],
			[
				['--external-index', 'employees:outside'],
				'--external-index is only supported for PostgreSQL.',
			],
		] as const) {
			expect(
				sqliteMigrate(directory, 'absent.db', 'base.ts', 1, ...options),
			).toStrictEqual(fail(error));
		}
		expect(
			sqliteMigrate(directory, 'absent.db', 'renaming.ts', 1, '--apply'),
		).toStrictEqual(
			fail(
				'SQLite uses the schema names as written. Use a schema with dbCasing set to preserve.',
			),
		);
		for (const invalid of ['', ':memory:', 'absent.db/']) {
			expect(
				sqliteMigrate(directory, invalid, 'base.ts', 1, '--apply'),
			).toStrictEqual(fail('Use --db sqlite:<path> with a SQLite file path.'));
		}
		expect(
			sqliteMigrate(directory, 'missing/absent.db', 'base.ts', 1, '--apply'),
		).toMatchObject({
			outcome: 'failed',
			error: expect.stringContaining('ENOENT'),
		});
		expect(existsSync(join(directory, 'absent.db'))).toBe(false);
		expect(existsSync(join(directory, ':memory:'))).toBe(false);
		expect(existsSync(join(directory, 'receipt.log'))).toBe(false);
		if (process.platform !== 'win32') {
			const inside = join(directory, 'physical', 'inside');
			await mkdir(inside, { recursive: true });
			await symlink(inside, join(directory, 'reference'), 'dir');
			await symlink(
				join(directory, 'absent.db'),
				join(directory, 'dangling.db'),
			);
			expect(
				sqliteMigrate(directory, 'dangling.db', 'base.ts', 1, '--apply'),
			).toMatchObject({
				outcome: 'failed',
				error: expect.stringContaining('EEXIST'),
			});
			expect(existsSync(join(directory, 'absent.db'))).toBe(false);
			expect(
				sqliteMigrate(
					directory,
					'reference/../new.db',
					'base.ts',
					0,
					'--apply',
				),
			).toStrictEqual({
				outcome: 'applied',
				exitCode: 0,
				unmanagedTables: [],
				applied: ['create_table:employees'],
			});
			expect(existsSync(join(directory, 'new.db'))).toBe(false);
			expect(existsSync(join(directory, 'physical', 'new.db'))).toBe(true);
		}
		await writeFile(
			join(directory, 'node_modules', '@dbsp', 'adapter-sqlite', 'index.mjs'),
			'export const openSqliteDatabase = () => {};',
		);
		expect(
			sqliteMigrate(directory, 'absent.db', 'base.ts', 1, '--apply'),
		).toStrictEqual(
			fail('The linked SQLite adapter must export its migration API.'),
		);
		expect(existsSync(join(directory, 'absent.db'))).toBe(false);
	}, 120_000);

	it('preserves a committed SQLite migration result when closing the connection fails', async () => {
		const directory = await project(true);
		await writeFile(join(directory, 'base.ts'), simpleDefinition);
		await writeFile(join(directory, 'office.ts'), officeDefinition);
		vi.stubEnv('DBSP_TEST_SQLITE_CLOSE_FAILURE', '1');
		try {
			expect(
				sqliteMigrate(directory, 'office.db', 'office.ts', 1, '--apply'),
			).toStrictEqual({
				outcome: 'failed',
				exitCode: 1,
				error: 'SQLite connection cleanup failed after migration returned.',
				cleanupError: 'test close failure',
				result: {
					outcome: 'applied',
					exitCode: 0,
					unmanagedTables: [],
					applied: ['create_table:employees'],
				},
			});
			expect(
				sqliteMigrate(directory, 'office.db', 'base.ts', 1, '--apply'),
			).toMatchObject({
				outcome: 'failed',
				exitCode: 1,
				code: 'unsupported-change',
				address: { table: 'employees', object: 'office' },
				cleanupError: 'test close failure',
			});
		} finally {
			vi.unstubAllEnvs();
		}
		expect(sqliteMigrate(directory, 'office.db', 'office.ts', 0)).toStrictEqual(
			{ outcome: 'no-drift', exitCode: 0, unmanagedTables: [] },
		);
	}, 120_000);

	it('emits exact SQLite DDL and verifies the supported catalogue in one read-only observation', async () => {
		const directory = await project(true);
		const file = process.platform === 'win32' ? 'Team #%.db' : 'Team #?%.db';
		const emitted = execute(directory, [
			'generate',
			'ddl',
			'--dialect',
			'sqlite',
		]);
		expect(emitted.status, emitted.stderr).toBe(0);
		expect(emitted.stdout).toBe(`${expectedDdl}\n`);
		const ddlFile = join(directory, 'written.sql');
		const ordinaryAlias = join(directory, 'ordinary-alias.sql');
		await writeFile(ddlFile, 'previous output\n'.repeat(100));
		await link(ddlFile, ordinaryAlias);
		const written = execute(directory, [
			'generate',
			'ddl',
			'--dialect',
			'sqlite',
			'--schema-name',
			'main',
			'--output',
			'written.sql',
		]);
		expect(written.status, written.stderr).toBe(0);
		expect(await readFile(ddlFile, 'utf8')).toBe(expectedDdl);
		expect(await readFile(ordinaryAlias, 'utf8')).toBe(expectedDdl);
		const schemaFile = join(directory, 'dbsp.schema.ts');
		await link(schemaFile, join(directory, 'input-alias.sql'));
		const inputAlias = execute(directory, [
			'generate',
			'ddl',
			'--dialect',
			'sqlite',
			'--out',
			'input-alias.sql',
		]);
		expect([inputAlias.status, inputAlias.stderr]).toStrictEqual([
			1,
			'❌ The DDL output refers to the input schema. Choose a different --out file.\n',
		]);
		expect(await readFile(schemaFile, 'utf8')).toBe(definition);
		const invalidSwitch = execute(directory, [
			'generate',
			'ddl',
			'--dialect',
			'sqlite',
			'--drop',
			'--schema',
			'absent.ts',
		]);
		expect([invalidSwitch.status, invalidSwitch.stderr]).toStrictEqual([
			1,
			'❌ SQLite DDL generation does not accept --drop or --postgresql-version.\n',
		]);
		sqliteFile(directory, file, emitted.stdout);
		const source = join(directory, file);
		const pristine = await readFile(source);
		expect(verifySqlite(directory, file)).toStrictEqual(clean);
		expect(await readFile(join(directory, 'receipt.log'), 'utf8')).toBe(
			'ro: read-only\nobserved\nclosed\n',
		);
		await link(source, join(directory, 'alias.db'));
		const alias = execute(directory, [
			'introspect',
			'--db',
			`sqlite:${file}`,
			'--out',
			'alias.db',
		]);
		expect([alias.status, alias.stderr]).toStrictEqual([
			1,
			'❌ The schema output refers to the input SQLite database. Choose a different --out file.\n',
		]);
		expect(await readFile(source)).toStrictEqual(pristine);
		const auxiliary = execute(directory, [
			'introspect',
			'--db',
			`sqlite:${file}`,
			'--out',
			`${file}-wal`,
		]);
		expect([auxiliary.status, auxiliary.stderr]).toStrictEqual([
			1,
			'❌ The schema output refers to an auxiliary file of the input SQLite database. Choose a different --out file.\n',
		]);
		expect(existsSync(`${source}-wal`)).toBe(false);
		const exported = execute(directory, [
			'introspect',
			'--db',
			`sqlite:${file}`,
			'--out',
			'recovered.ts',
		]);
		expect(exported.status, exported.stderr).toBe(0);
		expect(exported.stdout).toContain('   Foreign keys: 1\n');
		expect(
			verifySqlite(directory, file, 0, ['--schema', 'recovered.ts']),
		).toStrictEqual(clean);
		if (process.platform !== 'win32') {
			const inside = join(directory, 'physical', 'inside');
			await mkdir(inside, { recursive: true });
			await symlink(inside, join(directory, 'reference'), 'dir');
			const literalDdl = execute(directory, [
				'generate',
				'ddl',
				'--dialect',
				'sqlite',
				'--out',
				'reference/../placed.sql',
			]);
			expect(literalDdl.status, literalDdl.stderr).toBe(0);
			expect(existsSync(join(directory, 'placed.sql'))).toBe(false);
			expect(
				await readFile(join(directory, 'physical', 'placed.sql'), 'utf8'),
			).toBe(expectedDdl);
			await symlink(
				'newly-recovered.ts',
				join(directory, 'physical', 'placed.ts'),
			);
			const placed = execute(directory, [
				'introspect',
				'--db',
				`sqlite:${file}`,
				'--out',
				'reference/../placed.ts',
			]);
			expect(placed.status, placed.stderr).toBe(0);
			expect(existsSync(join(directory, 'placed.ts'))).toBe(false);
			expect(
				await readFile(join(directory, 'physical', 'newly-recovered.ts')),
			).toStrictEqual(await readFile(join(directory, 'recovered.ts')));
		}
		const variant = file.toLowerCase();
		const databaseName = execute(directory, [
			'introspect',
			'--db',
			`sqlite:${file}`,
			'--out',
			variant,
		]);
		expect([databaseName.status, databaseName.stderr]).toStrictEqual([
			1,
			'❌ The schema output refers to the input SQLite database. Choose a different --out file.\n',
		]);
		const auxiliaryName = execute(directory, [
			'introspect',
			'--db',
			`sqlite:${file}`,
			'--out',
			`${variant}-WAL`,
		]);
		expect([auxiliaryName.status, auxiliaryName.stderr]).toStrictEqual([
			1,
			'❌ The schema output refers to an auxiliary file of the input SQLite database. Choose a different --out file.\n',
		]);
		expect(existsSync(join(directory, `${variant}-WAL`))).toBe(false);
		expect(await readFile(source)).toStrictEqual(pristine);
		const distinctPath = `exports/${variant}-WAL/recovered.ts`;
		const distinct = execute(directory, [
			'introspect',
			'--db',
			`sqlite:${file}`,
			'--out',
			distinctPath,
		]);
		expect(distinct.status, distinct.stderr).toBe(0);
		expect(await readFile(join(directory, distinctPath))).toStrictEqual(
			await readFile(join(directory, 'recovered.ts')),
		);
		const regenerated = execute(directory, [
			'generate',
			'ddl',
			'--dialect',
			'sqlite',
			'--schema',
			'recovered.ts',
		]);
		expect(
			[regenerated.status, regenerated.stdout],
			regenerated.stderr,
		).toStrictEqual([0, `${expectedDdl}\n`]);
		const missing = verifySqlite(directory, 'missing.db', 1);
		expect(missing).toStrictEqual({
			status: 'error',
			error: 'unable to open database file',
		});
		expect(existsSync(join(directory, 'missing.db'))).toBe(false);
	}, 120_000);

	it('reports informational drift and an unread extra table without changing files', async () => {
		const directory = await project(true);
		const file = 'team.db';
		sqliteFile(
			directory,
			file,
			`${expectedDdl} ALTER TABLE Employees ADD COLUMN extra TEXT;`,
		);
		const drift = {
			...clean,
			valid: false,
			issues: [
				{
					severity: 'info',
					type: 'missing_column_in_schema',
					table: 'Employees',
					column: 'extra',
					message: 'Drop column "extra"',
				},
			],
			summary: { ...noChanges, columns: { added: 0, dropped: 1, altered: 0 } },
			hasDestructive: true,
		};
		expect(verifySqlite(directory, file, 1)).toStrictEqual(drift);
		sqliteFile(directory, file, 'CREATE TABLE Metadata (opaque HSTORE);');
		const diagnostic = {
			table: 'Metadata',
			object: 'opaque',
			reason: 'Unsupported declared SQLite type "HSTORE"',
		};
		expect(verifySqlite(directory, file, 1)).toStrictEqual({
			...drift,
			dbTables: [...tables, 'Metadata'],
			warnings: [diagnostic],
			refusals: [diagnostic],
		});
		const pristine = await readFile(join(directory, file));
		await writeFile(join(directory, 'keep.ts'), 'keep this file\n');
		const exported = execute(directory, [
			'introspect',
			'--db',
			`sqlite:${file}`,
			'--out',
			'keep.ts',
		]);
		expect([exported.status, exported.stderr]).toStrictEqual([
			1,
			'❌ SQLite schema export refused.\n"Metadata"."opaque": Unsupported declared SQLite type "HSTORE"\n',
		]);
		expect(await readFile(join(directory, 'keep.ts'), 'utf8')).toBe(
			'keep this file\n',
		);
		expect(await readFile(join(directory, file))).toStrictEqual(pristine);
		expect(await readFile(join(directory, 'receipt.log'), 'utf8')).toBe(
			'ro: read-only\nobserved\nclosed\n'.repeat(3),
		);
		sqliteFile(directory, file, 'ALTER TABLE Employees DROP COLUMN extra');
		expect(
			verifySqlite(directory, file, 1, ['--schema-name', 'main']),
		).toStrictEqual({
			...clean,
			valid: false,
			dbTables: [...tables, 'Metadata'],
			warnings: [diagnostic],
			refusals: [diagnostic],
		});
		sqliteFile(
			directory,
			'mixed.db',
			'CREATE TABLE Departments (id INT PRIMARY KEY); CREATE TABLE Employees (department TEXT REFERENCES Departments(id) ON UPDATE CASCADE);',
		);
		const incompatible = execute(directory, [
			'introspect',
			'--db',
			'sqlite:mixed.db',
			'--out',
			'keep.ts',
		]);
		expect([incompatible.status, incompatible.stderr]).toStrictEqual([
			1,
			'❌ SQLite table "Employees", "department": foreign-key columns need compatible SQLite storage encodings\n',
		]);
		expect(await readFile(join(directory, 'keep.ts'), 'utf8')).toBe(
			'keep this file\n',
		);
	}, 120_000);

	it('keeps native checks, index names and storage types in the recovered DSL', async () => {
		const directory = await project();
		sqliteFile(
			directory,
			'native.db',
			`CREATE TABLE Catalog (id INTEGER PRIMARY KEY, label TEXT NOT NULL, payload BLOB, CONSTRAINT nonempty CHECK(label <> '')) STRICT;
CREATE INDEX "Item index" ON Catalog (label);
CREATE VIEW catalog_names AS SELECT label FROM Catalog;`,
		);
		const args = [
			'introspect',
			'--db',
			'sqlite:native.db',
			'--schema-name',
			'main',
			'--db-casing',
			'preserve',
		];
		const withComments = execute(directory, [...args, '--out', 'recovered.ts']);
		expect(withComments.status, withComments.stderr).toBe(0);
		expect(withComments.stdout).toContain('"Catalog": This table is STRICT.');
		const withoutComments = execute(directory, [
			...args,
			'--out',
			'without-comments.ts',
			'--no-db-type-comments',
		]);
		expect(withoutComments.status, withoutComments.stderr).toBe(0);
		const withTypeComments = await readFile(
			join(directory, 'recovered.ts'),
			'utf8',
		);
		const withoutTypeComments = await readFile(
			join(directory, 'without-comments.ts'),
			'utf8',
		);
		expect(withTypeComments).not.toBe(withoutTypeComments);
		expect(withoutTypeComments).toBe(
			withTypeComments
				.replace(' /* from: INTEGER */', '')
				.replace(' /* from: TEXT */', '')
				.replace(' /* from: BLOB */', ''),
		);
		const result = verifySqlite(directory, 'native.db', 1, [
			'--schema',
			'recovered.ts',
		]);
		expect(result).toStrictEqual({
			valid: false,
			issues: [
				{
					severity: 'warning',
					type: 'missing_check_in_db',
					table: 'Catalog',
					message:
						'Add CHECK constraint "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = \'integer\' AND "id" BETWEEN -2147483648 AND 2147483647))',
				},
				{
					severity: 'warning',
					type: 'missing_check_in_db',
					table: 'Catalog',
					message:
						'Add CHECK constraint "dbsp_payload_type" CHECK ("payload" IS NULL OR (typeof("payload") = \'blob\'))',
				},
			],
			schemaTables: ['Catalog'],
			dbTables: ['Catalog'],
			summary: {
				...noChanges,
				constraints: { added: 2, dropped: 0, altered: 0 },
			},
			hasDestructive: false,
			warnings: [
				{
					table: 'Catalog',
					reason: 'This table is STRICT.',
					advisory: true,
				},
				{
					table: 'Catalog',
					object: 'id',
					reason: 'This INTEGER PRIMARY KEY uses native rowid generation.',
					advisory: true,
				},
			],
			refusals: [],
		});
		expect(
			verifySqlite(directory, 'native.db', 1, [
				'--schema',
				'without-comments.ts',
			]),
		).toStrictEqual(result);
		const regenerated = execute(directory, [
			'generate',
			'ddl',
			'--dialect',
			'sqlite',
			'--schema',
			'recovered.ts',
		]);
		expect(
			[regenerated.status, regenerated.stdout],
			regenerated.stderr,
		).toStrictEqual([
			0,
			`CREATE TABLE "main"."Catalog" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "label" TEXT NOT NULL,
  "payload" BLOB,
  CONSTRAINT "nonempty" CHECK (label <> ''),
  CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647)),
  CONSTRAINT "dbsp_payload_type" CHECK ("payload" IS NULL OR (typeof("payload") = 'blob'))
);

CREATE INDEX "main"."Item index" ON "Catalog" ("label");
`,
		]);
	}, 120_000);

	it('declares the types of a SQLite file as the installed adapter says', async () => {
		const directory = await project(true);
		sqliteFile(directory, 'typed.db', 'CREATE TABLE notes (body TEXT, n INT)');
		vi.stubEnv('DBSP_TEST_SQLITE_TYPES', '1');
		try {
			const exported = execute(directory, [
				'introspect',
				'--db',
				'sqlite:typed.db',
				'--out',
				'typed.ts',
			]);
			expect(exported.status, exported.stderr).toBe(0);
		} finally {
			vi.unstubAllEnvs();
		}
		const created = execute(directory, [
			'generate',
			'ddl',
			'--dialect',
			'sqlite',
			'--schema',
			'typed.ts',
		]);
		expect([created.status, created.stdout], created.stderr).toStrictEqual([
			0,
			`CREATE TABLE "main"."notes" (
  "body" varchar(77),
  "n" INT,
  CONSTRAINT "dbsp_body_type" CHECK ("body" IS NULL OR (typeof("body") = 'text' AND instr("body", char(0)) = 0 AND length("body") <= 77)),
  CONSTRAINT "dbsp_n_type" CHECK ("n" IS NULL OR (typeof("n") = 'integer' AND "n" BETWEEN -2147483648 AND 2147483647))
);
`,
		]);
	}, 120_000);

	it('round-trips a declared SQLite enum with its ordered labels', async () => {
		const directory = await project();
		const ddl = `CREATE TABLE "main"."tasks" (
  "phase" TEXT NOT NULL,
  CONSTRAINT "dbsp_enum:status:phase" CHECK ("phase" IN ('queued', 'done'))
);`;
		sqliteFile(directory, 'tasks.db', ddl);
		const exported = execute(directory, [
			'introspect',
			'--db',
			'sqlite:tasks.db',
			'--out',
			'recovered.ts',
		]);
		expect(exported.status, exported.stderr).toBe(0);
		expect(
			verifySqlite(directory, 'tasks.db', 0, ['--schema', 'recovered.ts']),
		).toStrictEqual({
			...clean,
			schemaTables: ['tasks'],
			dbTables: ['tasks'],
		});
		const regenerated = execute(directory, [
			'generate',
			'ddl',
			'--dialect',
			'sqlite',
			'--schema',
			'recovered.ts',
		]);
		expect(
			[regenerated.status, regenerated.stdout],
			regenerated.stderr,
		).toStrictEqual([0, `${ddl}\n`]);
	}, 120_000);

	it('recovers two foreign keys to the same table with their distinct actions', async () => {
		const directory = await project();
		const ddl = `CREATE TABLE "main"."Accounts" (
  "id" INT NOT NULL,
  PRIMARY KEY ("id"),
  CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647))
);

CREATE TABLE "main"."Audit" (
  "id" INT NOT NULL,
  "created_by" INT NOT NULL,
  "approved_by" INT,
  PRIMARY KEY ("id"),
  FOREIGN KEY ("created_by") REFERENCES "Accounts" ("id") ON UPDATE CASCADE,
  FOREIGN KEY ("approved_by") REFERENCES "Accounts" ("id") ON DELETE SET NULL,
  CONSTRAINT "dbsp_id_type" CHECK ("id" IS NULL OR (typeof("id") = 'integer' AND "id" BETWEEN -2147483648 AND 2147483647)),
  CONSTRAINT "dbsp_created_by_type" CHECK ("created_by" IS NULL OR (typeof("created_by") = 'integer' AND "created_by" BETWEEN -2147483648 AND 2147483647)),
  CONSTRAINT "dbsp_approved_by_type" CHECK ("approved_by" IS NULL OR (typeof("approved_by") = 'integer' AND "approved_by" BETWEEN -2147483648 AND 2147483647))
);

CREATE INDEX "main"."idx_Audit_approved_by" ON "Audit" ("approved_by");

CREATE INDEX "main"."idx_Audit_created_by" ON "Audit" ("created_by");`;
		await writeFile(
			join(directory, 'audit.ts'),
			`import { schema, ref } from '@dbsp/core';
export default schema({
	Accounts: { id: { type: 'int', primaryKey: true } },
	Audit: {
		id: { type: 'int', primaryKey: true },
		created_by: ref('Accounts', { as: 'creator', inverse: 'created_audits', onUpdate: 'CASCADE' }),
		approved_by: ref('Accounts', { as: 'approver', inverse: 'approved_audits', nullable: true, onDelete: 'SET NULL' }),
	},
});`,
		);
		const authored = execute(directory, [
			'generate',
			'ddl',
			'--dialect',
			'sqlite',
			'--schema',
			'audit.ts',
		]);
		expect(authored.status, authored.stderr).toBe(0);
		sqliteFile(directory, 'audit.db', authored.stdout);
		const exported = execute(directory, [
			'introspect',
			'--db',
			'sqlite:audit.db',
			'--out',
			'recovered.ts',
		]);
		expect(exported.status, exported.stderr).toBe(0);
		expect(exported.stdout).toContain('   Foreign keys: 2\n');
		expect(
			verifySqlite(directory, 'audit.db', 0, ['--schema', 'recovered.ts']),
		).toStrictEqual({
			...clean,
			schemaTables: ['Accounts', 'Audit'],
			dbTables: ['Accounts', 'Audit'],
		});
		const regenerated = execute(directory, [
			'generate',
			'ddl',
			'--dialect',
			'sqlite',
			'--schema',
			'recovered.ts',
		]);
		expect(
			[regenerated.status, regenerated.stdout],
			regenerated.stderr,
		).toStrictEqual([0, `${ddl}\n`]);
	}, 120_000);

	it('uses a migrated file with recognized receipts and refuses a conflicting address', async () => {
		const directory = await project(true);
		const definition = schema({
			Items: { id: { type: 'integer', primaryKey: true }, label: 'text' },
		});
		const migratedFile = join(directory, 'migrated.db');
		const handle = openSqliteDatabase(migratedFile);
		try {
			const migrated = await migrateSqlite(handle, {
				schema: definition,
				steps: [
					{
						kind: 'once',
						id: 'seed-data',
						digest: 'first',
						phase: 'after-generated-ddl',
						apply: async (orm) => {
							await orm
								.insert('Items')
								.values({ id: 1, label: 'First' })
								.execute();
						},
					},
				],
			});
			expect(migrated.applied).toStrictEqual([
				'create_table:Items',
				'application-step:seed-data',
			]);
			expect({
				...handle.prepare('SELECT * FROM __dbsp_migration_steps').get(),
			}).toStrictEqual({ id: 'seed-data', digest: 'first' });
		} finally {
			handle.close();
		}
		const original = await readFile(migratedFile);
		const borrowed = new DatabaseSync(migratedFile, {
			readOnly: true,
			returnArrays: true,
		});
		try {
			const observed = introspectSqliteDatabase(borrowed, {
				omitMigrationReceipts: true,
			});
			expect([...observed.tables.keys()]).toStrictEqual(['Items']);
		} finally {
			borrowed.close();
		}
		const exported = execute(directory, [
			'introspect',
			'--db',
			'sqlite:migrated.db',
			'--out',
			'migrated.ts',
		]);
		expect(exported.status, exported.stderr).toBe(0);
		expect(
			verifySqlite(directory, 'migrated.db', 0, ['--schema', 'migrated.ts']),
		).toStrictEqual({ ...clean, schemaTables: ['Items'], dbTables: ['Items'] });
		expect(await readFile(migratedFile)).toStrictEqual(original);
		const exportFile = join(directory, 'migrated.ts');
		const saved = await readFile(exportFile);
		sqliteFile(
			directory,
			'conflicts.db',
			'CREATE TABLE __dbsp_migration_steps (name TEXT NOT NULL);',
		);
		const refusal =
			'SQLite "__dbsp_migration_steps" is reserved for migration receipts. Move the conflicting definition before migrating.';
		expect(verifySqlite(directory, 'conflicts.db', 1)).toStrictEqual({
			status: 'error',
			error: refusal,
		});
		const rejected = execute(directory, [
			'introspect',
			'--db',
			'sqlite:conflicts.db',
			'--out',
			'migrated.ts',
		]);
		expect([rejected.status, rejected.stderr]).toStrictEqual([
			1,
			`❌ ${refusal}\n`,
		]);
		expect(await readFile(exportFile)).toStrictEqual(saved);
		expect(await readFile(join(directory, 'receipt.log'), 'utf8')).toBe(
			'ro: read-only\nobserved\nclosed\n'.repeat(4),
		);
	}, 120_000);
});

describe('dbsp repl batch: the outcome of every statement', () => {
	const write = 'insert into final_rows set id = 1!';
	const unfinished = (followedBy: string) =>
		`Unfinished statement: its last line ends with "\\", then ${followedBy}.`;
	const uncommitted =
		'The input ended in an open transaction: PostgreSQL rolled back any write it held. End it with .commit or .rollback, or with !COMMIT or !ROLLBACK if !BEGIN opened it.';

	type Row = {
		name: string;
		/** The lines of the --input file. */
		input?: string;
		/** The text of --eval. */
		evaluated?: string;
		/** `status: statement`, in order. */
		outcomes: string[];
		exit: 0 | 1;
		/** The ids PostgreSQL holds once the command has ended. */
		stored: number[];
		error?: string;
		/** The note of the only row stored. */
		note?: string;
		/** Error of the first failed statement. */
		failure?: string;
	};

	const rows: Row[] = [
		{
			name: 'a complete write',
			input: write,
			outcomes: [`executed: ${write}`],
			exit: 0,
			stored: [1],
		},
		{
			name: 'a continued write',
			input: 'insert into final_rows \\\nset id = 1!\n',
			outcomes: ['executed: insert into final_rows \nset id = 1!'],
			exit: 0,
			stored: [1],
		},
		{
			name: 'a continued write with CRLF line ends',
			input: 'insert into final_rows \\\r\nset id = 1!\r\n',
			outcomes: ['executed: insert into final_rows \nset id = 1!'],
			exit: 0,
			stored: [1],
		},
		{
			name: 'a last line ending with a backslash',
			input: `${write}\ninsert into final_rows set id = 2! \\`,
			outcomes: [
				`not-run: ${write}`,
				'failed: insert into final_rows set id = 2!',
			],
			exit: 1,
			stored: [],
			failure: unfinished('a blank line or the end of the text follows'),
		},
		{
			name: 'a backslash, a newline and the end of the file',
			input: 'insert into final_rows set id = 2! \\\n',
			outcomes: ['failed: insert into final_rows set id = 2!'],
			exit: 1,
			stored: [],
			failure: unfinished('a blank line or the end of the text follows'),
		},
		{
			name: 'a continuation cut by a blank line',
			input: `insert into final_rows set id = 2!\ndelete from final_rows \\\n\n${write}`,
			outcomes: [
				'not-run: insert into final_rows set id = 2!',
				'failed: delete from final_rows',
				`not-run: ${write}`,
			],
			exit: 1,
			stored: [],
			failure: unfinished('a blank line or the end of the text follows'),
		},
		{
			name: 'a continuation cut by a comment',
			input: `delete from final_rows \\\n# all of them\n${write}`,
			outcomes: ['failed: delete from final_rows', `not-run: ${write}`],
			exit: 1,
			stored: [],
			failure: unfinished('a comment follows'),
		},
		{
			name: '--eval ending with a backslash',
			evaluated: `${write} \\`,
			outcomes: [`failed: ${write}`],
			exit: 1,
			stored: [],
			failure: unfinished('a blank line or the end of the text follows'),
		},
		{
			name: '--eval with a comment first',
			evaluated: `# copy\n\n${write}`,
			outcomes: [`executed: ${write}`],
			exit: 0,
			stored: [1],
		},
		{
			name: '--eval with a comment before raw SQL',
			evaluated: '# copy\n!INSERT INTO final_rows VALUES (1)',
			outcomes: ['executed: !INSERT INTO final_rows VALUES (1)'],
			exit: 0,
			stored: [1],
		},
		{
			name: '--eval with a comment only',
			evaluated: '# nothing',
			outcomes: [],
			exit: 0,
			stored: [],
		},
		{
			name: 'a write that is not confirmed',
			input: 'insert into final_rows set id = 1',
			outcomes: ['compiled: insert into final_rows set id = 1'],
			exit: 0,
			stored: [],
		},
		{
			name: 'a bang inside a comment',
			input: 'insert into final_rows set id = 1 # go!',
			outcomes: ['compiled: insert into final_rows set id = 1 # go!'],
			exit: 0,
			stored: [],
		},
		{
			name: 'an apostrophe in a comment before the bang',
			evaluated: "insert into final_rows # it's one\nset id = 1!",
			outcomes: ["executed: insert into final_rows # it's one\nset id = 1!"],
			exit: 0,
			stored: [1],
		},
		{
			name: 'an apostrophe in the comment of a continued write',
			input: "insert into final_rows set id = 1 # don't skip \\\n| select id!",
			outcomes: [
				"executed: insert into final_rows set id = 1 # don't skip \n| select id!",
			],
			exit: 0,
			stored: [1],
		},
		{
			name: 'a bang and a doubled quote inside a string',
			input: "insert into final_rows set id = 1, note = 'it''s!'!",
			outcomes: [
				"executed: insert into final_rows set id = 1, note = 'it''s!'!",
			],
			exit: 0,
			stored: [1],
			note: "it's!",
		},
		{
			name: 'a dollar-quoted body on one line',
			input: '!DO $tag$ BEGIN INSERT INTO final_rows VALUES (1); END $tag$;',
			outcomes: [
				'executed: !DO $tag$ BEGIN INSERT INTO final_rows VALUES (1); END $tag$;',
			],
			exit: 0,
			stored: [1],
		},
		{
			name: 'a dollar-quoted body cut by a blank line',
			input: `!DO $tag$ BEGIN \\\n\nEND $tag$;\n${write}`,
			outcomes: [
				'failed: !DO $tag$ BEGIN',
				'not-run: END $tag$;',
				`not-run: ${write}`,
			],
			exit: 1,
			stored: [],
			failure: unfinished('a blank line or the end of the text follows'),
		},
		{
			name: 'a statement after .exit',
			input: `.exit\n${write}`,
			outcomes: ['executed: .exit', `not-run: ${write}`],
			exit: 0,
			stored: [],
		},
		{
			name: 'an unfinished text after .quit',
			input: `${write}\n.QUIT\nnotes \\\n`,
			outcomes: [`executed: ${write}`, 'executed: .QUIT', 'not-run: notes'],
			exit: 0,
			stored: [1],
		},
		{
			name: 'an empty line continued by .exit, then an unfinished text',
			input: `${write}\n\\\n.exit\nnotes \\\n# end`,
			outcomes: [`executed: ${write}`, 'executed: \n.exit', 'not-run: notes'],
			exit: 0,
			stored: [1],
		},
		{
			name: 'an empty --eval',
			evaluated: '',
			outcomes: [],
			exit: 0,
			stored: [],
		},
		{
			name: '--eval, then --input',
			evaluated: write,
			input: 'insert into final_rows set id = 2!',
			outcomes: [
				`executed: ${write}`,
				'executed: insert into final_rows set id = 2!',
			],
			exit: 0,
			stored: [1, 2],
		},
		{
			name: 'an unfinished --eval, then --input',
			evaluated: 'delete from final_rows \\',
			input: write,
			outcomes: ['failed: delete from final_rows', `not-run: ${write}`],
			exit: 1,
			stored: [],
			failure: unfinished('a blank line or the end of the text follows'),
		},
		{
			name: 'a write after a database error',
			input: `!SELECT nope\n${write}`,
			outcomes: ['failed: !SELECT nope', `executed: ${write}`],
			exit: 1,
			stored: [1],
			failure: 'Database error: column "nope" does not exist',
		},
		{
			name: 'a transaction left open',
			input: `.begin\n${write}`,
			outcomes: ['executed: .begin', `executed: ${write}`],
			exit: 1,
			stored: [],
			error: uncommitted,
		},
		{
			name: 'a transaction left open by .exit',
			input: `.begin\n${write}\n.exit`,
			outcomes: ['executed: .begin', `executed: ${write}`, 'executed: .exit'],
			exit: 1,
			stored: [],
			error: uncommitted,
		},
		{
			name: 'a raw transaction left open',
			input: '!BEGIN; INSERT INTO final_rows VALUES (1)',
			outcomes: ['executed: !BEGIN; INSERT INTO final_rows VALUES (1)'],
			exit: 1,
			stored: [],
			error: uncommitted,
		},
		{
			name: 'a raw transaction in which a statement failed',
			input: `!BEGIN\n!SELECT nope\n${write}\n!ROLLBACK`,
			outcomes: [
				'executed: !BEGIN',
				'failed: !SELECT nope',
				`failed: ${write}`,
				'executed: !ROLLBACK',
			],
			exit: 1,
			stored: [],
			failure: 'Database error: column "nope" does not exist',
		},
		{
			name: 'a raw transaction that goes back to a savepoint',
			input: `!BEGIN\n${write}\n!SAVEPOINT s\n!SELECT nope\n!ROLLBACK TO SAVEPOINT s\n!COMMIT`,
			outcomes: [
				'executed: !BEGIN',
				`executed: ${write}`,
				'executed: !SAVEPOINT s',
				'failed: !SELECT nope',
				'executed: !ROLLBACK TO SAVEPOINT s',
				'executed: !COMMIT',
			],
			exit: 1,
			stored: [1],
			failure: 'Database error: column "nope" does not exist',
		},
		...['COMMIT', '/* COMMIT is refused */ end'].map(
			(end): Row => ({
				name: `a raw ${end} after an error`,
				input: `!BEGIN\n${write}\n!SELECT nope\n!${end}`,
				outcomes: [
					'executed: !BEGIN',
					`executed: ${write}`,
					'failed: !SELECT nope',
					`failed: !${end}`,
				],
				exit: 1,
				stored: [],
				failure: 'Database error: column "nope" does not exist',
			}),
		),
		{
			name: 'a raw COMMIT after an error, then a write in the same text',
			input: `.begin\n${write}\n!SELECT nope\n!COMMIT; INSERT INTO final_rows VALUES (2)`,
			outcomes: [
				'executed: .begin',
				`executed: ${write}`,
				'failed: !SELECT nope',
				'failed: !COMMIT; INSERT INTO final_rows VALUES (2)',
			],
			exit: 1,
			stored: [2],
			failure: 'Database error: column "nope" does not exist',
		},
		{
			name: 'a raw ROLLBACK after a comment, in a transaction without an error',
			input: `!BEGIN\n${write}\n!/* COMMIT is refused */ rollback`,
			outcomes: [
				'executed: !BEGIN',
				`executed: ${write}`,
				'executed: !/* COMMIT is refused */ rollback',
			],
			exit: 0,
			stored: [],
		},
		{
			name: 'a raw transaction whose first text fails',
			input: `!BEGIN; SELECT nope\n${write}\n!ROLLBACK`,
			outcomes: [
				'failed: !BEGIN; SELECT nope',
				`failed: ${write}`,
				'executed: !ROLLBACK',
			],
			exit: 1,
			stored: [],
			failure: 'Database error: column "nope" does not exist',
		},
		{
			name: 'a raw transaction left open after an error',
			input: `!BEGIN\n${write}\n!SELECT nope`,
			outcomes: [
				'executed: !BEGIN',
				`executed: ${write}`,
				'failed: !SELECT nope',
			],
			exit: 1,
			stored: [],
			error: uncommitted,
			failure: 'Database error: column "nope" does not exist',
		},
		{
			name: 'a raw transaction committed by a dot command',
			input: `!BEGIN\n${write}\n.commit`,
			outcomes: ['executed: !BEGIN', `executed: ${write}`, 'executed: .commit'],
			exit: 0,
			stored: [1],
		},
		{
			name: 'a raw transaction rolled back by a dot command',
			input: `!BEGIN\n${write}\n.rollback`,
			outcomes: [
				'executed: !BEGIN',
				`executed: ${write}`,
				'executed: .rollback',
			],
			exit: 0,
			stored: [],
		},
		{
			name: 'two transactions, the first ended by a raw ROLLBACK',
			input: `.begin\n${write}\n!ROLLBACK\n.begin\n${write}\n.commit`,
			outcomes: [
				'executed: .begin',
				`executed: ${write}`,
				'executed: !ROLLBACK',
				'executed: .begin',
				`executed: ${write}`,
				'executed: .commit',
			],
			exit: 0,
			stored: [1],
		},
		{
			name: 'a raw transaction committed',
			input: '!BEGIN; INSERT INTO final_rows VALUES (1)\n!COMMIT',
			outcomes: [
				'executed: !BEGIN; INSERT INTO final_rows VALUES (1)',
				'executed: !COMMIT',
			],
			exit: 0,
			stored: [1],
		},
		{
			name: 'an open transaction that wrote nothing',
			input: '.begin\nfinal_rows | select id',
			outcomes: ['executed: .begin', 'executed: final_rows | select id'],
			exit: 0,
			stored: [],
		},
		{
			name: 'a committed transaction',
			input: `.begin\n${write}\n.commit`,
			outcomes: ['executed: .begin', `executed: ${write}`, 'executed: .commit'],
			exit: 0,
			stored: [1],
		},
		{
			name: 'a transaction rolled back on purpose',
			input: `.begin\n${write}\n.rollback`,
			outcomes: [
				'executed: .begin',
				`executed: ${write}`,
				'executed: .rollback',
			],
			exit: 0,
			stored: [],
		},
		{
			name: 'a commit after an error, then a new transaction',
			input: `.begin\n${write}\n!SELECT nope\n.commit\n.begin\ninsert into final_rows set id = 2!\n.commit`,
			outcomes: [
				'executed: .begin',
				`executed: ${write}`,
				'failed: !SELECT nope',
				'failed: .commit',
				'executed: .begin',
				'executed: insert into final_rows set id = 2!',
				'executed: .commit',
			],
			exit: 1,
			stored: [2],
			failure: 'Database error: column "nope" does not exist',
		},
	];

	async function prepare(): Promise<{
		directory: string;
		schema: string;
		databaseUrl: string;
	}> {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		directories.push(directory);
		const schema = testSchema();
		schemas.push(schema);
		await createSchema(schema);
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE ${quoteIdent(schema)}.final_rows (id integer PRIMARY KEY, note text)`,
		);
		await writeFile(
			join(directory, 'dbsp.schema.ts'),
			"import { schema } from '@dbsp/core';\nexport default schema({ final_rows: { id: { type: 'integer', primaryKey: true }, note: { type: 'text', nullable: true } } });\n",
		);
		const url = new URL(databaseUrl);
		url.searchParams.set('options', `-c search_path=${schema}`);
		return { directory, schema, databaseUrl: url.toString() };
	}

	async function storedIds(schema: string): Promise<number[]> {
		const pool = await getTestPool();
		const { rows } = await pool.query<{ id: number }>(
			`SELECT id FROM ${quoteIdent(schema)}.final_rows ORDER BY id`,
		);
		return rows.map(({ id }) => id);
	}

	it.each(rows)(
		'$name',
		async (row) => {
			const { directory, schema, databaseUrl } = await prepare();
			await writeFile(join(directory, 'input.dbsp'), row.input ?? '');
			const result = execute(directory, [
				'repl',
				'--db',
				databaseUrl,
				'--format',
				'json',
				...(row.evaluated === undefined ? [] : ['--eval', row.evaluated]),
				...(row.input === undefined ? [] : ['--input', 'input.dbsp']),
			]);
			const report = JSON.parse(result.stdout) as {
				queries: { query: string; status: string; error?: string }[];
				summary: Record<string, number>;
				error?: string;
			};
			expect(
				report.queries.map(({ query, status }) => `${status}: ${query}`),
			).toEqual(row.outcomes);
			const count = (status: string) =>
				row.outcomes.filter((outcome) => outcome.startsWith(`${status}:`))
					.length;
			expect(report.summary).toEqual({
				executed: count('executed'),
				compiled: count('compiled'),
				failed: count('failed'),
				notRun: count('not-run'),
			});
			expect(report.error).toBe(row.error);
			expect(
				report.queries.find(({ status }) => status === 'failed')?.error,
			).toBe(row.failure);
			expect(result.status).toBe(row.exit);
			expect(await storedIds(schema)).toEqual(row.stored);
			if (row.note !== undefined) {
				const pool = await getTestPool();
				const { rows } = await pool.query<{ note: string }>(
					`SELECT note FROM ${quoteIdent(schema)}.final_rows`,
				);
				expect(rows).toEqual([{ note: row.note }]);
			}
		},
		60_000,
	);

	it('names the open transaction in the text report', async () => {
		const { directory, databaseUrl } = await prepare();
		await writeFile(join(directory, 'input.dbsp'), `.begin\n${write}`);
		const result = execute(directory, [
			'repl',
			'--db',
			databaseUrl,
			'--input',
			'input.dbsp',
		]);
		expect(result.status).toBe(1);
		expect(result.stderr.trim()).toBe(`❌ ${uncommitted}`);
	}, 60_000);

	it('reads a pipe and ends the text report with the counts', async () => {
		const { directory, schema, databaseUrl } = await prepare();
		await writeFile(
			join(directory, 'input.dbsp'),
			`${write}\ninsert into final_rows set id = 2\n!SELECT nope\n.exit\ninsert into final_rows set id = 3!\n`,
		);
		const cliPath = fileURLToPath(
			new URL('../../packages/cli/src/index.ts', import.meta.url),
		);
		const result = spawnSync(
			'sh',
			[
				'-c',
				'cat input.dbsp | "$0" --import tsx "$1" repl --db "$2" --input /dev/stdin',
				process.execPath,
				cliPath,
				databaseUrl,
			],
			{ cwd: directory, encoding: 'utf8' },
		);
		const lines = result.stdout.trimEnd().split('\n');
		expect(lines.at(-1)).toBe(
			'Statements: 2 executed, 1 compiled only, 1 failed, 1 not run',
		);
		expect(lines).toContain('Compiled only: not sent to the database.');
		expect(
			lines.slice(lines.indexOf('> insert into final_rows set id = 3!')),
		).toEqual([
			'> insert into final_rows set id = 3!',
			'Not run: the batch ended before this statement.',
			'',
			'Statements: 2 executed, 1 compiled only, 1 failed, 1 not run',
		]);
		expect(result.status).toBe(1);
		expect(await storedIds(schema)).toEqual([1]);
	}, 60_000);

	it('compiles without a database and executes nothing', async () => {
		const { directory } = await prepare();
		const result = execute(directory, ['repl', '--eval', write]);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout.trimEnd().split('\n').at(-1)).toBe(
			'Statements: 0 executed, 1 compiled only, 0 failed, 0 not run',
		);
	}, 60_000);

	it('fails an assertion whose statement did not run', async () => {
		const { directory } = await prepare();
		await writeFile(join(directory, 'input.dbsp'), '.exit\n!SELECT 1\n');
		await writeFile(
			join(directory, 'input.assert.dbsp'),
			'--- query: 1\nsuccess: false\n',
		);
		const args = [
			'repl',
			'--input',
			'input.dbsp',
			'--assert',
			'input.assert.dbsp',
		];
		const text = execute(directory, args);
		expect(text.status).toBe(1);
		expect(text.stdout).toContain('Summary: 0/1 passed');
		expect(text.stdout).toContain('Not evaluated: the statement did not run');
		const json = execute(directory, [...args, '--format', 'json']);
		expect(json.status).toBe(1);
		expect(JSON.parse(json.stdout).assertions).toMatchObject({
			total: 1,
			passed: 0,
			failed: 1,
			results: [
				{
					assertions: [
						{
							type: 'success',
							passed: false,
							message: 'Not evaluated: the statement did not run',
						},
					],
				},
			],
		});
	}, 60_000);
});

describe('dbsp repl: a program that writes (#2174)', () => {
	const definition = {
		departments: { id: { type: 'integer', primaryKey: true }, name: 'text' },
		employees: {
			id: { type: 'integer', primaryKey: true },
			name: { type: 'text', nullable: true },
			dept_id: ref('departments', { inverse: 'staff' }),
			tags: { type: 'text', dbType: 'text[]', nullable: true },
			hired: { type: 'timestamp', dbType: 'timestamptz', nullable: true },
			doc: { type: 'json', dbType: 'jsonb', nullable: true },
		},
		arrivals: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			dept_id: 'integer',
			tags: { type: 'text', dbType: 'text[]', nullable: true },
			hired: { type: 'timestamp', dbType: 'timestamptz', nullable: true },
			doc: { type: 'json', dbType: 'jsonb', nullable: true },
		},
		many: { id: { type: 'integer', primaryKey: true }, name: 'text' },
		copies: { id: { type: 'integer', primaryKey: true }, name: 'text' },
		people: { id: { type: 'integer', primaryKey: true }, homeTown: 'text' },
		rights: {
			id: { type: 'integer', primaryKey: true },
			acl: { type: 'text', dbType: 'aclitem[]' },
		},
	} as const;
	const source = `import { ref, schema } from '@dbsp/core';
export default schema({
	departments: { id: { type: 'integer', primaryKey: true }, name: 'text' },
	employees: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text', nullable: true },
		dept_id: ref('departments', { inverse: 'staff' }),
		tags: { type: 'text', dbType: 'text[]', nullable: true },
		hired: { type: 'timestamp', dbType: 'timestamptz', nullable: true },
		doc: { type: 'json', dbType: 'jsonb', nullable: true },
	},
});
`;
	const WRITE =
		"insert into employees set id = 9, name = 'new', dept_id = 1 | select id | bind w";
	const PROGRAM = `${WRITE}\nemployees | select id | order by id`;
	/** Its last statement reads the rows that a bind kept from before the write. */
	const KEPT = `employees | select id, name | where id < 3 | bind e\n${WRITE}\ne | select id, name | where id > 1`;
	const REFUSED = `${WRITE}\ninsert into employees set id = 1, dept_id = 1`;
	const UNKNOWN_KEY =
		'insert into employees set id = 9, dept_id = 99 | select id | bind w\nemployees | select id | order by id';
	const open: (() => Promise<void>)[] = [];

	afterEach(async () => {
		for (const close of open.splice(0).reverse()) await close();
	});

	/** Each insert into employees counts one call, then waits for the gate. */
	async function tables(): Promise<{ scope: string; databaseUrl: string }> {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const scope = testSchema();
		schemas.push(scope);
		await createSchema(scope);
		await (await getTestPool()).query(`
			CREATE TABLE ${scope}.departments (id integer PRIMARY KEY, name text);
			CREATE TABLE ${scope}.employees (
				id integer PRIMARY KEY, name text,
				dept_id integer REFERENCES ${scope}.departments DEFERRABLE INITIALLY DEFERRED,
				tags text[], hired timestamptz, doc jsonb
			);
			INSERT INTO ${scope}.departments VALUES (1, 'sales'), (2, 'research');
			INSERT INTO ${scope}.employees (id, name, dept_id, tags) VALUES (1, 'Ada', 1, '{a}'), (2, 'Bob', 1, '{b}');
			CREATE TABLE ${scope}.arrivals (id integer PRIMARY KEY, name text, dept_id integer, tags text[], hired timestamptz, doc jsonb);
			INSERT INTO ${scope}.arrivals VALUES (7, 'Eve', 2);
			CREATE TABLE ${scope}.many (id integer PRIMARY KEY, name text);
			CREATE TABLE ${scope}.copies (id integer PRIMARY KEY, name text);
			CREATE TABLE ${scope}.people (id integer PRIMARY KEY, home_town text);
			CREATE TABLE ${scope}.rights (id integer PRIMARY KEY, acl aclitem[]);
			INSERT INTO ${scope}.rights VALUES (1, ARRAY[makeaclitem(0, current_user::regrole, 'SELECT', false)]);
			CREATE SEQUENCE ${scope}.calls;
			CREATE FUNCTION ${scope}.gate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
				IF TG_ARGV[0] = 'statement' THEN PERFORM nextval('${scope}.calls'); END IF;
				PERFORM pg_advisory_xact_lock_shared(hashtext('${scope}.' || TG_ARGV[0]));
				RETURN NEW;
			END $$;
			CREATE TRIGGER statement_gate BEFORE INSERT ON ${scope}.employees FOR EACH ROW EXECUTE FUNCTION ${scope}.gate('statement');
			CREATE CONSTRAINT TRIGGER commit_gate AFTER INSERT ON ${scope}.employees DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${scope}.gate('commit');
		`);
		return { scope, databaseUrl };
	}

	async function session(
		config: { casing?: 'snake_case'; settings?: string } = {},
	) {
		const { scope, databaseUrl } = await tables();
		const url = new URL(databaseUrl);
		if (config.settings) url.searchParams.set('options', config.settings);
		const engine = new ReplEngine({
			schema: {
				definition,
				model: schema(definition).model,
				tableNames: Object.keys(definition),
			},
			schemaPath: 'dbsp.schema.ts',
			initialSchemaName: scope,
			initialExecMode: true,
			...(config.casing && { dbCasing: config.casing }),
			databaseUrl: url.toString(),
		});
		open.push(() => engine.destroy());
		await engine.init();
		let events: EngineEvent[] = [];
		engine.on((event) => events.push(event));
		const send = async (input: string) => {
			events = [];
			await engine.submit(input);
			return events;
		};
		const pool = await getTestPool();
		const read = async (sql: string) =>
			(await pool.query({ text: sql, rowMode: 'array' })).rows;
		return {
			engine,
			scope,
			send,
			/** The one result of an input that runs. */
			async run(input: string) {
				const seen = await send(input);
				const [shown, ran] = seen;
				if (
					seen.length !== 2 ||
					shown?.type !== 'query-result' ||
					ran?.type !== 'execution-result'
				)
					throw new Error(`Expected one result: ${JSON.stringify(seen)}`);
				return { shown: shown.result, ran: ran.result };
			},
			read,
			events: () => events.map(({ type }) => type),
			ids: async () =>
				(await read(`SELECT id FROM ${scope}.employees ORDER BY id`)).flat(),
			calls: async () =>
				(
					await read(
						`SELECT CASE WHEN is_called THEN last_value::int ELSE 0 END FROM ${scope}.calls`,
					)
				)[0]?.[0],
			/** Holds back an insert, or the commit, until the answer is called. */
			async hold(gate: 'statement' | 'commit') {
				const client = await pool.connect();
				const key = `hashtext('${scope}.${gate}')`;
				await client.query(`SELECT pg_advisory_lock(${key})`);
				let held = true;
				const release = async () => {
					if (!held) return;
					held = false;
					await client.query(`SELECT pg_advisory_unlock(${key})`);
					client.release();
				};
				open.push(release);
				const waiting = async () => {
					const { rows } = await pool.query<{ pid: number }>(
						`SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid::bigint = (${key}::bigint & 4294967295)`,
					);
					expect(rows).toHaveLength(1);
					return rows[0]?.pid;
				};
				return { release, waiting: () => vi.waitFor(waiting, 10_000) };
			},
		};
	}

	/** What the session sends about the employees while the action runs. */
	async function sentDuring(action: () => Promise<unknown>) {
		const query = vi.spyOn(pg.Client.prototype, 'query');
		try {
			await action();
			return query.mock.calls
				.map(([body]) => {
					const text: unknown = body;
					return typeof text === 'string'
						? text
						: (text as { text: string }).text;
				})
				.filter((sql) => /\.employees|json_to_recordset|^WITH /.test(sql));
		} finally {
			query.mockRestore();
		}
	}

	/** Runs the command line itself on the same tables. */
	async function commandLine(
		format: 'json' | 'text',
		write: (scope: string) => string[],
		assertions?: string,
	) {
		const input = 'input.dbsp';
		const { scope, databaseUrl } = await tables();
		const directory = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		directories.push(directory);
		await writeFile(join(directory, 'dbsp.schema.ts'), source);
		await writeFile(
			join(directory, input),
			[`.use ${scope}`, ...write(scope)].join('\n'),
		);
		if (assertions)
			await writeFile(join(directory, 'program.assert.dbsp'), assertions);
		const result = execute(directory, [
			'repl',
			'--db',
			databaseUrl,
			'--input',
			input,
			...(format === 'json' ? ['--format', 'json'] : []),
			...(assertions ? ['--assert', 'program.assert.dbsp'] : []),
		]);
		return { scope, result };
	}

	it.each([
		{
			name: 'the row of an insert',
			nql: `${PROGRAM}!`,
			rows: [{ id: 1 }, { id: 2 }, { id: 9 }],
		},
		{
			name: 'the rows of a first insert from a table',
			nql: 'insert into employees from arrivals | select id | bind w\nemployees | select id, name | order by id!',
			rows: [
				{ id: 1, name: 'Ada' },
				{ id: 2, name: 'Bob' },
				{ id: 7, name: 'Eve' },
			],
		},
		{
			name: 'the new value after a first upsert from a table',
			setup: "INSERT INTO arrivals VALUES (1, 'Adele', 2)",
			nql: 'upsert into employees on id from arrivals | select id | bind w\nemployees | select id, name | order by id!',
			rows: [
				{ id: 1, name: 'Adele' },
				{ id: 2, name: 'Bob' },
				{ id: 7, name: 'Eve' },
			],
		},
		{
			name: 'the rows that a first upsert from a table returns',
			setup: "INSERT INTO arrivals VALUES (1, 'Adele', 2)",
			nql: 'upsert into employees on id from arrivals | select id, name | bind w\nw | select id, name | order by id!',
			rows: [
				{ id: 1, name: 'Adele' },
				{ id: 7, name: 'Eve' },
			],
		},
		{
			name: 'a with after the write',
			nql: `${WRITE}\nwith e as (employees | select id, name) e | select name | order by name!`,
			rows: [{ name: 'Ada' }, { name: 'Bob' }, { name: 'new' }],
		},
		{
			name: 'a set operation after the write',
			nql: `${WRITE}\nemployees | select id | where id > 1 | intersect (w | select id)!`,
			rows: [{ id: 9 }],
		},
		{
			name: 'the relation of a bind after the write',
			nql: `departments | select id | where id = 1 | bind d\n${WRITE}\nd | select id, staff.*!`,
			rows: [
				{
					id: 1,
					staff_json: [
						{
							id: 1,
							name: 'Ada',
							dept_id: 1,
							tags: '{a}',
							hired: null,
							doc: null,
						},
						{
							id: 2,
							name: 'Bob',
							dept_id: 1,
							tags: '{b}',
							hired: null,
							doc: null,
						},
						{
							id: 9,
							name: 'new',
							dept_id: 1,
							tags: null,
							hired: null,
							doc: null,
						},
					],
				},
			],
		},
	])('shows $name', async ({ nql, rows, setup }) => {
		const { run, read, scope, ids } = await session();
		if (setup) await read(setup.replace('INTO ', `INTO ${scope}.`));
		const before = (await ids()).length;
		const { ran } = await run(nql);
		expect(ran.error).toBeUndefined();
		expect(ran.rows).toEqual(rows);
		expect((await ids()).length).toBe(before + 1);
	});

	it('shows the rows of a last write that reads a bind', async () => {
		const { run, read, scope } = await session();
		const chained = await run(
			"insert into employees set id = 9, name = 'new', dept_id = 1 | select id, name | bind w\ninsert into copies from w | select id, name!",
		);
		expect(chained.ran).toMatchObject({
			rows: [{ id: 9, name: 'new' }],
			affectedRows: 2,
		});
		expect(chained.shown.sequence).toHaveLength(2);
		await read(`INSERT INTO ${scope}.employees VALUES (3, 'Cleo', 2)`);
		const single = await run(
			"departments | select id | where id = 1 | bind d\nupdate employees set name = 'x' where dept_id in (d) and id in (2, 3) | select id, name!",
		);
		expect(single.ran).toMatchObject({
			rows: [{ id: 2, name: 'x' }],
			affectedRows: 1,
		});
		expect(single.shown).not.toHaveProperty('sequence');
		expect(single.shown).not.toHaveProperty('hasWrites');
		expect(
			await read(`SELECT id, name FROM ${scope}.employees ORDER BY id`),
		).toEqual([
			[1, 'Ada'],
			[2, 'x'],
			[3, 'Cleo'],
			[9, 'new'],
		]);
		expect(await read(`SELECT id, name FROM ${scope}.copies`)).toEqual([
			[9, 'new'],
		]);
	});

	it('keeps the text, the type and the place of each value', async () => {
		const { run, read, scope } = await session();
		await read(
			`UPDATE ${scope}.employees SET hired = '2026-01-02 03:04:05.678901+00', doc = '{"n": 9007199254740993}' WHERE id = 1`,
		);
		const { ran } = await run(
			"update employees set name = 'Ann' where id = 1 | select id, hired, doc | bind w\nw | select id, hired, doc!",
		);
		expect(ran.texts).toEqual([
			{
				id: '1',
				hired: '2026-01-02 03:04:05.678901+00',
				doc: '{"n": 9007199254740993}',
			},
		]);
		expect(ran.rows).toEqual([
			{
				id: 1,
				hired: new Date('2026-01-02T03:04:05.678Z'),
				doc: { n: 9007199254740992 },
			},
		]);
		expect(ran.types).toEqual([23, 1184, 3802]);
		expect(ran.columns).toEqual(['id', 'hired', 'doc']);

		const alias = 'a'.repeat(63);
		const twice = await run(
			`${WRITE}\nwith q as (employees | select id, name | where id = 9) q | select id as ${alias}x, name as ${alias}y!`,
		);
		expect(twice.ran.columns).toEqual([alias, alias]);
		expect(twice.ran.types).toEqual([23, 25]);
		expect(twice.ran.repeated).toEqual({
			rows: [[9, 'new']],
			texts: [['9', 'new']],
		});
	});

	it('reports every statement, before and after the run', async () => {
		const { send, run, scope } = await session();
		const expected = {
			sql: `SELECT employees.id FROM ${scope}.employees ORDER BY employees.id ASC`,
			params: [],
			hasWrites: true,
			sequence: [
				{
					kind: 'mutation',
					bindName: 'w',
					sql: `INSERT INTO ${scope}.employees (id, name, dept_id) VALUES ($1, $2, $3) RETURNING employees.id AS id`,
					params: [9, 'new', 1],
				},
				{
					kind: 'query',
					sql: `SELECT employees.id FROM ${scope}.employees ORDER BY employees.id ASC`,
					params: [],
				},
			],
			intent: { type: 'query', table: 'employees', hasOrderBy: true },
		};
		const [preview] = await send(PROGRAM);
		expect(preview).toMatchObject({
			type: 'query-result',
			result: { ...expected, requiresConfirmation: true },
		});
		const { shown, ran } = await run(`${PROGRAM}!`);
		expect(shown).toMatchObject(expected);
		expect(ran).toMatchObject({ rowCount: 3, affectedRows: 1 });
	});

	it('shows a kept bind as an empty list, before and after the run', async () => {
		const { send, scope } = await session();
		const last = {
			sql: 'WITH e(id, name) AS (SELECT NULL::integer AS id, NULL::text AS name WHERE false) SELECT e.id, e.name FROM e WHERE e.id > $1',
			params: [1],
		};
		const expected = {
			...last,
			sequence: [
				{
					kind: 'query',
					bindName: 'e',
					sql: `SELECT employees.id, employees.name FROM ${scope}.employees WHERE employees.id < $1`,
					params: [3],
				},
				{
					kind: 'mutation',
					bindName: 'w',
					sql: `INSERT INTO ${scope}.employees (id, name, dept_id) VALUES ($1, $2, $3) RETURNING employees.id AS id`,
					params: [9, 'new', 1],
				},
				{ kind: 'query', ...last },
			],
			intent: { type: 'query', table: 'e', hasWhere: true },
		};
		expect(await send(KEPT)).toMatchObject([
			{ type: 'query-result', result: expected },
		]);
		expect(await send(`${KEPT}!`)).toMatchObject([
			{ type: 'query-result', result: expected },
			{
				type: 'execution-result',
				result: { rows: [{ id: 2, name: 'Bob' }] },
				query: expected,
			},
		]);
	});

	it.each([
		[
			'a write',
			"update employees set name = 'x' where id = 2",
			{ type: 'update', table: 'employees', hasWhere: true },
		],
		[
			'a set operation',
			'employees | select id | intersect (w | select id)',
			{ type: 'setOperation' },
		],
		[
			'a with',
			'with d as (departments | select id) employees | select id | where id > 1',
			{ type: 'query', table: 'employees', hasWhere: true },
		],
	])('describes %s as the last statement', async (_name, last, intent) => {
		const { send } = await session();
		expect(await send(`${WRITE}\n${last}`)).toMatchObject([
			{ type: 'query-result', result: { intent } },
		]);
	});

	it('gives every statement in a report, and the next input its own index', async () => {
		const { scope, result } = await commandLine(
			'json',
			() => [
				`${KEPT.replaceAll('\n', ' \\\n')}!`,
				PROGRAM.replace('\n', ' \\\n'),
				'departments | select id | order by id',
			],
			'--- query: 1\ndb.success: true\n--- query: 3\ndb.success: true\nsql.matches: ^SELECT departments.id\n',
		);
		expect(result.status, result.stderr).toBe(0);
		const report = JSON.parse(result.stdout);
		expect(report.queries).toHaveLength(4);
		expect(report.queries[1]).toMatchObject({
			status: 'executed',
			sql: 'WITH e(id, name) AS (SELECT NULL::integer AS id, NULL::text AS name WHERE false) SELECT e.id, e.name FROM e WHERE e.id > $1',
			params: [1],
			sequence: [
				{
					kind: 'query',
					bindName: 'e',
					sql: `SELECT employees.id, employees.name FROM ${scope}.employees WHERE employees.id < $1`,
					params: [3],
				},
				{
					kind: 'mutation',
					bindName: 'w',
					sql: `INSERT INTO ${scope}.employees (id, name, dept_id) VALUES ($1, $2, $3) RETURNING employees.id AS id`,
					params: [9, 'new', 1],
				},
				{
					kind: 'query',
					sql: 'WITH e(id, name) AS (SELECT NULL::integer AS id, NULL::text AS name WHERE false) SELECT e.id, e.name FROM e WHERE e.id > $1',
					params: [1],
				},
			],
			rows: [{ id: 2, name: 'Bob' }],
		});
		expect(report.queries[2]).toMatchObject({
			status: 'compiled',
			sequence: [
				{
					kind: 'mutation',
					bindName: 'w',
					sql: `INSERT INTO ${scope}.employees (id, name, dept_id) VALUES ($1, $2, $3) RETURNING employees.id AS id`,
					params: [9, 'new', 1],
				},
				{
					kind: 'query',
					sql: `SELECT employees.id FROM ${scope}.employees ORDER BY employees.id ASC`,
					params: [],
				},
			],
		});
		expect(report.queries[2]).not.toHaveProperty('rows');
		expect(report.queries[3]).toMatchObject({
			status: 'executed',
			rows: [{ id: 1 }, { id: 2 }],
		});
		expect(report.assertions).toMatchObject({ passed: 3, failed: 0 });
	}, 60_000);

	it('prints every statement, the empty list and the exact values', async () => {
		const { scope, result } = await commandLine('text', (scope) => [
			`!UPDATE ${scope}.employees SET doc = '{"n": 9007199254740993}' WHERE id = 1`,
			PROGRAM.replace('\n', ' \\\n'),
			KEPT.replaceAll('\n', ' \\\n'),
			'.output csv',
			"update employees set name = 'Ann' where id = 1 | select id, doc | bind w \\\nw | select id, doc!",
		]);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain(
			`SQL:
Statement 1 of 2, bind w:
INSERT INTO ${scope}.employees (id, name, dept_id) VALUES ($1, $2, $3) RETURNING employees.id AS id

Parameters: [9, "new", 1]

Statement 2 of 2:
SELECT employees.id FROM ${scope}.employees ORDER BY employees.id ASC

The rows of a write, and of a bind kept from before a write, are not known before the run: the SQL shown reads them from an empty list.`,
		);
		expect(result.stdout).toContain(
			`SQL:
Statement 1 of 3, bind e:
SELECT employees.id, employees.name FROM ${scope}.employees WHERE employees.id < $1

Parameters: [3]

Statement 2 of 3, bind w:
INSERT INTO ${scope}.employees (id, name, dept_id) VALUES ($1, $2, $3) RETURNING employees.id AS id

Parameters: [9, "new", 1]

Statement 3 of 3:
`,
		);
		expect(result.stdout).toContain(
			`SQL:
Statement 1 of 2, bind w:
UPDATE ${scope}.employees SET name = $1 WHERE employees.id = $2 RETURNING employees.id AS id, employees.doc AS doc

Parameters: ["Ann", 1]

Statement 2 of 2:
WITH w(id, doc) AS (SELECT NULL::integer AS id, NULL::jsonb AS doc WHERE false) SELECT w.id, w.doc FROM w

The rows of a write, and of a bind kept from before a write, are not known before the run: the SQL shown reads them from an empty list.

Rows: 1
id,doc_n
1,9007199254740993
`,
		);
	}, 60_000);

	it('prints the error of a program that fails', async () => {
		const { result } = await commandLine('text', () => [
			`${REFUSED.replace('\n', ' \\\n')}!`,
		]);
		expect(result.status).toBe(1);
		expect(result.stdout).toContain(
			'❌ Error: Database error: duplicate key value violates unique constraint "employees_pkey"',
		);
	}, 60_000);

	it('counts the rows of every write of the program', async () => {
		const { run, read, scope } = await session();
		await read(`INSERT INTO ${scope}.many VALUES (1, 'a'), (2, 'b'), (3, 'c')`);
		const { ran } = await run(
			"update employees set name = 'x' where id < 3 | select id, tags | bind w\nmany | select id, name | where id = 3 or id in (w | select id) | bind s\ninsert into copies from s!",
		);
		expect(ran.error).toBeUndefined();
		expect(ran).toMatchObject({
			rows: [],
			columns: [],
			rowCount: 3,
			affectedRows: 5,
		});
	});

	it('reads more than 32 000 values of one bind, or of two', async () => {
		const { run, read, scope } = await session();
		await read(
			`INSERT INTO ${scope}.many SELECT n, 'row ' || n FROM generate_series(1, 20000) n`,
		);
		const one = await run(
			'insert into copies from many | select id, name | bind w\nw | select id, name!',
		);
		expect(one.ran.error).toBeUndefined();
		expect(one.ran.rows).toHaveLength(20_000);
		expect(one.ran.rows.filter(({ id, name }) => name !== `row ${id}`)).toEqual(
			[],
		);
		const copied = one.ran.rows
			.map(({ id }) => id)
			.sort((a, b) => Number(a) - Number(b));
		expect(copied.findIndex((id, index) => id !== index + 1)).toBe(-1);
		await read(`UPDATE ${scope}.many SET id = id + 20000`);
		const two = await run(
			"update copies set name = 'x' where id > 0 | select id | bind a\nupdate many set name = 'y' where id > 0 | select id | bind b\na | select id | union all (b | select id)!",
		);
		expect(two.ran.error).toBeUndefined();
		expect(two.ran.rows).toHaveLength(40_000);
		const seen = two.ran.rows
			.map(({ id }) => id)
			.sort((a, b) => Number(a) - Number(b));
		expect(seen.findIndex((id, index) => id !== index + 1)).toBe(-1);
	});

	it('sends a read bind inside the statement that reads it', async () => {
		const { run, scope } = await session();
		const insert = `INSERT INTO ${scope}.employees (id, name, dept_id) VALUES ($1, $2, $3) RETURNING employees.id AS id`;
		const last = `WITH e AS (SELECT employees.id FROM ${scope}.employees WHERE employees.id = $1) SELECT e.id FROM e`;
		const sent = await sentDuring(async () => {
			const { shown, ran } = await run(
				`${WRITE}\nemployees | select id | where id = 9 | bind e\ne | select id!`,
			);
			expect(ran.rows).toEqual([{ id: 9 }]);
			expect(shown.sequence).toEqual([
				{ kind: 'mutation', bindName: 'w', sql: insert, params: [9, 'new', 1] },
				{
					kind: 'query',
					bindName: 'e',
					sql: `SELECT employees.id FROM ${scope}.employees WHERE employees.id = $1`,
					params: [9],
				},
				{ kind: 'query', sql: last, params: [9] },
			]);
		});
		expect(sent).toEqual([insert, last]);
	});

	it('lists a read bind that nothing reads, and does not send it', async () => {
		const { run, scope } = await session();
		const sent = await sentDuring(async () => {
			const { shown, ran } = await run(
				`${WRITE}\nemployees | select id | bind e\ndepartments | select id | order by id!`,
			);
			expect(ran.rows).toEqual([{ id: 1 }, { id: 2 }]);
			expect(shown.sequence?.map(({ bindName }) => bindName)).toEqual([
				'w',
				'e',
				undefined,
			]);
		});
		expect(sent).toEqual([
			`INSERT INTO ${scope}.employees (id, name, dept_id) VALUES ($1, $2, $3) RETURNING employees.id AS id`,
			`WITH e AS (SELECT employees.id FROM ${scope}.employees) SELECT departments.id FROM ${scope}.departments ORDER BY departments.id ASC`,
		]);
	});

	it('uses the casing of the session for the preview and the run', async () => {
		const { run, scope } = await session({ casing: 'snake_case' });
		const { shown, ran } = await run(
			"insert into people set id = 1, homeTown = 'Lyon' | select id | bind w\npeople | select homeTown!",
		);
		expect(shown.sql).toBe(`SELECT people.home_town FROM ${scope}.people`);
		expect(ran.error).toBeUndefined();
		expect(ran.rows).toEqual([{ home_town: 'Lyon' }]);
		expect((await run('people | select homeTown')).ran.rows).toEqual(ran.rows);
	});

	it('sends nothing without the mark, or when execution is off', async () => {
		const { send, events } = await session();
		const sent = await sentDuring(async () => {
			await send(KEPT);
			expect(events()).toEqual(['query-result']);
			await send('.exec off');
			await send(`${KEPT}!`);
			expect(events()).toEqual(['query-result']);
		});
		expect(sent).toEqual([]);
	});

	it('shows a program refused before the run once', async () => {
		const { send, calls } = await session();
		expect(await send(`${WRITE}\nemployees | select nope!`)).toEqual([
			{
				type: 'query-result',
				result: expect.objectContaining({
					error: expect.stringContaining("'nope'"),
				}),
			},
		]);
		expect(await calls()).toBe(0);
	});

	it('shows the rows once PostgreSQL has confirmed the commit', async () => {
		const { send, events, ids, hold } = await session();
		const commit = await hold('commit');
		const run = send(`${PROGRAM}!`);
		await commit.waiting();
		expect(events()).toEqual(['query-result']);
		expect(await ids()).toEqual([1, 2]);
		await commit.release();
		await run;
		expect(events()).toEqual(['query-result', 'execution-result']);
		expect(await ids()).toEqual([1, 2, 9]);
	});

	it.each([
		[
			'write',
			REFUSED,
			'duplicate key value violates unique constraint "employees_pkey"',
			2,
		],
		[
			'read',
			`${WRITE}\nemployees | select id / (id - id) as ratio`,
			'division by zero',
			1,
		],
	])(
		'undoes a program whose last %s fails, and runs the next',
		async (_name, nql, error, writes) => {
			const { run, ids, calls } = await session();
			const { ran } = await run(`${nql}!`);
			expect(ran).toMatchObject({ error, rows: [] });
			expect(await calls()).toBe(writes);
			expect(await ids()).toEqual([1, 2]);
			expect((await run(`${PROGRAM}!`)).ran.rows).toEqual([
				{ id: 1 },
				{ id: 2 },
				{ id: 9 },
			]);
		},
	);

	it.each([
		['.begin', '.rollback', '.commit'],
		['!BEGIN', '!ROLLBACK', '!COMMIT'],
	])(
		'runs in the transaction that %s opened',
		async (begin, rollback, commit) => {
			const { send, run, read, ids, scope } = await session();
			const departments = () =>
				read(`SELECT id FROM ${scope}.departments ORDER BY id`);
			const earlier = `!INSERT INTO ${scope}.departments VALUES (3, 'new')`;
			await send(begin);
			await send(earlier);
			expect((await run(`${PROGRAM}!`)).ran.rows).toHaveLength(3);
			expect(await ids()).toEqual([1, 2]);
			await send(rollback);
			expect(await ids()).toEqual([1, 2]);
			expect(await departments()).toEqual([[1], [2]]);

			await send(begin);
			await send(earlier);
			expect((await run(`${REFUSED}!`)).ran.error).toBe(
				'duplicate key value violates unique constraint "employees_pkey"',
			);
			await send(commit);
			expect(await ids()).toEqual([1, 2]);
			expect(await departments()).toEqual([[1], [2], [3]]);

			await send(begin);
			await send('!SELECT nope');
			const sent = await sentDuring(async () =>
				expect((await run(`${PROGRAM}!`)).ran.error).toBe(
					'current transaction is aborted, commands ignored until end of transaction block',
				),
			);
			expect(sent).toEqual([]);
			expect((await run('departments | select id')).ran.error).toBe(
				'current transaction is aborted, commands ignored until end of transaction block',
			);
			await send(rollback);
			expect((await run(`${PROGRAM}!`)).ran.rows).toHaveLength(3);
		},
	);

	it('leaves the transaction failed when a program of one statement fails', async () => {
		const { send, run } = await session();
		await send('.begin');
		const { shown, ran } = await run(
			'departments | select id | bind d\nupdate employees set id = 1 where id = 2 and dept_id in (d) | select id!',
		);
		expect(shown).not.toHaveProperty('sequence');
		expect(ran.error).toBe(
			'duplicate key value violates unique constraint "employees_pkey"',
		);
		expect((await run('departments | select id')).ran.error).toBe(
			'current transaction is aborted, commands ignored until end of transaction block',
		);
		await send('.rollback');
	});

	it('refuses the program after the connection of the transaction is lost', async () => {
		const { send, run, read, calls } = await session();
		await send('.begin');
		const { ran } = await run('!SELECT pg_backend_pid() AS pid');
		await read(`SELECT pg_terminate_backend(${ran.rows[0]?.pid})`);
		await run('!SELECT 1');
		const refused = await run(`${PROGRAM}!`);
		expect(refused.ran.error).toBe(
			'PostgreSQL connection lost while dbsp held it: terminating connection due to administrator command. The transaction is lost: no statement runs before .rollback.',
		);
		expect(await calls()).toBe(0);
		await send('.rollback');
		expect((await run(`${PROGRAM}!`)).ran.error).toBe(NEW_CONNECTION);
		expect(await calls()).toBe(0);
		expect((await run(`${PROGRAM}!`)).ran.rows).toHaveLength(3);
	});

	it('shows an error when PostgreSQL refuses the commit', async () => {
		const { send, run, ids } = await session();
		const { ran } = await run(`${UNKNOWN_KEY}!`);
		expect(ran).toMatchObject({
			error:
				'insert or update on table "employees" violates foreign key constraint "employees_dept_id_fkey"',
			rows: [],
		});
		expect(await ids()).toEqual([1, 2]);
		await send('.begin');
		const inside = await run(`${UNKNOWN_KEY}!`);
		expect(inside.ran.error).toBeUndefined();
		expect(inside.ran.rows).toEqual([{ id: 1 }, { id: 2 }, { id: 9 }]);
		await send('.rollback');
	});

	it('shows an error when the connection is lost at the commit', async () => {
		const { send, read, hold } = await session();
		const commit = await hold('commit');
		const run = send(`${PROGRAM}!`);
		await read(`SELECT pg_terminate_backend(${await commit.waiting()})`);
		expect((await run)[1]).toMatchObject({
			type: 'execution-result',
			result: {
				error: 'terminating connection due to administrator command',
				rows: [],
			},
		});
	});

	it.each([
		['its own transaction', 'write', []],
		['its own transaction', 'read', []],
		['its own transaction', 'with', []],
		['its own transaction', 'kept read', []],
		['its own transaction', 'read of the bind', []],
		['its own transaction', 'commit', []],
		['the transaction of the user', 'write', ['.begin']],
		['the transaction of the user', 'read', ['.begin']],
	] as const)(
		'stops a program in %s before its %s when the session is closed',
		async (_name, last, before) => {
			const { engine, send, ids, hold, scope } = await session();
			for (const input of before) await send(input);
			const following = {
				write: 'insert into employees set id = 10, dept_id = 1',
				read: 'employees | select id | order by id',
				with: 'with e as (employees | select id) e | select id',
				'kept read':
					"employees | select id | bind e\nupdate employees set name = 'x' where id = 1 | select id | bind x\ne | select id",
				'read of the bind': 'w | select id',
				commit: undefined,
			}[last];
			const program =
				following === undefined
					? `departments | select id | bind d\n${WRITE}`
					: `${WRITE}\n${following}`;
			const statement = await hold('statement');
			const sent = await sentDuring(async () => {
				const run = send(`${program}!`);
				await statement.waiting();
				const closed = engine.destroy();
				await statement.release();
				await closed;
				expect((await run)[1]).toMatchObject({
					result: { error: 'The connection is closed' },
				});
			});
			expect(sent).toEqual([
				`${last === 'commit' ? `WITH d AS (SELECT departments.id FROM ${scope}.departments) ` : ''}INSERT INTO ${scope}.employees (id, name, dept_id) VALUES ($1, $2, $3) RETURNING employees.id AS id`,
			]);
			expect(await ids()).toEqual([1, 2]);
		},
	);

	it.each([
		[
			'before the write',
			`arrivals | select id | bind a\n${WRITE}\na | select id`,
			0,
		],
		['after the write', `${WRITE}\narrivals | select id`, 1],
	])(
		'keeps nothing when the session is closed during a read %s',
		async (_name, program, writes) => {
			const { engine, send, read, ids, calls, scope } = await session();
			const other = await (await getTestPool()).connect();
			try {
				await other.query(`BEGIN; LOCK TABLE ${scope}.arrivals`);
				const sent = await sentDuring(async () => {
					const run = send(`${program}!`);
					await vi.waitFor(
						async () =>
							expect(
								await read(
									`SELECT 1 FROM pg_locks WHERE NOT granted AND relation = '${scope}.arrivals'::regclass`,
								),
							).toHaveLength(1),
						10_000,
					);
					const closed = engine.destroy();
					await other.query('ROLLBACK');
					await closed;
					expect((await run)[1]).toMatchObject({
						result: { error: 'The connection is closed' },
					});
				});
				expect(sent).toHaveLength(writes);
				expect(await calls()).toBe(writes);
				expect(await ids()).toEqual([1, 2]);
			} finally {
				other.release();
			}
		},
	);

	it('gives the plan of one statement as its refusal says', async () => {
		const { send, run, calls } = await session();
		await send('.explain on');
		expect(await send(`${PROGRAM}!`)).toHaveLength(1);
		await send('.explain off');
		const [shown] = await send(PROGRAM);
		if (shown?.type !== 'query-result') throw new Error('Expected a result');
		const plan = `EXPLAIN (GENERIC_PLAN) ${shown.result.sequence?.[0]?.sql}`;
		expect((await run(`!${plan}`)).ran.rows[0]).toEqual({
			'QUERY PLAN': expect.stringMatching(/^Insert on employees /),
		});
		await send('.sql');
		expect((await run(plan)).ran.rows[0]).toEqual({
			'QUERY PLAN': expect.stringMatching(/^Insert on employees /),
		});
		expect(await calls()).toBe(0);
	});

	it.each([
		{
			name: 'an array with a NULL under array_nulls = off',
			settings: '-c array_nulls=off',
			nql: "update employees set name = 'x' where id = 1 | select id, tags | bind w\nw | select id, tags!",
			error:
				'invalid input syntax for type integer: "NQL binding w.tags: PostgreSQL did not replay the returned native array; array_nulls=off; bytes=8"',
		},
		{
			name: 'a date in another style than ISO',
			settings: '-c DateStyle=SQL',
			nql: "update employees set name = 'x' where id = 1 | select id, hired | bind w\nw | select id, hired!",
			error:
				"Invalid NQL binding w.hired: the DateStyle of the session is not ISO, so a later statement can read another date. Run SET datestyle = 'ISO', or leave this column out of the bind",
		},
		{
			name: 'an array read before a write with an order and a lock',
			settings: '',
			nql: "update employees set name = 'x' where id = 1 | select id | bind w\nemployees | select id, tags | order by id | limit 1 | for update | bind e\nupdate employees set name = 'y' where id = 2 | select id | bind x\ne | select id, tags!",
			error:
				'Invalid NQL binding e.tags: cannot preserve the result order of a row-locking producer',
		},
		{
			name: 'an array without a binary form',
			settings: '',
			nql: "update employees set name = 'x' where id = 1 | select id | bind n\nupdate rights set id = 2 where id = 1 | select id, acl | bind w\nw | select id, acl!",
			error:
				'Invalid NQL binding w.acl: the PostgreSQL array element type lacks a binary send function',
		},
	])(
		'refuses $name and undoes the program',
		async ({ settings, nql, error }) => {
			const { run, read, scope } = await session({ settings });
			await read(
				`UPDATE ${scope}.employees SET tags = ARRAY['a', NULL], hired = '2026-01-02 03:04:05+00' WHERE id = 1`,
			);
			const { ran } = await run(nql);
			expect(ran.error).toBe(error);
			expect(ran.rows).toEqual([]);
			expect(
				await read(`SELECT name FROM ${scope}.employees WHERE id = 1`),
			).toEqual([['Ada']]);
			expect(await read(`SELECT id FROM ${scope}.rights`)).toEqual([[1]]);
		},
	);
});

describe('.dump and .load', () => {
	type Definition = Record<string, Record<string, unknown>>;
	const text = { type: 'text', nullable: true };
	const notes: Definition = { notes: { id: 'integer', body: text } };
	const OPTIONS =
		'Options: --delimiter <character>, --quote <character>, --null-text <text>, --no-header';
	const undo: (() => Promise<unknown>)[] = [];

	afterEach(async () => {
		for (const step of undo.splice(0).reverse()) await step();
	});

	/** A folder, a schema file and the tables that it declares, and more. */
	async function project(
		definition: Definition,
		ddl: (scope: string) => string,
		source = `import { schema } from '@dbsp/core';\nexport default schema(${JSON.stringify(definition)});\n`,
	) {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const pool = await getTestPool();
		const scope = testSchema();
		schemas.push(scope);
		await createSchema(scope);
		await pool.query(
			`BEGIN; SET LOCAL search_path TO ${scope}; ${ddl(scope)}; COMMIT`,
		);
		const folder = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		directories.push(folder);
		await writeFile(join(folder, 'dbsp.schema.ts'), source);
		const path = (name: string) => join(folder, name);
		const write = (name: string, content: string) =>
			writeFile(path(name), content);
		const read = (name: string) => readFile(path(name), 'utf8');
		/** The records of a file, in order: a dump promises none. */
		const records = async (name: string) => {
			const lines = (await read(name)).split('\n');
			expect(lines.pop()).toBe('');
			return lines.sort();
		};

		/** Run lines in the real command, after a `.use`, and give their results. */
		function command(
			lines: readonly string[],
			options: {
				/** What gives the lines to the command, and its other options. */
				args?: string[];
				use?: boolean;
				settings?: string;
				/** Shell commands that run before it, in its process. */
				shell?: string;
				status?: number;
				/** Stop the command after this time. */
				timeout?: number;
			} = {},
		) {
			const url = new URL(databaseUrl as string);
			if (options.settings) url.searchParams.set('options', options.settings);
			const use = options.use === false ? [] : [`.use ${scope}`];
			writeFileSync(path('input.dbsp'), [...use, ...lines].join('\n'));
			const child = spawnSync(
				'bash',
				[
					'-c',
					`${options.shell ?? ':'}; exec "$@"`,
					'bash',
					process.execPath,
					'--import',
					'tsx',
					join(repositoryRoot, 'packages/cli/src/index.ts'),
					'repl',
					'--db',
					url.href,
					'--format',
					'json',
					...(options.args ?? ['--input', 'input.dbsp']),
				],
				{
					cwd: folder,
					encoding: 'utf8',
					env: { ...process.env, TZ: 'Europe/Paris' },
					...(options.timeout && {
						timeout: options.timeout,
						killSignal: 'SIGKILL' as const,
					}),
				},
			);
			expect(child.status, child.stderr + child.stdout).toBe(
				options.status ?? 0,
			);
			return (JSON.parse(child.stdout).queries as BatchResult[]).slice(
				use.length,
			);
		}

		/** A session in this process, which a test can close. */
		async function session({
			port,
			timeout,
		}: {
			port?: number;
			timeout?: string;
		} = {}) {
			const name = `transfer_${randomUUID()}`;
			const url = new URL(databaseUrl as string);
			url.searchParams.set('application_name', name);
			if (port !== undefined) {
				url.hostname = '127.0.0.1';
				url.port = String(port);
			}
			if (timeout) url.searchParams.set('query_timeout', timeout);
			const engine = new ReplEngine({
				schema: {
					definition,
					model: schema(definition as never).model,
					tableNames: Object.keys(definition),
				},
				schemaPath: 'dbsp.schema.ts',
				databaseUrl: url.href,
				initialExecMode: true,
				initialSchemaName: scope,
			});
			// Closed last: a lock that a failed test still holds could stop it.
			undo.unshift(() => engine.destroy());
			await engine.init();
			return {
				engine,
				async submit(input: string) {
					const events: EngineEvent[] = [];
					const stop = engine.on((event) => events.push(event));
					await engine.submit(input);
					stop();
					return mapEventsToBatchResult(input, events, 'json');
				},
				/** Wait until PostgreSQL has ended the session. */
				ended: () =>
					vi.waitFor(
						async () => {
							const { rows } = await pool.query(
								'SELECT pid FROM pg_stat_activity WHERE application_name = $1',
								[name],
							);
							expect(rows).toEqual([]);
						},
						{ timeout: 5_000, interval: 50 },
					),
				/** Wait until the session waits for a lock. Gives its process. */
				waiting: () =>
					vi.waitFor(
						async () => {
							const { rows } = await pool.query<{ pid: number }>(
								"SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
								[name],
							);
							expect(rows).toHaveLength(1);
							return rows[0]?.pid as number;
						},
						{ timeout: 20_000, interval: 20 },
					),
			};
		}

		/** Another session that holds a lock, until the answer is called. */
		async function hold(...statements: string[]) {
			const client = await pool.connect();
			let held = true;
			const release = async () => {
				if (!held) return;
				held = false;
				await client.query('ROLLBACK');
				client.release();
			};
			undo.push(release);
			await client.query('BEGIN');
			for (const statement of statements) await client.query(statement);
			return release;
		}

		return {
			scope,
			folder,
			path,
			write,
			read,
			records,
			command,
			session,
			hold,
			holdTable: (table: string) =>
				hold(`LOCK TABLE ${scope}.${table} IN ACCESS EXCLUSIVE MODE`),
			/** Hold what waits in `gate()`. */
			holdGate: () =>
				hold(`SELECT pg_advisory_xact_lock(hashtext('${scope}'))`),
			query: async (sql: string) =>
				(await pool.query({ text: sql, rowMode: 'array' })).rows,
			/** The sorted rows of a table, each as one text. */
			rows: async (table: string, from = scope): Promise<string[]> =>
				(
					await pool.query(
						`SELECT t::text AS row FROM ${from}.${table} t ORDER BY t::text COLLATE "C"`,
					)
				).rows.map(({ row }) => row),
			/** The temporary files of a folder of the project. */
			temporary: async (name = '.') =>
				(await readdir(path(name))).filter((file) => file.startsWith('.dbsp-')),
		};
	}

	/** Replace functions of `node:fs/promises`, until the end of the test. */
	function replaceFileCalls(changes: Partial<typeof fileSystem>) {
		const before = { ...fileSystem };
		undo.push(async () => {
			Object.assign(fileSystem, before);
			syncBuiltinESMExports();
		});
		Object.assign(fileSystem, changes);
		syncBuiltinESMExports();
	}

	/** Make a folder refuse a new file, until the end of the test. */
	async function shut(folder: string) {
		undo.push(() => chmod(folder, 0o700));
		await chmod(folder, 0o500);
		await expect(writeFile(join(folder, 'probe'), '')).rejects.toMatchObject({
			code: 'EACCES',
		});
	}

	/**
	 * A way to the database that `cut()` closes on the side of the session. It
	 * loses what the session sends when `forward` is false.
	 */
	async function relay(forward = (_: Buffer) => true) {
		const url = new URL(process.env.DATABASE_URL as string);
		const clients: Socket[] = [];
		const servers: Socket[] = [];
		const listener = createServer((client) => {
			const server = connect(Number(url.port || 5432), url.hostname);
			clients.push(client);
			servers.push(server);
			client.on('data', (bytes: Buffer) => {
				if (forward(bytes)) server.write(bytes);
			});
			server.on('data', (bytes) => {
				if (!client.destroyed) client.write(bytes);
			});
			for (const side of [client, server]) side.on('error', () => {});
		});
		undo.push(async () => {
			for (const side of [...clients, ...servers]) side.destroy();
			listener.close();
		});
		listener.listen(0, '127.0.0.1');
		await once(listener, 'listening');
		return {
			port: (listener.address() as AddressInfo).port,
			cut: () => {
				for (const client of clients) client.destroy();
			},
		};
	}

	/** `gate(i, at)` gives i, and waits for the lock of `holdGate()` when i = at. */
	const gate = (scope: string) => `
		CREATE FUNCTION gate(i integer, at integer) RETURNS integer LANGUAGE plpgsql AS $$ BEGIN
			IF i = at THEN PERFORM pg_advisory_xact_lock_shared(hashtext('${scope}')); END IF;
			RETURN i;
		END $$`;

	it('gives every row back', async () => {
		const kinds = {
			nothing: text,
			empty: text,
			apostrophe: text,
			apostrophes: text,
			quote: text,
			lines: text,
			day: { type: 'date', nullable: true },
			forever: { type: 'timestamp', nullable: true },
			bytes: { type: 'text', dbType: 'bytea', nullable: true },
			span: { type: 'text', dbType: 'interval', nullable: true },
			place: { type: 'text', dbType: 'point', nullable: true },
			list: { type: 'text', dbType: 'integer[]', nullable: true },
			doc: { type: 'json', nullable: true },
		};
		const { command, rows, read } = await project(
			{
				kinds,
				kinds_copy: kinds,
				words: { body: text },
				words_copy: { body: text },
			},
			() => `
				CREATE TABLE kinds (nothing text, empty text, apostrophe text, apostrophes text, quote text, lines text,
					day date, forever timestamp, bytes bytea, span interval, place point, list integer[], doc json);
				CREATE TABLE kinds_copy (LIKE kinds);
				INSERT INTO kinds VALUES (NULL, '', 'it''s', '''a''', 'a "b"', E'one\\ntwo', '2026-01-02', 'infinity',
					'\\x00ff', '1 mon 2 days 03:04:05', '(1.5,-2)', '{1,NULL,3}', '{"n": 9007199254740993}');
				CREATE TABLE words (body text);
				CREATE TABLE words_copy (LIKE words);
				INSERT INTO words VALUES ('1'), (NULL), (''), ('  '), ('3')`,
		);
		const results = command([
			'.dump kinds kinds.csv',
			'.load kinds_copy kinds.csv',
			'.dump words words.csv',
			'.load words_copy words.csv',
		]);
		expect(results.map(({ success }) => success)).toEqual([
			true,
			true,
			true,
			true,
		]);
		const expected = [
			`(,"",it's,'a',"a ""b""","one\ntwo",2026-01-02,infinity,"\\\\x00ff","1 mon 2 days 03:04:05","(1.5,-2)","{1,NULL,3}","{""n"": 9007199254740993}")`,
		];
		expect(await rows('kinds')).toEqual(expected);
		expect(await rows('kinds_copy')).toEqual(expected);
		expect(await rows('words_copy')).toEqual([
			'("  ")',
			'("")',
			'()',
			'(1)',
			'(3)',
		]);
		expect((await read('words.csv')).split('\n').sort()).toEqual([
			'',
			'',
			'  ',
			'""',
			'1',
			'3',
			'body',
		]);
	}, 60_000);

	it('writes and reads the format that is asked for', async () => {
		const { command, rows, records } = await project(
			{
				...notes,
				notes_copy: notes.notes as never,
				tabs: notes.notes as never,
			},
			() => `
				CREATE TABLE notes (id integer, body text);
				CREATE TABLE notes_copy (LIKE notes);
				CREATE TABLE tabs (LIKE notes);
				INSERT INTO notes VALUES (1, NULL), (2, ''), (3, 'it''s')`,
		);
		const format = "--delimiter ; --quote ' --null-text \\N --no-header";
		const results = command([
			`.dump ${format} notes semicolon.csv`,
			`.load ${format} notes_copy semicolon.csv`,
			'.dump --delimiter \\t notes tab.csv',
			'.load --delimiter \\t tabs tab.csv',
		]);
		expect(results.map(({ success }) => success)).toEqual([
			true,
			true,
			true,
			true,
		]);
		expect(await records('semicolon.csv')).toEqual([
			'1;\\N',
			'2;',
			"3;'it''s'",
		]);
		expect(await records('tab.csv')).toEqual([
			'1\t',
			'2\t""',
			"3\tit's",
			'id\tbody',
		]);
		const expected = ['(1,)', '(2,"")', "(3,it's)"];
		expect(await rows('notes_copy')).toEqual(expected);
		expect(await rows('tabs')).toEqual(expected);
	}, 60_000);

	it('uses the declared names and the chosen schema', async () => {
		const named = { id: 'integer', displayName: 'text' };
		const table = `notes_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const { scope, command, rows, read, records, write } = await project(
			{ userNotes: named, [table]: { id: 'integer' } },
			() => `
				CREATE TABLE user_notes (id integer, display_name text, extra text DEFAULT 'kept');
				INSERT INTO user_notes VALUES (1, 'Ada', 'only here');
				CREATE TABLE ${table} (id integer);
				INSERT INTO ${table} VALUES (1)`,
		);
		const casing = command(
			['.dump userNotes names.csv', '.load userNotes names.csv'],
			{ args: ['--casing', 'snake', '--input', 'input.dbsp'] },
		);
		expect
			.soft(casing.map(({ output }) => output))
			.toEqual([
				`✅ Dumped 1 rows, 2 columns from ${scope}.userNotes to names.csv`,
				`✅ Loaded 1 rows into ${scope}.userNotes`,
			]);
		expect.soft(await read('names.csv')).toBe('id,displayName\n1,Ada\n');
		expect
			.soft(await rows('user_notes'))
			.toEqual(['(1,Ada,"only here")', '(1,Ada,kept)']);

		const pool = await getTestPool();
		undo.push(() => pool.query(`DROP TABLE IF EXISTS public.${table}`));
		await pool.query(
			`CREATE TABLE public.${table} (id integer); INSERT INTO public.${table} VALUES (100), (101)`,
		);
		await write('more.csv', 'id\n7\n');
		const lines = [`.dump ${table} out.csv`, `.load ${table} more.csv`];
		const settings = `-c search_path=${scope}`;
		const found = command([`!SELECT id FROM ${table}`, ...lines], {
			use: false,
			settings,
		});
		// The session finds the table of the other schema.
		expect.soft(found[0]?.rows).toEqual([{ id: 1 }]);
		expect
			.soft(found.slice(1).map(({ output }) => output))
			.toEqual([
				`✅ Dumped 2 rows, 1 columns from public.${table} to out.csv`,
				`✅ Loaded 1 rows into public.${table}`,
			]);
		expect.soft(await records('out.csv')).toEqual(['100', '101', 'id']);
		expect.soft(await rows(table, 'public')).toEqual(['(100)', '(101)', '(7)']);
		expect.soft(await rows(table)).toEqual(['(1)']);

		const used = command(lines, { settings });
		expect
			.soft(used.map(({ output }) => output))
			.toEqual([
				`✅ Dumped 1 rows, 1 columns from ${scope}.${table} to out.csv`,
				`✅ Loaded 1 rows into ${scope}.${table}`,
			]);
		expect.soft(await read('out.csv')).toBe('id\n1\n');
		expect.soft(await rows(table, 'public')).toEqual(['(100)', '(101)', '(7)']);
		expect.soft(await rows(table)).toEqual(['(1)', '(7)']);
	}, 120_000);

	it('keeps the target when an export fails', async () => {
		const { command, session, write, read, folder } = await project(
			{ failing: { id: 'integer' }, big: { id: 'integer' } },
			() => `
				CREATE VIEW failing AS SELECT 1 / (400001 - i) AS id FROM generate_series(1, 400001) i;
				CREATE VIEW big AS SELECT i + 1000000 AS id FROM generate_series(1, 400000) i`,
		);
		await write('existing.csv', 'earlier');
		await write('input.dbsp', '');
		const before = (await readdir(folder)).sort();
		const { submit } = await session();
		for (const target of ['existing.csv', 'new.csv']) {
			const failed = await submit(`.dump failing ${join(folder, target)}`);
			expect(failed.error).toContain('.dump failed: division by zero');
			expect((await submit('!SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
		}
		// The dump has 3.2 MB, and the limit is 1 MiB.
		const limited = command(
			['.dump big existing.csv', '.dump big new.csv', '!SELECT 1 AS one'],
			{ shell: 'ulimit -f 1024', status: 1 },
		);
		expect(limited.map(({ error }) => error)).toEqual([
			"❌ .dump failed: EFBIG: file too large, 'existing.csv'",
			"❌ .dump failed: EFBIG: file too large, 'new.csv'",
			undefined,
		]);
		expect(limited[2]?.rows).toEqual([{ one: 1 }]);
		const missing = join(folder, 'missing', 'out.csv');
		expect((await submit(`.dump big ${missing}`)).error).toBe(
			`❌ .dump failed: the folder of '${missing}' takes no new file (ENOENT: no such file or directory)`,
		);
		expect(await read('existing.csv')).toBe('earlier');
		expect((await readdir(folder)).sort()).toEqual(before);
	}, 60_000);

	it('writes the target in one place', async () => {
		const {
			command,
			session,
			write,
			read,
			records,
			path,
			holdGate,
			temporary,
		} = await project(
			{ ...notes, held: { id: 'integer' } },
			(scope) => `
					CREATE TABLE notes (id integer, body text);
					INSERT INTO notes VALUES (1, 'a');
					${gate(scope)};
					CREATE VIEW held AS SELECT ${scope}.gate(i, 3) AS id FROM generate_series(1, 3) i`,
		);
		await write('real.csv', 'a longer content than the one of the dump');
		await chmod(path('real.csv'), 0o640);
		await link(path('real.csv'), path('second.csv'));
		await symlink('real.csv', path('linked.csv'));
		const { ino } = await stat(path('real.csv'));
		for (const target of ['real.csv', 'linked.csv']) {
			await write('real.csv', 'a longer content than the one of the dump');
			const results = command(
				[`.dump notes ${target}`, '.dump notes fresh.csv'],
				{ shell: 'umask 027' },
			);
			expect(results.map(({ success }) => success)).toEqual([true, true]);
			expect(await read('real.csv')).toBe('id,body\n1,a\n');
			expect(await read('second.csv')).toBe('id,body\n1,a\n');
			const after = await stat(path('real.csv'));
			expect([after.ino, after.mode & 0o777]).toEqual([ino, 0o640]);
			expect((await lstat(path('linked.csv'))).isSymbolicLink()).toBe(true);
			expect((await stat(path('fresh.csv'))).mode & 0o777).toBe(0o640);
			await rm(path('fresh.csv'));
		}

		const release = await holdGate();
		const { submit, waiting } = await session();
		const dump = submit(`.dump held ${path('appears.csv')}`);
		await waiting();
		const [file = ''] = await temporary();
		expect((await stat(path(file))).mode & 0o777).toBe(0o600);
		await write('appears.csv', 'of somebody else');
		await release();
		const failed = await dump;
		expect(failed).toMatchObject({ success: false, status: 'failed' });
		expect(failed.error).toBe(
			`❌ .dump failed: EEXIST: file already exists, '${path('appears.csv')}'\nThe whole dump is in ${path(file)}`,
		);
		expect(await read('appears.csv')).toBe('of somebody else');
		expect(await records(file)).toEqual(['1', '2', '3', 'id']);
		expect((await stat(path(file))).mode & 0o777).toBe(0o600);

		// The file that was opened is written, whatever has its name since.
		const letGo = await holdGate();
		const again = submit(`.dump held ${path('real.csv')}`);
		await waiting();
		await fileSystem.rename(path('real.csv'), path('moved.csv'));
		await write('real.csv', 'of somebody else');
		await letGo();
		expect((await again).success).toBe(true);
		expect(await read('real.csv')).toBe('of somebody else');
		expect(await records('moved.csv')).toEqual(['1', '2', '3', 'id']);
		expect((await stat(path('moved.csv'))).ino).toBe(ino);
	}, 120_000);

	it('keeps the whole dump when the target cannot be closed', async () => {
		const { session, write, read, path, temporary } = await project(
			{ one: { id: 'integer' } },
			() => 'CREATE VIEW one AS SELECT 1 AS id',
		);
		await write('out.csv', 'earlier');
		const { open } = fileSystem;
		replaceFileCalls({
			open: async (...args) => {
				const handle = await open(...args);
				if (args[0] !== path('out.csv')) return handle;
				const close = handle.close.bind(handle);
				handle.close = async () => {
					await close();
					throw Object.assign(new Error('late'), { code: 'EIO', errno: -5 });
				};
				return handle;
			},
		});
		const { submit } = await session();
		const failed = await submit(`.dump one ${path('out.csv')}`);
		const [file = ''] = await temporary();
		expect(failed).toMatchObject({
			status: 'failed',
			success: false,
			dbSuccess: true,
			error: `❌ .dump failed: EIO: i/o error, '${path('out.csv')}'\nThe whole dump is in ${path(file)}`,
		});
		expect(await read(file)).toBe('id\n1\n');
	});

	it('writes the rows that a default filter hides', async () => {
		const { command, records } = await project(
			notes,
			() =>
				"CREATE TABLE notes (id integer, body text); INSERT INTO notes VALUES (1, 'shown'), (2, 'hidden')",
			"import { eq, schema } from '@dbsp/core';\nexport default schema({ notes: { id: 'integer', body: 'text' } }, undefined, { defaultFilters: { notes: eq('id', 1) } });\n",
		);
		expect(command(['.dump notes out.csv'])[0]?.success).toBe(true);
		expect(await records('out.csv')).toEqual([
			'1,shown',
			'2,hidden',
			'id,body',
		]);
	}, 60_000);

	it('loads all the rows or none', async () => {
		const { command, write, rows } = await project(
			{ strict: { id: 'integer' } },
			() =>
				'CREATE TABLE strict (id integer CONSTRAINT strict_key PRIMARY KEY)',
		);
		const ids = Array.from({ length: 150 }, (_, index) => index + 1);
		await write('rows.csv', `id\n${[...ids, 1].join('\n')}\n`);
		const [result] = command(['.load strict rows.csv'], { status: 1 });
		expect(result).toMatchObject({
			status: 'failed',
			success: false,
			dbSuccess: false,
			error:
				'❌ .load failed: duplicate key value violates unique constraint "strict_key"\n' +
				'COPY strict, line 151\n' +
				'Any COPY line number above is counted after the header.',
		});
		await write('bare.csv', `${[...ids, 1].join('\n')}\n`);
		const [bare] = command(['.load --no-header strict bare.csv'], {
			status: 1,
		});
		expect(bare?.error).toBe(
			'❌ .load failed: duplicate key value violates unique constraint "strict_key"\nCOPY strict, line 151',
		);
		expect(await rows('strict')).toEqual([]);
		// A failure without an outcome on the database also ends with 1.
		const [missing] = command(['.load strict missing.csv'], { status: 1 });
		expect(missing).toMatchObject({ status: 'failed', success: false });
		expect(missing).not.toHaveProperty('dbSuccess');
	}, 60_000);

	it.each(['.begin', '!BEGIN'])(
		'follows the transaction of the session (%s)',
		async (begin) => {
			const { scope, session, write, read, records, path, rows } =
				await project(
					{ ...notes, absent: { id: 'integer' } },
					() => 'CREATE TABLE notes (id integer PRIMARY KEY, body text)',
				);
			await write('twice.csv', 'id,body\n5,a\n5,b\n');
			await write('wrong.csv', 'id,team\n6,a\n');
			await write('good.csv', 'id,body\n7,g\n');
			const { submit } = await session();
			await submit(begin);
			await submit(`!INSERT INTO ${scope}.notes VALUES (1, 'kept')`);
			expect(await submit(`.load notes ${path('twice.csv')}`)).toMatchObject({
				success: false,
				dbSuccess: false,
			});
			const wrong = await submit(`.load notes ${path('wrong.csv')}`);
			expect(wrong.error).toContain('has the name "team"');
			expect(await submit(`.dump absent ${path('no.csv')}`)).toMatchObject({
				success: false,
				dbSuccess: false,
			});
			expect((await submit(`.dump notes ${path('in.csv')}`)).success).toBe(
				true,
			);
			expect(await read('in.csv')).toBe('id,body\n1,kept\n');
			// The dump ran in the transaction, which nobody else sees yet.
			expect(await rows('notes')).toEqual([]);
			expect((await submit('.commit')).success).toBe(true);
			expect(await rows('notes')).toEqual(['(1,kept)']);

			await submit(begin);
			expect((await submit(`.load notes ${path('good.csv')}`)).success).toBe(
				true,
			);
			expect((await submit(`.dump notes ${path('back.csv')}`)).success).toBe(
				true,
			);
			expect((await submit('.rollback')).success).toBe(true);
			expect(await rows('notes')).toEqual(['(1,kept)']);
			expect(await records('back.csv')).toEqual(['1,kept', '7,g', 'id,body']);
		},
		60_000,
	);

	describe('stops a transfer when the session ends', () => {
		const definition: Definition = {
			sink: { id: 'integer' },
			held: { id: 'integer' },
			big: { id: 'integer' },
		};
		const ddl = (scope: string) => `
			CREATE TABLE sink (id integer);
			CREATE TABLE witness (id integer);
			${gate(scope)};
			CREATE VIEW held AS SELECT ${scope}.gate(i, 200000) AS id FROM generate_series(1, 200000) i;
			CREATE VIEW big AS SELECT i + 10000000 AS id FROM generate_series(1, 1000000) i`;
		/** Close the session, and fail when this waits for the lock. */
		const close = (engine: ReplEngine) =>
			Promise.race([
				engine.destroy().then(() => 'closed'),
				delay(10_000, 'still open', { ref: false }),
			]);

		it.each([undefined, '.begin'])('a .load (%s)', async (begin) => {
			const { write, path, session, holdTable, rows } = await project(
				definition,
				ddl,
			);
			await write('one.csv', 'id\n1\n');
			const release = await holdTable('sink');
			const { engine, submit, waiting, ended } = await session();
			if (begin) await submit(begin);
			const load = submit(`.load sink ${path('one.csv')}`);
			await waiting();
			expect(await close(engine)).toBe('closed');
			const stopped = await load;
			expect(stopped.error).toBe('❌ .load failed: The connection is closed');
			expect(stopped).not.toHaveProperty('dbSuccess');
			await release();
			await ended();
			expect(await rows('sink')).toEqual([]);
		});

		it.each([undefined, '.begin'])('a .dump (%s)', async (begin) => {
			const { write, read, path, folder, session, holdGate, temporary } =
				await project(definition, ddl);
			await write('out.csv', 'earlier');
			const before = (await readdir(folder)).sort();
			await holdGate();
			const { engine, submit, waiting } = await session();
			if (begin) await submit(begin);
			const dump = submit(`.dump held ${path('out.csv')}`);
			await waiting();
			const [file = ''] = await temporary();
			await vi.waitFor(async () =>
				expect((await stat(path(file))).size).toBeGreaterThan(100_000),
			);
			expect(await close(engine)).toBe('closed');
			expect((await readdir(folder)).sort()).toEqual(before);
			expect(await read('out.csv')).toBe('earlier');
			expect((await dump).error).toBe(
				'❌ .dump failed: The connection is closed',
			);
		});

		it('with a temporary file that cannot be removed', async () => {
			const { path, session, holdGate, temporary } = await project(
				definition,
				ddl,
			);
			await mkdir(path('shut'));
			await holdGate();
			const { engine, submit, waiting } = await session();
			const dump = submit(`.dump held ${path('shut/out.csv')}`);
			await waiting();
			await shut(path('shut'));
			expect(await close(engine)).toBe('closed');
			const [file] = await temporary('shut');
			expect((await dump).error).toBe(
				`❌ .dump failed: The connection is closed\nThe temporary file ${path(`shut/${file}`)} could not be removed (EACCES: permission denied)`,
			);
		});

		it('after the last copy of a .dump', async () => {
			const { write, read, path, session, temporary } = await project(
				definition,
				ddl,
			);
			const { engine, submit } = await session();
			await submit(`.dump big ${path('reference.csv')}`);
			const reference = await read('reference.csv');
			expect(reference).toHaveLength(9 * 1_000_000 + 'id\n'.length);
			await write('out.csv', 'earlier');
			// The removal of the temporary file waits for the test.
			const { rm: remove } = fileSystem;
			let letGo = (): void => {};
			const allowed = new Promise<void>((resolve) => {
				letGo = resolve;
			});
			undo.push(async () => letGo());
			let asked = false;
			replaceFileCalls({
				rm: async (...args) => {
					asked = true;
					await allowed;
					return remove(...args);
				},
			});
			const dump = submit(`.dump big ${path('out.csv')}`);
			const size = async () => (await stat(path('out.csv'))).size;
			while ((await size()) < 60_000) await delay(1);
			const closing = engine.destroy();
			expect(await size()).toBeLessThan(reference.length);
			await vi.waitFor(() => expect(asked).toBe(true), { timeout: 10_000 });
			expect(
				await Promise.race([
					closing.then(() => 'closed'),
					delay(300, 'waits for the removal'),
				]),
			).toBe('waits for the removal');
			expect(await temporary()).toHaveLength(1);
			letGo();
			await closing;
			expect(await temporary()).toEqual([]);
			expect((await read('out.csv')) === reference).toBe(true);
			expect((await dump).success).toBe(true);
		});

		it('and does not commit the earlier writes of a raw BEGIN', async () => {
			const { scope, write, path, session, holdTable, rows } = await project(
				definition,
				ddl,
			);
			await write('one.csv', 'id\n1\n');
			const release = await holdTable('sink');
			const { engine, submit, waiting, ended } = await session();
			await submit('!BEGIN');
			await submit(`!INSERT INTO ${scope}.witness VALUES (1)`);
			expect((await submit(`!SELECT id FROM ${scope}.witness`)).rows).toEqual([
				{ id: 1 },
			]);
			const load = submit(`.load sink ${path('one.csv')}`);
			await waiting();
			expect(await close(engine)).toBe('closed');
			expect((await load).success).toBe(false);
			expect(await rows('witness')).toEqual([]);
			await release();
			await ended();
			expect(await rows('witness')).toEqual([]);
			expect(await rows('sink')).toEqual([]);
		});

		it('once, for every call of destroy()', async () => {
			const { write, path, session, holdTable } = await project(
				definition,
				ddl,
			);
			await write('one.csv', 'id\n1\n');
			await holdTable('sink');
			const { engine, submit, waiting } = await session();
			const load = submit(`.load sink ${path('one.csv')}`);
			await waiting();
			expect(await Promise.all([close(engine), close(engine)])).toEqual([
				'closed',
				'closed',
			]);
			expect((await load).success).toBe(false);
			// What comes after the end opens no file and starts nothing.
			expect((await submit(`.load sink ${path('one.csv')}`)).success).toBe(
				false,
			);
		});
	});

	it('loads a file of another tool', async () => {
		const people = { name: 'text', id: 'integer', team: text };
		const { scope, command, write, rows } = await project(
			{ people },
			() =>
				"CREATE TABLE people (id integer, team text DEFAULT 'none', name text)",
		);
		await write('semicolon.csv', "id;name;team\n1;'O''Brien';x\n");
		// In the order of the schema file: name, id, team.
		await write('bare.csv', 'Bob,2,x\n');
		await write('empty.csv', 'id,name,team\n3,Cy,\n');
		await write('partial.csv', 'id,name\n4,Dee\n');
		await write('piped.csv', 'id,name,team\n5,Eve,y\n');
		const results = command([
			".load --delimiter ; --quote ' people semicolon.csv",
			'.load --no-header people bare.csv',
			'.load --null-text \\N people empty.csv',
			'.load people partial.csv',
		]);
		expect(results.map(({ output }) => output?.slice(0, 16))).toEqual([
			'✅ Loaded 1 rows ',
			'✅ Loaded 1 rows ',
			'✅ Loaded 1 rows ',
			'✅ Loaded 1 rows ',
		]);
		const [piped] = command([], {
			args: ['--use', scope, '--eval', '.load people /dev/stdin'],
			shell: 'exec < <(cat piped.csv)',
		});
		expect(piped?.success, piped?.error).toBe(true);
		expect(await rows('people')).toEqual([
			"(1,x,O'Brien)",
			'(2,x,Bob)',
			'(3,"",Cy)',
			'(4,none,Dee)',
			'(5,y,Eve)',
		]);
	}, 60_000);

	it('keeps the role of the session after a refusal', async () => {
		const role = `transfer_${randomUUID().replaceAll('-', '')}`;
		const { scope, session, write, path, rows } = await project(
			{
				signed: { id: 'integer' },
				signed_view: { id: 'integer' },
				failing: { id: 'integer' },
			},
			() => `
				CREATE TABLE signed (id integer, by_role text DEFAULT current_user);
				CREATE VIEW signed_view AS SELECT id FROM signed;
				CREATE VIEW failing AS SELECT 1 / (3 - i) AS id FROM generate_series(1, 3) i`,
		);
		const pool = await getTestPool();
		undo.push(() => pool.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`));
		await pool.query(
			`CREATE ROLE ${role}; GRANT USAGE ON SCHEMA ${scope} TO ${role}; GRANT SELECT, INSERT ON ${scope}.signed, ${scope}.signed_view, ${scope}.failing TO ${role}`,
		);
		await write('wrong.csv', 'team\n1\n');
		await write('text.csv', 'id\nx\n');
		await write('good.csv', 'id\n1\n');
		const { submit } = await session();
		await submit(`!SET ROLE ${role}`);
		for (const refused of [
			`.load signed ${path('missing.csv')}`,
			`.load signed ${path('wrong.csv')}`,
			`.dump --delimiter ;; signed ${path('out.csv')}`,
			// PostgreSQL refuses these ones.
			`.load signed ${path('text.csv')}`,
			`.load signed_view ${path('good.csv')}`,
			`.dump failing ${path('out.csv')}`,
		])
			expect((await submit(refused)).success).toBe(false);
		// So does it for a raw statement, and for a commit.
		expect((await submit('!SELECT 1/0')).error).toBe(
			'Database error: division by zero',
		);
		await submit('.begin');
		await submit('!SELECT 1/0');
		expect((await submit('.commit')).error).toContain('Commit failed');
		expect((await submit(`.load signed ${path('good.csv')}`)).success).toBe(
			true,
		);
		expect(await rows('signed')).toEqual([`(1,${role})`]);
	}, 60_000);

	it('refuses a schema file that the adapter does not accept', async () => {
		const { session, write, path, rows } = await project(
			{ ...notes, 'user-tags': { id: 'integer' } },
			() => 'CREATE TABLE notes (id integer, body text)',
		);
		await write('in.csv', 'id,body\n1,a\n');
		const { submit } = await session();
		await submit("!SET application_name = 'kept'");
		for (const command of [
			`.load notes ${path('in.csv')}`,
			`.dump notes ${path('out.csv')}`,
		]) {
			const refused = await submit(command);
			expect(refused.error).toContain('"user-tags"');
			expect(refused).not.toHaveProperty('dbSuccess');
		}
		// The session keeps its settings.
		expect(
			(await submit("!SELECT current_setting('application_name') AS name"))
				.rows,
		).toEqual([{ name: 'kept' }]);
		expect(await rows('notes')).toEqual([]);
	});

	it('keeps the settings of the session after a model that it refuses', async () => {
		const { command } = await project(
			{ ...notes, userNotes: { id: 'integer' }, user_notes: { id: 'integer' } },
			() => 'CREATE TABLE notes (id integer, body text)',
		);
		const results = command(
			[
				"!SET application_name = 'kept'",
				'.dump notes out.csv',
				"!SELECT current_setting('application_name') AS name",
			],
			{ args: ['--casing', 'snake', '--input', 'input.dbsp'], status: 1 },
		);
		expect(results[1]?.error).toContain('"user_notes"');
		expect(results[2]?.rows).toEqual([{ name: 'kept' }]);
	}, 60_000);

	it('leaves a connection whose transaction is still open', async () => {
		const { session, path } = await project(
			{ failing: { id: 'integer' } },
			() =>
				'CREATE VIEW failing AS SELECT 1 / (3 - i) AS id FROM generate_series(1, 3) i',
		);
		let dropped = 0;
		const { port } = await relay((bytes) => {
			if (!bytes.includes('ROLLBACK')) return true;
			dropped += 1;
			return false;
		});
		const { submit } = await session({ port, timeout: '1000' });
		const failed = await submit(`.dump failing ${path('out.csv')}`);
		expect(failed.error?.split('\n')[0]).toBe(
			'❌ .dump failed: division by zero',
		);
		expect(dropped).toBe(1);
		expect((await submit('!SELECT 1 AS one')).error).toBe(
			`Database error: ${NEW_CONNECTION}`,
		);
		expect((await submit('!SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
	});

	it('reads the dump back from the file that it wrote', async () => {
		const {
			command,
			session,
			write,
			read,
			records,
			path,
			holdGate,
			temporary,
		} = await project(
			{ held: { id: 'integer' } },
			(scope) => `
					${gate(scope)};
					CREATE VIEW held AS SELECT ${scope}.gate(i, 2) AS id FROM generate_series(1, 2) i`,
		);
		// The umask takes away the right to read a new file.
		expect(
			command(['.dump held masked.csv'], { shell: 'umask 0400' })[0]?.output,
		).toContain('Dumped 2 rows');
		await chmod(path('masked.csv'), 0o600);
		expect(await records('masked.csv')).toEqual(['1', '2', 'id']);

		const release = await holdGate();
		const { submit, waiting } = await session();
		await write('out.csv', 'earlier');
		const umask = process.umask(0o400);
		undo.push(async () => process.umask(umask));
		const dump = submit(`.dump held ${path('out.csv')}`);
		await waiting();
		process.umask(umask);
		const [file = ''] = await temporary();
		expect((await stat(path(file))).mode & 0o777).toBe(0o600);
		await fileSystem.rename(path(file), path('moved'));
		await write(file, 'of somebody else');
		await release();
		expect((await dump).success).toBe(true);
		expect(await records('out.csv')).toEqual(['1', '2', 'id']);
		expect(await read('moved')).toBe(await read('out.csv'));
	}, 60_000);

	it('keeps the first of two failures', async () => {
		const { command } = await project(
			{ failing: { id: 'integer' }, lost: { id: 'integer' } },
			() => `
				CREATE VIEW failing AS SELECT 1000000 + 1 / (2000001 - i) AS id FROM generate_series(1, 2000001) i;
				CREATE VIEW lost AS SELECT CASE WHEN i < 2000001 THEN i + 1000000 ELSE pg_terminate_backend(pg_backend_pid())::integer END AS id
					FROM generate_series(1, 2000001) i`,
		);
		const results = command(
			[
				'.begin',
				'.dump failing out.csv',
				'!SELECT 1 AS one',
				'.dump lost out.csv',
				'.rollback',
			],
			{ shell: 'ulimit -f 1024', status: 1 },
		);
		expect(results[1]?.error).toBe(
			"❌ .dump failed: EFBIG: file too large, 'out.csv'",
		);
		expect(results[1]).not.toHaveProperty('dbSuccess');
		expect(results[2]?.rows).toEqual([{ one: 1 }]);
		expect(results[3]?.error).toBe(
			"❌ .dump failed: EFBIG: file too large, 'out.csv'. The transaction is lost: no statement runs before .rollback.",
		);
		expect(results[3]).not.toHaveProperty('dbSuccess');
	}, 60_000);

	it.skipIf(process.platform !== 'linux')(
		'keeps the failure of a file when the recovery fails too',
		async () => {
			const { session, rows } = await project(
				notes,
				() => 'CREATE TABLE notes (id integer, body text)',
			);
			// The answer of the ROLLBACK TO SAVEPOINT never comes.
			let dropped = 0;
			const { port } = await relay((bytes) => {
				if (!bytes.includes('ROLLBACK TO SAVEPOINT')) return true;
				dropped += 1;
				return false;
			});
			const { submit } = await session({ port, timeout: '1000' });
			await submit('.begin');
			// Nothing is at the address 0: the first read fails.
			const failed = await submit('.load --no-header notes /proc/self/mem');
			expect(failed.error).toBe(
				"❌ .load failed: EIO: i/o error, '/proc/self/mem'",
			);
			expect(dropped).toBe(1);
			expect(failed).not.toHaveProperty('dbSuccess');
			expect(await rows('notes')).toEqual([]);
		},
	);

	describe('says when a load is not confirmed', () => {
		const definition: Definition = {
			late: { id: 'integer' },
			child: { id: 'integer' },
			slow: { id: 'integer' },
		};
		const ddl = (scope: string) => `
			${gate(scope)};
			CREATE FUNCTION wait() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
				PERFORM ${scope}.gate(1, 1); RETURN NULL;
			END $$;
			CREATE TABLE late (id integer);
			CREATE CONSTRAINT TRIGGER late AFTER INSERT ON late DEFERRABLE INITIALLY DEFERRED
				FOR EACH ROW EXECUTE FUNCTION wait();
			CREATE TABLE slow (id integer);
			CREATE TRIGGER slow AFTER INSERT ON slow FOR EACH STATEMENT EXECUTE FUNCTION wait();
			CREATE TABLE parent (id integer PRIMARY KEY);
			CREATE TABLE child (id integer CONSTRAINT child_parent REFERENCES parent DEFERRABLE INITIALLY DEFERRED)`;
		const DOUBT =
			'PostgreSQL did not confirm the load: its rows may be in the table. Look at the table before you load the file again.';

		it('when the connection is lost during the commit', async () => {
			const { write, path, session, holdGate, rows } = await project(
				definition,
				ddl,
			);
			await write('one.csv', 'id\n1\n');
			const { port, cut } = await relay();
			const release = await holdGate();
			const { submit, waiting } = await session({ port });
			const load = submit(`.load late ${path('one.csv')}`);
			await waiting();
			cut();
			const doubtful = await load;
			expect(doubtful).toMatchObject({ success: false, dbSuccess: false });
			expect(doubtful.error?.split('\n').at(-1)).toBe(DOUBT);
			await release();
			await vi.waitFor(async () => expect(await rows('late')).toEqual(['(1)']));
		});

		it('not when PostgreSQL refuses it at the commit', async () => {
			const { write, path, session, rows } = await project(definition, ddl);
			await write('one.csv', 'id\n1\n');
			const { submit } = await session();
			const refused = await submit(`.load child ${path('one.csv')}`);
			expect(refused).toMatchObject({ success: false, dbSuccess: false });
			expect(refused.error).toBe(
				'❌ .load failed: insert or update on table "child" violates foreign key constraint "child_parent"',
			);
			expect(await rows('child')).toEqual([]);
		});

		it.each([
			['before the last byte', undefined],
			['after the last byte, in a transaction', '.begin'],
		])('not when the server ends the connection %s', async (_, begin) => {
			const { scope, write, path, session, holdTable, holdGate, rows, query } =
				await project(definition, ddl);
			await write('one.csv', 'id\n1\n');
			const release = await (begin ? holdGate() : holdTable('slow'));
			const { submit, waiting } = await session();
			if (begin) await submit(begin);
			const load = submit(`.load slow ${path('one.csv')}`);
			await query(`SELECT pg_terminate_backend(${await waiting()})`);
			const refused = await load;
			expect(refused).toMatchObject({ success: false, dbSuccess: false });
			expect(refused.error).toBe(
				begin
					? [
							'❌ .load failed: terminating connection due to administrator command. The transaction is lost: no statement runs before .rollback.',
							`SQL statement "SELECT pg_advisory_xact_lock_shared(hashtext('${scope}'))"`,
							`PL/pgSQL function ${scope}.gate(integer,integer) line 2 at PERFORM`,
							`SQL statement "SELECT ${scope}.gate(1, 1)"`,
							`PL/pgSQL function ${scope}.wait() line 2 at PERFORM`,
							'Any COPY line number above is counted after the header.',
						].join('\n')
					: '❌ .load failed: terminating connection due to administrator command',
			);
			await release();
			expect(await rows('slow')).toEqual([]);
		});
	});

	it('tells the rows that PostgreSQL inserted', async () => {
		const { scope, session, write, path, rows } = await project(
			{ picky: { id: 'integer' } },
			() => `
				CREATE TABLE picky (id integer);
				CREATE FUNCTION skip() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
					RETURN CASE WHEN NEW.id <> 2 THEN NEW END;
				END $$;
				CREATE TRIGGER skip BEFORE INSERT ON picky FOR EACH ROW EXECUTE FUNCTION skip()`,
		);
		await write('three.csv', 'id\n1\n2\n3\n');
		const { submit } = await session();
		expect(await submit(`.load picky ${path('three.csv')}`)).toMatchObject({
			success: true,
			output: `✅ Loaded 2 rows into ${scope}.picky`,
		});
		expect(await rows('picky')).toEqual(['(1)', '(3)']);
	});

	it.skipIf(process.platform !== 'linux')(
		'shows both commands in the help of the terminal',
		async () => {
			const { folder } = await project(notes, () => 'SELECT 1');
			const { submit, waitForText, end } = openTerminal(
				folder,
				process.env.DATABASE_URL as string,
			);
			undo.push(end);
			await waitForText('Connected to database');
			await submit('.help');
			for (const shown of [
				'.dump [options] <table>',
				'Write the rows of a table to a CSV file',
				'(--delimiter <character>, --quote <character>,',
				'--null-text <text>, --no-header)',
				'.load [options] <table>',
				'Insert the rows of a CSV file into a table',
				'(--delimiter <character>, --quote <character>,',
				'--null-text <text>, --no-header)',
			])
				await waitForText(shown);
		},
		60_000,
	);

	describe.skipIf(process.platform !== 'linux')(
		'ends the terminal during a dump',
		() => {
			async function dumping() {
				const fixture = await project(
					{ held: { id: 'integer' } },
					(scope) => `
						${gate(scope)};
						CREATE VIEW held AS SELECT ${scope}.gate(i, 200000) AS id FROM generate_series(1, 200000) i`,
				);
				const { scope, folder, path, holdGate, temporary } = fixture;
				await mkdir(path('dumps'));
				await holdGate();
				const terminal = openTerminal(
					folder,
					process.env.DATABASE_URL as string,
				);
				undo.push(terminal.end);
				await terminal.waitForText('Connected to database');
				await terminal.submit(`.use ${scope}`);
				await terminal.waitForText(`Using schema: ${scope}`);
				await terminal.submit('.dump held dumps/out.csv');
				const file = await vi.waitFor(
					async () => {
						const [name = ''] = await temporary('dumps');
						const { size } = await stat(path(`dumps/${name}`));
						expect(size).toBeGreaterThan(100_000);
						return name;
					},
					{ timeout: 20_000 },
				);
				return { ...fixture, ...terminal, file };
			}

			it('without a file', async () => {
				const { path, terminal, waitForText } = await dumping();
				terminal.stdin.write('\x03');
				await waitForText('Terminal input mode restored');
				expect(await readdir(path('dumps'))).toEqual([]);
			}, 60_000);

			it('with the path of a temporary file that stays', async () => {
				const { path, terminal, waitForText, file } = await dumping();
				await shut(path('dumps'));
				terminal.stdin.write('\x03');
				await waitForText(
					`The temporary file ${path(`dumps/${file}`)} could not be removed (EACCES: permission denied)`,
				);
				await waitForText('Terminal input mode restored');
				expect(await readdir(path('dumps'))).toEqual([file]);
			}, 60_000);
		},
	);

	it('refuses a header that the table does not declare', async () => {
		const { session, write, path, rows } = await project(
			notes,
			() => 'CREATE TABLE notes (id integer, body text)',
		);
		const { submit } = await session();
		for (const [content, reason] of [
			[
				'id;body\n1;a\n',
				'has the name "id;body", which the table does not declare.',
			],
			[
				'id,body,team\n1,a,x\n',
				'has the name "team", which the table does not declare.',
			],
			[
				'id,"body) SELECT 1; --"\n1,a\n',
				'has the name "body) SELECT 1; --", which the table does not declare.',
			],
			['', 'is missing: the source is empty.'],
		] as const) {
			await write('in.csv', content);
			const refused = await submit(`.load notes ${path('in.csv')}`);
			expect
				.soft(refused.error)
				.toBe(
					`❌ .load failed: Invalid importCsv: the header of the file ${reason}\nColumns of notes: id, body\n${OPTIONS}`,
				);
			expect.soft(refused.success).toBe(false);
		}
		expect.soft(await rows('notes')).toEqual([]);
	});

	it('takes the declared tables only', async () => {
		const table = `notes_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const { scope, session, write, path, rows, folder } = await project(
			{ [table]: { id: 'integer', body: text } },
			() => `
				CREATE TABLE ${table} (id integer, body text);
				CREATE TABLE undeclared (id integer, body text)`,
		);
		const pool = await getTestPool();
		undo.push(() => pool.query(`DROP TABLE IF EXISTS public.${table}`));
		await pool.query(
			`CREATE TABLE public.${table} (id integer, body text); INSERT INTO public.${table} VALUES (5, 'there')`,
		);
		await write('in.csv', 'id,body\n1,a\n');
		const before = await readdir(folder);
		const { submit } = await session();
		for (const name of [
			'undeclared',
			`${scope}.${table}`,
			`public.${table}`,
			`"${table}"`,
		])
			for (const command of ['.load', '.dump'])
				expect
					.soft(
						(
							await submit(
								`${command} ${name} ${path(command === '.load' ? 'in.csv' : 'out.csv')}`,
							)
						).error,
					)
					.toBe(`❌ Table not found: ${name}`);
		expect.soft(await rows('undeclared')).toEqual([]);
		expect.soft(await rows(table)).toEqual([]);
		expect.soft(await rows(table, 'public')).toEqual(['(5,there)']);
		expect.soft(await readdir(folder)).toEqual(before);
	});

	it('refuses an option', async () => {
		const { session, write, path, folder, rows } = await project(
			notes,
			() => 'CREATE TABLE notes (id integer, body text)',
		);
		await write('in.csv', 'id,body\n1,a\n');
		const before = await readdir(folder);
		const { submit } = await session();
		for (const command of ['.dump', '.load'] as const) {
			const file = path(command === '.load' ? 'in.csv' : 'out.csv');
			const refused: [line: string, reason: string][] = [
				[`--header notes ${file}`, 'Unknown option: --header'],
				[`--no-header --no-header notes ${file}`, '--no-header is given twice'],
			];
			for (const option of ['--delimiter', '--quote', '--null-text'])
				refused.push(
					[`${option} ; ${option} x notes ${file}`, `${option} is given twice`],
					[option, `${option} needs a value`],
					[`${option} --no-header notes ${file}`, `${option} needs a value`],
				);
			for (const [line, reason] of refused)
				expect
					.soft((await submit(`${command} ${line}`)).error)
					.toBe(`❌ ${reason}\n${OPTIONS}`);
			const accepted =
				'the option delimiter must be one ASCII character that is not NUL, a line end, the quote, a dot or a backslash.';
			expect
				.soft((await submit(`${command} --delimiter ;; notes ${file}`)).error)
				.toBe(
					command === '.load'
						? `❌ .load failed: Invalid importCsv: ${accepted}\nColumns of notes: id, body\n${OPTIONS}`
						: `❌ .dump failed: Invalid exportCsv: ${accepted}`,
				);
		}
		expect.soft(await readdir(folder)).toEqual(before);
		expect.soft(await rows('notes')).toEqual([]);
	});

	it.skipIf(process.platform !== 'linux')(
		'refuses a target that it cannot write',
		async () => {
			const { scope, command, session, write, read, path, query, temporary } =
				await project(
					{ watched: { id: 'integer' } },
					(scope) => `
						CREATE SEQUENCE reads;
						CREATE VIEW watched AS SELECT nextval('${scope}.reads')::integer AS id`,
				);
			const { submit } = await session();
			await mkdir(path('folder'));
			expect(spawnSync('mkfifo', [path('pipe')]).status).toBe(0);
			await write('read-only', 'earlier');
			await chmod(path('read-only'), 0o444);
			await symlink('nothing', path('dangling'));
			await symlink('loop', path('loop'));
			await mkdir(path('closed'));
			await write('closed/file', 'earlier');
			await symlink('closed/file', path('into-closed'));
			undo.push(() => chmod(path('closed'), 0o700));
			await chmod(path('closed'), 0o000);
			await expect(readFile(path('closed/file'))).rejects.toMatchObject({
				code: 'EACCES',
			});
			await mkdir(path('full'));
			await write('full/file', 'earlier');
			await shut(path('full'));
			for (const [target, reason] of [
				[
					path('folder'),
					(file: string) =>
						`EISDIR: illegal operation on a directory, '${file}'`,
				],
				['/dev/null', (file: string) => `'${file}' is not a file`],
				[
					path('read-only'),
					(file: string) => `EACCES: permission denied, '${file}'`,
				],
				[
					path('dangling'),
					(file: string) => `'${file}' is a symbolic link to nothing`,
				],
				[
					path('loop'),
					(file: string) =>
						`ELOOP: too many symbolic links encountered, '${file}'`,
				],
				[
					path('into-closed'),
					(file: string) => `EACCES: permission denied, '${file}'`,
				],
				[
					path('full/file'),
					(file: string) =>
						`the folder of '${file}' takes no new file (EACCES: permission denied)`,
				],
			] as const) {
				const refused = await submit(`.dump watched ${target}`);
				expect.soft(refused.error).toBe(`❌ .dump failed: ${reason(target)}`);
			}
			// In a process of its own, which a wait for a reader would hold.
			const [pipe] = command(['.dump watched pipe'], {
				status: 1,
				timeout: 20_000,
			});
			expect
				.soft(pipe?.error)
				.toBe("❌ .dump failed: ENXIO: no such device or address, 'pipe'");
			expect.soft((await stat(path('pipe'))).isFIFO()).toBe(true);
			expect.soft(await read('read-only')).toBe('earlier');
			expect.soft(await readlink(path('dangling'))).toBe('nothing');
			expect.soft(existsSync(path('nothing'))).toBe(false);
			expect.soft(await readlink(path('loop'))).toBe('loop');
			expect.soft(await readlink(path('into-closed'))).toBe('closed/file');
			await chmod(path('closed'), 0o700);
			expect.soft(await read('closed/file')).toBe('earlier');
			expect.soft(await read('full/file')).toBe('earlier');
			expect.soft(await readdir(path('folder'))).toEqual([]);
			expect.soft(await temporary()).toEqual([]);
			expect
				.soft(await query(`SELECT is_called FROM ${scope}.reads`))
				.toEqual([[false]]);
		},
	);

	it('refuses a session that writes other texts', async () => {
		const { session, write, read, path } = await project(
			{ days: { day: 'date' } },
			() =>
				"CREATE TABLE days (day date); INSERT INTO days VALUES ('2026-01-02')",
		);
		await write('out.csv', 'earlier');
		const { submit } = await session();
		await submit("!SET DateStyle = 'German'");
		const refused = await submit(`.dump days ${path('out.csv')}`);
		expect(refused.error).toContain("Run SET DateStyle = 'ISO' in");
		expect(refused).not.toHaveProperty('dbSuccess');
		expect(await read('out.csv')).toBe('earlier');
		await submit("!SET DateStyle = 'ISO'");
		expect((await submit(`.dump days ${path('out.csv')}`)).success).toBe(true);
		expect(await read('out.csv')).toBe('day\n2026-01-02\n');
	});
});

describe('.dump and .load on SQLite', () => {
	const DATABASE = 'main.db';
	const texts = [null, '', 'a,b', 'it\'s "hi"', 'two\nlines', '\\.', 'NULL'];
	/** Each path that the command opens goes to a file. */
	const logOpened = `const log = 'opened.log';
		fs.appendFileSync(log, '');
		for (const [owner, names] of [
			[fs, ['open', 'openSync', 'createReadStream', 'createWriteStream']],
			[fs.promises, ['open', 'readFile', 'writeFile', 'copyFile']],
		])
			for (const name of names) {
				const call = owner[name];
				owner[name] = (path, ...rest) => {
					if (path !== log) fs.appendFileSync(log, path + '\\n');
					return call(path, ...rest);
				};
			}`;
	/** One text for each row, which the key of the table does not show. */
	const words = 'CREATE TABLE words (word TEXT)';

	/** A folder, a schema file and a database. `code` replaces functions in the command. */
	async function project(ddl: string, code?: string) {
		const folder = await mkdtemp(join(repositoryRoot, '.dbsp-cli-usage-'));
		directories.push(folder);
		const path = (name: string) => join(folder, name);
		await writeFile(
			path('dbsp.schema.ts'),
			`import { schema } from '@dbsp/core';
			const word = { type: 'text', nullable: true };
			const id = { type: 'integer', primaryKey: true };
			const body = word;
			export default schema({
				notes: { id, body }, notes_copy: { id, body },
				words: { word }, words_copy: { word }, other: { place: 'inet' },
			});`,
		);
		const adapter = join(repositoryRoot, 'packages', 'adapter-sqlite');
		const installed = path('node_modules/@dbsp/adapter-sqlite');
		await mkdir(path('node_modules/@dbsp'), { recursive: true });
		if (code === undefined) await symlink(adapter, installed, 'junction');
		else {
			await mkdir(installed);
			await writeFile(join(installed, 'package.json'), '{"main":"index.mjs"}');
			const url = pathToFileURL(join(adapter, 'dist/index.js')).href;
			await writeFile(
				join(installed, 'index.mjs'),
				`import fs from 'node:fs';
				import { syncBuiltinESMExports } from 'node:module';
				import sqlite from 'node:sqlite';
				import workers from 'node:worker_threads';
				export * from ${JSON.stringify(url)};
				${code}
				syncBuiltinESMExports();`,
			);
		}
		function native<T>(use: (database: DatabaseSync) => T, name = DATABASE): T {
			const database = new DatabaseSync(path(name));
			try {
				return use(database);
			} finally {
				database.close();
			}
		}
		native((database) => database.exec(ddl));

		return {
			path,
			native,
			write: (name: string, content: string) => writeFile(path(name), content),
			read: (name: string) => readFile(path(name), 'utf8'),
			/** The stored values of a table, in the order of its rows. */
			stored: (table: string) =>
				native((database) => {
					const rows = database.prepare(
						`SELECT * FROM "${table}" ORDER BY rowid`,
					);
					rows.setReturnArrays(true);
					return rows.all();
				}),
			/** Run lines in a batch, and give their results and their assertions. */
			command(lines: readonly string[], status = 0, asserts?: string) {
				writeFileSync(path('input.dbsp'), lines.join('\n'));
				if (asserts !== undefined)
					writeFileSync(path('input.assert.dbsp'), asserts);
				const child = execute(folder, [
					'repl',
					'--db',
					`sqlite:${DATABASE}`,
					'--input',
					'input.dbsp',
					...(asserts === undefined ? [] : ['--assert', 'input.assert.dbsp']),
					'--format',
					'json',
				]);
				expect(child.status, child.stderr + child.stdout).toBe(status);
				return JSON.parse(child.stdout) as {
					queries: BatchResult[];
					assertions?: AssertionSummary;
				};
			},
			/** Use the terminal, connected to the database. */
			async inTerminal(
				use: (terminal: ReturnType<typeof openTerminal>) => Promise<void>,
			) {
				const terminal = openTerminal(folder, `sqlite:${DATABASE}`);
				try {
					await terminal.waitForText(`Connected to SQLite: ${DATABASE}`);
					await use(terminal);
				} finally {
					await terminal.end();
				}
			},
			/** The temporary files of the folder. */
			temporary: async () =>
				(await readdir(folder)).filter((file) => file.startsWith('.dbsp-')),
		};
	}

	it.each([
		[
			'the defaults',
			'',
			'word\n\n""\n"a,b"\n"it\'s ""hi"""\n"two\nlines"\n"\\."\nNULL\n',
			'id,body\n1,\n2,a;b\n',
		],
		[
			'the four options',
			"--delimiter ; --quote ' --null-text NULL --no-header ",
			"NULL\n\na,b\n'it''s \"hi\"'\n'two\nlines'\n'\\.'\n'NULL'\n",
			"1;NULL\n2;'a;b'\n",
		],
	])(
		'dumps and loads a SQLite table, in a batch, with %s',
		async (_case, options, expected, expectedNotes) => {
			// A batch has one connection to the file, in the main thread. An import
			// also asks SQLite about the types in a database in memory.
			const { native, command, read, stored, temporary } = await project(
				`${words}; CREATE TABLE words_copy (word TEXT);
				CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);
				CREATE TABLE notes_copy (id INTEGER PRIMARY KEY, body TEXT);
				INSERT INTO notes VALUES (1, NULL), (2, 'a;b')`,
				`workers.Worker = class { constructor() { throw new Error('a worker in a batch'); } };
				const connections = new Set();
				for (const name of ['prepare', 'exec']) {
					const call = sqlite.DatabaseSync.prototype[name];
					sqlite.DatabaseSync.prototype[name] = function (sql) {
						if (this.location() !== null) connections.add(this);
						fs.writeFileSync('connections.log', String(connections.size));
						return call.call(this, sql);
					};
				}`,
			);
			native((database) => {
				const insert = database.prepare('INSERT INTO words VALUES (?)');
				for (const text of texts) insert.run(text);
			});
			const { queries: results } = command([
				`.dump ${options}words words.csv`,
				`.load ${options}words_copy words.csv`,
				`.dump ${options}notes notes.csv`,
				`.load ${options}notes_copy notes.csv`,
			]);
			expect(results).toMatchObject([
				{
					status: 'executed',
					success: true,
					dbSuccess: true,
					output: '✅ Dumped 7 rows, 1 columns from main.words to words.csv',
				},
				{
					status: 'executed',
					success: true,
					dbSuccess: true,
					output: '✅ Loaded 7 rows into main.words_copy',
				},
				{ output: '✅ Dumped 2 rows, 2 columns from main.notes to notes.csv' },
				{ output: '✅ Loaded 2 rows into main.notes_copy' },
			]);
			expect(await read('words.csv')).toBe(expected);
			expect(stored('words_copy').flat()).toStrictEqual(texts);
			expect(await read('notes.csv')).toBe(expectedNotes);
			expect(stored('notes_copy')).toStrictEqual([
				[1, null],
				[2, 'a;b'],
			]);
			expect(await read('connections.log')).toBe('1');
			expect(await temporary()).toEqual([]);
		},
	);

	describe.skipIf(process.platform !== 'linux')(
		'dumps and loads in the SQLite terminal',
		() => {
			it('with both commands in the help', async () => {
				const { inTerminal, read, stored } = await project(`
					CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);
					CREATE TABLE notes_copy (id INTEGER PRIMARY KEY, body TEXT);
					INSERT INTO notes VALUES (1, NULL), (2, ''), (3, 'a,b')`);
				await inTerminal(async ({ submit, waitForText }) => {
					await submit('.help');
					for (const shown of [
						'.dump [options] <table>',
						'Write the rows of a table to a CSV file',
						'--null-text <text>, --no-header)',
						'.load [options] <table>',
						'Insert the rows of a CSV file into a table',
						'--null-text <text>, --no-header)',
					])
						await waitForText(shown);
					await submit('.dump --delimiter ; notes notes.csv');
					await waitForText(
						'✅ Dumped 3 rows, 2 columns from main.notes to notes.csv',
					);
					await submit('.load --delimiter ; notes_copy notes.csv');
					await waitForText('✅ Loaded 3 rows into main.notes_copy');
				});
				expect(await read('notes.csv')).toBe('id;body\n1;\n2;""\n3;a,b\n');
				expect(stored('notes_copy')).toStrictEqual([
					[1, null],
					[2, ''],
					[3, 'a,b'],
				]);
			}, 60_000);

			it('and refuses a .dump pasted with a second line', async () => {
				const { path, inTerminal } = await project(
					'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)',
				);
				await inTerminal(async ({ submit, waitForText }) => {
					for (const pasted of [
						'.dump notes notes.csv\r# every month',
						'.dump notes \\\rnotes.csv',
					]) {
						await submit(pasted);
						await waitForText('Submit SQLite terminal commands one at a time.');
					}
					// A command that ran would have ended before this one.
					await submit('.dump notes last.csv');
					await waitForText('from main.notes to last.csv');
				});
				expect(
					(await readdir(path('.'))).filter((file) => file.endsWith('.csv')),
				).toEqual(['last.csv']);
			}, 60_000);

			it('and stops a .load at the first Ctrl-C', async () => {
				// The trigger makes this load last more than 20 s.
				const { inTerminal, write, path, stored } = await project(
					`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);
					CREATE TRIGGER slow AFTER INSERT ON notes BEGIN
						SELECT (WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 100000)
							SELECT sum(i) FROM n);
					END`,
					// The worker answers once it has inserted a part of the file.
					`const { postMessage } = workers.Worker.prototype;
					workers.Worker.prototype.postMessage = function (message, ...rest) {
						if (message.command === 'writeCsvImport') {
							const answered = ({ id, kind }) => {
								if (id !== message.id) return;
								this.off('message', answered);
								fs.appendFileSync('inserted.log', kind + ' ');
							};
							this.on('message', answered);
						}
						return postMessage.call(this, message, ...rest);
					};`,
				);
				const body = 'x'.repeat(1_000);
				await write(
					'long.csv',
					`id,body\n${Array.from({ length: 4_000 }, (_, id) => `${id},${body}\n`).join('')}`,
				);
				await inTerminal(async ({ terminal, submit, waitForText }) => {
					const inserted = path('inserted.log');
					expect(existsSync(inserted)).toBe(false);
					await submit('.load notes long.csv');
					await vi.waitFor(
						async () =>
							expect(await readFile(inserted, 'utf8')).toMatch(/^result /),
						{ timeout: 25_000, interval: 20 },
					);
					const pressed = performance.now();
					terminal.stdin.write('\x03');
					await vi.waitFor(() => expect(terminal.exitCode).toBe(0), {
						timeout: 15_000,
						interval: 20,
					});
					expect(performance.now() - pressed).toBeLessThan(10_000);
					await waitForText('Terminal input mode restored');
				});
				expect(stored('notes')).toEqual([]);
			}, 60_000);

			it('and stops a .dump at the first Ctrl-C', async () => {
				const { inTerminal, write, path, read, temporary } = await project(`
					CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);
					WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 1000000)
						INSERT INTO notes SELECT i, 'x' FROM n`);
				await write('notes.csv', 'earlier');
				await inTerminal(async ({ terminal, submit }) => {
					await submit('.dump notes notes.csv');
					await vi.waitFor(
						async () => {
							const [file = ''] = await temporary();
							expect((await stat(path(file))).size).toBeGreaterThan(20);
							expect(file).not.toBe('');
						},
						{ timeout: 8_000, interval: 10 },
					);
					terminal.stdin.write('\x03');
					await vi.waitFor(() => expect(terminal.exitCode).toBe(0), {
						timeout: 10_000,
						interval: 20,
					});
				});
				expect(await read('notes.csv')).toBe('earlier');
				expect(await temporary()).toEqual([]);
			}, 60_000);

			it.each(['.dump', '.load'])(
				'and opens no file of a %s once the session is closed',
				async (name) => {
					// The look at the files of the database lasts until after Ctrl-C.
					const { inTerminal, path, read, write } = await project(
						'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)',
						`${logOpened}
					const { stat } = fs.promises;
					fs.promises.stat = async (...args) => {
						fs.appendFileSync('looked.log', '');
						await new Promise((done) => setTimeout(done, 1000));
						fs.appendFileSync('resumed.log', '');
						return stat(...args);
					};`,
					);
					await write('notes.csv', 'earlier');
					await inTerminal(async ({ terminal, submit }) => {
						await submit(`${name} notes notes.csv`);
						await vi.waitFor(
							() => expect(existsSync(path('looked.log'))).toBe(true),
							{ timeout: 8_000, interval: 10 },
						);
						expect(existsSync(path('resumed.log'))).toBe(false);
						terminal.stdin.write('\x03');
						await vi.waitFor(() => expect(terminal.exitCode).toBe(0), {
							timeout: 15_000,
							interval: 20,
						});
					});
					expect(existsSync(path('resumed.log'))).toBe(true);
					expect(await read('opened.log')).not.toContain(path('notes.csv'));
				},
				60_000,
			);

			it.each([
				['which succeeds', false],
				['which fails', true],
			])(
				'and ends the last copy of a .dump after Ctrl-C, %s',
				async (_case, fails) => {
					const long = 'a'.repeat(100_000);
					// The second part of the copy waits for a file.
					const { inTerminal, path, read, write, temporary } = await project(
						`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes VALUES (1, '${long}')`,
						`const { open } = fs.promises;
					fs.promises.open = async (path, ...rest) => {
						const handle = await open(path, ...rest);
						if (!path.endsWith('notes.csv')) return handle;
						const writeFile = handle.writeFile.bind(handle);
						let parts = 0;
						handle.writeFile = async (bytes) => {
							if (parts++ > 0) {
								fs.writeFileSync('copying.log', '');
								while (!fs.existsSync('go')) await new Promise((done) => setTimeout(done, 20));
								if (${fails}) throw Object.assign(new Error('full'), { code: 'ENOSPC', errno: -28 });
							}
							return writeFile(bytes);
						};
						return handle;
					};`,
					);
					await write('notes.csv', 'earlier');
					await inTerminal(async ({ terminal, submit, waitForText }) => {
						await submit('.dump notes notes.csv');
						await vi.waitFor(
							() => expect(existsSync(path('copying.log'))).toBe(true),
							{ timeout: 8_000, interval: 10 },
						);
						terminal.stdin.write('\x03');
						await delay(1_000);
						expect(terminal.exitCode).toBeNull();
						await write('go', '');
						if (fails)
							await waitForText(
								`The whole dump is in ${path((await temporary())[0] ?? '')}`,
							);
						await waitForText('Terminal input mode restored');
					});
					const [left] = await temporary();
					expect(left !== undefined).toBe(fails);
					expect(await read(left ?? 'notes.csv')).toBe(`id,body\n1,${long}\n`);
				},
				60_000,
			);

			it('and shows the answer to a commit that Ctrl-C cannot stop', async () => {
				const { inTerminal, path, write, stored } = await project(
					'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)',
					`const { emit } = workers.Worker.prototype;
					const { postMessage } = workers.Worker.prototype;
					let commit;
					workers.Worker.prototype.postMessage = function (message, ...rest) {
						if (message.command === 'commit') commit = message.id;
						return postMessage.call(this, message, ...rest);
					};
					workers.Worker.prototype.emit = function (event, ...args) {
						if (event !== 'message' || args[0].id !== commit) return emit.call(this, event, ...args);
						fs.writeFileSync('committed.log', '');
						const held = setInterval(() => {
							if (!fs.existsSync('go')) return;
							clearInterval(held);
							emit.call(this, event, ...args);
						}, 20);
						return true;
					};`,
				);
				await write('notes.csv', 'id,body\n1,a\n');
				await inTerminal(async ({ terminal, submit, waitForText, shown }) => {
					await submit('.load notes notes.csv');
					await vi.waitFor(
						() => expect(existsSync(path('committed.log'))).toBe(true),
						{ timeout: 8_000, interval: 10 },
					);
					expect(shown()).not.toContain('\x1b[?25h');
					terminal.stdin.write('\x03');
					// The interface gives the cursor back when it goes.
					await vi.waitFor(() => expect(shown()).toContain('\x1b[?25h'), {
						timeout: 8_000,
						interval: 10,
					});
					await write('go', '');
					await waitForText('✅ Loaded 1 rows into main.notes');
					await waitForText('Terminal input mode restored');
				});
				expect(stored('notes')).toStrictEqual([[1, 'a']]);
			}, 60_000);
		},
	);

	describe('says which record SQLite refuses', () => {
		const notes = 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)';

		it('and the outcome on the database of each failure', async () => {
			const { command, native, write, stored, temporary } = await project(
				`
				${notes}; CREATE VIEW notes_copy AS SELECT 1 AS id, 'a' AS body;
				CREATE TABLE words (word TEXT); INSERT INTO words VALUES (x'00');
				CREATE TABLE parent (word TEXT PRIMARY KEY);
				CREATE TABLE words_copy (word TEXT REFERENCES parent);
				CREATE TABLE other (place TEXT)`,
				// The second read of a source fails.
				`const { open } = fs.promises;
				fs.promises.open = async (path, ...rest) => {
					const handle = await open(path, ...rest);
					if (!path.endsWith('torn.csv')) return handle;
					const read = handle.read.bind(handle);
					let parts = 0;
					handle.read = async (...args) => {
						if (parts++ > 0) throw Object.assign(new Error('torn'), { code: 'EIO', errno: -5 });
						return read(...args);
					};
					return handle;
				};`,
			);
			await write('torn.csv', 'id,body\n1,a\n');
			await write('value.csv', 'id,body\n1,a\nx,b\n');
			await write('cells.csv', '1,a\n2,b,c\n');
			await write('key.csv', 'id,body\n1,a\n1,b\n');
			await write('header.csv', 'id,title\n1,a\n');
			await write('notes.csv', 'id,body\n1,a\n');
			await write('place.csv', 'place\n::1\n');
			await write('orphan.csv', 'word\nnobody\n');
			const counted = 'Any record number above is counted after the header.';
			const options =
				'Options: --delimiter <character>, --quote <character>, --null-text <text>, --no-header';
			const cases: [line: string, error: string, dbSuccess?: false][] = [
				[
					'.load notes value.csv',
					`❌ .load failed: id: expected a valid integer assignment using a safe integer, bigint or decimal integer text within range\nimportCsv notes, record 2, column id\n${counted}`,
					false,
				],
				[
					'.load --no-header notes cells.csv',
					'❌ .load failed: Invalid importCsv: the file has a record of more than 2 cells.\nimportCsv notes, record 2',
					false,
				],
				[
					'.load notes key.csv',
					`❌ .load failed: UNIQUE constraint failed: notes.id\nimportCsv notes, record 2\n${counted}`,
					false,
				],
				[
					'.load words_copy orphan.csv',
					`❌ .load failed: FOREIGN KEY constraint failed\nimportCsv words_copy, at the commit\n${counted}`,
					false,
				],
				[
					'.dump words words.csv',
					'❌ .dump failed: Invalid SQLite text storage for "words.word".',
					false,
				],
				[
					'.load notes missing.csv',
					"❌ .load failed: ENOENT: no such file or directory, 'missing.csv'",
				],
				['.load notes torn.csv', "❌ .load failed: EIO: i/o error, 'torn.csv'"],
				[
					'.load notes header.csv',
					`❌ .load failed: Invalid importCsv: the header of the file has the name "title", which the table does not declare.\nColumns of notes: id, body\n${options}`,
				],
				[
					'.dump --quote xx notes notes-2.csv',
					'❌ .dump failed: Invalid exportCsv: the option quote must be one ASCII character that is not NUL, a line end or a backslash.',
				],
				[
					'.dump notes_copy notes-2.csv',
					'❌ .dump failed: Invalid exportCsv: the table "notes_copy" is a view.',
				],
				[
					'.load other place.csv',
					'❌ .load failed: Unsupported SQLite type inet for column "place"',
				],
			];
			const { queries: results, assertions } = command(
				cases.map(([line]) => line),
				1,
				cases
					.map((_, index) => `--- query: ${index}\ndb.success: false\n`)
					.join(''),
			);
			for (const [index, [line, error, dbSuccess]] of cases.entries()) {
				expect.soft(results[index]).toMatchObject({
					query: line,
					status: 'failed',
					success: false,
					error,
				});
				expect.soft(results[index]?.dbSuccess, line).toBe(dbSuccess);
				expect
					.soft(assertions?.results[index]?.assertions, line)
					.toMatchObject([
						dbSuccess === false
							? { expected: false, passed: true }
							: {
									type: 'db.success',
									passed: false,
									message: 'Database assertions require execution.',
								},
					]);
			}
			expect(stored('notes')).toEqual([]);
			expect(stored('words_copy')).toEqual([]);
			expect(
				command(
					['.dump notes empty.csv'],
					0,
					'--- query: 0\ndb.success: true\n',
				).assertions,
			).toMatchObject({ passed: 1, failed: 0, skipped: 0 });

			// Another connection holds the writer.
			native((database) => {
				database.exec('BEGIN IMMEDIATE');
				expect(command(['.load notes notes.csv'], 1).queries).toMatchObject([
					{
						status: 'failed',
						dbSuccess: false,
						error:
							'❌ .load failed: Could not acquire the SQLite writer within lockTimeoutMs (0). Another connection holds it.',
					},
				]);
			});
			expect(stored('notes')).toEqual([]);
			expect(await temporary()).toEqual([]);
		}, 60_000);

		it.each([
			['a new file', undefined],
			['an existing file, after a first part', 'earlier'],
		])(
			'not when the last copy of a .dump into %s fails',
			async (_case, earlier) => {
				const long = 'a'.repeat(100_000);
				const { command, path, read, temporary, write } = await project(
					`${notes}; INSERT INTO notes VALUES (1, '${long}')`,
					`const { open } = fs.promises;
				const full = () => Object.assign(new Error('full'), { code: 'ENOSPC', errno: -28 });
				fs.promises.open = async (path, flags, mode) => {
					if (flags === 'wx') throw full();
					const handle = await open(path, flags, mode);
					if (path.endsWith('notes.csv')) {
						const writeFile = handle.writeFile.bind(handle);
						let parts = 0;
						handle.writeFile = async (bytes) => {
							if (parts++ > 0) throw full();
							return writeFile(bytes);
						};
					}
					return handle;
				};`,
				);
				if (earlier !== undefined) await write('notes.csv', earlier);
				const {
					queries: [failed],
				} = command(['.dump notes notes.csv'], 1);
				const [file = ''] = await temporary();
				expect(failed).toMatchObject({
					status: 'failed',
					success: false,
					dbSuccess: true,
					error: `❌ .dump failed: ENOSPC: no space left on device, 'notes.csv'\nThe whole dump is in ${path(file)}`,
				});
				expect(await read(file)).toBe(`id,body\n1,${long}\n`);
				expect(existsSync(path('notes.csv'))).toBe(earlier !== undefined);
			},
		);

		it('and that SQLite could not undo a load', async () => {
			const { command, write, stored } = await project(
				notes,
				`const { exec } = sqlite.DatabaseSync.prototype;
				sqlite.DatabaseSync.prototype.exec = function (sql) {
					if (sql === 'ROLLBACK') throw new Error('no rollback');
					return exec.call(this, sql);
				};`,
			);
			await write('key.csv', 'id,body\n1,a\n1,b\n');
			expect(command(['.load notes key.csv'], 1).queries).toMatchObject([
				{
					dbSuccess: false,
					error:
						'❌ .load failed: UNIQUE constraint failed: notes.id\nSQLite could not recover from it: no rollback. Open another session.\nimportCsv notes, record 2\nAny record number above is counted after the header.',
				},
			]);
			expect(stored('notes')).toEqual([]);
		});

		it.skipIf(process.platform !== 'linux')(
			'with its control characters in a printable form on a terminal',
			async () => {
				const { path, write, inTerminal } = await project(`${notes};
					CREATE TRIGGER refuse BEFORE INSERT ON notes BEGIN SELECT RAISE(ABORT, new.body); END`);
				await write('red.csv', 'id,body\n1,\x1b[31mred\n');
				const shown = '❌ .load failed: \\u001b[31mred';
				const missing = "no such file or directory, 'no\\u001b[31m.csv'";
				for (const [file, text] of [
					['red.csv', shown],
					['no\x1b[31m.csv', missing],
				]) {
					const { stdout, stderr } = execute(
						path('.'),
						[
							'repl',
							'--db',
							`sqlite:${DATABASE}`,
							'--eval',
							`.load notes ${file}`,
						],
						undefined,
						['stdout', 'stderr'],
					);
					expect(stderr).toContain(text);
					expect(stdout + stderr).not.toContain('\x1b');
				}
				await inTerminal(async ({ submit, waitForText }) => {
					await submit('.load notes red.csv');
					await waitForText(shown);
				});
			},
			60_000,
		);

		it.skipIf(process.platform !== 'linux').each([
			['commit', [[1, 'a']]],
			['finishCsvImport', []],
		])(
			'or that the worker is lost at the step %s of a load',
			async (step, rows) => {
				// The worker does this step, and its answer is lost with it.
				const { inTerminal, write, stored } = await project(
					notes,
					`const { postMessage } = workers.Worker.prototype;
					workers.Worker.prototype.postMessage = function (message, ...rest) {
						if (message.command === '${step}') {
							this.removeAllListeners('message');
							this.once('message', () => void this.terminate());
						}
						return postMessage.call(this, message, ...rest);
					};`,
				);
				await write('notes.csv', 'id,body\n1,a\n');
				await inTerminal(async ({ submit, waitForText, shown }) => {
					await submit('.load notes notes.csv');
					await waitForText('❌ .load failed: SQLite worker failed:');
					if (step === 'commit')
						await waitForText(
							'SQLite did not confirm the load: its rows may be in the table. Look at the table before you load the file again.',
						);
					else {
						await submit('.tables');
						await waitForText('Tables (');
						expect(shown()).not.toContain('did not confirm');
					}
				});
				expect(stored('notes')).toStrictEqual(rows);
			},
			60_000,
		);
	});

	it.skipIf(process.platform !== 'linux')(
		'keeps the files of the database',
		async () => {
			const ddl = `PRAGMA journal_mode = wal;
				CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);
				INSERT INTO notes VALUES (1, 'a')`;
			const { path, native, read, write, stored, inTerminal } = await project(
				ddl,
				logOpened,
			);
			native((database) => database.exec(ddl), 'second.db');
			await mkdir(path('links'));
			await symlink('..', path('links/folder'));
			const names = ['links/hard-second.db-journal', 'links/late.db'];
			names.push(
				...[DATABASE, 'second.db'].flatMap((name) => [
					name,
					`links/hard-${name}`,
					`links/${name}`,
					`${name}-wal`,
					`links/${name}-wal`,
					`links/hard-${name}-wal`,
					`${name}-shm`,
					`links/hard-${name}-shm`,
					// The one of the second database is there.
					`${name}-journal`,
					`links/folder/${name}-journal`,
					`${name.toUpperCase()}-SHM`,
				]),
			);
			await inTerminal(async ({ submit, waitForText }) => {
				await submit('.exec on');
				await waitForText('Execution mode: ON');
				await submit("!ATTACH 'second.db' AS second");
				await waitForText('Completed');
				for (const owner of ['main', 'second']) {
					await submit(
						`!UPDATE ${owner}.notes SET body = '${owner}' RETURNING upper(body) AS done`,
					);
					await waitForText(owner.toUpperCase());
				}
				for (const name of [DATABASE, 'second.db']) {
					await link(path(name), path(`links/hard-${name}`));
					await symlink(`../${name}`, path(`links/${name}`));
					await symlink(`../${name}-wal`, path(`links/${name}-wal`));
					for (const end of ['-wal', '-shm'])
						await link(path(name + end), path(`links/hard-${name}${end}`));
				}
				await write('second.db-journal', 'a journal');
				await link(
					path('second.db-journal'),
					path('links/hard-second.db-journal'),
				);
				await symlink('../second.db', path('links/late.db'));
				const files = [DATABASE, 'second.db'].flatMap((name) => [
					name,
					`${name}-wal`,
				]);
				const bytes = () =>
					Promise.all(files.map((name) => readFile(path(name))));
				const before = await bytes();
				expect(before.map(({ length }) => length > 0)).toEqual(
					files.map(() => true),
				);
				const listed = (await readdir(path('.'))).sort();
				for (const command of ['.dump', '.load'])
					for (const name of names.filter((name) => name !== 'links/late.db')) {
						await submit(`${command} notes ${name}`);
						await waitForText(
							`❌ ${command} failed: '${name}' is a file of the open database`,
						);
					}
				expect(await bytes()).toStrictEqual(before);
				expect((await readdir(path('.'))).sort()).toEqual(listed);

				await submit('.dump notes other.csv');
				await waitForText(
					'✅ Dumped 1 rows, 2 columns from main.notes to other.csv',
				);
				await submit(
					"!CREATE TEMP TABLE notes AS SELECT 9 AS id, 'temporary' AS body",
				);
				await submit("!ATTACH ':memory:' AS memory");
				await submit(
					"!SELECT group_concat(upper(name) ORDER BY name) AS names FROM pragma_database_list WHERE file = ''",
				);
				await waitForText('MEMORY,TEMP');
				await submit('.dump notes third.csv');
				await waitForText(
					'✅ Dumped 1 rows, 2 columns from main.notes to third.csv',
				);
				await write('more.csv', 'id,body\n2,more\n');
				await submit('.load notes more.csv');
				await waitForText('✅ Loaded 1 rows into main.notes');
				for (const command of ['.dump', '.load']) {
					await submit(`${command} notes links/late.db`);
					await waitForText(
						`❌ ${command} failed: 'links/late.db' is a file of the open database`,
					);
				}
			});
			expect(stored('notes')).toStrictEqual([
				[1, 'main'],
				[2, 'more'],
			]);
			for (const name of ['other.csv', 'third.csv'])
				expect(await read(name)).toBe('id,body\n1,main\n');
			const opened = (await read('opened.log'))
				.split('\n')
				.map((file) => resolve(path('.'), file));
			expect(opened).toContain(path('other.csv'));
			expect(
				opened.filter((file) => names.some((name) => file === path(name))),
			).toEqual([]);
		},
		120_000,
	);

	it('keeps the files of the database in a batch, and when it cannot tell them', async () => {
		const { path, command, read, native } = await project(
			"CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes VALUES (1, 'a')",
			`${logOpened}
			const { stat } = fs.promises;
			fs.promises.stat = async (path, options) => {
				if (path.endsWith('unknown.csv') || (path.endsWith('main.db') && fs.existsSync('unknown')))
					throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO', errno: -5 });
				const found = await stat(path, options);
				// The number of the database on another device.
				if (path.endsWith('device.csv')) {
					const { dev, ino } = await stat('main.db', options);
					Object.assign(found, { dev: dev + 1n, ino });
				}
				return found;
			};`,
		);
		const both = (file: string, reason: string) => {
			const { queries } = command(
				[`.dump notes ${file}`, `.load notes ${file}`],
				1,
			);
			expect(queries).toMatchObject([
				{ success: false, error: `❌ .dump failed: ${reason}` },
				{ success: false, error: `❌ .load failed: ${reason}` },
			]);
			for (const query of queries)
				expect(query).not.toHaveProperty('dbSuccess');
		};
		writeFileSync(path('device.csv'), 'earlier');
		command(['.dump notes device.csv']);
		expect(await read('device.csv')).toBe('id,body\n1,a\n');
		both(
			DATABASE,
			`'main.db' is a file of the open database '${path(DATABASE)}'`,
		);
		both('unknown.csv', "EIO: i/o error, 'unknown.csv'");
		writeFileSync(path('unknown'), '');
		both(
			'other.csv',
			`'other.csv' cannot be compared with the open database '${path(DATABASE)}': EIO: i/o error`,
		);
		const opened = await read('opened.log');
		for (const file of [DATABASE, 'unknown.csv', 'other.csv'])
			expect(opened).not.toContain(file);
		expect(
			native((database) =>
				database.prepare('SELECT count(*) AS n FROM notes').get(),
			),
		).toEqual({ n: 1 });
	}, 60_000);
});
