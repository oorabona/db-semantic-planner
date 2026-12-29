import type {
	ComparePgDatabaseSchemaOptions,
	SchemaChange,
	SchemaDiff,
} from '@dbsp/adapter-pgsql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockComparePgsqlDatabaseSchema = vi.hoisted(() => vi.fn());
const mockIntrospect = vi.hoisted(() => vi.fn());
const mockCreateDbConnection = vi.hoisted(() => vi.fn());
const mockCreatePgsqlAdapter = vi.hoisted(() => vi.fn());
const mockLoadSchema = vi.hoisted(() => vi.fn());

vi.mock('@dbsp/adapter-pgsql', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@dbsp/adapter-pgsql')>();
	return {
		...actual,
		comparePgDatabaseSchema: (...args: unknown[]) =>
			mockComparePgsqlDatabaseSchema(...args),
		createPgAdapter: (...args: unknown[]) => mockCreatePgsqlAdapter(...args),
	};
});

vi.mock('../utils/db-utils.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../utils/db-utils.js')>()),
	createDbConnection: (...args: unknown[]) => mockCreateDbConnection(...args),
	redactDbUrl: (url: string) => url,
}));

vi.mock('../utils/schema-loader.js', () => ({
	loadSchema: (...args: unknown[]) => mockLoadSchema(...args),
}));

import { verifyCommand } from './verify.js';

function makeDiff(changes: Partial<SchemaChange>[] = []): SchemaDiff {
	return {
		changes: changes.map((change) => ({
			kind: 'create_table',
			table: 'unknown',
			destructive: false,
			details: '',
			...change,
		})) as SchemaChange[],
		hasDestructive: changes.some((change) => change.destructive === true),
		summary: {
			tables: {
				added: changes.filter((change) => change.kind === 'create_table')
					.length,
				dropped: changes.filter((change) => change.kind === 'drop_table')
					.length,
			},
			columns: { added: 0, dropped: 0, altered: 0 },
			indexes: { added: 0, dropped: 0 },
			constraints: {
				added: changes.filter(
					(change) => change.kind === 'add_check_constraint',
				).length,
				dropped: changes.filter(
					(change) => change.kind === 'drop_check_constraint',
				).length,
				altered: 0,
			},
		},
	};
}

function makeLoadedSchema(dbCasing?: 'snake_case' | 'camelCase' | 'preserve') {
	return {
		model: {
			tables: new Map([
				[
					'userProfiles',
					{ name: 'userProfiles', columns: [], foreignKeys: [], indexes: [] },
				],
				['posts', { name: 'posts', columns: [], foreignKeys: [], indexes: [] }],
			]),
			relations: new Map(),
			getTable: () => undefined,
			getRelation: () => undefined,
			getRelationsFrom: () => [],
			getRelationsTo: () => [],
			isAmbiguous: () => ({ ambiguous: false, options: [] }),
		},
		definition: {},
		tableNames: ['userProfiles', 'posts'],
		...(dbCasing !== undefined ? { dbCasing } : {}),
	};
}

function readStdout(logSpy: ReturnType<typeof vi.spyOn>): string {
	return logSpy.mock.calls
		.map((call: unknown[]) =>
			call.map((value: unknown) => String(value)).join(' '),
		)
		.join('\n');
}

async function runVerify(args: string[] = []): Promise<void> {
	await verifyCommand.parseAsync(
		['--schema', 'dbsp.schema.ts', '--db', 'postgres://localhost/db', ...args],
		{ from: 'user' },
	);
}

describe('verify command live diff integration', () => {
	let adapter: { introspect: (...args: unknown[]) => unknown };
	let loadedSchema: ReturnType<typeof makeLoadedSchema>;
	let pool: { end: ReturnType<typeof vi.fn> };
	let logSpy: ReturnType<typeof vi.spyOn>;
	let warnSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		vi.clearAllMocks();
		adapter = { introspect: (...args: unknown[]) => mockIntrospect(...args) };
		loadedSchema = makeLoadedSchema('snake_case');
		pool = { end: vi.fn().mockResolvedValue(undefined) };
		mockCreateDbConnection.mockResolvedValue({ pool });
		mockCreatePgsqlAdapter.mockReturnValue(adapter);
		mockLoadSchema.mockResolvedValue(loadedSchema);
		mockComparePgsqlDatabaseSchema.mockResolvedValue(makeDiff());
		mockIntrospect.mockResolvedValue({
			tables: new Map([
				['userProfiles', {}],
				['posts', {}],
			]),
		});
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.spyOn(process, 'exit').mockImplementation(((
			code?: string | number | null | undefined,
		) => {
			throw new Error(`process.exit:${code}`);
		}) as typeof process.exit);
		process.exitCode = undefined;
	});

	afterEach(() => {
		vi.restoreAllMocks();
		process.exitCode = undefined;
	});

	it('builds the physical model before live PostgreSQL comparison', async () => {
		mockComparePgsqlDatabaseSchema.mockImplementation(
			async (
				_pool: unknown,
				_desired: unknown,
				options?: ComparePgDatabaseSchemaOptions,
			) => {
				if (options?.canonicalizeExpressions !== false) {
					return makeDiff();
				}
				return makeDiff([
					{
						kind: 'create_table',
						table: 'userProfiles',
						details: 'CREATE TABLE "userProfiles"',
					},
				]);
			},
		);

		await runVerify(['--schema-name', 'tenant_1']);

		expect(readStdout(logSpy)).toContain('Schema matches database');
		expect(process.exitCode).toBe(0);
		expect(mockCreatePgsqlAdapter).toHaveBeenCalledWith(pool);
		expect(mockComparePgsqlDatabaseSchema).toHaveBeenCalledWith(
			adapter,
			expect.objectContaining({
				schema: 'tenant_1',
				model: expect.objectContaining({
					tables: expect.objectContaining({
						size: 2,
						get: expect.any(Function),
					}),
				}),
			}),
			expect.any(Object),
		);
		expect(mockIntrospect).toHaveBeenCalledWith({ schema: 'tenant_1' });
		expect(pool.end).toHaveBeenCalledOnce();
	});

	it('reports drift and preserves the JSON success shape and exit code', async () => {
		mockComparePgsqlDatabaseSchema.mockResolvedValue(
			makeDiff([
				{
					kind: 'create_table',
					table: 'posts',
					details: 'CREATE TABLE "posts"',
				},
			]),
		);
		mockIntrospect.mockResolvedValue({
			tables: new Map([['userProfiles', {}]]),
		});

		await runVerify(['--json']);

		const json = JSON.parse(readStdout(logSpy));
		expect(json).toEqual({
			valid: false,
			issues: [
				{
					severity: 'error',
					type: 'missing_table_in_db',
					table: 'posts',
					message: 'CREATE TABLE "posts"',
				},
			],
			schemaTables: ['userProfiles', 'posts'],
			dbTables: ['userProfiles'],
			summary: {
				tables: { added: 1, dropped: 0 },
				columns: { added: 0, dropped: 0, altered: 0 },
				indexes: { added: 0, dropped: 0 },
				constraints: { added: 0, dropped: 0, altered: 0 },
			},
			hasDestructive: false,
		});
		expect(json).not.toHaveProperty('diff');
		expect(process.exitCode).toBe(1);
		expect(pool.end).toHaveBeenCalledOnce();
	});

	it.each([
		['no issue', [], '✅ Schema matches database', 0],
		['infos', ['drop_column'], 'ℹ️  Schema drift detected (info only)', 0],
		['warnings', ['drop_table'], '⚠️  Schema drift detected (no errors)', 0],
		[
			'infos and warnings',
			['drop_column', 'drop_table'],
			'⚠️  Schema drift detected (no errors)',
			0,
		],
		['errors', ['create_table'], '❌ Schema drift detected', 1],
		[
			'infos and errors',
			['drop_column', 'create_table'],
			'❌ Schema drift detected',
			1,
		],
		[
			'warnings and errors',
			['drop_table', 'create_table'],
			'❌ Schema drift detected',
			1,
		],
		[
			'infos, warnings and errors',
			['drop_column', 'drop_table', 'create_table'],
			'❌ Schema drift detected',
			1,
		],
	] as const)(
		'starts the report with the gravest severity: %s',
		async (_name, kinds, banner, exitCode) => {
			mockComparePgsqlDatabaseSchema.mockResolvedValue(
				makeDiff(kinds.map((kind) => ({ kind }))),
			);

			await runVerify();

			// The report follows the lines that name the schema and the database.
			expect(readStdout(logSpy).split('\n').slice(2, 4)).toEqual(['', banner]);
			expect(process.exitCode).toBe(exitCode);
		},
	);

	it('keeps CHECK-only drift on the existing warning exit path', async () => {
		mockComparePgsqlDatabaseSchema.mockResolvedValue(
			makeDiff([
				{
					kind: 'drop_check_constraint',
					table: 'userProfiles',
					destructive: true,
					details:
						'DROP CHECK constraint "user_profiles_age_check" from "userProfiles"',
				},
				{
					kind: 'add_check_constraint',
					table: 'userProfiles',
					details:
						'ADD CHECK constraint "user_profiles_age_check" to "userProfiles"',
				},
			]),
		);

		await runVerify();

		const stdout = readStdout(logSpy);
		expect(stdout).toContain('Schema drift detected (no errors)');
		expect(stdout).toContain('1 warning(s)');
		expect(stdout).toContain('1 info:');
		expect(process.exitCode).toBe(0);
	});

	it.each([
		['partition_change', 'partition_mismatch', 'warning'],
		['enum_value_removal', 'enum_value_mismatch', 'warning'],
		['enum_value_order', 'enum_value_mismatch', 'warning'],
		['undeclared_partition', 'undeclared_partition', 'info'],
	] as const)('reports %s and exits 0', async (kind, type, severity) => {
		mockComparePgsqlDatabaseSchema.mockResolvedValue(
			makeDiff([{ kind, table: 'posts', details: 'left as it is' }]),
		);

		await runVerify(['--json']);

		expect(JSON.parse(readStdout(logSpy))).toMatchObject({
			valid: true,
			issues: [{ type, severity, table: 'posts', message: 'left as it is' }],
		});
		expect(process.exitCode).toBe(0);
	});

	it('reports an enum reorder as the comparison gives it, without a table', async () => {
		const details = `Cannot reorder enum "stage": the labels that the database and the schema both hold are in the order ('qa', 'dev"test') in the database and ('dev"test', 'qa') in the schema, and PostgreSQL has no statement that moves a label. Write a data migration that replaces the type with one in the declared order; the schema versioning guide shows it for a column with a default and an index`;
		mockComparePgsqlDatabaseSchema.mockResolvedValue(
			makeDiff([
				{ kind: 'enum_value_order', table: '', destructive: true, details },
			]),
		);

		await runVerify(['--json']);
		expect(JSON.parse(readStdout(logSpy)).issues).toEqual([
			{
				type: 'enum_value_mismatch',
				severity: 'warning',
				table: '',
				message: details,
			},
		]);

		logSpy.mockClear();
		await runVerify();
		expect(readStdout(logSpy).split('\n')).toContain(`   ${details}`);
	});

	it.each([
		'enum_value_removal',
		'enum_value_order',
		'partition_change',
		'undeclared_partition',
	] as const)(
		'escapes the catalogue text of %s for the terminal and keeps it raw in JSON',
		async (kind) => {
			const details = 'left \u001b[2J\nas it is';
			mockComparePgsqlDatabaseSchema.mockResolvedValue(
				makeDiff([{ kind, table: 'posts', details }]),
			);

			await runVerify();
			const text = readStdout(logSpy);
			expect(text).toContain('left \\u001b[2J\\nas it is');
			expect(text).not.toContain('\u001b[2J');

			logSpy.mockClear();
			await runVerify(['--json']);
			expect(JSON.parse(readStdout(logSpy)).issues[0].message).toBe(details);
		},
	);

	it('prints live canonicalization warnings without changing JSON stdout', async () => {
		mockComparePgsqlDatabaseSchema.mockImplementation(
			async (
				_pool: unknown,
				_desired: unknown,
				options?: ComparePgDatabaseSchemaOptions,
			) => {
				options?.onExpressionCanonicalizationWarning?.({
					kind: 'check_constraint',
					table: 'user_profiles\n\u001b[2J',
					name: 'age_check',
					constraint: 'age_check',
					message:
						'Could not canonicalize CHECK constraint "user_profiles"."age_check"; falling back to best-effort raw string comparison.',
					cause: new Error('scratch DDL failed'),
				});
				return makeDiff();
			},
		);

		await runVerify(['--json']);

		expect(warnSpy).toHaveBeenCalledWith(
			expect.stringContaining('Could not canonicalize CHECK constraint'),
		);
		expect(warnSpy).toHaveBeenCalledWith(
			expect.stringContaining('user_profiles\\n\\u001b[2J.age_check'),
		);
		const json = JSON.parse(readStdout(logSpy));
		expect(json).toMatchObject({
			valid: true,
			issues: [],
			schemaTables: ['userProfiles', 'posts'],
			dbTables: ['userProfiles', 'posts'],
			hasDestructive: false,
		});
		expect(json).not.toHaveProperty('warnings');
		expect(process.exitCode).toBe(0);
	});
});
