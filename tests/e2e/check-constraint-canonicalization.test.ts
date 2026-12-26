/**
 * #315 - PostgreSQL canonical CHECK expressions converge in live diffs.
 *
 * These tests require the e2e PostgreSQL database and are intentionally not run
 * by the agent verification command for this change.
 */

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	CheckConstraintNewEnumValueError,
	createPgAdapter,
	createPgPhysicalModel,
	migratePg,
} from '@dbsp/adapter-pgsql';
import {
	comparePgDatabaseSchema,
	generateDDL,
	generateMigrationSQL,
} from '@dbsp/adapter-pgsql/internal';
import { ModelIRImpl, resetLogger, schema, setLogger } from '@dbsp/core';
import type { ColumnIR, ModelIR, TableIR } from '@dbsp/types';
import pg from 'pg';
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import { verifyCommand } from '../../packages/cli/src/commands/verify.js';
import { executeDdl } from '../../packages/cli/src/ddl-executor.js';
import { loadSchema } from '../../packages/cli/src/utils/schema-loader.js';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	getTestPool,
} from './testkit/index.js';

const SCHEMA = 'check_canonicalization_test';
const NO_TEMP_DATABASE_URL_ENV = 'DBSP_CHECK_CANON_NO_TEMP_DATABASE_URL';

function makeCol(name: string, type: ColumnIR['type'] = 'integer'): ColumnIR {
	return {
		name,
		type,
		nullable: false,
	};
}

function makeModel(table: TableIR): ModelIRImpl {
	return new ModelIRImpl(new Map([[table.name, table]]), new Map());
}

function changeKinds(
	diff: Awaited<ReturnType<typeof comparePgDatabaseSchema>>,
): string[] {
	return diff.changes.map((change) => change.kind);
}

interface VerifyCommandResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: string | number | undefined;
}

function writeTempSchemaFile(contents: string): {
	readonly schemaPath: string;
	readonly tmpDir: string;
} {
	const tmpDir = mkdtempSync(join(process.cwd(), '.tmp-check-verify-'));
	const schemaPath = join(tmpDir, 'dbsp.schema.ts');
	writeFileSync(schemaPath, contents, 'utf8');
	return { schemaPath, tmpDir };
}

async function runVerifyCommand(
	args: readonly string[],
): Promise<VerifyCommandResult> {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const previousExitCode = process.exitCode;
	process.exitCode = undefined;
	const logSpy = vi
		.spyOn(console, 'log')
		.mockImplementation((message?: unknown, ...rest: unknown[]) => {
			stdout.push([message, ...rest].map(String).join(' '));
		});
	const warnSpy = vi
		.spyOn(console, 'warn')
		.mockImplementation((message?: unknown, ...rest: unknown[]) => {
			stderr.push([message, ...rest].map(String).join(' '));
		});
	const errorSpy = vi
		.spyOn(console, 'error')
		.mockImplementation((message?: unknown, ...rest: unknown[]) => {
			stderr.push([message, ...rest].map(String).join(' '));
		});
	const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((
		code?: string | number | null | undefined,
	) => {
		throw new Error(`process.exit:${code}`);
	}) as typeof process.exit);

	try {
		await verifyCommand.parseAsync([...args], { from: 'user' });
		return {
			stdout: stdout.join('\n'),
			stderr: stderr.join('\n'),
			exitCode: process.exitCode,
		};
	} catch (error) {
		const exit = /^process\.exit:(\d+)$/u.exec((error as Error).message);
		if (exit === null) throw error;
		return {
			stdout: stdout.join('\n'),
			stderr: stderr.join('\n'),
			exitCode: Number(exit[1]),
		};
	} finally {
		process.exitCode = previousExitCode;
		logSpy.mockRestore();
		warnSpy.mockRestore();
		errorSpy.mockRestore();
		exitSpy.mockRestore();
	}
}

function parseVerifyJson(result: VerifyCommandResult): Record<string, unknown> {
	return JSON.parse(result.stdout) as Record<string, unknown>;
}

/** The CHECK constraint drift `verify` reports. */
function checkIssues(
	json: Record<string, unknown>,
): Array<Record<string, unknown>> {
	const issues = (json.issues ?? []) as Array<Record<string, unknown>>;
	return issues.filter(
		(issue) => typeof issue.type === 'string' && issue.type.includes('check'),
	);
}

function quoteIdent(name: string): string {
	return `"${name.replace(/"/gu, '""')}"`;
}

function quoteLiteral(value: string): string {
	return `'${value.replace(/'/gu, "''")}'`;
}

/**
 * Read a default exactly as the canonicaliser does: resolve under the target
 * path, then deparse under `pg_catalog` only.
 */
async function readCanonicalColumnDefault(
	pool: Awaited<ReturnType<typeof getTestPool>>,
	schemaName: string,
	tableName: string,
	columnName: string,
): Promise<string> {
	const client = await pool.connect();
	try {
		await client.query('BEGIN');
		await client.query(
			`SET LOCAL search_path TO pg_catalog, ${quoteIdent(schemaName)}`,
		);
		await client.query('SET LOCAL search_path TO pg_catalog');
		const result = await client.query<{ expression: string }>(
			`SELECT pg_get_expr(d.adbin, d.adrelid, false) AS expression
			   FROM pg_attrdef d
			   JOIN pg_attribute a
			     ON a.attrelid = d.adrelid
			    AND a.attnum = d.adnum
			  WHERE d.adrelid = $1::regclass
			    AND a.attname = $2`,
			[`${quoteIdent(schemaName)}.${quoteIdent(tableName)}`, columnName],
		);
		const expression = result.rows[0]?.expression;
		if (typeof expression !== 'string') {
			throw new Error(
				`PostgreSQL did not return a default for ${schemaName}.${tableName}.${columnName}`,
			);
		}
		return expression;
	} finally {
		await client.query('ROLLBACK').catch(() => undefined);
		client.release();
	}
}

async function roleExists(
	pool: Awaited<ReturnType<typeof getTestPool>>,
	role: string,
): Promise<boolean> {
	const result = await pool.query<{ exists: boolean }>(
		'SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS exists',
		[role],
	);
	return result.rows[0]?.exists === true;
}

interface NoTempRoleState {
	readonly databasePool: pg.Pool;
	readonly restrictedDatabaseUrl: string;
	readonly schemaName: string;
	readonly database?: string;
	readonly expectedDatabase?: string;
	readonly expectedUser?: string;
	readonly roleToDrop?: string;
	readonly roleToGrantTableRead?: string;
}

function uniquePgName(prefix: string): string {
	return `${prefix}_${randomUUID().replace(/-/gu, '').slice(0, 12)}`;
}

async function canCreateDatabase(
	pool: Awaited<ReturnType<typeof getTestPool>>,
): Promise<boolean> {
	const database = uniquePgName('check_canon_createdb_probe');
	try {
		await pool.query(`CREATE DATABASE ${quoteIdent(database)}`);
		return true;
	} catch {
		return false;
	} finally {
		await dropDatabaseIfExists(pool, database).catch(() => undefined);
	}
}

async function setupNoTempRole(
	pool: Awaited<ReturnType<typeof getTestPool>>,
	role: string,
	password: string,
	schemaName: string,
): Promise<NoTempRoleState> {
	const preconfiguredUrl = process.env[NO_TEMP_DATABASE_URL_ENV];
	if (preconfiguredUrl) {
		return setupPreconfiguredNoTempRole(preconfiguredUrl, schemaName);
	}
	if (!(await canCreateDatabase(pool))) {
		throw new Error(
			`restricted no-temp role requires CREATEDB or a preconfigured no-temp database via ${NO_TEMP_DATABASE_URL_ENV}`,
		);
	}
	return setupDedicatedNoTempRole(pool, role, password, schemaName);
}

async function setupDedicatedNoTempRole(
	pool: Awaited<ReturnType<typeof getTestPool>>,
	role: string,
	password: string,
	schemaName: string,
): Promise<NoTempRoleState> {
	const database = uniquePgName('check_canon_verify_db');
	let databasePool: pg.Pool | undefined;
	if (await roleExists(pool, role)) {
		throw new Error(`test role "${role}" already exists`);
	}
	try {
		await pool.query(
			`CREATE ROLE ${quoteIdent(role)} LOGIN PASSWORD ${quoteLiteral(password)}`,
		);
		await pool.query(`CREATE DATABASE ${quoteIdent(database)}`);
		await pool.query(
			`GRANT CONNECT ON DATABASE ${quoteIdent(database)} TO ${quoteIdent(role)}`,
		);
		await pool.query(
			`REVOKE TEMPORARY ON DATABASE ${quoteIdent(database)} FROM PUBLIC`,
		);
		await pool.query(
			`REVOKE TEMPORARY ON DATABASE ${quoteIdent(database)} FROM ${quoteIdent(role)}`,
		);

		databasePool = new pg.Pool({
			connectionString: databaseUrlForDatabase(database),
			max: 1,
		});
		await databasePool.query(`CREATE SCHEMA ${quoteIdent(schemaName)}`);
		await databasePool.query(
			`GRANT USAGE ON SCHEMA ${quoteIdent(schemaName)} TO ${quoteIdent(role)}`,
		);
		return {
			database,
			databasePool,
			restrictedDatabaseUrl: databaseUrlForRole(role, password, database),
			schemaName,
			expectedDatabase: database,
			expectedUser: role,
			roleToDrop: role,
			roleToGrantTableRead: role,
		};
	} catch (error) {
		await databasePool?.end().catch(() => undefined);
		await dropDatabaseIfExists(pool, database).catch(() => undefined);
		await pool
			.query(`DROP ROLE IF EXISTS ${quoteIdent(role)}`)
			.catch(() => undefined);
		throw error;
	}
}

async function setupPreconfiguredNoTempRole(
	restrictedDatabaseUrl: string,
	schemaName: string,
): Promise<NoTempRoleState> {
	const databasePool = new pg.Pool({
		connectionString: restrictedDatabaseUrl,
		max: 1,
	});
	try {
		const identity = await connectionIdentity(databasePool);
		if (identity.can_temp) {
			throw new Error(
				`${NO_TEMP_DATABASE_URL_ENV} must point to a role/database without TEMP privilege`,
			);
		}
		await databasePool.query(
			`DROP SCHEMA IF EXISTS ${quoteIdent(schemaName)} CASCADE`,
		);
		await databasePool.query(`CREATE SCHEMA ${quoteIdent(schemaName)}`);
		return {
			databasePool,
			restrictedDatabaseUrl,
			schemaName,
			expectedDatabase: identity.database,
			expectedUser: identity.current_user,
		};
	} catch (error) {
		await databasePool.end().catch(() => undefined);
		throw error;
	}
}

async function cleanupNoTempRole(
	pool: Awaited<ReturnType<typeof getTestPool>>,
	state: NoTempRoleState,
): Promise<void> {
	if (state.database === undefined) {
		await state.databasePool
			.query(`DROP SCHEMA IF EXISTS ${quoteIdent(state.schemaName)} CASCADE`)
			.catch(() => undefined);
	}
	await state.databasePool.end();
	if (state.database !== undefined) {
		await dropDatabaseIfExists(pool, state.database);
	}
	if (state.roleToDrop !== undefined) {
		await pool.query(`DROP ROLE IF EXISTS ${quoteIdent(state.roleToDrop)}`);
	}
}

async function grantNoTempRoleTableRead(
	databasePool: pg.Pool,
	role: string,
	schemaName: string,
): Promise<void> {
	await databasePool.query(
		`GRANT SELECT ON ALL TABLES IN SCHEMA ${quoteIdent(schemaName)} TO ${quoteIdent(role)}`,
	);
}

function isDatabaseInUseError(error: unknown): boolean {
	if (typeof error !== 'object' || error === null) return false;
	const code = (error as { code?: unknown }).code;
	const message = (error as { message?: unknown }).message;
	return (
		code === '55006' ||
		(typeof message === 'string' &&
			message.includes('is being accessed by other users'))
	);
}

async function dropDatabaseIfExists(
	pool: Awaited<ReturnType<typeof getTestPool>>,
	database: string,
): Promise<void> {
	// The pools connected to this temp DB close themselves (await pool.end()), but the
	// server-side backends can linger for a few ms after the client disconnects. Retry the
	// DROP so those backends clear on their own, instead of issuing pg_terminate_backend
	// eagerly — that races with the graceful close, terminates a connection mid-close, and
	// surfaces a 57P01 that flakes CI (#357). Force-terminate only as a last resort, for a
	// backend that is genuinely stuck.
	const dropStatement = `DROP DATABASE IF EXISTS ${quoteIdent(database)}`;
	for (let attempt = 1; attempt <= 20; attempt++) {
		try {
			await pool.query(dropStatement);
			return;
		} catch (error) {
			if (!isDatabaseInUseError(error) || attempt === 20) {
				if (!isDatabaseInUseError(error)) throw error;
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}
	await pool.query(
		`SELECT pg_terminate_backend(pid)
		   FROM pg_stat_activity
		  WHERE datname = $1
		    AND pid <> pg_backend_pid()`,
		[database],
	);
	await pool.query(dropStatement);
}

async function connectionIdentity(pool: pg.Pool): Promise<{
	readonly current_user: string;
	readonly database: string;
	readonly can_temp: boolean;
}> {
	const identity = await pool.query<{
		current_user: string;
		database: string;
		can_temp: boolean;
	}>(
		`SELECT current_user,
		        current_database() AS database,
		        has_database_privilege(current_user, current_database(), 'TEMP') AS can_temp`,
	);
	const row = identity.rows[0];
	if (row === undefined) {
		throw new Error('PostgreSQL did not return connection identity');
	}
	return row;
}

function databaseUrlForDatabase(database: string): string {
	const url = new URL(process.env.DATABASE_URL!);
	url.pathname = `/${database}`;
	return url.toString();
}

function databaseUrlForRole(
	role: string,
	password: string,
	database: string,
): string {
	const url = new URL(process.env.DATABASE_URL!);
	url.username = role;
	url.password = password;
	url.pathname = `/${database}`;
	return url.toString();
}

describe('#315 CHECK constraint canonicalization live diff', () => {
	let pool: Awaited<ReturnType<typeof getTestPool>>;
	let adapter: ReturnType<typeof createPgAdapter>;

	beforeAll(async () => {
		pool = await getTestPool();
		adapter = createPgAdapter(pool);
	});

	beforeEach(async () => {
		await dropSchema(SCHEMA);
		await createSchema(SCHEMA);
	});

	afterAll(async () => {
		await dropSchema(SCHEMA);
		await closeTestDb();
	});

	it('converges after PostgreSQL deparses IS NOT DISTINCT FROM and literals', async () => {
		const desired = schema(
			{
				jobs: {
					id: { type: 'integer', primaryKey: true },
					status: 'string',
					skipped_at: { type: 'timestamp', nullable: true },
				},
			},
			{
				jobs: {
					checkConstraints: [
						{
							name: 'jobs_status_skipped_check',
							expression:
								"status IS NOT DISTINCT FROM 'skipped' OR (status <> 'skipped' AND skipped_at IS NULL)",
						},
					],
				},
			},
		);
		await executeDdl(pool, generateDDL(desired.model, { schemaName: SCHEMA }));

		const first = await comparePgDatabaseSchema(adapter, desired.model, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});
		const second = await comparePgDatabaseSchema(adapter, desired.model, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});

		expect(first.changes).toEqual([]);
		expect(second.changes).toEqual([]);
	});

	describe('text that PostgreSQL changes when it reads it a second time (#1951)', () => {
		const authored = "status IN ('open', 'closed')";
		const once =
			"((status)::text = ANY ((ARRAY['open'::character varying, 'closed'::character varying])::text[]))";
		const twice =
			"((status)::text = ANY (ARRAY[('open'::character varying)::text, ('closed'::character varying)::text]))";
		const flagAuthored = "('a'::varchar IN ('a', 'b'))";
		const flagOnce =
			"(('a'::character varying)::text = ANY ((ARRAY['a'::character varying, 'b'::character varying])::text[]))";
		const flagTwice =
			"(('a'::character varying)::text = ANY (ARRAY[('a'::character varying)::text, ('b'::character varying)::text]))";

		type ModelIndexes = readonly (readonly [string | undefined, string])[];

		function orders(
			condition: string,
			flag: string,
			indexes: ModelIndexes = [['orders_open_index', condition]],
		): ModelIR {
			return new ModelIRImpl(
				new Map([
					[
						'orders',
						{
							name: 'orders',
							columns: [
								{ name: 'id', type: 'integer', nullable: false },
								{ name: 'status', type: 'string', nullable: false },
								{
									name: 'flag',
									type: 'boolean',
									nullable: false,
									default: { sql: flag },
								},
							],
							primaryKey: 'id',
							foreignKeys: [],
							indexes: indexes.map(([name, where]) => ({
								...(name === undefined ? {} : { name }),
								columns: ['id'],
								where,
							})),
							checkConstraints: [
								{ name: 'orders_status_check', expression: condition },
							],
						},
					],
				]),
				new Map(),
			);
		}

		async function createOrders(
			condition: string,
			flag: string,
		): Promise<void> {
			await pool.query(`
				CREATE TABLE ${quoteIdent(SCHEMA)}.orders (
					id integer CONSTRAINT pk_orders PRIMARY KEY,
					status varchar(255) NOT NULL CONSTRAINT orders_status_check CHECK (${condition}),
					flag boolean NOT NULL DEFAULT ${flag}
				);
				CREATE INDEX orders_open_index ON ${quoteIdent(SCHEMA)}.orders (id) WHERE ${condition}
			`);
		}

		const compare = (desired: ModelIR) =>
			comparePgDatabaseSchema(adapter, desired, {
				schema: SCHEMA,
				ignoreUnmanagedExtensions: true,
			});

		const EVERY_KIND_CHANGED = [
			'add_check_constraint',
			'alter_column_default',
			'create_index',
			'drop_check_constraint',
			'drop_index',
		];

		const currentDatabase = async () =>
			(await pool.query<{ name: string }>('SELECT current_database() AS name'))
				.rows[0]!.name;

		it('migratePg accepts the CHECK, partial index and default it has just created', async () => {
			const physical = createPgPhysicalModel({
				mode: 'logical',
				model: orders(authored, flagAuthored),
				schema: SCHEMA,
			});
			const applied = await migratePg(
				pool,
				{ physical },
				{ mode: 'apply', initialize: 'pristine' },
			);
			expect(applied.kind).toBe('applied');
			const { rows } = await pool.query(
				'SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = $1::regclass AND contype = $2',
				[`${SCHEMA}.orders`, 'c'],
			);
			expect(rows).toEqual([{ definition: `CHECK (${twice})` }]);

			const checked = await migratePg(pool, { physical }, { mode: 'check' });
			expect(checked.kind).toBe('no-drift');
		});

		it.each([
			['authored', authored, flagAuthored, 'read once', authored, flagAuthored],
			['authored', authored, flagAuthored, 'read twice', once, flagOnce],
			['read once', once, flagOnce, 'read once', authored, flagAuthored],
			['read twice', twice, flagTwice, 'read once', authored, flagAuthored],
			['read twice', twice, flagTwice, 'read twice', once, flagOnce],
		])(
			'finds no difference between a declaration %s and a database that holds the text %s',
			async (_declared, condition, flag, _stored, live, liveFlag) => {
				await createOrders(live, liveFlag);
				expect((await compare(orders(condition, flag))).changes).toEqual([]);
			},
		);

		const pairs = (diff: Awaited<ReturnType<typeof compare>>) =>
			diff.matches?.indexes.map(({ declared, live }) => [
				declared.name,
				live.name,
			]);

		it('pairs an index declared without a name by its columns', async () => {
			await createOrders(once, flagOnce);
			const desired = orders(authored, flagAuthored, [[undefined, authored]]);
			const diff = await compare(desired);
			expect(diff.changes).toEqual([]);
			expect(pairs(diff)).toEqual([[undefined, 'orders_open_index']]);
		});

		it.each([
			['the texts of the live ones', once],
			['one text', authored],
		])(
			'pairs two declared indexes with two live ones, under %s',
			async (_texts, where) => {
				await createOrders(authored, flagAuthored);
				await pool.query(
					`CREATE INDEX orders_other_index ON ${quoteIdent(SCHEMA)}.orders (id) WHERE ${once}`,
				);
				const desired = orders(authored, flagAuthored, [
					['orders_open_index', authored],
					['orders_renamed_index', where],
				]);
				const diff = await compare(desired);
				expect(diff.changes).toEqual([]);
				expect(pairs(diff)).toEqual([
					['orders_open_index', 'orders_open_index'],
					['orders_renamed_index', 'orders_other_index'],
				]);
			},
		);

		it('takes the live index of the same name before one with the same text', async () => {
			await createOrders(once, flagOnce);
			await pool.query(
				`CREATE INDEX orders_other_index ON ${quoteIdent(SCHEMA)}.orders (id) WHERE ${authored}`,
			);
			const diff = await compare(orders(authored, flagAuthored));
			expect(pairs(diff)).toEqual([['orders_open_index', 'orders_open_index']]);
			expect(diff.changes).toMatchObject([
				{ kind: 'drop_index', details: 'Drop index orders_other_index' },
			]);
		});

		it.each([
			['NO INHERIT', 'NO INHERIT', []],
			['', 'NO INHERIT', ['add_check_constraint', 'drop_check_constraint']],
		])(
			'compares the options of a CHECK declared "%s" and stored "%s"',
			async (declared, stored, expected) => {
				await createOrders(authored, flagAuthored);
				await pool.query(`
					ALTER TABLE ${quoteIdent(SCHEMA)}.orders
						DROP CONSTRAINT orders_status_check,
						ADD CONSTRAINT orders_status_check CHECK (${once}) ${stored}`);
				const desired = orders(authored, flagAuthored);
				const table = desired.tables.get('orders')!;
				const withOption = new ModelIRImpl(
					new Map([
						[
							'orders',
							{
								...table,
								checkConstraints: [
									{
										name: 'orders_status_check',
										expression: `CHECK (${authored}) ${declared}`.trim(),
									},
								],
							},
						],
					]),
					new Map(),
				);
				expect(changeKinds(await compare(withOption)).sort()).toEqual(expected);
			},
		);

		it('reports a changed text that holds the names dbsp gives, whatever the session quotes', async () => {
			const text = (last: string) =>
				`'start AS dbsp_expression\n   FROM x ${last}' = 'b'`;
			await createOrders(`status <> ${text('a').slice(0, -6)}`, text('a'));
			const quotingPool = new pg.Pool({
				connectionString: databaseUrlForDatabase(await currentDatabase()),
				options: '-c quote_all_identifiers=on',
			});
			try {
				for (const client of [adapter, createPgAdapter(quotingPool)]) {
					const diff = await comparePgDatabaseSchema(
						client,
						orders(`status <> ${text('c').slice(0, -6)}`, text('c')),
						{ schema: SCHEMA, ignoreUnmanagedExtensions: true },
					);
					expect(changeKinds(diff).sort()).toEqual(EVERY_KIND_CHANGED);
				}
			} finally {
				await quotingPool.end();
			}
		});

		it('reads back a condition that is only a column', async () => {
			await pool.query(`
				CREATE TABLE ${quoteIdent(SCHEMA)}.items (
					id integer CONSTRAINT pk_items PRIMARY KEY,
					dbsp_expression boolean NOT NULL,
					CONSTRAINT items_check CHECK (dbsp_expression)
				)`);
			const desired = makeModel({
				name: 'items',
				columns: [makeCol('id'), makeCol('dbsp_expression', 'boolean')],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
				checkConstraints: [
					{ name: 'items_check', expression: 'NOT dbsp_expression' },
				],
			});
			expect(changeKinds(await compare(desired)).sort()).toEqual([
				'add_check_constraint',
				'drop_check_constraint',
			]);
		});

		it('finds no difference when both texts change at the next reading', async () => {
			const other = authored.replace("'closed'", "'new'");
			const otherOnce = once.replace('closed', 'new');
			await createOrders(`${once} OR ${other}`, flagAuthored);
			const desired = orders(`${authored} OR ${otherOnce}`, flagAuthored);
			expect((await compare(desired)).changes).toEqual([]);
		});

		it('still validates a CHECK whose text agrees', async () => {
			await createOrders(authored, flagAuthored);
			await pool.query(`
				ALTER TABLE ${quoteIdent(SCHEMA)}.orders
					DROP CONSTRAINT orders_status_check,
					ADD CONSTRAINT orders_status_check CHECK (${once}) NOT VALID`);
			const diff = await compare(orders(authored, flagAuthored));
			expect(generateMigrationSQL(diff, { schemaName: SCHEMA })).toEqual([
				`ALTER TABLE "${SCHEMA}"."orders" VALIDATE CONSTRAINT "orders_status_check";`,
			]);
		});

		it('reports a function of the session path that hides a built-in one', async () => {
			await pool.query(`
				CREATE FUNCTION ${quoteIdent(SCHEMA)}.lower(text) RETURNS text
					IMMUTABLE LANGUAGE sql AS 'SELECT $1'`);
			const builtIn = "pg_catalog.lower(status) = 'open'";
			const hiding = `${quoteIdent(SCHEMA)}.lower(status) = 'open'`;
			await createOrders(builtIn, flagAuthored);
			const sessionPool = new pg.Pool({
				connectionString: databaseUrlForDatabase(await currentDatabase()),
				options: `-c search_path=${SCHEMA},pg_catalog`,
			});
			try {
				const diff = await comparePgDatabaseSchema(
					createPgAdapter(sessionPool),
					orders(hiding, flagAuthored),
					{ schema: SCHEMA, ignoreUnmanagedExtensions: true },
				);
				expect(changeKinds(diff).sort()).toEqual([
					'add_check_constraint',
					'create_index',
					'drop_check_constraint',
					'drop_index',
				]);
			} finally {
				await sessionPool.end();
			}
		});

		it('compares a stored expression without running its functions', async () => {
			await pool.query(`
				CREATE FUNCTION ${quoteIdent(SCHEMA)}.is_open(integer) RETURNS boolean
					IMMUTABLE LANGUAGE plpgsql AS 'BEGIN RETURN true; END'`);
			await createOrders(
				`${quoteIdent(SCHEMA)}.is_open(1) AND id > 0`,
				flagAuthored,
			);
			await pool.query(`
				CREATE OR REPLACE FUNCTION ${quoteIdent(SCHEMA)}.is_open(integer) RETURNS boolean
					IMMUTABLE LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''is_open was run''; END'`);
			const diff = await compare(orders(authored, flagAuthored));
			expect(changeKinds(diff).sort()).toEqual([
				'add_check_constraint',
				'create_index',
				'drop_check_constraint',
				'drop_index',
			]);
		});

		it('still reports a changed list on each kind of expression', async () => {
			await createOrders(once, flagOnce);
			const desired = orders(
				"status IN ('open', 'archived')",
				"('a'::varchar IN ('a', 'c'))",
			);
			expect(changeKinds(await compare(desired)).sort()).toEqual(
				EVERY_KIND_CHANGED,
			);
		});
	});

	it('canonicalizes column defaults through pg_attrdef on the migration session path', async () => {
		await pool.query(`
			CREATE TYPE ${quoteIdent(SCHEMA)}.status AS ENUM ('pending', 'active');
			CREATE SEQUENCE ${quoteIdent(SCHEMA)}.counter_seq;
			CREATE TABLE ${quoteIdent(SCHEMA)}.jobs (
				state ${quoteIdent(SCHEMA)}.status NOT NULL DEFAULT 'pending',
				counter integer NOT NULL DEFAULT nextval(${quoteLiteral(`${SCHEMA}.counter_seq`)}::regclass),
				ivl interval NOT NULL DEFAULT '1 day'::interval day to second,
				ratio numeric(10, 2) NOT NULL DEFAULT 1.5,
				label text NOT NULL DEFAULT 'O''Reilly'
			)
		`);
		const desired = new ModelIRImpl(
			new Map([
				[
					'jobs',
					{
						name: 'jobs',
						columns: [
							{
								name: 'state',
								type: 'string',
								nullable: false,
								originalDbType: 'status',
								default: 'pending',
							},
							{
								name: 'counter',
								type: 'integer',
								nullable: false,
								default: {
									sql: `nextval('${SCHEMA}.counter_seq'::regclass)`,
								},
							},
							{
								name: 'ivl',
								type: 'string',
								nullable: false,
								default: { sql: "'1 day'::interval day to second" },
							},
							{ name: 'ratio', type: 'decimal', nullable: false, default: 1.5 },
							{
								name: 'label',
								type: 'text',
								nullable: false,
								default: "O'Reilly",
							},
						],
						foreignKeys: [],
						indexes: [],
					},
				],
			]),
			new Map(),
			new Map([
				[
					'status',
					{ name: 'status', schema: SCHEMA, values: ['pending', 'active'] },
				],
			]),
			undefined,
			new Map([
				[
					'counter_seq',
					{
						name: 'counter_seq',
						schema: SCHEMA,
						startWith: 1,
						incrementBy: 1,
						minValue: 1,
						maxValue: '9223372036854775807',
						cycle: false,
					},
				],
			]),
		);

		// This proves the server's target-schema rendering differs from the
		// desired scalar spelling.  An empty diff below can therefore only be
		// produced by the pg_attrdef canonicalisation path, not raw comparison.
		expect(
			await readCanonicalColumnDefault(pool, SCHEMA, 'jobs', 'state'),
		).toBe(`'pending'::${SCHEMA}.status`);
		const warnings: string[] = [];
		const diff = await comparePgDatabaseSchema(adapter, desired, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
			onWarning: (message) => warnings.push(message),
		});
		expect(warnings).toEqual([]);
		expect(diff.changes).toEqual([]);
	});

	it('canonicalizes a default backed by an existing managed sequence', async () => {
		// This setup runs through the pool's ambient search_path, so qualify both
		// relations. The canonicaliser preserves the migration session path, so
		// the authored regclass reference is qualified too.
		await pool.query(`
			CREATE SEQUENCE ${quoteIdent(SCHEMA)}.scratch_counter_seq;
			CREATE TABLE ${quoteIdent(SCHEMA)}.jobs (
				id integer NOT NULL,
				counter integer NOT NULL DEFAULT nextval(${quoteLiteral(`${SCHEMA}.scratch_counter_seq`)}::regclass)
			)
		`);
		const desired = new ModelIRImpl(
			new Map([
				[
					'jobs',
					{
						name: 'jobs',
						columns: [
							{ name: 'id', type: 'integer', nullable: false },
							{
								name: 'counter',
								type: 'integer',
								nullable: false,
								default: {
									sql: `nextval('${SCHEMA}.scratch_counter_seq'::regclass)`,
								},
							},
						],
						foreignKeys: [],
						indexes: [],
					},
				],
			]),
			new Map(),
			undefined,
			undefined,
			new Map([
				[
					'scratch_counter_seq',
					{
						name: 'scratch_counter_seq',
						schema: SCHEMA,
						startWith: 1,
						incrementBy: 1,
						minValue: 1,
						maxValue: '9223372036854775807',
						cycle: false,
					},
				],
			]),
		);

		const warnings: string[] = [];
		const diff = await comparePgDatabaseSchema(adapter, desired, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
			requireExpressionCanonicalization: true,
			onWarning: (message) => warnings.push(message),
		});

		expect(warnings).toEqual([]);
		expect(changeKinds(diff)).toEqual([]);
		const sequence = await pool.query<{ sequence: string | null }>(
			'SELECT pg_catalog.to_regclass($1) AS sequence',
			[`${SCHEMA}.scratch_counter_seq`],
		);
		expect(sequence.rows[0]?.sequence).toBe(`${SCHEMA}.scratch_counter_seq`);
	});

	it('rejects a missing sequence default at plan time', async () => {
		// As above, this is pool-session setup with no pinned search_path: qualify
		// the fixture sequence in its regclass literal.  The desired model below
		// qualifies real references for the migration session; the missing reference
		// below remains intentionally non-executable.
		await pool.query(`
			CREATE TYPE ${quoteIdent(SCHEMA)}.status AS ENUM ('pending', 'active');
			CREATE SEQUENCE ${quoteIdent(SCHEMA)}.counter_seq;
			CREATE TABLE ${quoteIdent(SCHEMA)}.jobs (
				state ${quoteIdent(SCHEMA)}.status NOT NULL DEFAULT 'pending',
				counter integer NOT NULL DEFAULT nextval(${quoteLiteral(`${SCHEMA}.counter_seq`)}::regclass),
				missing_counter integer NOT NULL DEFAULT 0
			)
		`);
		const desired = new ModelIRImpl(
			new Map([
				[
					'jobs',
					{
						name: 'jobs',
						columns: [
							{
								name: 'state',
								type: 'string',
								nullable: false,
								originalDbType: 'status',
								default: 'pending',
							},
							{
								name: 'counter',
								type: 'integer',
								nullable: false,
								default: {
									sql: `nextval('${SCHEMA}.counter_seq'::regclass)`,
								},
							},
							{
								name: 'missing_counter',
								type: 'integer',
								nullable: false,
								default: {
									sql: "nextval('missing_counter_seq'::regclass)",
								},
							},
						],
						foreignKeys: [],
						indexes: [],
					},
				],
			]),
			new Map(),
			new Map([
				[
					'status',
					{ name: 'status', schema: SCHEMA, values: ['pending', 'active'] },
				],
			]),
			undefined,
			new Map([
				[
					'counter_seq',
					{
						name: 'counter_seq',
						schema: SCHEMA,
						startWith: 1,
						incrementBy: 1,
						minValue: 1,
						maxValue: 9_223_372_036_854_776_000,
						cycle: false,
					},
				],
			]),
		);

		await expect(
			comparePgDatabaseSchema(adapter, desired, {
				schema: SCHEMA,
				ignoreUnmanagedExtensions: true,
			}),
		).rejects.toMatchObject({
			name: 'ColumnDefaultCanonicalizationError',
			column: 'missing_counter',
		});
	});

	it('canonicalizes a CHECK on a column the same diff is about to add', async () => {
		// The scratch table must be shaped from the DESIRED model: the column the
		// constraint talks about does not exist in the database yet.
		const before = schema({
			jobs: { id: { type: 'integer', primaryKey: true } },
		});
		await executeDdl(pool, generateDDL(before.model, { schemaName: SCHEMA }));

		const desired = schema(
			{
				jobs: {
					id: { type: 'integer', primaryKey: true },
					attempts: 'integer',
				},
			},
			{
				jobs: {
					checkConstraints: [
						{
							name: 'jobs_attempts_check',
							expression:
								'attempts >= 0 AND attempts IS NOT DISTINCT FROM attempts',
						},
					],
				},
			},
		);

		const diff = await comparePgDatabaseSchema(adapter, desired.model, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});
		expect(changeKinds(diff)).toEqual(['add_column', 'add_check_constraint']);

		await executeDdl(
			pool,
			generateMigrationSQL(diff, { schemaName: SCHEMA }) as string[],
		);

		// The whole point: it converges on the very next run.
		const after = await comparePgDatabaseSchema(adapter, desired.model, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});
		expect(after.changes).toEqual([]);
	});

	it('keeps CHECK constraints on mixed-case table names and converges', async () => {
		await pool.query(`
			CREATE TABLE ${quoteIdent(SCHEMA)}."jobQueue" (
				id integer PRIMARY KEY,
				n integer NOT NULL,
				CONSTRAINT "jobQueue_n_check" CHECK (n > 0)
			)
		`);
		const desired = makeModel({
			name: 'jobQueue',
			columns: [makeCol('id'), makeCol('n')],
			primaryKey: 'id',
			foreignKeys: [],
			indexes: [],
			checkConstraints: [{ name: 'jobQueue_n_check', expression: 'n > 0' }],
		});

		const introspected = await adapter.introspect({ schema: SCHEMA });
		expect(introspected.getTable('jobQueue')?.checkConstraints).toEqual([
			{ name: 'jobQueue_n_check', expression: 'CHECK ((n > 0))' },
		]);

		const first = await comparePgDatabaseSchema(adapter, desired, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});
		await executeDdl(
			pool,
			generateMigrationSQL(first, { schemaName: SCHEMA }) as string[],
		);
		const second = await comparePgDatabaseSchema(adapter, desired, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});

		expect(second.changes).toEqual([]);
	});

	it('canonicalizes a CHECK that refers to an enum the same diff creates', async () => {
		const desired = schema(
			{
				jobs: {
					id: { type: 'integer', primaryKey: true },
					state: 'string',
				},
			},
			{
				jobs: {
					checkConstraints: [
						{
							name: 'jobs_state_check',
							expression:
								"state = ANY (ARRAY['queued'::text, 'done'::text]) AND state IS NOT DISTINCT FROM state",
						},
					],
				},
			},
		);

		// Nothing exists yet — table, column and constraint all land in one diff.
		const diff = await comparePgDatabaseSchema(adapter, desired.model, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});
		await executeDdl(
			pool,
			generateMigrationSQL(diff, { schemaName: SCHEMA }) as string[],
		);

		const after = await comparePgDatabaseSchema(adapter, desired.model, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});
		expect(after.changes).toEqual([]);
	});

	it('emits a valid ADD CONSTRAINT for a bare predicate on a brand-new table', async () => {
		// A hand-built ModelIR with no CHECK(...) wrapper. Emitted verbatim, this
		// would produce `ADD CONSTRAINT c amount > 0` — invalid SQL.
		const desired = makeModel({
			name: 'invoices',
			columns: [makeCol('id'), makeCol('amount')],
			foreignKeys: [],
			indexes: [],
			primaryKey: 'id',
			checkConstraints: [
				{ name: 'invoices_amount_check', expression: 'amount > 0' },
			],
		});

		const diff = await comparePgDatabaseSchema(adapter, desired, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});
		const statements = generateMigrationSQL(diff, {
			schemaName: SCHEMA,
		}) as string[];

		// It must be a real CHECK clause, and it must actually apply.
		expect(statements.some((s) => /ADD CONSTRAINT .*CHECK \(/u.test(s))).toBe(
			true,
		);
		await executeDdl(pool, statements);

		const after = await comparePgDatabaseSchema(adapter, desired, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});
		expect(after.changes).toEqual([]);
	});

	it('still detects a genuinely changed CHECK expression and produces migration SQL', async () => {
		const initial = schema(
			{
				payments: {
					id: { type: 'integer', primaryKey: true },
					amount: 'integer',
				},
			},
			{
				payments: {
					checkConstraints: [
						{ name: 'payments_amount_check', expression: 'amount > 0' },
					],
				},
			},
		);
		const changed = schema(
			{
				payments: {
					id: { type: 'integer', primaryKey: true },
					amount: 'integer',
				},
			},
			{
				payments: {
					checkConstraints: [
						{ name: 'payments_amount_check', expression: 'amount >= 0' },
					],
				},
			},
		);
		await executeDdl(pool, generateDDL(initial.model, { schemaName: SCHEMA }));

		const diff = await comparePgDatabaseSchema(adapter, changed.model, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});
		const statements = generateMigrationSQL(diff, {
			includeDestructive: true,
			schemaName: SCHEMA,
		});

		expect(changeKinds(diff)).toEqual([
			'drop_check_constraint',
			'add_check_constraint',
		]);
		expect(statements).toEqual([
			'ALTER TABLE "check_canonicalization_test"."payments" DROP CONSTRAINT IF EXISTS "payments_amount_check";',
			'DO $$ BEGIN ALTER TABLE "check_canonicalization_test"."payments" ADD CONSTRAINT "payments_amount_check" CHECK ((amount >= 0)); EXCEPTION WHEN duplicate_object THEN NULL; END $$;',
		]);
		await executeDdl(pool, statements);

		const rediff = await comparePgDatabaseSchema(adapter, changed.model, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});
		expect(rediff.changes).toEqual([]);
	});

	it('emits neither half of a changed CHECK replacement in additive mode', async () => {
		const initial = schema(
			{
				payments: {
					id: { type: 'integer', primaryKey: true },
					amount: 'integer',
				},
			},
			{
				payments: {
					checkConstraints: [
						{ name: 'payments_amount_check', expression: 'amount > 0' },
					],
				},
			},
		);
		const changed = schema(
			{
				payments: {
					id: { type: 'integer', primaryKey: true },
					amount: 'integer',
				},
			},
			{
				payments: {
					checkConstraints: [
						{ name: 'payments_amount_check', expression: 'amount >= 0' },
					],
				},
			},
		);
		await executeDdl(pool, generateDDL(initial.model, { schemaName: SCHEMA }));

		const diff = await comparePgDatabaseSchema(adapter, changed.model, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});
		const statements = generateMigrationSQL(diff, {
			includeDestructive: false,
			schemaName: SCHEMA,
		});

		expect(changeKinds(diff)).toEqual([
			'drop_check_constraint',
			'add_check_constraint',
		]);
		expect(statements).toEqual([]);

		const definition = await pool.query<{ definition: string }>(
			`SELECT pg_get_constraintdef(c.oid, false) AS definition
				   FROM pg_constraint c
				   JOIN pg_class r ON r.oid = c.conrelid
				   JOIN pg_namespace n ON n.oid = r.relnamespace
				  WHERE n.nspname = $1
				    AND r.relname = 'payments'
				    AND c.conname = 'payments_amount_check'`,
			[SCHEMA],
		);
		expect(definition.rows[0]?.definition).toBe('CHECK ((amount > 0))');
	});

	it('emits validation change only when CHECK differs by NOT VALID state', async () => {
		await pool.query(`
			CREATE TABLE ${SCHEMA}.measurements (
				id integer PRIMARY KEY,
				amount integer NOT NULL
			)
		`);
		await pool.query(`
			ALTER TABLE ${SCHEMA}.measurements
			ADD CONSTRAINT measurements_amount_check CHECK (amount > 0) NOT VALID
		`);
		const desired = makeModel({
			name: 'measurements',
			columns: [makeCol('id'), makeCol('amount')],
			primaryKey: 'id',
			foreignKeys: [],
			indexes: [],
			checkConstraints: [
				{ name: 'measurements_amount_check', expression: 'amount > 0' },
			],
		});

		const diff = await comparePgDatabaseSchema(adapter, desired, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});
		const statements = generateMigrationSQL(diff, {
			includeDestructive: true,
			schemaName: SCHEMA,
		});

		expect(changeKinds(diff)).toEqual(['validate_constraint']);
		expect(statements).toEqual([
			'ALTER TABLE "check_canonicalization_test"."measurements" VALIDATE CONSTRAINT "measurements_amount_check";',
		]);
	});

	it('round-trips CHECK NO INHERIT NOT VALID without doubling NOT VALID', async () => {
		await pool.query(`
				CREATE TABLE ${SCHEMA}.measurements (
					id integer PRIMARY KEY,
					amount integer NOT NULL
				)
			`);
		await pool.query(`
				ALTER TABLE ${SCHEMA}.measurements
				ADD CONSTRAINT measurements_amount_check
				CHECK (amount > 0) NO INHERIT NOT VALID
			`);
		const desiredNotValid = makeModel({
			name: 'measurements',
			columns: [makeCol('id'), makeCol('amount')],
			primaryKey: 'id',
			foreignKeys: [],
			indexes: [],
			checkConstraints: [
				{
					name: 'measurements_amount_check',
					expression: 'CHECK ((amount > 0)) NO INHERIT',
					notValid: true,
				},
			],
		});

		const roundTrip = await comparePgDatabaseSchema(adapter, desiredNotValid, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});
		expect(roundTrip.changes).toEqual([]);

		const desiredValid = makeModel({
			name: 'measurements',
			columns: [makeCol('id'), makeCol('amount')],
			primaryKey: 'id',
			foreignKeys: [],
			indexes: [],
			checkConstraints: [
				{
					name: 'measurements_amount_check',
					expression: 'CHECK ((amount > 0)) NO INHERIT',
					notValid: false,
				},
			],
		});
		const diff = await comparePgDatabaseSchema(adapter, desiredValid, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});
		const statements = generateMigrationSQL(diff, {
			includeDestructive: true,
			schemaName: SCHEMA,
		});

		expect(changeKinds(diff)).toEqual(['validate_constraint']);
		expect(statements).toEqual([
			'ALTER TABLE "check_canonicalization_test"."measurements" VALIDATE CONSTRAINT "measurements_amount_check";',
		]);
	});

	it('canonicalizes a bare hand-built ModelIR predicate to the full CHECK clause', async () => {
		await pool.query(`
			CREATE TABLE ${SCHEMA}.bare_checks (
				id integer PRIMARY KEY,
				amount integer NOT NULL,
				CONSTRAINT bare_checks_amount_check CHECK (amount > 0)
			)
		`);
		const desired = makeModel({
			name: 'bare_checks',
			columns: [makeCol('id'), makeCol('amount')],
			primaryKey: 'id',
			foreignKeys: [],
			indexes: [],
			checkConstraints: [
				{ name: 'bare_checks_amount_check', expression: 'amount > 0' },
			],
		});

		const diff = await comparePgDatabaseSchema(adapter, desired, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});

		expect(diff.changes).toEqual([]);
	});

	it('canonicalizes a CHECK against the desired column type when the same diff changes that type', async () => {
		await pool.query(`
			CREATE TABLE ${SCHEMA}.type_changes (
				id integer PRIMARY KEY,
				code integer NOT NULL
			)
		`);
		const desired = makeModel({
			name: 'type_changes',
			columns: [makeCol('id'), makeCol('code', 'string')],
			primaryKey: 'id',
			foreignKeys: [],
			indexes: [],
			checkConstraints: [
				{ name: 'type_changes_code_check', expression: 'length(code) > 0' },
			],
		});

		const diff = await comparePgDatabaseSchema(adapter, desired, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
			requireExpressionCanonicalization: true,
		});
		const statements = generateMigrationSQL(diff, {
			includeDestructive: true,
			schemaName: SCHEMA,
		});

		expect(changeKinds(diff)).toContain('alter_column_type');
		expect(changeKinds(diff)).toContain('add_check_constraint');
		expect(
			statements.some((statement) =>
				statement.includes('ADD CONSTRAINT "type_changes_code_check" CHECK'),
			),
		).toBe(true);
		await executeDdl(pool, statements);

		const rediff = await comparePgDatabaseSchema(adapter, desired, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
			requireExpressionCanonicalization: true,
		});
		expect(rediff.changes).toEqual([]);
	});

	it('reports a changed type that PostgreSQL does not convert by itself (#2076)', async () => {
		const adapter = createPgAdapter(pool);
		await pool.query(`
			CREATE TABLE ${SCHEMA}.retyped_columns (
				id INTEGER PRIMARY KEY,
				active BOOLEAN DEFAULT true,
				notes TEXT,
				CONSTRAINT retyped_id CHECK (id > 0),
				CONSTRAINT retyped_notes CHECK (notes <> 'x')
			);
			CREATE INDEX retyped_active ON ${SCHEMA}.retyped_columns (id) WHERE active;
		`);
		const model = schema(
			{
				retyped_columns: {
					id: { type: 'integer', primaryKey: true },
					active: { type: 'boolean', default: true, nullable: true },
					notes: { type: 'json', dbType: 'JSONB', nullable: true },
				},
			},
			{
				retyped_columns: {
					checkConstraints: [
						{ name: 'retyped_id', expression: 'id > 0' },
						{ name: 'retyped_notes', expression: "notes <> 'x'" },
					],
					indexes: [
						{ name: 'retyped_active', columns: ['id'], where: 'active' },
					],
				},
			},
		).model;
		const warnings: string[] = [];
		const diff = await comparePgDatabaseSchema(adapter, model, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
			onExpressionCanonicalizationWarning: (warning) =>
				warnings.push(`${warning.kind} ${warning.table}.${warning.name}`),
		});
		// PostgreSQL cannot read `notes <> 'x'` on jsonb, so its text is compared.
		expect(diff.changes.map(({ details }) => details)).toEqual([
			'Change type of "notes" from text to JSONB',
			'Drop CHECK constraint "retyped_notes" (expression changed)',
			`Add CHECK constraint "retyped_notes" CHECK (notes <> 'x')`,
		]);
		expect(warnings).toEqual([
			'check_constraint retyped_columns.retyped_notes',
		]);
	});

	it('reads each expression on the declared type of a column (#2076)', async () => {
		const adapter = createPgAdapter(pool);
		await pool.query(`
			CREATE TABLE ${SCHEMA}.read_as_declared (
				id SERIAL PRIMARY KEY,
				notes TEXT,
				CONSTRAINT declared_id CHECK (id <> 0::integer),
				CONSTRAINT declared_wide CHECK (id <> 1)
			);
			CREATE TABLE ${SCHEMA}.read_as_narrow (
				id BIGSERIAL PRIMARY KEY,
				CONSTRAINT declared_narrow CHECK (id <> 1)
			);
			CREATE INDEX declared_key ON ${SCHEMA}.read_as_declared (id) WHERE notes IS NOT NULL;
		`);
		const model = schema(
			{
				read_as_declared: {
					id: { type: 'bigint', primaryKey: true, autoIncrement: true },
					notes: {
						type: 'json',
						dbType: 'JSONB',
						nullable: true,
						default: { sql: "'{}'" },
					},
				},
				read_as_narrow: {
					id: { type: 'integer', primaryKey: true, autoIncrement: true },
				},
			},
			{
				read_as_declared: {
					checkConstraints: [
						{ name: 'declared_id', expression: 'id <> 0' },
						// Out of the range of the type that the column has.
						{ name: 'declared_wide', expression: "id <> '4294967296'" },
					],
					indexes: [
						{ name: 'declared_key', columns: ['id'], where: "notes ? 'key'" },
					],
				},
				read_as_narrow: {
					checkConstraints: [
						{ name: 'declared_narrow', expression: "id <> '0'" },
					],
				},
			},
		).model;
		const warnings: string[] = [];
		const diff = await comparePgDatabaseSchema(adapter, model, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
			onExpressionCanonicalizationWarning: ({ message }) =>
				warnings.push(message),
		});
		expect(warnings).toEqual([]);
		const read = diff.changes.map(({ kind, meta }) => [
			kind,
			(meta?.index as { where?: string } | undefined)?.where ??
				(meta?.default as { sql?: string } | undefined)?.sql ??
				(meta?.check as { expression?: string } | undefined)?.expression,
		]);
		expect(read).toEqual([
			['alter_column_auto_increment', undefined],
			['alter_column_type', undefined],
			['alter_column_type', undefined],
			['alter_column_default', "'{}'::jsonb"],
			['create_index', "(notes ? 'key'::text)"],
			['drop_index', '(notes IS NOT NULL)'],
			['drop_check_constraint', 'CHECK ((id <> 1))'],
			['add_check_constraint', "CHECK ((id <> '4294967296'::bigint))"],
			['alter_column_auto_increment', undefined],
			['alter_column_type', undefined],
			['drop_check_constraint', 'CHECK ((id <> 1))'],
			['add_check_constraint', 'CHECK ((id <> 0))'],
		]);
	});

	it('canonicalizes CHECK constraints inside a mixed-case database schema under snake_case dbCasing', async () => {
		const tenantSchema = 'tenantOne';
		await dropSchema(tenantSchema);
		await createSchema(tenantSchema);
		try {
			await pool.query(`
					CREATE TYPE "tenantOne".status AS ENUM ('queued', 'done')
				`);
			await pool.query(`
					CREATE TABLE "tenantOne".jobs (
						id integer PRIMARY KEY,
						state "tenantOne".status NOT NULL,
						CONSTRAINT jobs_state_check CHECK (state = 'queued')
					)
				`);
			const desired = new ModelIRImpl(
				new Map<string, TableIR>([
					[
						'jobs',
						{
							name: 'jobs',
							columns: [
								makeCol('id'),
								{ name: 'state', type: 'string', nullable: false },
							],
							primaryKey: 'id',
							foreignKeys: [],
							indexes: [],
							checkConstraints: [
								{ name: 'jobs_state_check', expression: "state = 'queued'" },
							],
						},
					],
				]),
				new Map(),
				new Map([
					[
						'status',
						{
							name: 'status',
							values: ['queued', 'done'],
							schema: tenantSchema,
						},
					],
				]),
			);

			const diff = await comparePgDatabaseSchema(adapter, desired, {
				schema: tenantSchema,
				dbCasing: 'snake_case',
				ignoreUnmanagedExtensions: true,
				requireExpressionCanonicalization: true,
			});

			expect(diff.changes).toEqual([]);
		} finally {
			await dropSchema(tenantSchema);
		}
	});

	it('uses dbCasing loaded from a generated schema file for snake_case CHECK canonicalization', async () => {
		await pool.query(`
			CREATE TABLE ${SCHEMA}.order_items (
				id integer PRIMARY KEY,
				order_total integer NOT NULL,
				CONSTRAINT order_items_total_check
					CHECK (order_total >= 0 AND order_total IS NOT DISTINCT FROM order_total)
			)
		`);

		const tmpDir = mkdtempSync(join(process.cwd(), '.tmp-check-loader-'));
		try {
			const schemaPath = join(tmpDir, 'dbsp.schema.ts');
			writeFileSync(
				schemaPath,
				`
					import { schema } from '@dbsp/core';

					export const dbSchema = schema({
						orderItems: {
							id: { type: 'integer', primaryKey: true },
							orderTotal: 'integer',
						},
					}, {
						orderItems: {
							checkConstraints: [
								{
									name: 'order_items_total_check',
									expression: 'order_total >= 0 AND order_total IS NOT DISTINCT FROM order_total',
								},
							],
						},
					});

					export default dbSchema;
					export const dbCasing = 'snake_case' as const;
				`,
				'utf8',
			);

			const loaded = await loadSchema(schemaPath);
			const dbCasing = loaded.dbCasing;
			expect(dbCasing).toBe('snake_case');
			if (dbCasing === undefined) {
				throw new Error('expected generated schema to export dbCasing');
			}
			const warnings: string[] = [];
			const first = await comparePgDatabaseSchema(adapter, loaded.model, {
				schema: SCHEMA,
				dbCasing,
				ignoreUnmanagedExtensions: true,
				onWarning: (message) => warnings.push(message),
			});
			const second = await comparePgDatabaseSchema(adapter, loaded.model, {
				schema: SCHEMA,
				dbCasing,
				ignoreUnmanagedExtensions: true,
				onWarning: (message) => warnings.push(message),
			});

			expect(warnings).toEqual([]);
			expect(first.changes).toEqual([]);
			expect(second.changes).toEqual([]);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	describe('expressions of several tables sent together (#1950)', () => {
		/** The suite can also run with every statement sent alone, as before. */
		const SENT_ALONE = 'DBSP_TEST_WITHOUT_GROUPS';
		const itGrouped = it.skipIf(process.env[SENT_ALONE] === '1');

		const authored = "status IN ('open', 'closed')";
		const once =
			"((status)::text = ANY ((ARRAY['open'::character varying, 'closed'::character varying])::text[]))";

		type IndexText = { readonly where?: string; readonly expression?: string };

		interface TableInput {
			readonly checks?: Readonly<Record<string, string>>;
			readonly predicates?: Readonly<Record<string, string>>;
			readonly defaults?: Readonly<Record<string, string>>;
			readonly types?: Readonly<Record<string, ColumnIR['type']>>;
			readonly dbTypes?: Readonly<Record<string, string>>;
			readonly autoIncrement?: string;
			readonly parent?: string;
			readonly index?: true;
		}

		function modelOf(
			inputs: Readonly<Record<string, TableInput>>,
			sequences: readonly string[] = [],
		): ModelIR {
			return new ModelIRImpl(
				new Map(
					Object.entries(inputs).map(([name, input]): [string, TableIR] => {
						const types = {
							id: 'integer',
							status: 'string',
							amount: 'integer',
							...input.types,
						} as Record<string, ColumnIR['type']>;
						return [
							name,
							{
								name,
								columns: Object.entries(types).map(([column, type]) => ({
									...makeCol(column, type),
									...(input.dbTypes?.[column] === undefined
										? {}
										: { originalDbType: input.dbTypes[column] }),
									...(input.autoIncrement === column
										? { autoIncrement: true }
										: {}),
									...(input.defaults?.[column] === undefined
										? {}
										: { default: { sql: input.defaults[column] } }),
								})),
								primaryKey: 'id',
								foreignKeys:
									input.parent === undefined
										? []
										: [
												{
													name: `${name}_amount_fkey`,
													columns: ['amount'],
													references: { table: input.parent, columns: ['id'] },
												},
											],
								indexes: [
									...Object.entries(input.predicates ?? {}).map(
										([index, where]) => ({
											name: index,
											columns: ['id'],
											where,
										}),
									),
									...(input.index
										? [{ name: `${name}_status_index`, columns: ['status'] }]
										: []),
								],
								checkConstraints: Object.entries(input.checks ?? {}).map(
									([check, expression]) => ({ name: check, expression }),
								),
							},
						];
					}),
				),
				new Map(),
				undefined,
				undefined,
				new Map(sequences.map((name) => [name, { name }])),
			);
		}

		const create = async (model: ModelIR) =>
			executeDdl(pool, generateDDL(model, { schemaName: SCHEMA }));

		type Matching = (sql: string, parameters: readonly unknown[]) => boolean;

		interface Session {
			readonly client: pg.PoolClient;
			readonly adapter: ReturnType<typeof createPgAdapter>;
			/** Every query of the connection, in order. */
			readonly sent: string[];
			readonly notices: string[];
			/**
			 * Have PostgreSQL answer matching queries with this SQLSTATE, or the
			 * client fail without one.
			 */
			refuse(
				matching: Matching,
				code: string | undefined,
				message?: string,
			): void;
		}

		async function onSession<T>(
			work: (session: Session) => Promise<T>,
			connectionString = process.env.DATABASE_URL!,
		): Promise<T> {
			const own = new pg.Pool({ connectionString, max: 1 });
			const client = await own.connect();
			const sent: string[] = [];
			const notices: string[] = [];
			const refused: {
				matching: Matching;
				code: string | undefined;
				message: string;
			}[] = [];
			client.on('notice', ({ message }) => notices.push(message ?? ''));
			const query = client.query.bind(client) as (
				...args: unknown[]
			) => unknown;
			client.query = ((...args: unknown[]) => {
				const first = args[0] as string | { readonly text: string };
				const sql = typeof first === 'string' ? first : first.text;
				const parameters = (
					Array.isArray(args[1])
						? args[1]
						: ((first as { values?: unknown[] }).values ?? [])
				) as readonly unknown[];
				sent.push(sql);
				const refusal = refused.find(({ matching }) =>
					matching(sql, parameters),
				);
				if (refusal === undefined) return query(...args);
				return refusal.code === undefined
					? Promise.reject(new Error(refusal.message))
					: query(
							`DO $$ BEGIN RAISE EXCEPTION '${refusal.message}' USING ERRCODE = '${refusal.code}'; END $$`,
						);
			}) as typeof client.query;
			try {
				return await work({
					client,
					sent,
					notices,
					adapter: createPgAdapter(client, { borrowedClient: true }),
					refuse: (matching, code, message = `refused with ${code}`) =>
						refused.push({ matching, code, message }),
				});
			} finally {
				client.release(true);
				await own.end();
			}
		}

		const holdsSeveralStatements = (sql: string) =>
			/CREATE TEMP/u.test(sql) && sql.includes(';\n');
		const isGroupedRead = (sql: string) =>
			sql.includes('WITH ORDINALITY AS wanted');
		const isScratch = (sql: string) => /CREATE TEMP/u.test(sql);

		type CompareOptions = Partial<
			Parameters<typeof comparePgDatabaseSchema>[2]
		>;

		/** What a caller sees: the differences, the pairs, the warnings, the error. */
		async function outcome(
			on: Session['adapter'],
			desired: ModelIR,
			options: CompareOptions = {},
		) {
			const warnings: string[] = [];
			const common = {
				schema: SCHEMA,
				ignoreUnmanagedExtensions: true,
				onWarning: (message: string) => {
					warnings.push(message);
				},
				...options,
			};
			try {
				const diff = await comparePgDatabaseSchema(on, desired, common);
				return { changes: diff.changes, matches: diff.matches, warnings };
			} catch (error) {
				const { name, message, table, constraints, column, ...rest } =
					error as Error & Record<string, unknown>;
				const rejected = (
					rest.rejectedPredicates as
						| readonly {
								side: string;
								table: string;
								index: string;
								reason?: unknown;
						  }[]
						| undefined
				)?.map((one) => [
					one.side,
					one.table,
					one.index,
					(one.reason as Error | undefined)?.message,
				]);
				const causes: string[] = [];
				const codes: unknown[] = [];
				for (
					let at = rest.cause ?? (error as Error).cause;
					at instanceof Error;
					at = at.cause
				) {
					causes.push(at.message);
					codes.push((at as { code?: unknown }).code);
				}
				return {
					warnings,
					error: {
						name,
						message,
						code: (error as { code?: unknown }).code,
						table,
						constraints,
						column,
						rejected,
						causes,
						codes,
					},
				};
			}
		}

		async function sentAlone<T>(work: () => Promise<T>): Promise<T> {
			vi.stubEnv(SENT_ALONE, '1');
			try {
				return await work();
			} finally {
				vi.unstubAllEnvs();
			}
		}

		/** Compare on one connection, then again with every statement sent alone. */
		async function bothWays(
			session: Session,
			desired: ModelIR,
			options: CompareOptions = {},
		) {
			const from = session.sent.length;
			const together = await outcome(session.adapter, desired, options);
			const sent = session.sent.slice(from);
			const alone = await sentAlone(() =>
				outcome(session.adapter, desired, options),
			);
			expect(together).toEqual(alone);
			return {
				...together,
				sent,
				sentAlone: session.sent.slice(from + sent.length),
			};
		}

		/** Every expression was sent in these texts, and none of them alone. */
		function expectTexts(sent: readonly string[], texts: number) {
			if (process.env[SENT_ALONE] === '1') return;
			expect(sent.filter(isScratch).map(holdsSeveralStatements)).toEqual(
				Array.from({ length: texts }, () => true),
			);
		}

		const kinds = (result: {
			readonly changes?: readonly { kind: string }[];
		}) => result.changes?.map(({ kind }) => kind).sort();

		/** Event triggers that change four settings of the session, on both events. */
		async function withSettingTriggers<T>(work: () => Promise<T>): Promise<T> {
			const handler = `public.dbsp_1950_change_settings`;
			await pool.query(`
				CREATE FUNCTION ${handler}() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN
					IF current_setting('application_name') <> 'dbsp_1950' THEN RETURN; END IF;
					RAISE NOTICE 'fired %', TG_EVENT;
					PERFORM set_config('TimeZone', 'America/New_York', false),
						set_config('DateStyle', 'SQL, MDY', false),
						set_config('IntervalStyle', 'iso_8601', false),
						set_config('search_path', 'public', false),
						set_config('standard_conforming_strings', 'off', false);
				END $$;
				CREATE EVENT TRIGGER dbsp_1950_end ON ddl_command_end EXECUTE FUNCTION ${handler}();
				CREATE EVENT TRIGGER dbsp_1950_drop ON sql_drop EXECUTE FUNCTION ${handler}()`);
			try {
				return await work();
			} finally {
				await pool.query(`
					DROP EVENT TRIGGER IF EXISTS dbsp_1950_end;
					DROP EVENT TRIGGER IF EXISTS dbsp_1950_drop;
					DROP FUNCTION IF EXISTS ${handler}()`);
			}
		}

		const FOUR_SETTINGS = `SELECT current_setting('TimeZone') AS zone,
			current_setting('DateStyle') AS dates, current_setting('IntervalStyle') AS intervals,
			current_setting('search_path') AS path, current_setting('standard_conforming_strings') AS strings,
			pg_backend_pid() AS pid`;

		describe('the number of queries of an up-to-date schema', () => {
			const upToDate = (tables: number, list: string, flag: string) => {
				const names = Array.from({ length: tables }, (_, at) => `orders_${at}`);
				return modelOf(
					Object.fromEntries(
						names.map((name, at): [string, TableInput] => [
							name,
							{
								parent: names[(at + 1) % tables]!,
								index: true,
								types: { flag: 'boolean' },
								checks: {
									[`${name}_amount_check`]: 'amount >= 0',
									[`${name}_status_check`]: list,
								},
								defaults: { amount: '1 + 1', flag },
								predicates: {
									[`${name}_status_partial`]: list,
									[`${name}_amount_partial`]: 'amount > 10',
								},
							},
						]),
					),
					names.map((name) => `${name}_numbers`),
				);
			};
			const flag = "('a'::varchar IN ('a', 'b'))";
			const flagOnce =
				"(('a'::character varying)::text = ANY ((ARRAY['a'::character varying, 'b'::character varying])::text[]))";

			async function queries(
				tables: number,
				live: readonly [string, string],
			): Promise<number> {
				await dropSchema(SCHEMA);
				await createSchema(SCHEMA);
				await create(upToDate(tables, ...live));
				return onSession(async ({ client, adapter: on, sent }) => {
					await client.query("SET application_name = 'dbsp_1950'");
					const from = sent.length;
					const result = await outcome(on, upToDate(tables, authored, flag));
					expect(result).toMatchObject({ changes: [], warnings: [] });
					return sent.length - from;
				});
			}

			itGrouped('is the same for 2 and for 12 tables', async () => {
				const two = await queries(2, [authored, flag]);
				expect(await queries(12, [authored, flag])).toBe(two);
				expect(two).toBeLessThanOrEqual(60);
			});

			itGrouped('is the same when the expressions are read back', async () => {
				const two = await queries(2, [once, flagOnce]);
				expect(await queries(12, [once, flagOnce])).toBe(two);
				expect(two).toBeLessThanOrEqual(60);
			});

			itGrouped('is the same under event triggers', () =>
				withSettingTriggers(async () => {
					const two = await queries(2, [once, flagOnce]);
					expect(await queries(12, [once, flagOnce])).toBe(two);
					expect(two).toBeLessThanOrEqual(60);
				}),
			);

			itGrouped(
				'grows by at most four queries per table when one CHECK is always refused',
				async () => {
					const measure = async (tables: number) => {
						await dropSchema(SCHEMA);
						await createSchema(SCHEMA);
						const inputs = (refused: boolean, list: string) =>
							modelOf(
								Object.fromEntries(
									Array.from({ length: tables }, (_, at) => [
										`orders_${at}`,
										{
											checks: {
												[`orders_${at}_check`]:
													at === 0
														? refused
															? 'missing_function(amount) > 0'
															: 'amount > 0'
														: at === 1
															? list
															: 'amount > 0',
											},
										},
									]),
								),
							);
						await create(inputs(false, once));
						return onSession(async (session) => {
							const result = await bothWays(session, inputs(true, authored));
							expect(kinds(result)).toEqual([
								'add_check_constraint',
								'drop_check_constraint',
							]);
							expect(result.warnings).toEqual([
								expect.stringContaining(
									'CHECK constraint "orders_0_check" on table "orders_0"',
								),
							]);
							return [result.sent.length, result.sentAlone.length] as const;
						});
					};
					const [one, oneAlone] = await measure(1);
					const [two, twoAlone] = await measure(2);
					const [twelve, twelveAlone] = await measure(12);
					// Under an event trigger, which some extensions install, the settings
					// are read once and put back after each statement.
					const { rows } = await pool.query(
						"SELECT 1 FROM pg_event_trigger WHERE evtenabled <> 'D'",
					);
					expect({
						alone: [oneAlone, twoAlone, twelveAlone],
						together: [one, two, twelve],
					}).toEqual(
						rows.length === 0
							? { alone: [48, 96, 306], together: [53, 78, 118] }
							: { alone: [50, 103, 333], together: [55, 80, 120] },
					);
					expect(two).toBeLessThan(twoAlone);
					expect(twelve).toBeLessThan(twelveAlone);
					expect(twelve - two).toBeLessThanOrEqual(40);
				},
			);
		});

		it('keeps for each table its own rendering of one CHECK text', () =>
			onSession(async (session) => {
				const text = "status <> 'x'";
				const inputs = (first: string, second: string) =>
					modelOf({
						orders: { checks: { orders_check: first } },
						items: {
							types: { status: 'text' },
							checks: { items_check: second },
						},
					});
				await create(inputs(text, text));
				const same = await bothWays(session, inputs(text, text));
				expect(same).toMatchObject({ changes: [], warnings: [] });
				const changed = await bothWays(session, inputs(text, "status <> 'y'"));
				const check = (value: string) => ({
					check: { expression: `CHECK ((status <> '${value}'::text))` },
				});
				expect(changed.changes).toMatchObject([
					{ kind: 'drop_check_constraint', table: 'items', meta: check('x') },
					{ kind: 'add_check_constraint', table: 'items', meta: check('y') },
				]);
				expectTexts(same.sent, 1);
			}));

		it('reads a live CHECK again at the next comparison', () =>
			onSession(async ({ adapter: on }) => {
				const desired = modelOf({
					orders: { checks: { orders_check: 'amount > 0' } },
					items: { checks: { items_check: 'amount > 0' } },
				});
				await create(desired);
				expect(kinds(await outcome(on, desired))).toEqual([]);
				await pool.query(`
					ALTER TABLE ${SCHEMA}.items DROP CONSTRAINT items_check,
						ADD CONSTRAINT items_check CHECK (amount > 1)`);
				expect(kinds(await outcome(on, desired))).toEqual([
					'add_check_constraint',
					'drop_check_constraint',
				]);
			}));

		it('keeps semicolons inside the expressions that hold them', () =>
			onSession(async (session) => {
				const desired = modelOf({
					orders: {
						checks: {
							orders_dollar_check: 'status <> $q$;$q$',
							orders_escape_check: "status <> E'\\';'",
							orders_amount_check: 'amount > 0',
						},
						defaults: { status: "'a' || 'b'" },
						predicates: { orders_semicolon_index: 'status <> $q$;$q$' },
					},
					items: { checks: { items_check: 'amount > 0' } },
				});
				await create(desired);
				const result = await bothWays(session, desired);
				expect(result).toMatchObject({ changes: [], warnings: [] });
				expectTexts(result.sent, 1);
			}));

		it('matches expressions by name, not by order', () =>
			onSession(async (session) => {
				const input = (first: string, second: string): TableInput => ({
					checks: { a_check: first, b_check: second },
					defaults: { status: "'a' || 'b'", amount: '1 + 1' },
					predicates: { a_index: 'amount > 1', b_index: 'amount > 2' },
				});
				await create(modelOf({ orders: input('amount > 3', 'amount > 4') }));
				const reversed: TableInput = {
					checks: { b_check: 'amount > 4', a_check: 'amount > 3' },
					defaults: { amount: '1 + 1', status: "'a' || 'b'" },
					predicates: { b_index: 'amount > 2', a_index: 'amount > 1' },
				};
				const { tables } = modelOf({ orders: reversed });
				const orders = tables.get('orders')!;
				const otherOrder = new ModelIRImpl(
					new Map([
						['orders', { ...orders, columns: [...orders.columns].reverse() }],
					]),
					new Map(),
				);
				expect(kinds(await bothWays(session, otherOrder))).toEqual([]);
				const exchanged = await bothWays(
					session,
					modelOf({ orders: input('amount > 4', 'amount > 3') }),
				);
				expect(
					exchanged.changes?.map(({ kind, details }) => `${kind}: ${details}`),
				).toEqual([
					'drop_check_constraint: Drop CHECK constraint "a_check" (expression changed)',
					'add_check_constraint: Add CHECK constraint "a_check" CHECK ((amount > 4))',
					'drop_check_constraint: Drop CHECK constraint "b_check" (expression changed)',
					'add_check_constraint: Add CHECK constraint "b_check" CHECK ((amount > 3))',
				]);
			}));

		it('pairs two indexes whose predicates were exchanged', () =>
			onSession(async (session) => {
				const input = (first: string, second: string, option: string) =>
					modelOf({
						orders: { predicates: { a_index: first, b_index: second } },
						items: {
							predicates: { items_index: 'amount > 0' },
							checks: { items_check: `CHECK (amount > 0)${option}` },
						},
					});
				await create(input('amount > 1', 'amount > 2', ' NO INHERIT'));
				const result = await bothWays(
					session,
					input('amount > 2', 'amount > 1', ''),
				);
				expect(result.changes?.map(({ kind, table }) => [kind, table])).toEqual(
					[
						['drop_check_constraint', 'items'],
						['add_check_constraint', 'items'],
					],
				);
				expect(
					result.matches?.indexes.map(({ declared, live }) => [
						declared.name,
						live.name,
					]),
				).toEqual([
					['a_index', 'b_index'],
					['b_index', 'a_index'],
					['items_index', 'items_index'],
				]);
				expectTexts(result.sent, 2);
			}));

		it('reports only the text that no second reading makes equal', () =>
			onSession(async (session) => {
				await create(
					modelOf({
						orders: {
							checks: { a_check: once, b_check: 'amount > 1' },
						},
						items: { checks: { items_check: once } },
					}),
				);
				const refused: string[] = [];
				session.refuse((sql) => {
					const reads = /CREATE TEMP VIEW[^;]*amount > 2/u.test(sql);
					if (reads) refused.push(sql);
					return reads;
				}, '42601');
				const result = await bothWays(
					session,
					modelOf({
						orders: { checks: { a_check: authored, b_check: 'amount > 2' } },
						items: { checks: { items_check: authored } },
					}),
				);
				expect(
					result.changes?.map(({ kind, details }) => `${kind}: ${details}`),
				).toEqual([
					'drop_check_constraint: Drop CHECK constraint "b_check" (expression changed)',
					'add_check_constraint: Add CHECK constraint "b_check" CHECK ((amount > 2))',
				]);
				expect(refused.some((sql) => !holdsSeveralStatements(sql))).toBe(true);
			}));

		it('names the refused CHECK and leaves the transaction of the caller usable', () =>
			onSession(async (session) => {
				const inputs = (check: string, last: string) =>
					modelOf({
						orders: { checks: { orders_check: once } },
						items: { checks: { items_check: check } },
						parts: { checks: { parts_check: last } },
					});
				await create(inputs('amount > 0', 'amount > 0'));
				const { client } = session;
				await client.query(`SET search_path = ${SCHEMA}, public`);
				await client.query('BEGIN');
				await client.query('CREATE TEMP TABLE kept (id integer)');
				const desired = inputs('missing_function(amount) > 0', 'amount > 1');
				const result = await bothWays(session, desired);
				expect(result.changes?.map(({ kind, table }) => [kind, table])).toEqual(
					[
						['drop_check_constraint', 'items'],
						['add_check_constraint', 'items'],
						['drop_check_constraint', 'parts'],
						['add_check_constraint', 'parts'],
					],
				);
				expect(result.warnings).toEqual([
					'Could not canonicalize CHECK constraint "items_check" on table "items" with PostgreSQL; falling back to best-effort raw string comparison. Reason: function missing_function(integer) does not exist',
				]);
				if (process.env[SENT_ALONE] !== '1')
					expect(
						result.sent.some(
							(sql) =>
								holdsSeveralStatements(sql) && sql.includes('missing_function'),
						),
					).toBe(true);
				const { rows } = await client.query(`
					SELECT current_setting('search_path') AS path,
						(SELECT array_agg(relname::text) FROM pg_class
						  WHERE relnamespace = pg_my_temp_schema()) AS scratch`);
				expect(rows).toEqual([
					{ path: `${SCHEMA}, public`, scratch: ['kept'] },
				]);
				await client.query('COMMIT');
			}));

		it('names the first refusal of the usual order in strict mode', () =>
			onSession(async (session) => {
				const inputs = (value: string, check: string) =>
					modelOf({
						orders: { defaults: { amount: value } },
						items: { checks: { items_check: check } },
					});
				await create(inputs('1', 'amount > 0'));
				const strict = { requireExpressionCanonicalization: true };
				const both = await bothWays(
					session,
					inputs('missing_default()', 'missing_check(amount)'),
					strict,
				);
				expect(both.error).toMatchObject({
					name: 'CheckConstraintCanonicalizationError',
					table: 'items',
					constraints: ['items_check'],
				});
				const check = await bothWays(
					session,
					inputs('1', 'missing_check(amount)'),
					strict,
				);
				expect(check.error).toMatchObject({
					name: 'CheckConstraintCanonicalizationError',
					message:
						'Could not canonicalize CHECK constraint "items_check" on table "items" with PostgreSQL. Reason: function missing_check(integer) does not exist',
					table: 'items',
					constraints: ['items_check'],
				});
				const one = await bothWays(
					session,
					inputs('missing_default()', 'amount > 0'),
					strict,
				);
				expect(one.error).toMatchObject({
					name: 'ColumnDefaultCanonicalizationError',
					table: 'orders',
					column: 'amount',
				});
			}));

		it('names a default with an unclosed quote when the next table closes it', () =>
			onSession(async (session) => {
				const inputs = (first: string, second: string) =>
					modelOf({
						orders: { defaults: { status: first } },
						items: { defaults: { status: second } },
					});
				await create(inputs("'open'", "'closed'"));
				const result = await bothWays(session, inputs("'open", "closed'"));
				expect(result.error).toMatchObject({
					name: 'ColumnDefaultCanonicalizationError',
					table: 'orders',
					column: 'status',
				});
			}));

		it('names a default with an unclosed quote when the same table closes it', () =>
			onSession(async (session) => {
				const inputs = (first: string, second: string) =>
					modelOf({
						orders: {
							types: { note: 'string' },
							defaults: { status: first, note: second },
						},
					});
				await create(inputs("'open'", "'closed'"));
				const result = await bothWays(session, inputs("'open", "closed'"));
				expect(result.error).toMatchObject({
					name: 'ColumnDefaultCanonicalizationError',
					table: 'orders',
					column: 'status',
				});
			}));

		itGrouped('copies a table once for all its expressions', () =>
			onSession(async (session) => {
				const inputs = (list: string, more: TableInput['types'] = {}) => {
					const input = (name: string): TableInput => ({
						types: { note: 'string', flag: 'boolean', ...more },
						checks: {
							[`${name}_a_check`]: list,
							[`${name}_b_check`]: 'id > 0',
						},
						predicates: {
							[`${name}_a_index`]: list,
							[`${name}_b_index`]: 'amount > 1',
						},
						defaults: { status: "'open'", note: "'a' || 'b'", amount: '1 + 1' },
					});
					return modelOf({ orders: input('orders'), items: input('items') });
				};
				const copies = (sent: readonly string[]) =>
					sent.join('\n').match(/CREATE TEMP TABLE/gu)?.length;
				await create(inputs(once));
				const same = await bothWays(session, inputs(once));
				expect(same).toMatchObject({ changes: [], warnings: [] });
				expect(copies(same.sent)).toBe(2);
				const readBack = await bothWays(session, inputs(authored));
				expect(readBack).toMatchObject({ changes: [], warnings: [] });
				expect(copies(readBack.sent)).toBe(2);
				// A column to add makes the declared table another one than the live table.
				const wider = await bothWays(
					session,
					inputs(authored, { extra: 'integer' }),
				);
				expect(kinds(wider)).toEqual(['add_column', 'add_column']);
				expect(copies(wider.sent)).toBe(4);
				// So does each other change of a column, here of one table.
				for (const [change, back, expected] of [
					['ADD extra integer', 'DROP extra', 'drop_column'],
					[
						'ALTER amount TYPE bigint',
						'ALTER amount TYPE integer',
						'alter_column_type',
					],
					[
						'ALTER note DROP NOT NULL',
						'ALTER note SET NOT NULL',
						'alter_column_nullable',
					],
				]) {
					await pool.query(`ALTER TABLE ${SCHEMA}.orders ${change}`);
					const changed = await bothWays(session, inputs(authored));
					expect([kinds(changed), copies(changed.sent)]).toEqual([
						[expected],
						3,
					]);
					await pool.query(`ALTER TABLE ${SCHEMA}.orders ${back}`);
				}
			}),
		);

		it('compares the other expressions of a table whose CHECK is refused', () =>
			onSession(async (session) => {
				const inputs = (check: string, list: string, last: string) =>
					modelOf({
						orders: {
							types: { flag: 'boolean' },
							checks: { orders_check: check },
							defaults: { flag: list, amount: last },
							predicates: { orders_index: list.replace("'a'", 'status') },
						},
					});
				await create(inputs('amount > 0', "('a' IN ('a', 'b'))", '1'));
				const result = await bothWays(
					session,
					inputs('missing_function(amount)', "('a' IN ('a', 'b'))", '2'),
				);
				expect(
					result.changes?.map(({ kind, column }) => [kind, column]),
				).toEqual([
					['alter_column_default', 'amount'],
					['drop_check_constraint', undefined],
					['add_check_constraint', undefined],
				]);
				expect(result.warnings).toEqual([
					'Could not canonicalize CHECK constraint "orders_check" on table "orders" with PostgreSQL; falling back to best-effort raw string comparison. Reason: function missing_function(integer) does not exist',
				]);
			}));

		it('changes the type of a column in the copy when the model asks for it', () =>
			onSession(async (session) => {
				const inputs = (type: string, check: string) =>
					modelOf({
						orders: {
							types: { data: 'json' },
							dbTypes: { data: type },
							checks: { orders_check: check },
						},
					});
				await create(inputs('json', 'data IS NOT NULL'));
				// Only jsonb has this operator.
				const result = await bothWays(session, inputs('jsonb', "data ? 'a'"));
				expect(result.warnings).toEqual([]);
				expect(kinds(result)).toEqual([
					'add_check_constraint',
					'alter_column_type',
					'drop_check_constraint',
				]);
			}));

		it.each([
			['pg_catalog', []],
			[SCHEMA, ['alter_column_type']],
		])(
			'tells the jsonb type of %s from another one of that name',
			(owner, expected) =>
				onSession(async (session) => {
					await pool.query(`
					CREATE DOMAIN ${SCHEMA}.jsonb AS pg_catalog.jsonb;
					CREATE TABLE ${SCHEMA}.orders (
						id integer PRIMARY KEY,
						status character varying(255) NOT NULL,
						amount integer NOT NULL,
						data ${owner}.jsonb NOT NULL,
						CONSTRAINT orders_check CHECK (amount > 0))`);
					// The other type comes first in the path when the column is built in.
					const path = owner === SCHEMA ? 'public' : `${SCHEMA}, pg_catalog`;
					await session.client.query(`SET search_path = ${path}`);
					const result = await bothWays(
						session,
						modelOf({
							orders: {
								types: { data: 'json' },
								checks: { orders_check: 'amount > 0' },
							},
						}),
					);
					expect(result.warnings).toEqual([]);
					expect(kinds(result)).toEqual(expected);
					// Only the copy of the other type is changed, both ways.
					for (const sent of [result.sent, result.sentAlone])
						expect(sent.some((sql) => / TYPE JSONB/u.test(sql))).toBe(
							owner === SCHEMA,
						);
				}),
		);

		it('compares the CHECK of a table with an integer column that increments', () =>
			onSession(async (session) => {
				await pool.query(`
					CREATE TABLE ${SCHEMA}.orders (
						id serial PRIMARY KEY,
						status character varying(255) NOT NULL,
						amount integer NOT NULL,
						CONSTRAINT orders_check CHECK (amount > 0))`);
				const result = await bothWays(
					session,
					modelOf({
						orders: {
							types: { id: 'number' },
							autoIncrement: 'id',
							checks: { orders_check: 'amount > 0' },
						},
					}),
				);
				expect(result).toMatchObject({ changes: [], warnings: [] });
			}));

		it('leaves the type of a column declared json as it is in the database', () =>
			onSession(async (session) => {
				await pool.query(`
					CREATE EXTENSION citext SCHEMA ${SCHEMA};
					CREATE TABLE ${SCHEMA}.orders (
						id integer NOT NULL PRIMARY KEY,
						status character varying(255) NOT NULL,
						amount integer NOT NULL DEFAULT 1,
						data jsonb NOT NULL DEFAULT '{}',
						plain json NOT NULL DEFAULT '{}',
						named jsonb NOT NULL DEFAULT '{}',
						label ${SCHEMA}.citext NOT NULL DEFAULT 'a')`);
				const result = await bothWays(
					session,
					modelOf({
						orders: {
							types: {
								data: 'json',
								plain: 'json',
								named: 'json',
								label: 'json',
							},
							dbTypes: { named: 'JSONB', label: 'citext' },
							defaults: {
								amount: '1',
								data: "'{}'",
								plain: "'{}'",
								named: "'{}'",
								label: "'a'",
							},
						},
					}),
				);
				expect(result).toMatchObject({ changes: [], warnings: [] });
				expect(
					result.sent
						.concat(result.sentAlone)
						.filter((sql) => / TYPE /u.test(sql)),
				).toEqual([]);
			}));

		it('keeps the authored text of every predicate when one is refused', () =>
			onSession(async (session) => {
				const inputs = (first: string, second: string) =>
					modelOf({
						orders: { predicates: { orders_index: first } },
						items: { predicates: { items_index: second } },
					});
				await create(inputs('amount > 0', 'amount > 0'));
				const result = await bothWays(
					session,
					inputs('amount > 1', 'missing_function(amount)'),
				);
				expect(result.error).toMatchObject({
					name: 'IndexPredicateCanonicalizationError',
					message:
						'PostgreSQL rejected 1 partial-index predicate(s); no migration was emitted. If the predicate uses a function from an extension added by this migration, add that extension in a separate migration before the predicate. Rejected: the declared predicate of index "items_index" on table "items" (function missing_function(integer) does not exist).',
					rejected: [
						[
							'desired',
							'items',
							'items_index',
							'PostgreSQL rejected expression while executing create_partial_index',
						],
						[
							'database',
							'items',
							'items_index',
							'PostgreSQL rejected expression while executing create_partial_index',
						],
						[
							'database',
							'orders',
							'orders_index',
							'PostgreSQL rejected expression while executing create_partial_index',
						],
					],
				});
			}));

		it('still compares the CHECKs of a table to create', () =>
			onSession(async (session) => {
				await pool.query(`CREATE TABLE ${SCHEMA}.orders (id integer)`);
				const desired = modelOf({
					items: {
						checks: {
							items_state_check: `'new'::${SCHEMA}.item_state = 'new'`,
							items_check: 'missing_function(amount)',
						},
					},
				});
				const withEnum = new ModelIRImpl(
					desired.tables as Map<string, TableIR>,
					new Map(),
					new Map([
						['item_state', { name: 'item_state', values: ['new', 'old'] }],
					]),
				);
				const result = await bothWays(session, withEnum, {
					ignoreUnmanagedTables: true,
				} as CompareOptions);
				if (process.env[SENT_ALONE] !== '1')
					expect(result.sent.find(holdsSeveralStatements)).toMatch(
						/item_state = 'new'[\s\S]*missing_function\(amount\)/u,
					);
				expect(kinds(result)).toEqual([
					'add_check_constraint',
					'add_check_constraint',
					'create_enum',
					'create_table',
					'drop_table',
				]);
				expect(result.warnings).toEqual([
					'Could not canonicalize CHECK constraint "items_check" on table "items" with PostgreSQL; falling back to best-effort raw string comparison. Reason: function missing_function(integer) does not exist',
				]);
			}));

		itGrouped('compares one by one when several statements are refused', () =>
			onSession(async (session) => {
				await create(
					modelOf({
						orders: { checks: { orders_check: once } },
						items: { checks: { items_check: 'amount > 1' } },
					}),
				);
				session.refuse(holdsSeveralStatements, '42601');
				const result = await bothWays(
					session,
					modelOf({
						orders: { checks: { orders_check: authored } },
						items: { checks: { items_check: 'amount > 2' } },
					}),
				);
				expect(result.sent.filter(holdsSeveralStatements)).toHaveLength(3);
				expect(result).toMatchObject({ warnings: [] });
				expect(kinds(result)).toEqual([
					'add_check_constraint',
					'drop_check_constraint',
				]);
			}),
		);

		itGrouped(
			'reads one by one when the read of several texts is refused',
			() =>
				onSession(async (session) => {
					await create(
						modelOf({
							orders: { checks: { orders_check: once } },
							items: { checks: { items_check: 'amount > 1' } },
						}),
					);
					session.refuse(isGroupedRead, '42501');
					const result = await bothWays(
						session,
						modelOf({
							orders: { checks: { orders_check: authored } },
							items: { checks: { items_check: 'amount > 2' } },
						}),
					);
					expect(result.sent.some(isGroupedRead)).toBe(true);
					const alone = (sql: string) =>
						!isGroupedRead(sql) && /pg_get_(constraintdef|viewdef)/u.test(sql);
					expect(result.sent.filter(alone)).toEqual(
						result.sentAlone.filter(alone),
					);
					expect(kinds(result)).toEqual([
						'add_check_constraint',
						'drop_check_constraint',
					]);
				}),
		);

		it.each(['42501', '42704'])(
			'reports a read of a live predicate refused with %s',
			(code) =>
				onSession(async (session) => {
					const desired = modelOf({
						orders: { predicates: { orders_index: 'amount > 0' } },
						items: { predicates: { items_index: 'amount > 0' } },
					});
					await create(desired);
					session.refuse(isGroupedRead, '42501', 'grouped read refused');
					session.refuse(
						(sql, [relation]) =>
							sql.startsWith('SELECT pg_catalog.pg_get_expr(ix.indpred') &&
							String(relation).includes(SCHEMA),
						code,
						'live predicate refused',
					);
					const result = await bothWays(session, desired, {
						requireExpressionCanonicalization: true,
					});
					expect(result.error).toMatchObject({
						name: 'error',
						message: 'live predicate refused',
						code,
					});
				}),
		);

		describe('when PostgreSQL stops the text', () => {
			const desired = (list = authored) =>
				modelOf({
					orders: { checks: { a_check: list, b_check: 'amount > 1' } },
					items: { checks: { items_check: 'amount > 0' } },
				});
			/** What the connection sends once PostgreSQL refused this text. */
			const sentAfter = (
				sent: readonly string[],
				refused: (sql: string) => boolean,
			) => sent.slice(sent.findIndex(refused) + 1);
			const isCleanup = (sql: string) =>
				/^(ROLLBACK|RELEASE SAVEPOINT)/u.test(sql);
			const createsViews = (sql: string) => sql.includes('CREATE TEMP VIEW');

			itGrouped.each([
				[
					'a lock timeout',
					'55P03',
					'declared texts',
					3,
					holdsSeveralStatements,
				],
				[
					'a cancellation',
					'57014',
					'declared texts',
					3,
					holdsSeveralStatements,
				],
				['a cancellation', '57014', 'reading back', 2, createsViews],
			] as const)(
				'reports %s (%s) while %s and sends nothing more',
				(_name, code, phase, expressions, text) =>
					onSession(async (session) => {
						await create(desired(once));
						session.refuse(text, code);
						const result = await outcome(session.adapter, desired());
						expect(result.error).toMatchObject({
							message: `PostgreSQL stopped the comparison of expressions (${phase}, ${expressions} expression text(s) to read). Reason: refused with ${code}`,
							causes: [`refused with ${code}`],
							codes: [code],
						});
						const after = sentAfter(session.sent, text);
						expect(after.filter((sql) => !isCleanup(sql))).toEqual([]);
						expect(after.length).toBeGreaterThan(0);
					}),
			);

			itGrouped.each([
				['a cancellation', '57014', 'reading', 6, 0],
				['a cancellation', '57014', 'reading back', 2, 1],
				['an error without a code', undefined, 'reading', 6, 0],
				['an error without a code', undefined, 'reading back', 2, 1],
			] as const)(
				'reports %s (%s) after a refused read while %s',
				(_name, code, phase, expressions, earlierReads) =>
					onSession(async (session) => {
						await create(desired(once));
						const reads = () => session.sent.filter(isGroupedRead).length;
						session.refuse(
							(sql) => isGroupedRead(sql) && reads() > earlierReads,
							'42501',
						);
						session.refuse(
							(sql) =>
								reads() > earlierReads &&
								sql.includes("set_config('search_path'"),
							code,
							'restore stopped',
						);
						const result = await outcome(session.adapter, desired());
						expect(result.error?.name).toBe('ExpressionGroupError');
						expect(result.error?.message).toContain(
							`(${phase}, ${expressions} expression text(s) to read)`,
						);
						expect(result.error?.causes).toEqual([
							'PostgreSQL expression deparse failed and search_path restoration also failed',
						]);
					}),
			);

			itGrouped('reports a failed rollback with its first error', () =>
				onSession(async (session) => {
					await create(desired());
					session.refuse(holdsSeveralStatements, '42601');
					let texts = 0;
					session.refuse((sql) => {
						texts = session.sent.filter(holdsSeveralStatements).length;
						return texts > 0 && sql.startsWith('ROLLBACK TO SAVEPOINT');
					}, 'XX000');
					const result = await outcome(session.adapter, desired());
					expect(result.error).toMatchObject({
						name: 'ExpressionGroupError',
						causes: [
							'PostgreSQL transaction cleanup failed: savepoint cleanup failed after the transaction body failed; the caller transaction may now be in an unknown state: current transaction is aborted, commands ignored until end of transaction block. The original failure is available as cause.',
							'refused with 42601',
						],
						codes: [undefined, '42601'],
					});
					expect(
						sentAfter(session.sent, holdsSeveralStatements).filter(
							(sql) => !isCleanup(sql),
						),
					).toEqual([]);
				}),
			);
		});

		it('gives back the settings that event triggers change', () =>
			onSession(async (session) => {
				const { client, notices } = session;
				await pool.query(`
					CREATE FUNCTION ${SCHEMA}.lower(text) RETURNS integer
						IMMUTABLE LANGUAGE sql AS 'SELECT 1'`);
				await client.query(`SET application_name = 'dbsp_1950'; SET TimeZone = 'Asia/Tokyo';
					SET DateStyle = 'ISO, DMY'; SET IntervalStyle = 'sql_standard';
					SET search_path = ${SCHEMA}, pg_catalog`);
				const inputs = (list: string) =>
					modelOf({
						orders: {
							types: { at: 'timestamp' },
							checks: {
								orders_at_check: "at::timestamptz > '01-02-2026 12:00'",
								orders_status_check: list,
							},
							defaults: { status: "('1 2:03:04'::interval)::text" },
						},
						items: {
							checks: {
								items_check: `pg_catalog.lower(status) = 'a' OR ${list}`,
							},
							predicates: { items_index: 'lower(status) = 1' },
						},
					});
				for (const sql of generateDDL(inputs(once), { schemaName: SCHEMA }))
					await client.query(sql);
				await client.query(
					`ALTER TABLE ${SCHEMA}.items ADD COLUMN removed integer`,
				);
				await withSettingTriggers(async () => {
					const before = (await client.query(FOUR_SETTINGS)).rows;
					const result = await bothWays(session, inputs(authored));
					expect(result.warnings).toEqual([]);
					expect(result.changes).toMatchObject([
						{ kind: 'drop_column', table: 'items', column: 'removed' },
					]);
					expect((await client.query(FOUR_SETTINGS)).rows).toEqual(before);
					expect(new Set(notices)).toEqual(
						new Set(['fired ddl_command_end', 'fired sql_drop']),
					);
					expectTexts(result.sent, 2);
				});
			}));

		it('reads a backslash the same way under any session setting', () =>
			onSession(async (session) => {
				const { client } = session;
				const inputs = (list: string, changed: string) =>
					modelOf({
						orders: {
							checks: {
								orders_check: `status ~ $$\\d+$$ OR ${list}`,
								orders_path_check: 'positive(amount)',
							},
						},
						items: { checks: { items_check: list, items_code_check: changed } },
					});
				await pool.query(`DROP SCHEMA IF EXISTS "odd'name\\here" CASCADE`);
				await client.query(`CREATE SCHEMA "odd'name\\here"`);
				try {
					await client.query(`CREATE FUNCTION "odd'name\\here".positive(integer)
					RETURNS boolean IMMUTABLE LANGUAGE sql AS 'SELECT $1 > 0'`);
					await client.query("SELECT set_config('search_path', $1, false)", [
						`"odd'name\\here", ${SCHEMA}`,
					]);
					for (const sql of generateDDL(inputs(once, 'status ~ $$\\d+$$'), {
						schemaName: SCHEMA,
					}))
						await client.query(sql);
					await client.query("SET application_name = 'dbsp_1950'");
					await client.query('SET standard_conforming_strings = off');
					await withSettingTriggers(async () => {
						const before = (await client.query(FOUR_SETTINGS)).rows;
						const result = await bothWays(
							session,
							inputs(authored, 'status ~ $$\\d+$$'),
						);
						expect(result).toMatchObject({ changes: [], warnings: [] });
						expect((await client.query(FOUR_SETTINGS)).rows).toEqual(before);
						expectTexts(result.sent, 2);
						if (process.env[SENT_ALONE] === '1') return;
						const view = result.sent.findIndex((sql) =>
							sql.includes('CREATE TEMP VIEW'),
						);
						expect(view).toBeGreaterThan(0);
						expect(
							result.sent
								.slice(0, view)
								.filter((sql) => !sql.startsWith('SAVEPOINT'))
								.at(-1),
						).toBe("SET LOCAL standard_conforming_strings TO 'on'");
					});
				} finally {
					await pool.query(`DROP SCHEMA "odd'name\\here" CASCADE`);
				}
			}));

		it('renders a live predicate under the setting of the session', () =>
			onSession(async (session) => {
				const model = modelOf({
					orders: {},
					items: { checks: { items_check: 'amount > 0' } },
				});
				await create(model);
				await pool.query(
					`CREATE INDEX orders_index ON "${SCHEMA}".orders (id) WHERE status ~ '\\d'`,
				);
				await session.client.query('SET standard_conforming_strings = off');
				const result = await bothWays(session, model);
				expect(kinds(result)).toEqual(['drop_index']);
				expect(JSON.stringify(result.changes)).toContain(
					JSON.stringify(String.raw`'\\d'`).slice(1, -1),
				);
			}));

		it('writes a changed backslash as PostgreSQL stores it', () =>
			onSession(async (session) => {
				const inputs = (code: string) =>
					modelOf({
						orders: { checks: { orders_check: 'amount > 0' } },
						items: { checks: { items_check: code } },
					});
				await create(inputs('status ~ $$\\d+$$'));
				await session.client.query("SET application_name = 'dbsp_1950'");
				await withSettingTriggers(async () => {
					const result = await bothWays(session, inputs('status ~ $$\\d$$'));
					expect(result.changes?.map(({ details }) => details)).toEqual([
						'Drop CHECK constraint "items_check" (expression changed)',
						`Add CHECK constraint "items_check" CHECK (((status)::text ~ '\\d'::text))`,
					]);
				});
			}));

		it('reports every kind of difference, live-only texts included', () =>
			onSession(async (session) => {
				await pool.query(`
					SET search_path = ${SCHEMA};
					CREATE TYPE mood AS ENUM ('calm');
					CREATE TYPE old_mood AS ENUM ('old');
					CREATE SEQUENCE kept_numbers INCREMENT 1;
					CREATE SEQUENCE old_numbers;
					CREATE FUNCTION is_open(integer) RETURNS boolean IMMUTABLE LANGUAGE sql AS 'SELECT $1 > 0';
					CREATE TABLE customers (id integer CONSTRAINT pk_customers PRIMARY KEY, other text NOT NULL, note integer NOT NULL);
					CREATE TABLE orders (
						id integer NOT NULL,
						status varchar(255),
						amount smallint NOT NULL DEFAULT 1,
						flag boolean NOT NULL DEFAULT ('a'::varchar IN ('a', 'b')),
						removed integer,
						CONSTRAINT orders_old_fkey FOREIGN KEY (removed) REFERENCES customers (id),
						CONSTRAINT orders_live_check CHECK (is_open(id)),
						CONSTRAINT orders_changed_check CHECK (amount > 0)
					);
					ALTER TABLE orders ADD CONSTRAINT orders_loose_check CHECK (amount > 5) NOT VALID;
					CREATE INDEX orders_live_index ON orders (id) WHERE is_open(id);
					CREATE INDEX orders_changed_index ON orders (id) WHERE amount > 0;
					COMMENT ON TABLE customers IS 'before';
					CREATE POLICY old_policy ON orders USING (true);
					ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
					CREATE TABLE removed_table (id integer);
					RESET search_path`);
				const base = modelOf(
					{
						customers: {},
						orders: {
							types: { amount: 'integer', flag: 'boolean', added: 'text' },
							parent: 'customers',
							checks: {
								orders_changed_check: 'amount > 1',
								orders_loose_check: 'amount > 5',
								orders_new_check: "status <> 'x'",
							},
							defaults: { amount: '2', flag: "'a'::varchar IN ('a', 'c')" },
							predicates: {
								orders_changed_index: 'amount > 1',
								orders_new_index: 'amount > 3',
							},
						},
						items: { checks: { items_check: 'amount > 0' } },
					},
					['kept_numbers', 'new_numbers'],
				);
				const tables = new Map(base.tables);
				tables.set('customers', {
					...tables.get('customers')!,
					columns: [
						makeCol('id'),
						makeCol('other', 'text'),
						makeCol('note', 'text'),
					],
					comment: 'after',
				});
				tables.set('orders', {
					...tables.get('orders')!,
					rlsEnabled: true,
					policies: [
						{ name: 'new_policy', command: 'SELECT', using: 'amount > 0' },
					],
				});
				const desired = new ModelIRImpl(
					tables,
					new Map(),
					new Map([
						['mood', { name: 'mood', values: ['calm', 'glad'] }],
						['new_mood', { name: 'new_mood', values: ['new'] }],
					]),
					undefined,
					new Map([
						['kept_numbers', { name: 'kept_numbers', incrementBy: 2 }],
						['new_numbers', { name: 'new_numbers' }],
					]),
				);
				// Under this path the catalogue names the function without its schema.
				await session.client.query(`SET search_path = ${SCHEMA}`);
				const run = () => bothWays(session, desired);
				const { changes, warnings, matches } = await run();
				const listed = changes?.map(
					({ kind, table, details }) => `${kind} ${table}: ${details}`,
				);
				expect(warnings).toEqual([]);
				const texts = changes?.flatMap(({ kind, meta }) =>
					kind === 'drop_index'
						? [(meta?.index as IndexText | undefined)?.where]
						: kind === 'drop_check_constraint'
							? [(meta?.check as IndexText | undefined)?.expression]
							: [],
				);
				expect(texts).toEqual([
					'(amount > 0)',
					`${SCHEMA}.is_open(id)`,
					'CHECK ((amount > 0))',
					'CHECK (is_open(id))',
				]);
				expect(listed).toEqual([
					"alter_enum_add_value : Add value 'glad' to enum \"mood\" after 'calm'",
					'create_enum : Create enum "new_mood" with values (new)',
					'drop_enum : Drop enum "old_mood"',
					'alter_sequence : Alter sequence "kept_numbers"',
					'create_sequence : Create sequence "new_numbers"',
					'drop_sequence : Drop sequence "old_numbers"',
					'alter_column_type customers: Change type of "note" from integer to text',
					'add_comment customers: Set comment on table "customers"',
					'alter_column_nullable orders: Change nullable of "status" from true to false',
					'alter_column_default orders: Change default of "amount" from 1 to 2',
					"alter_column_default orders: Change default of \"flag\" from (('a'::character varying)::text = ANY ((ARRAY['a'::character varying, 'b'::character varying])::text[])) to (('a'::character varying)::text = ANY ((ARRAY['a'::character varying, 'c'::character varying])::text[]))",
					'add_column orders: Add column "added" (text NOT NULL)',
					'drop_column orders: Drop column "removed"',
					'add_primary_key orders: Add primary key (id)',
					'add_foreign_key orders: Add FK (amount) → customers(id)',
					'drop_foreign_key orders: Drop FK (removed) → customers(id)',
					'create_index orders: Create index on (id)',
					'create_index orders: Create index on (id)',
					'create_index orders: Create automatic foreign-key index idx_orders_amount on (amount)',
					'drop_index orders: Drop index orders_changed_index',
					'drop_index orders: Drop index orders_live_index',
					'drop_check_constraint orders: Drop CHECK constraint "orders_changed_check" (expression changed)',
					'add_check_constraint orders: Add CHECK constraint "orders_changed_check" CHECK ((amount > 1))',
					'validate_constraint orders: Validate CHECK constraint "orders_loose_check"',
					'add_check_constraint orders: Add CHECK constraint "orders_new_check" CHECK (((status)::text <> \'x\'::text))',
					'drop_check_constraint orders: Drop CHECK constraint "orders_live_check"',
					'create_policy orders: Create policy "new_policy" on "orders"',
					'drop_policy orders: Drop policy "old_policy" on "orders"',
					'create_table items: Create table "items" with 3 columns',
					'add_check_constraint items: Add CHECK constraint "items_check" CHECK ((amount > 0))',
					'drop_table removed_table: Drop table "removed_table"',
				]);
				if (process.env[SENT_ALONE] === '1') return;

				session.refuse(holdsSeveralStatements, '42601');
				const refused = await run();
				expect(
					refused.sent.filter(holdsSeveralStatements).length,
				).toBeGreaterThan(0);
				expect(refused).toMatchObject({ changes, warnings, matches });
			}));

		it('sends no text of several statements for a role without temporary tables', async () => {
			const role = uniquePgName('check_canon_1950_no_temp');
			const state = await setupNoTempRole(pool, role, 'no-temp-1950', SCHEMA);
			try {
				const desired = modelOf({
					orders: { checks: { orders_check: authored } },
					items: { checks: { items_check: 'amount > 0' } },
				});
				await executeDdl(
					state.databasePool,
					generateDDL(desired, { schemaName: state.schemaName }),
				);
				if (state.roleToGrantTableRead !== undefined)
					await grantNoTempRoleTableRead(
						state.databasePool,
						state.roleToGrantTableRead,
						state.schemaName,
					);
				await onSession(async (session) => {
					const usual = await bothWays(session, desired, {
						schema: state.schemaName,
					});
					const denied = (check: string, table: string) =>
						expect.stringMatching(
							new RegExp(
								`^Could not canonicalize CHECK constraint "${check}" on table "${table}" with PostgreSQL; .* Reason: permission denied to create temporary tables in database`,
								'u',
							),
						);
					expect(usual.warnings).toEqual([
						denied('orders_check', 'orders'),
						denied('items_check', 'items'),
					]);
					const strict = await bothWays(session, desired, {
						schema: state.schemaName,
						requireExpressionCanonicalization: true,
					});
					expect(strict.error).toMatchObject({
						name: 'CheckConstraintCanonicalizationError',
						message: expect.stringContaining(
							'Could not canonicalize CHECK constraint "orders_check" on table "orders" with PostgreSQL. Reason: permission denied to create temporary tables in database ',
						),
						table: 'orders',
						constraints: ['orders_check'],
					});
					expect(session.sent.some(isScratch)).toBe(true);
					expect(session.sent.some(holdsSeveralStatements)).toBe(false);
				}, state.restrictedDatabaseUrl);
			} finally {
				await cleanupNoTempRole(pool, state);
			}
		});

		itGrouped('refuses a text that ended the transaction', () =>
			onSession(async (session) => {
				const desired = modelOf({
					orders: { checks: { orders_check: 'amount > 0' } },
				});
				await create(desired);
				const query = session.client.query.bind(session.client) as (
					sql: string,
					...rest: unknown[]
				) => Promise<unknown>;
				session.client.query = (async (sql: string, ...rest: unknown[]) => {
					const result = await query(sql, ...rest);
					return Array.isArray(result) && holdsSeveralStatements(sql)
						? result.map((one, at) =>
								at === 1 ? { ...one, command: 'COMMIT' } : one,
							)
						: result;
				}) as typeof session.client.query;
				const { error } = await outcome(session.adapter, desired);
				expect([error?.message, ...(error?.causes ?? [])].join()).toContain(
					'COMMIT',
				);
			}),
		);

		it('refuses a check of several tables with the usual warnings', async () => {
			const physicalOf = (status: string, amount: string) =>
				createPgPhysicalModel({
					mode: 'logical',
					model: modelOf({
						orders: { checks: { orders_check: amount } },
						items: { checks: { items_check: status } },
						parts: { checks: { parts_check: amount } },
					}),
					schema: SCHEMA,
				});
			await migratePg(
				pool,
				{ physical: physicalOf(authored, 'amount > 0') },
				{ mode: 'apply', initialize: 'pristine' },
			);
			const check = async () => {
				const warn = vi.fn();
				setLogger({ warn });
				try {
					const refused = await migratePg(
						pool,
						{ physical: physicalOf('missing(status)', 'missing(amount)') },
						{ mode: 'check' },
					).catch((error: Error) => error.message);
					return { refused, warnings: warn.mock.calls.map(([text]) => text) };
				} finally {
					resetLogger();
				}
			};
			const together = await check();
			expect(together).toEqual({
				refused:
					'converge refuses change drop_check_constraint, add_check_constraint, drop_check_constraint, add_check_constraint, drop_check_constraint, add_check_constraint',
				warnings: [
					['orders', 'integer'],
					['items', 'character varying'],
					['parts', 'integer'],
				].map(
					([table, type]) =>
						`Warning: Could not canonicalize CHECK constraint "${table}_check" on table "${table}" with PostgreSQL; falling back to best-effort raw string comparison. Reason: function missing(${type}) does not exist`,
				),
			});
			expect(await sentAlone(check)).toEqual(together);
		});

		it('checks an adoption one statement at a time once the plan is made', async () => {
			const list = (check: string) =>
				modelOf({
					orders: {
						checks: { orders_check: check },
						predicates: {
							orders_index: check,
							orders_amount_index: 'amount > 0',
						},
					},
					items: { checks: { items_check: check } },
				});
			const physicalOf = (tables: Map<string, TableIR>) =>
				createPgPhysicalModel({
					mode: 'logical',
					model: new ModelIRImpl(tables, new Map()),
					schema: SCHEMA,
				});
			// The schema gets its ledger first: a check does not create one.
			await migratePg(
				pool,
				{ physical: physicalOf(new Map()) },
				{ mode: 'apply', initialize: 'pristine' },
			);
			await create(list(once));
			const physical = physicalOf(
				new Map(
					[...list(authored).tables].map(([name, table]) => [
						name,
						{ ...table, adopt: true },
					]),
				),
			);
			const own = new pg.Pool({ connectionString: process.env.DATABASE_URL! });
			const sent: string[] = [];
			own.on('connect', (client) => {
				const query = client.query.bind(client) as (
					...args: unknown[]
				) => unknown;
				client.query = ((...args: unknown[]) => {
					const first = args[0] as string | { readonly text: string };
					sent.push(typeof first === 'string' ? first : first.text);
					return query(...args);
				}) as typeof client.query;
			});
			try {
				const check = () => migratePg(own, { physical }, { mode: 'check' });
				const checked = await check();
				expect(await sentAlone(check)).toEqual(checked);
				expect(
					checked.kind === 'would-apply'
						? checked.steps.map((step) => [step.kind, step.address?.name])
						: checked,
				).toEqual([
					['adopt_table', 'orders'],
					['adopt_table', 'items'],
					['adopt_index', 'orders_amount_index'],
					['adopt_index', 'orders_index'],
				]);
				sent.length = 0;
				await check();
				const planning = sent.filter(holdsSeveralStatements).length;
				if (process.env[SENT_ALONE] !== '1') expect(planning).toBe(2);
				sent.length = 0;
				const applied = await migratePg(own, { physical }, { mode: 'apply' });
				expect(applied.kind).toBe('applied');
				const planned = sent.findIndex((sql) => /INSERT INTO/u.test(sql));
				expect(planned).toBeGreaterThan(0);
				expect(sent.slice(planned).some(isScratch)).toBe(true);
				expect(sent.slice(planned).some(holdsSeveralStatements)).toBe(false);
				expect(sent.filter(holdsSeveralStatements)).toHaveLength(planning);

				// An older ledger has no record of the index: a check says it is adopted.
				const events = `"${SCHEMA}".dbsp_ledger_event`;
				await pool.query(`
					ALTER TABLE ${events} DISABLE TRIGGER dbsp_ledger_event_immutable;
					DELETE FROM ${events}
					 WHERE address_kind = 'index' AND address_name = 'orders_amount_index';
					ALTER TABLE ${events} ENABLE TRIGGER dbsp_ledger_event_immutable`);
				const missing = await check();
				expect(await sentAlone(check)).toEqual(missing);
				expect(
					missing.kind === 'would-apply'
						? missing.steps.map((step) => [step.kind, step.address?.name])
						: missing,
				).toEqual([['adopt_index', 'orders_amount_index']]);
			} finally {
				await own.end();
			}
		});

		it('still refuses several commands in one raw call of a caller', () =>
			onSession(async ({ adapter: on, client }) => {
				const two = 'SELECT 1; SELECT 2';
				const refusal =
					'dbsp cannot reason about a multi-command raw call inside a transaction it manages.';
				await expect(
					createPgAdapter(client, {
						borrowedClient: true,
						managedTransactions: true,
					}).transaction((tx) => tx.executeRaw(two)),
				).rejects.toThrow(refusal);
				await expect(
					on.withScratchScope((scratch) => scratch.executeRaw(two)),
				).rejects.toThrow(refusal);
				expect((await client.query('SELECT 1 AS one')).rows).toEqual([
					{ one: 1 },
				]);
			}));
	});

	describe('verify command', () => {
		it('names the default that PostgreSQL refuses (#2017)', async () => {
			await pool.query(
				`CREATE TABLE ${SCHEMA}.refused_defaults (id integer PRIMARY KEY, state text DEFAULT 'open')`,
			);
			const { schemaPath, tmpDir } = writeTempSchemaFile(`
import { schema } from '@dbsp/core';

export default schema({
	refused_defaults: {
		id: { type: 'integer', primaryKey: true },
		state: { type: 'text', nullable: true, default: { sql: 'missing_state()' } },
	},
});
			`);
			try {
				const args = [
					'--schema',
					schemaPath,
					'--db',
					process.env.DATABASE_URL!,
					'--schema-name',
					SCHEMA,
				];
				const message =
					'Could not canonicalize the default of column "state" on table "refused_defaults" with PostgreSQL. Reason: function missing_state() does not exist';
				const result = await runVerifyCommand(args);
				expect(result.stderr).toContain(`Error: ${message}`);
				expect(result.exitCode).toBe(1);
				const json = await runVerifyCommand([...args, '--json']);
				expect(json.exitCode).toBe(1);
				expect(JSON.parse(json.stdout)).toEqual({
					status: 'error',
					error: message,
				});
			} finally {
				rmSync(tmpDir, { recursive: true, force: true });
			}
		});

		it('reports no drift when a CHECK differs only by PostgreSQL rendering', async () => {
			const desired = schema(
				{
					jobs: {
						id: { type: 'integer', primaryKey: true },
						status: 'string',
						skipped_at: { type: 'timestamp', nullable: true },
					},
				},
				{
					jobs: {
						checkConstraints: [
							{
								name: 'jobs_status_skipped_check',
								expression:
									"status IS NOT DISTINCT FROM 'skipped' OR (status <> 'skipped' AND skipped_at IS NULL)",
							},
						],
					},
				},
			);
			await executeDdl(
				pool,
				generateDDL(desired.model, { schemaName: SCHEMA }),
			);
			const { schemaPath, tmpDir } = writeTempSchemaFile(`
				import { schema } from '@dbsp/core';

				export const dbSchema = schema(
					{
						jobs: {
							id: { type: 'integer', primaryKey: true },
							status: 'string',
							skipped_at: { type: 'timestamp', nullable: true },
						},
					},
					{
						jobs: {
							checkConstraints: [
								{
									name: 'jobs_status_skipped_check',
									expression:
										"status IS NOT DISTINCT FROM 'skipped' OR (status <> 'skipped' AND skipped_at IS NULL)",
								},
							],
						},
					},
				);

				export default dbSchema;
			`);

			try {
				const result = await runVerifyCommand([
					'--schema',
					schemaPath,
					'--db',
					process.env.DATABASE_URL!,
					'--schema-name',
					SCHEMA,
					'--json',
				]);
				const json = parseVerifyJson(result);

				// The whole point: PostgreSQL re-printed the author's expression, and
				// verify must not call that drift.
				expect(checkIssues(json)).toEqual([]);
				expect(json).toMatchObject({
					schemaTables: ['jobs'],
					dbTables: ['jobs'],
				});
				expect(json).not.toHaveProperty('diff');
				expect(result.stderr).toBe('');
			} finally {
				rmSync(tmpDir, { recursive: true, force: true });
			}
		});

		it('reports genuine CHECK expression drift with the existing JSON shape and exit code', async () => {
			await pool.query(`
				CREATE TABLE ${SCHEMA}.checked_numbers (
					id integer PRIMARY KEY,
					age integer NOT NULL,
					CONSTRAINT checked_numbers_age_check CHECK (age >= 0)
				)
			`);
			const { schemaPath, tmpDir } = writeTempSchemaFile(`
				import { schema } from '@dbsp/core';

				export const dbSchema = schema(
					{
						checked_numbers: {
							id: { type: 'integer', primaryKey: true },
							age: 'integer',
						},
					},
					{
						checked_numbers: {
							checkConstraints: [
								{
									name: 'checked_numbers_age_check',
									expression: 'age > 0',
								},
							],
						},
					},
				);

				export default dbSchema;
			`);

			try {
				const result = await runVerifyCommand([
					'--schema',
					schemaPath,
					'--db',
					process.env.DATABASE_URL!,
					'--schema-name',
					SCHEMA,
					'--json',
				]);
				const json = parseVerifyJson(result);

				expect(json).toMatchObject({
					schemaTables: ['checked_numbers'],
					dbTables: ['checked_numbers'],
					summary: {
						tables: { added: 0, dropped: 0 },
						columns: { added: 0, dropped: 0, altered: 0 },
						constraints: { added: 1, dropped: 1, altered: 0 },
					},
				});
				expect(json).not.toHaveProperty('diff');
				// A real expression change is still drift, reported in the same shape.
				expect(checkIssues(json)).toEqual([
					expect.objectContaining({
						severity: 'warning',
						type: 'missing_check_in_db',
						table: 'checked_numbers',
					}),
					expect.objectContaining({
						severity: 'info',
						type: 'missing_check_in_schema',
						table: 'checked_numbers',
					}),
				]);
			} finally {
				rmSync(tmpDir, { recursive: true, force: true });
			}
		});

		it('falls back to raw CHECK comparison with a warning when the role cannot create temp tables', async () => {
			const desired = schema(
				{
					jobs: {
						id: { type: 'integer', primaryKey: true },
						status: 'string',
						skipped_at: { type: 'timestamp', nullable: true },
					},
				},
				{
					jobs: {
						checkConstraints: [
							{
								name: 'jobs_status_skipped_check',
								expression:
									"status IS NOT DISTINCT FROM 'skipped' OR (status <> 'skipped' AND skipped_at IS NULL)",
							},
						],
					},
				},
			);
			const { schemaPath, tmpDir } = writeTempSchemaFile(`
				import { schema } from '@dbsp/core';

				export const dbSchema = schema(
					{
						jobs: {
							id: { type: 'integer', primaryKey: true },
							status: 'string',
							skipped_at: { type: 'timestamp', nullable: true },
						},
					},
					{
						jobs: {
							checkConstraints: [
								{
									name: 'jobs_status_skipped_check',
									expression:
										"status IS NOT DISTINCT FROM 'skipped' OR (status <> 'skipped' AND skipped_at IS NULL)",
								},
							],
						},
					},
				);

				export default dbSchema;
			`);
			const role = uniquePgName('check_canon_verify_no_temp');
			const password = 'check-canon-verify-no-temp';
			const restrictedSchema = uniquePgName('check_canon_verify_schema');
			let roleState: NoTempRoleState | undefined;

			try {
				roleState = await setupNoTempRole(
					pool,
					role,
					password,
					restrictedSchema,
				);
				await executeDdl(
					roleState.databasePool,
					generateDDL(desired.model, { schemaName: roleState.schemaName }),
				);
				if (roleState.roleToGrantTableRead !== undefined) {
					await grantNoTempRoleTableRead(
						roleState.databasePool,
						roleState.roleToGrantTableRead,
						roleState.schemaName,
					);
				}
				const restrictedDatabaseUrl = roleState.restrictedDatabaseUrl;
				const restrictedPool = new pg.Pool({
					connectionString: restrictedDatabaseUrl,
					max: 1,
				});
				try {
					const identity = await connectionIdentity(restrictedPool);
					expect(identity.can_temp).toBe(false);
					if (roleState.expectedUser !== undefined) {
						expect(identity.current_user).toBe(roleState.expectedUser);
					}
					if (roleState.expectedDatabase !== undefined) {
						expect(identity.database).toBe(roleState.expectedDatabase);
					}
				} finally {
					await restrictedPool.end();
				}
				const result = await runVerifyCommand([
					'--schema',
					schemaPath,
					'--db',
					restrictedDatabaseUrl,
					'--schema-name',
					roleState.schemaName,
					'--json',
				]);
				const json = parseVerifyJson(result);

				expect(result.stderr).toContain(
					'Could not canonicalize CHECK constraint "jobs_status_skipped_check" on table "jobs"',
				);
				expect(result.stderr).toContain(
					'Reason: permission denied to create temporary tables',
				);
				expect(json).toMatchObject({
					schemaTables: ['jobs'],
					dbTables: ['jobs'],
				});
				// It warned and carried on: the raw comparison reports the drift it
				// could not canonicalise away, rather than failing the command.
				expect(checkIssues(json)).toEqual([
					expect.objectContaining({
						severity: 'warning',
						type: 'missing_check_in_db',
						table: 'jobs',
						message: expect.stringContaining('"jobs_status_skipped_check"'),
					}),
					expect.objectContaining({
						severity: 'info',
						type: 'missing_check_in_schema',
						table: 'jobs',
						message: expect.stringContaining('"jobs_status_skipped_check"'),
					}),
				]);
			} finally {
				if (roleState !== undefined) {
					await cleanupNoTempRole(pool, roleState);
				}
				rmSync(tmpDir, { recursive: true, force: true });
			}
		});

		it('compares an index expression as written when the role cannot create temp tables', async () => {
			const desired = makeModel({
				name: 'employees',
				columns: [makeCol('id'), makeCol('name', 'string')],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [
					{
						name: 'employees_name',
						columns: [],
						expressions: ['lower( name )'],
					},
				],
			});
			const state = await setupNoTempRole(
				pool,
				uniquePgName('index_no_temp'),
				'index-no-temp',
				uniquePgName('index_no_temp_schema'),
			);
			const restrictedPool = new pg.Pool({
				connectionString: state.restrictedDatabaseUrl,
				max: 1,
			});
			try {
				await executeDdl(
					state.databasePool,
					generateDDL(desired, { schemaName: state.schemaName }),
				);
				if (state.roleToGrantTableRead !== undefined)
					await grantNoTempRoleTableRead(
						state.databasePool,
						state.roleToGrantTableRead,
						state.schemaName,
					);
				const compare = async (from: pg.Pool) =>
					changeKinds(
						await comparePgDatabaseSchema(createPgAdapter(from), desired, {
							schema: state.schemaName,
						}),
					);
				if (state.roleToDrop !== undefined)
					expect(await compare(state.databasePool)).toEqual([]);
				expect((await compare(restrictedPool)).sort()).toEqual([
					'create_index',
					'drop_index',
				]);
			} finally {
				await restrictedPool.end();
				await cleanupNoTempRole(pool, state);
			}
		});

		it('honours dbCasing exported by the loaded schema', async () => {
			await pool.query(`
				CREATE TABLE ${SCHEMA}.user_profiles (
					id integer PRIMARY KEY,
					display_name varchar(255) NOT NULL
				)
			`);
			const { schemaPath, tmpDir } = writeTempSchemaFile(`
				import { schema } from '@dbsp/core';

				export const dbSchema = schema({
					userProfiles: {
						id: { type: 'integer', primaryKey: true },
						displayName: 'string',
					},
				});

				export default dbSchema;
				export const dbCasing = 'snake_case' as const;
			`);

			try {
				const result = await runVerifyCommand([
					'--schema',
					schemaPath,
					'--db',
					process.env.DATABASE_URL!,
					'--schema-name',
					SCHEMA,
					'--json',
				]);
				const json = parseVerifyJson(result);

				// The schema calls it userProfiles and declares snake_case; the database
				// has user_profiles. verify must reconcile them, not report a drop and
				// an add.
				expect(json).toMatchObject({
					schemaTables: ['userProfiles'],
					dbTables: ['user_profiles'],
					summary: {
						tables: { added: 0, dropped: 0 },
						columns: { added: 0, dropped: 0, altered: 0 },
					},
				});
				expect(checkIssues(json)).toEqual([]);
			} finally {
				rmSync(tmpDir, { recursive: true, force: true });
			}
		});
	});

	it('emits a bare predicate ending in a boolean column named valid intact', async () => {
		await pool.query(`
				CREATE TABLE ${SCHEMA}.valid_flags (
				id integer PRIMARY KEY,
				enabled boolean NOT NULL,
				valid boolean NOT NULL
			)
		`);
		await pool.query(`
			CREATE TABLE ${SCHEMA}.valid_flags_not_valid (
				id integer PRIMARY KEY,
				enabled boolean NOT NULL,
				valid boolean NOT NULL
			)
		`);
		const desired = new ModelIRImpl(
			new Map<string, TableIR>([
				[
					'valid_flags',
					{
						name: 'valid_flags',
						columns: [
							makeCol('id'),
							makeCol('enabled', 'boolean'),
							makeCol('valid', 'boolean'),
						],
						primaryKey: 'id',
						foreignKeys: [],
						indexes: [],
						checkConstraints: [
							{
								name: 'valid_flags_enabled_check',
								expression: 'enabled AND NOT valid',
							},
						],
					},
				],
				[
					'valid_flags_not_valid',
					{
						name: 'valid_flags_not_valid',
						columns: [
							makeCol('id'),
							makeCol('enabled', 'boolean'),
							makeCol('valid', 'boolean'),
						],
						primaryKey: 'id',
						foreignKeys: [],
						indexes: [],
						checkConstraints: [
							{
								name: 'valid_flags_not_valid_enabled_check',
								expression: 'enabled AND NOT valid',
								notValid: true,
							},
						],
					},
				],
			]),
			new Map(),
		);

		const diff = await comparePgDatabaseSchema(adapter, desired, {
			schema: SCHEMA,
			ignoreUnmanagedExtensions: true,
		});
		const statements = generateMigrationSQL(diff, {
			includeDestructive: true,
			schemaName: SCHEMA,
		});

		expect(statements).toHaveLength(2);
		expect(statements[0]).toContain('NOT valid');
		expect(statements[0]).not.toContain('enabled AND)');
		expect(statements[1]).toContain('NOT valid');
		expect(statements[1]).toContain('NOT VALID');
		await executeDdl(pool, statements);
	});

	describe('a CHECK that cannot be canonicalised while the diff adds enum values', () => {
		/**
		 * PostgreSQL cannot use an enum value in the transaction that adds it, and
		 * dbsp applies each migration in one transaction. The refusal must not depend
		 * on how the value is *spelled* in the expression: PostgreSQL refusing to
		 * canonicalise the constraint is the whole signal.
		 */
		beforeEach(async () => {
			await pool.query(
				`CREATE TYPE ${SCHEMA}.status AS ENUM ('queued', 'done')`,
			);
			await pool.query(`
				CREATE TABLE ${SCHEMA}.jobs (
					id integer PRIMARY KEY,
					state ${SCHEMA}.status NOT NULL
				)
			`);
		});

		function desiredWithPendingValue(expression: string): ModelIRImpl {
			return new ModelIRImpl(
				new Map<string, TableIR>([
					[
						'jobs',
						{
							name: 'jobs',
							columns: [
								makeCol('id'),
								// Authored desired schemas usually only know this is a string.
								// The scratch table must borrow the live enum type from introspection.
								{
									name: 'state',
									type: 'string',
									nullable: false,
								},
							],
							primaryKey: 'id',
							foreignKeys: [],
							indexes: [],
							checkConstraints: [{ name: 'jobs_state_check', expression }],
						},
					],
				]),
				new Map(),
				new Map([
					[
						'status',
						{
							name: 'status',
							values: ['queued', 'done', 'pending'],
							schema: SCHEMA,
						},
					],
				]),
			);
		}

		// Every spelling PostgreSQL accepts for the literal. The refusal must not
		// depend on any of them: a scan for the exact text `'pending'` sees the first
		// and misses the rest, which is precisely why there is no scan any more.
		it('refuses only the constraint PostgreSQL rejected, not its innocent sibling', async () => {
			// Two CHECKs on one table: PostgreSQL refuses the first (the enum value does
			// not exist yet) and accepts the second. Canonicalisation is per constraint,
			// so the sibling must keep its canonical form and stay out of the refusal.
			const desired = new ModelIRImpl(
				new Map<string, TableIR>([
					[
						'jobs',
						{
							name: 'jobs',
							columns: [
								makeCol('id'),
								{ name: 'state', type: 'string', nullable: false },
							],
							primaryKey: 'id',
							foreignKeys: [],
							indexes: [],
							checkConstraints: [
								{
									name: 'jobs_state_pending_check',
									expression: 'state = $$pending$$',
								},
								{
									name: 'jobs_state_known_check',
									expression: "state <> 'done'",
								},
							],
						},
					],
				]),
				new Map(),
				new Map([
					[
						'status',
						{
							name: 'status',
							values: ['queued', 'done', 'pending'],
							schema: SCHEMA,
						},
					],
				]),
			);

			const error = await comparePgDatabaseSchema(adapter, desired, {
				schema: SCHEMA,
				ignoreUnmanagedExtensions: true,
			}).catch((error: unknown) => error);

			expect(error).toBeInstanceOf(CheckConstraintNewEnumValueError);
			if (!(error instanceof CheckConstraintNewEnumValueError)) {
				throw new Error('Expected CheckConstraintNewEnumValueError');
			}
			expect(error.constraint).toBe('jobs_state_pending_check');
		});

		it.each([
			['single-quoted', "state = 'pending'"],
			['dollar-quoted', 'state = $$pending$$'],
			['tagged dollar-quoted', 'state = $lit$pending$lit$'],
		])(
			'refuses a %s reference to the added enum value',
			async (_kind, expr) => {
				await expect(
					comparePgDatabaseSchema(adapter, desiredWithPendingValue(expr), {
						schema: SCHEMA,
						ignoreUnmanagedExtensions: true,
					}),
				).rejects.toThrow(CheckConstraintNewEnumValueError);
			},
		);

		it('names the added enum values as candidates, without asserting a cause', async () => {
			const error = await comparePgDatabaseSchema(
				adapter,
				desiredWithPendingValue('state = $$pending$$'),
				{ schema: SCHEMA, ignoreUnmanagedExtensions: true },
			).catch((error: unknown) => error);

			expect(error).toBeInstanceOf(CheckConstraintNewEnumValueError);
			if (!(error instanceof CheckConstraintNewEnumValueError)) {
				throw new Error('Expected CheckConstraintNewEnumValueError');
			}
			expect(error.table).toBe('jobs');
			expect(error.constraint).toBe('jobs_state_check');
			expect(error.addedEnumValues).toEqual([
				{ enumName: `${SCHEMA}.status`, value: 'pending' },
			]);
		});

		it('does not refuse a CHECK that PostgreSQL canonicalises fine', async () => {
			// The same diff still adds 'pending' to the enum, but this constraint uses
			// only values the database already knows, so it canonicalises and applies.
			const diff = await comparePgDatabaseSchema(
				adapter,
				desiredWithPendingValue("state <> 'done'"),
				{ schema: SCHEMA, ignoreUnmanagedExtensions: true },
			);

			expect(changeKinds(diff)).toContain('alter_enum_add_value');
			expect(changeKinds(diff)).toContain('add_check_constraint');
			await executeDdl(
				pool,
				generateMigrationSQL(diff, { schemaName: SCHEMA }) as string[],
			);
		});

		it('executes a canonicalized enum SET DEFAULT without the target schema in the executor path', async () => {
			// Keep the same transaction shape as the preceding CHECK case: the diff
			// adds an enum value while it also emits an expression that PostgreSQL
			// canonicalized successfully. Unlike the CHECK test, this closes the
			// previously unexecuted ALTER COLUMN ... SET DEFAULT path.
			const desired = new ModelIRImpl(
				new Map<string, TableIR>([
					[
						'jobs',
						{
							name: 'jobs',
							columns: [
								makeCol('id'),
								{
									name: 'state',
									type: 'string',
									nullable: false,
									default: 'queued',
								},
							],
							primaryKey: 'id',
							foreignKeys: [],
							indexes: [],
							checkConstraints: [
								{
									name: 'jobs_state_known_check',
									expression: "state <> 'done'",
								},
							],
						},
					],
				]),
				new Map(),
				new Map([
					[
						'status',
						{
							name: 'status',
							values: ['queued', 'done', 'pending'],
							schema: SCHEMA,
						},
					],
				]),
			);

			const diff = await comparePgDatabaseSchema(adapter, desired, {
				schema: SCHEMA,
				ignoreUnmanagedExtensions: true,
			});
			expect(changeKinds(diff)).toEqual(
				expect.arrayContaining([
					'alter_enum_add_value',
					'alter_column_default',
					'add_check_constraint',
				]),
			);
			const defaultChange = diff.changes.find(
				(change) => change.kind === 'alter_column_default',
			);
			expect(defaultChange?.meta?.default).toEqual({
				sql: `'queued'::${SCHEMA}.status`,
			});

			const statements = generateMigrationSQL(diff, { schemaName: SCHEMA });
			expect(statements.join('\n')).toContain(`::${SCHEMA}.status`);
			const executorPool = new pg.Pool({
				connectionString: process.env.DATABASE_URL!,
				max: 1,
			});
			try {
				await executorPool.query('SET search_path TO pg_catalog');
				expect(
					(
						await executorPool.query<{ search_path: string }>(
							'SHOW search_path',
						)
					).rows[0]?.search_path,
				).toBe('pg_catalog');
				await executeDdl(executorPool, statements);
			} finally {
				await executorPool.end();
			}
		});
	});
});
