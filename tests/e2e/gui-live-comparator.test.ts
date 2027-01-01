/**
 * The GUI sidecar against a live PostgreSQL.
 *
 * #420 — the GUI preview must use PostgreSQL's live expression canonicalizer: a
 * fake comparison cannot prove that the sidecar preview converges on
 * PostgreSQL's spelling of a column default.
 *
 * #1624 — an NQL program runs whole: only the tables show which statements ran.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
	type ConnectParams,
	connect,
	disconnect,
	getPool,
	introspectConnection,
	type SslMode,
} from '../../packages/gui/sidecar/connection-manager.js';
import { parsePostgresUrl } from '../../packages/gui/sidecar/profile-resolver.js';
import {
	handleExecuteNQL,
	handleExecuteSQL,
	handleFetchMore,
} from '../../packages/gui/sidecar/query-executor.js';
import { handleSchemaDiff } from '../../packages/gui/sidecar/schema-diff-handler.js';
import { LOCAL_CONTAINER_ENV } from './globalSetup.js';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	getTestPool,
} from './testkit/index.js';

const SCHEMA = 'gui_live_comparator_test';
// Keep this under the workspace so Node can walk up to the workspace
// node_modules when the fixture imports @dbsp/core. `.tmp/` is already ignored.
const FIXTURE_ROOT = join(process.cwd(), '.tmp');

let connectionId: string | undefined;
let schemaDir: string | undefined;

const supportedSslModes: readonly SslMode[] = [
	'disable',
	'allow',
	'prefer',
	'require',
	'verify-full',
];

function isSupportedSslMode(mode: string): mode is SslMode {
	return supportedSslModes.includes(mode as SslMode);
}

function supportedSslMode(mode: string | undefined): SslMode | undefined {
	if (mode === undefined || isSupportedSslMode(mode)) return mode;
	throw new Error(
		`Unsupported sslmode "${mode}" in DATABASE_URL for GUI live comparator`,
	);
}

function quoteIdent(identifier: string): string {
	return `"${identifier.replace(/"/gu, '""')}"`;
}

function connectionParams(): ConnectParams {
	const databaseUrl = process.env.DATABASE_URL;
	if (databaseUrl === undefined) {
		throw new Error('DATABASE_URL not set. Did globalSetup run successfully?');
	}
	const parsed = parsePostgresUrl(databaseUrl);
	const { sslMode, ...params } = parsed;
	const isLocalContainer = process.env[LOCAL_CONTAINER_ENV] === '1';
	const externalSslMode = isLocalContainer
		? undefined
		: supportedSslMode(sslMode);
	return {
		...params,
		// Only the setup-created fixture is known not to serve TLS. An external
		// DATABASE_URL owns its requested sslmode and must be preserved.
		...(isLocalContainer
			? { sslMode: 'disable' as const }
			: externalSslMode === undefined
				? {}
				: { sslMode: externalSslMode }),
		schema: SCHEMA,
	};
}

beforeAll(async () => {
	const pool = await getTestPool();
	await dropSchema(SCHEMA);
	await createSchema(SCHEMA);
	await pool.query(`
		CREATE TABLE ${quoteIdent(SCHEMA)}.job_runs (
			id integer PRIMARY KEY,
			created_at text NOT NULL DEFAULT 'pending'::text
		);
		CREATE TABLE ${quoteIdent(SCHEMA)}.first_rows (id integer PRIMARY KEY);
		CREATE TABLE ${quoteIdent(SCHEMA)}.final_rows (id integer PRIMARY KEY);
		CREATE TABLE ${quoteIdent(SCHEMA)}.source_rows (id integer PRIMARY KEY);
		INSERT INTO ${quoteIdent(SCHEMA)}.source_rows VALUES (1), (2), (3);
		CREATE TABLE ${quoteIdent(SCHEMA)}.child_rows (
			id integer PRIMARY KEY,
			source_row_id integer REFERENCES ${quoteIdent(SCHEMA)}.source_rows,
			detail jsonb,
			big bigint,
			at timestamptz
		);
		INSERT INTO ${quoteIdent(SCHEMA)}.child_rows VALUES
			(31, 1, '{"a": [1]}', 9007199254740993, '2026-01-02 03:04:05+00'),
			(32, 1, NULL, NULL, NULL);
	`);

	mkdirSync(FIXTURE_ROOT, { recursive: true });
	schemaDir = mkdtempSync(join(FIXTURE_ROOT, 'gui-live-comparator-'));
	writeFileSync(
		join(schemaDir, 'dbsp.schema.js'),
		[
			"import { schema } from '@dbsp/core';",
			"export const dbCasing = 'snake_case';",
			"export default schema({ jobRuns: { id: { type: 'integer', primaryKey: true }, createdAt: { type: 'text', default: 'pending' } } });",
		].join('\n'),
		'utf8',
	);

	connectionId = (await connect(connectionParams())).connectionId;
});

afterAll(async () => {
	const cleanup = await Promise.allSettled([
		...(connectionId === undefined ? [] : [disconnect(connectionId)]),
		Promise.resolve().then(() => {
			if (schemaDir !== undefined)
				rmSync(schemaDir, { recursive: true, force: true });
		}),
		dropSchema(SCHEMA),
	]);
	const close = await Promise.allSettled([closeTestDb()]);
	const failed = [...cleanup, ...close].find(
		(result): result is PromiseRejectedResult => result.status === 'rejected',
	);
	if (failed) throw failed.reason;
});

describe('#420 GUI live comparator', () => {
	it('plans no statement for equivalent scalar default spellings', async () => {
		const pool = await getTestPool();
		const storedDefault = await pool.query<{ expression: string }>(
			`SELECT pg_catalog.pg_get_expr(d.adbin, d.adrelid, false) AS expression
			   FROM pg_catalog.pg_attrdef d
			   JOIN pg_catalog.pg_attribute a
			     ON a.attrelid = d.adrelid AND a.attnum = d.adnum
			  WHERE d.adrelid = $1::regclass AND a.attname = 'created_at'`,
			[`${SCHEMA}.job_runs`],
		);
		expect(storedDefault.rows[0]?.expression).toBe(`'pending'::text`);

		const result = await handleSchemaDiff({
			connectionId: connectionId!,
			schemaPath: schemaDir!,
		});

		expect(result.warnings).toEqual([]);
		expect(
			result.changes.filter((change) => change.table === 'jobRuns'),
		).toEqual([]);
		expect(
			result.upSQL.filter((statement) => statement.includes('"job_runs"')),
		).toEqual([]);
	});
});

describe('GUI result pages', () => {
	const descending = Array.from({ length: 6500 }, (_, i) => 6500 - i);
	it.each([
		{
			name: 'a descending id',
			sql: 'SELECT i AS id FROM generate_series(1, 6500) AS i ORDER BY i DESC',
			params: [],
			expected: descending,
		},
		{
			name: 'another column, with a parameter',
			// The even ids come first, each half in descending order.
			sql: 'SELECT i AS id, i % 2 AS odd FROM generate_series(1, $1::int) AS i ORDER BY odd, i DESC',
			params: [6500],
			expected: [
				...descending.filter((id) => id % 2 === 0),
				...descending.filter((id) => id % 2 === 1),
			],
		},
	])('reads 6500 rows ordered by $name', async ({ sql, params, expected }) => {
		let page = await handleExecuteSQL(
			{ connectionId: connectionId!, sql, params, maxRows: 1000 },
			getPool,
		);
		const ids = page.rows.map(({ id }) => id);
		while (page.cursorId !== undefined) {
			// The editor offers the next page only on a truncated result.
			expect(page.truncated).toBe(true);
			page = await handleFetchMore({ cursorId: page.cursorId }, getPool);
			ids.push(...page.rows.map(({ id }) => id));
		}
		expect(page.truncated).toBe(false);
		expect(ids).toEqual(expected);
	});
});

describe('#1624 GUI NQL programs', () => {
	const boundWrite = 'insert into first_rows set id = 11 | select id | bind w';

	async function stored(table: string): Promise<number[]> {
		const pool = await getTestPool();
		const { rows } = await pool.query<{ id: number }>(
			`SELECT id FROM ${quoteIdent(SCHEMA)}.${table} ORDER BY id`,
		);
		return rows.map(({ id }) => id);
	}

	const run = (nql: string, maxRows = 10) =>
		handleExecuteNQL(
			{ connectionId: connectionId!, nql, maxRows },
			getPool,
			introspectConnection,
		);

	beforeEach(async () => {
		const pool = await getTestPool();
		await pool.query(
			`TRUNCATE ${quoteIdent(SCHEMA)}.first_rows, ${quoteIdent(SCHEMA)}.final_rows`,
		);
	});

	it.each([
		{
			name: 'a bound write, then a write',
			nql: `${boundWrite}\ninsert into final_rows set id = 22 | select id`,
			rows: [{ id: 22 }],
			first: [11],
			final: [22],
		},
		{
			name: 'a bound write, then a read of another table',
			nql: `${boundWrite}\nsource_rows | select id | where id = 3`,
			rows: [{ id: 3 }],
			first: [11],
			final: [],
		},
		{
			name: 'a bound write, then a read of its rows',
			nql: `${boundWrite}\nw | select id`,
			rows: [{ id: 11 }],
			first: [11],
			final: [],
		},
		{
			name: 'a bound read, then a write of its rows',
			nql: 'source_rows | select id | where id > 1 | bind b\ninsert into final_rows from b',
			rows: [],
			first: [],
			final: [2, 3],
		},
	])('runs $name', async ({ nql, rows, first, final }) => {
		const result = await run(nql);

		expect(result.rows).toEqual(rows);
		expect(await stored('first_rows')).toEqual(first);
		expect(await stored('final_rows')).toEqual(final);
	});

	it('shows the SQL and the parameters of every statement', async () => {
		const result = await run(
			`${boundWrite}\ninsert into final_rows set id = 22 | select id`,
		);

		expect(result.sql).toBe(
			'INSERT INTO first_rows (id) VALUES ($1) RETURNING first_rows.id AS id;\nINSERT INTO final_rows (id) VALUES ($1) RETURNING final_rows.id AS id',
		);
		expect(result.params).toEqual([[11], [22]]);
	});

	it('runs the statements between the first and the last, in order', async () => {
		const result = await run(
			`${boundWrite}\nfinal_rows | select id | bind before\ninsert into final_rows set id = 22 | select id | bind x\nbefore | select id | where id > 1 and id < 30`,
		);

		// The bound read ran before the second write.
		expect(result.rows).toEqual([]);
		expect(result.columns).toEqual(['id']);
		expect(await stored('first_rows')).toEqual([11]);
		expect(await stored('final_rows')).toEqual([22]);
		const statements = result.sql?.split(';\n') ?? [];
		expect(statements).toHaveLength(4);
		expect(statements[1]).toContain('FROM final_rows');
		expect(statements[2]).toContain('INSERT INTO final_rows');
		expect(result.params).toEqual([[11], [], [22], [1, 30]]);
	});

	it('shows the values a statement took from an earlier one', async () => {
		const result = await run(`${boundWrite}\nw | select id`);

		expect(result.params).toEqual([[11], ['[{"c0":"11"}]']]);
	});

	it('counts the rows of a last write that returns none', async () => {
		const result = await run(
			`${boundWrite}\ninsert into final_rows set id = 22`,
		);

		expect(result.rows).toEqual([]);
		expect(result.totalRows).toBe(1);
		expect(result.truncated).toBe(false);
		expect(result.cursorId).toBeUndefined();
	});

	it.each([
		['with rows', 'child_rows | select * | order by id'],
		['without rows', 'child_rows | select id, detail | where id = 999'],
		['with a relation', 'source_rows | select id, child_rows.* | order by id'],
	])('shows a last read %s as the same read alone', async (_name, read) => {
		const alone = await run(read);
		const last = await run(`${boundWrite}\n${read}`);

		expect(last.rows).toEqual(alone.rows);
		expect(last.columns).toEqual(alone.columns);
		expect(alone.columns.length).toBeGreaterThan(1);
		expect(alone.plan).toBeDefined();
		expect(last.plan).toEqual({
			...(alone.plan as object),
			metadata: expect.anything(),
		});
	});

	it('shows the included rows of a bound read as the same read alone', async () => {
		const alone = await run(
			'source_rows | select id, child_rows.* | where id = 1',
		);
		const bound = await run(
			'source_rows | where id = 1 | bind b\nb | select id, child_rows.*',
		);

		expect(bound.rows).toEqual(alone.rows);
		expect(JSON.stringify(bound.rows)).toContain('"2026-01-02 03:04:05+00"');
	});

	it('stores nothing when the last read fails', async () => {
		await expect(
			run(`${boundWrite}\nsource_rows | select id / (id - id) as ratio`),
		).rejects.toThrow('division by zero');

		expect(await stored('first_rows')).toEqual([]);
	});

	it.each([
		['union', 'source_rows | select id | union (w | select id)'],
		['with', 'with q as (w | select id) q | select id'],
	])('shows the rows of a last %s after a bound write', async (kind, read) => {
		const result = await run(`${boundWrite}\n${read}`);

		const ids = result.rows.map(({ id }) => Number(id));
		expect(ids.sort((a, b) => a - b)).toEqual(
			kind === 'with' ? [11] : [1, 2, 3, 11],
		);
		expect(result.columns).toEqual(['id']);
		expect(result.params).toHaveLength(2);
		expect(await stored('first_rows')).toEqual([11]);
	});

	it('does not mark a result of exactly the row limit', async () => {
		const result = await run(
			`${boundWrite}\nsource_rows | select id | order by id`,
			3,
		);

		expect(result.rows).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
		expect(result.totalRows).toBe(3);
		expect(result.truncated).toBe(false);
	});

	it('stores nothing when the last statement fails', async () => {
		await expect(
			run(`${boundWrite}\ninsert into final_rows set id = null`),
		).rejects.toThrow('null value in column "id"');

		expect(await stored('first_rows')).toEqual([]);
	});

	it('marks a program result cut at the row limit, without a next page', async () => {
		const result = await run(
			`${boundWrite}\nsource_rows | select id | order by id`,
			2,
		);

		expect(result.rows).toEqual([{ id: 1 }, { id: 2 }]);
		expect(result.truncated).toBe(true);
		expect(result.totalRows).toBe(3);
		expect(result.cursorId).toBeUndefined();
	});

	it('reads a bound read page by page', async () => {
		const first = await run(
			'source_rows | select id | where id > 1 | bind b\nb | select id as code, id as copy | order by id',
			1,
		);
		expect(first.rows).toEqual([{ code: 2, copy: 2 }]);
		expect(first.columns).toEqual(['code', 'copy']);
		expect(first.truncated).toBe(true);
		expect(first.plan).toBeDefined();

		const next = await handleFetchMore({ cursorId: first.cursorId! }, getPool);
		expect(next.rows).toEqual([{ code: 3, copy: 3 }]);
		expect(next.columns).toEqual(['code', 'copy']);
		expect(next.truncated).toBe(false);
		expect(next.cursorId).toBeUndefined();
	});
});
