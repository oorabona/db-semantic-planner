import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { schema } from '@dbsp/core';
import { expect, it, onTestFinished } from 'vitest';
import { generateDDL, openSqliteDatabase } from '../index.js';

const worker = `
import { once } from 'node:events';
import { constants } from 'node:sqlite';
import { schema } from '@dbsp/core';
import { migrateSqlite, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const [, path, role] = process.argv;
const database = openSqliteDatabase(path);
const definition = schema({ employees: {
  id: { type: 'integer', primaryKey: true },
  name: 'text',
  note: { type: 'text', nullable: true },
} });
const program = { schema: definition, steps: [{
  kind: 'once', phase: 'after-generated-ddl', id: 'migrate-employees', digest: 'v1',
  apply: async (tx) => {
    await tx.insert('employees').values({ id: 2, name: 'Bea', note: 'new' }).execute();
    if (role === 'first') {
      const release = once(process, 'message');
      process.send({ kind: 'writer-held' });
      await release;
    }
  },
}] };
try {
  if (role === 'second') {
    const check = await migrateSqlite(database, program, { mode: 'check' });
    process.send({ kind: 'concurrent-check', result: {
      kind: check.kind,
      rows: database.prepare('SELECT * FROM employees ORDER BY id').all(),
    } });
    try { await migrateSqlite(database, program, { lockTimeoutMs: 0, mode: 'unknown' }); }
    catch (error) { process.send({ kind: 'invalid-options', message: error.code }); }
    try { await migrateSqlite(database, program, { lockTimeoutMs: 0 }); }
    catch (error) { process.send({ kind: 'immediate-refusal', message: error.message }); }
    let attempts = 0;
    database.setAuthorizer((code, operation) => {
      if (code === constants.SQLITE_TRANSACTION && operation === 'BEGIN' && ++attempts === 2) {
        process.send({ kind: 'retrying-writer' });
      }
      return constants.SQLITE_OK;
    });
  }
  const result = await migrateSqlite(database, program, { lockTimeoutMs: 15000 });
  process.send({ kind: 'result', result });
} catch (error) {
  process.send({ kind: 'error', message: error.stack });
  process.exitCode = 1;
} finally {
  database.close();
  process.disconnect();
}
`;

it.each(['native', 'replacement'] as const)(
	'holds a %s writer until a second process retries and observes the committed receipt',
	async (mode) => {
		const directory = mkdtempSync(join(tmpdir(), 'dbsp-migration-'));
		const file = join(directory, 'employees.sqlite');
		const children: ChildProcess[] = [];
		onTestFinished(async () => {
			for (const child of children) {
				if (child.exitCode !== null || child.signalCode !== null) continue;
				const exited = once(child, 'close');
				child.kill();
				await exited;
			}
			rmSync(directory, { recursive: true, force: true });
		});
		const database = openSqliteDatabase(file);
		database.exec('PRAGMA journal_mode = WAL');
		const earlier = schema({
			employees: {
				id: { type: 'integer', primaryKey: true },
				name:
					mode === 'native'
						? 'text'
						: { type: 'string', dbType: 'varchar(50)' },
			},
		});
		for (const sql of generateDDL(earlier.model)) database.exec(sql);
		database.exec("INSERT INTO employees VALUES (1, 'Ada')");
		database.close();

		const messages: Record<string, unknown> = {};
		const exits: Promise<unknown[]>[] = [];
		await new Promise<void>((resolve, reject) => {
			const launch = (role: 'first' | 'second') => {
				const child = spawn(
					process.execPath,
					['--input-type=module', '--eval', worker, file, role],
					{
						cwd: fileURLToPath(new URL('../../', import.meta.url)),
						stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
					},
				);
				children.push(child);
				exits.push(once(child, 'close'));
				let errors = '';
				child.stderr?.setEncoding('utf8').on('data', (data) => {
					errors += data;
				});
				child.once('error', reject);
				child.once('exit', (code) => {
					if (code !== 0 || !messages[role])
						reject(
							new Error(`${role} writer exited before completing: ${errors}`),
						);
				});
				child.on(
					'message',
					(message: { kind: string; message?: string; result?: unknown }) => {
						if (message.kind === 'error') reject(new Error(message.message));
						if (message.kind === 'writer-held') launch('second');
						if (message.kind === 'concurrent-check')
							messages.check = message.result;
						if (message.kind === 'invalid-options')
							messages.invalid = message.message;
						if (message.kind === 'immediate-refusal')
							messages.immediate = message.message;
						if (message.kind === 'retrying-writer')
							children[0]!.send('release');
						if (message.kind === 'result') {
							messages[role] = message.result;
							if (messages.first && messages.second) resolve();
						}
					},
				);
			};
			launch('first');
		});
		expect(await Promise.all(exits)).toStrictEqual([
			[0, null],
			[0, null],
		]);
		expect(messages).toStrictEqual({
			check: { kind: 'would-apply', rows: [{ id: 1, name: 'Ada' }] },
			invalid: 'invalid-options',
			immediate: expect.stringContaining(
				'Could not acquire the SQLite writer within lockTimeoutMs (0)',
			),
			first: {
				kind: 'applied',
				unmanagedTables: [],
				applied: [
					mode === 'native'
						? 'add_column:employees.note'
						: 'rebuild_table:employees',
					'application-step:migrate-employees',
				],
			},
			second: { kind: 'no-drift', unmanagedTables: [], applied: [] },
		});
		const completed = openSqliteDatabase(file);
		try {
			expect(
				completed
					.prepare('SELECT * FROM employees ORDER BY id')
					.all()
					.map((row) => ({ ...row })),
			).toStrictEqual([
				{ id: 1, name: 'Ada', note: null },
				{ id: 2, name: 'Bea', note: 'new' },
			]);
			expect(
				completed
					.prepare('SELECT * FROM __dbsp_migration_steps')
					.all()
					.map((row) => ({ ...row })),
			).toStrictEqual([{ id: 'migrate-employees', digest: 'v1' }]);
		} finally {
			completed.close();
		}
	},
	25000,
);
