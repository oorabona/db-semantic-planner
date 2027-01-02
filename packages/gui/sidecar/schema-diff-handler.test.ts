import {
	createPgPhysicalModel,
	type PgRowSecurity,
	type SchemaDiff,
	withRowSecurity,
} from '@dbsp/adapter-pgsql';
import { ModelIRImpl } from '@dbsp/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SchemaDiffComparisonOperation } from './schema-diff-handler.js';

vi.mock('@dbsp/adapter-pgsql', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@dbsp/adapter-pgsql')>();
	return {
		...actual,
		generateMigrationSQL: vi.fn(),
		generateDownSQL: vi.fn(),
	};
});

vi.mock('./connection-manager.js', () => ({
	getConnectionInfo: vi.fn(),
	getPool: vi.fn(),
}));

vi.mock('./schema-loader.js', () => ({
	findSchemaFile: vi.fn(),
	loadSchema: vi.fn(),
	SchemaLoadError: class SchemaLoadError extends Error {
		constructor(message: string) {
			super(message);
			this.name = 'SchemaLoadError';
		}
	},
}));

const { generateDownSQL, generateMigrationSQL } = await import(
	'@dbsp/adapter-pgsql'
);
const { getConnectionInfo } = await import('./connection-manager.js');
const { findSchemaFile, loadSchema, SchemaLoadError } = await import(
	'./schema-loader.js'
);
const { handleSchemaDiff } = await import('./schema-diff-handler.js');

const minimalModel = new ModelIRImpl(
	new Map([
		[
			'users',
			{
				name: 'users',
				columns: [
					{ name: 'id', type: 'integer', nullable: false, primaryKey: true },
				],
				foreignKeys: [],
				indexes: [],
			},
		],
	]),
	new Map(),
);

const emptyDiff = {
	changes: [],
	hasDestructive: false,
	summary: {
		tables: { added: 0, dropped: 0 },
		columns: { added: 0, dropped: 0, altered: 0 },
		indexes: { added: 0, dropped: 0 },
		constraints: { added: 0, dropped: 0, altered: 0 },
	},
} satisfies SchemaDiff;

const diffWithChanges = {
	changes: [
		{
			kind: 'add_column',
			table: 'users',
			column: 'email',
			destructive: false,
			details: 'Add column "email" (text, nullable)',
			meta: { someInternalData: true },
		},
		{
			kind: 'drop_column',
			table: 'users',
			column: 'legacy',
			destructive: true,
			details: 'Drop column "legacy"',
			meta: { anotherMeta: 42 },
		},
	],
	hasDestructive: true,
	summary: {
		tables: { added: 0, dropped: 0 },
		columns: { added: 1, dropped: 1, altered: 0 },
		indexes: { added: 0, dropped: 0 },
		constraints: { added: 0, dropped: 0, altered: 0 },
	},
} satisfies SchemaDiff;

function givenLoadedSchema(dbCasing?: 'snake_case' | 'camelCase' | 'preserve') {
	vi.mocked(findSchemaFile).mockReturnValue('/project/dbsp.schema.ts');
	vi.mocked(loadSchema).mockResolvedValue({
		definition: {},
		model: minimalModel,
		tableNames: ['users'],
		...(dbCasing !== undefined ? { dbCasing } : {}),
	});
}

function comparisonReturning(
	diff: SchemaDiff,
	schema = 'public',
): ReturnType<typeof vi.fn<SchemaDiffComparisonOperation>> {
	return vi
		.fn<SchemaDiffComparisonOperation>()
		.mockResolvedValue(physicalDiff(diff, schema));
}

function physicalDiff(diff: SchemaDiff, schema = 'public') {
	return {
		...diff,
		physical: { schema, fkAutoIndex: true },
	} satisfies Awaited<ReturnType<SchemaDiffComparisonOperation>>;
}

describe('handleSchemaDiff', () => {
	beforeEach(() => {
		vi.resetAllMocks();
	});

	it('uses the completed live comparison seam with push-equivalent options', async () => {
		givenLoadedSchema('snake_case');
		vi.mocked(getConnectionInfo).mockReturnValue({
			database: 'app',
			host: 'localhost',
			port: 5432,
			user: 'app',
			schema: 'tenant_1',
			transport: 'tls',
		});
		const compare = comparisonReturning(emptyDiff);

		const result = await handleSchemaDiff(
			{ connectionId: 'test-conn', schemaPath: '/project' },
			compare,
		);

		expect(compare).toHaveBeenCalledWith(
			'test-conn',
			expect.objectContaining({
				schema: 'tenant_1',
				model: expect.objectContaining({
					tables: expect.objectContaining({ get: expect.any(Function) }),
				}),
			}),
			expect.objectContaining({
				onExpressionCanonicalizationWarning: expect.any(Function),
			}),
		);
		const desired = compare.mock.calls[0]?.[1];
		expect([...desired!.model.tables.entries()]).toEqual([
			['users', minimalModel.tables.get('users')],
		]);
		const options = compare.mock.calls[0]?.[2];
		expect(options).not.toHaveProperty('requireExpressionCanonicalization');
		expect(options).not.toHaveProperty('previouslyAppliedDiff');
		expect(options).not.toHaveProperty('canonicalizeExpressions');
		expect(result.warnings).toEqual([]);
	});

	it('serializes a raw fallback without its diagnostic', async () => {
		givenLoadedSchema();
		const compare: SchemaDiffComparisonOperation = async (
			_connectionId,
			_desired,
			options,
		) => {
			options.onExpressionCanonicalizationWarning?.({
				kind: 'column_default',
				table: 'jobs',
				name: 'state',
				outcome: 'unavailable',
				message:
					'Could not canonicalize the default of column "state" on table "jobs" with PostgreSQL; falling back to verbatim raw comparison. Reason: role app_writer rejected value classified-secret',
				cause: new Error('role app_writer rejected value classified-secret'),
				comparison: 'raw',
			});
			return physicalDiff(emptyDiff);
		};

		const result = await handleSchemaDiff(
			{ connectionId: 'test-conn', schemaPath: '/project' },
			compare,
		);

		expect(result.warnings).toEqual([
			{
				kind: 'column_default',
				table: 'jobs',
				name: 'state',
				outcome: 'unavailable',
				comparison: 'raw',
				message:
					'PostgreSQL could not canonicalize column default jobs.state (unavailable); it was compared as raw text.',
			},
		]);
		const serialized = JSON.stringify(result.warnings);
		expect(serialized).not.toContain('app_writer');
		expect(serialized).not.toContain('classified-secret');
	});

	it('serializes an unpaired default without inferring its cause', async () => {
		givenLoadedSchema();
		const compare: SchemaDiffComparisonOperation = async (
			_connectionId,
			_desired,
			options,
		) => {
			options.onExpressionCanonicalizationWarning?.({
				kind: 'column_default',
				table: 'jobs',
				name: 'state',
				outcome: 'unavailable',
				comparison: 'unpaired',
				side: 'desired',
				message: 'The table is absent from the database',
				cause: new Error('The table is absent from the database'),
			});
			return physicalDiff(emptyDiff);
		};

		const result = await handleSchemaDiff(
			{ connectionId: 'test-conn', schemaPath: '/project' },
			compare,
		);

		expect(result.warnings).toEqual([
			{
				kind: 'column_default',
				table: 'jobs',
				name: 'state',
				outcome: 'unavailable',
				comparison: 'unpaired',
				side: 'desired',
				message:
					'Column default jobs.state had no database default counterpart to compare against.',
			},
		]);
	});

	it('generates schema-qualified SQL after the completed comparison', async () => {
		givenLoadedSchema();
		vi.mocked(getConnectionInfo).mockReturnValue({
			database: 'app',
			host: 'localhost',
			port: 5432,
			user: 'app',
			schema: 'tenant_1',
			transport: 'tls',
		});
		vi.mocked(generateMigrationSQL).mockReturnValue([
			'ALTER TABLE "users" ADD COLUMN "email" text;',
		]);
		vi.mocked(generateDownSQL).mockReturnValue([
			'ALTER TABLE "users" DROP COLUMN "email";',
		]);

		const result = await handleSchemaDiff(
			{ connectionId: 'test-conn', schemaPath: '/project' },
			comparisonReturning(diffWithChanges, 'tenant_1'),
		);

		expect(generateMigrationSQL).toHaveBeenCalledWith(
			physicalDiff(diffWithChanges, 'tenant_1'),
			{
				includeDestructive: false,
			},
		);
		expect(generateDownSQL).toHaveBeenCalledWith(
			expect.objectContaining({
				changes: [diffWithChanges.changes[0]],
			}),
		);
		expect(result.upSQL).toEqual([
			'ALTER TABLE "users" ADD COLUMN "email" text;',
		]);
	});

	it('targets the public schema of the connection', async () => {
		givenLoadedSchema();
		vi.mocked(getConnectionInfo).mockReturnValue({
			database: 'app',
			host: 'localhost',
			port: 5432,
			user: 'app',
			schema: 'public',
			transport: 'tls',
		});
		vi.mocked(generateMigrationSQL).mockReturnValue([]);
		vi.mocked(generateDownSQL).mockReturnValue([]);

		const compare = comparisonReturning(diffWithChanges);
		await handleSchemaDiff(
			{ connectionId: 'test-conn', schemaPath: '/project' },
			compare,
		);

		expect(compare.mock.calls[0]?.[1]).toMatchObject({ schema: 'public' });
		expect(generateMigrationSQL).toHaveBeenCalledWith(
			physicalDiff(diffWithChanges),
			{
				includeDestructive: false,
			},
		);
		expect(generateDownSQL).toHaveBeenCalledWith(
			expect.objectContaining({
				changes: [diffWithChanges.changes[0]],
			}),
		);
	});

	it('excludes destructive changes from the Apply bundle while preserving them in the diff', async () => {
		givenLoadedSchema();
		vi.mocked(generateMigrationSQL).mockReturnValue([
			'ALTER TABLE "users" ADD COLUMN "email" text;',
		]);
		vi.mocked(generateDownSQL).mockReturnValue([]);

		const result = await handleSchemaDiff(
			{ connectionId: 'test-conn', schemaPath: '/project' },
			comparisonReturning(diffWithChanges),
		);

		expect(generateMigrationSQL).toHaveBeenCalledWith(
			physicalDiff(diffWithChanges),
			{
				includeDestructive: false,
			},
		);
		expect(result.upSQL).toEqual([
			'ALTER TABLE "users" ADD COLUMN "email" text;',
		]);
		expect(result.upSQL.join('\n')).not.toContain('DROP COLUMN');
		expect(result.changes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: 'drop_column',
					destructive: true,
				}),
			]),
		);
	});

	it('previews the inverse of the applied non-destructive bundle', async () => {
		givenLoadedSchema();
		const createTable = {
			...emptyDiff,
			changes: [
				{
					kind: 'create_table' as const,
					table: 'orders',
					destructive: false,
					details: 'Create table orders',
				},
				{
					kind: 'drop_table' as const,
					table: 'legacy',
					destructive: true,
					details: 'Drop table legacy',
				},
				{
					kind: 'add_foreign_key' as const,
					table: 'orders_2026',
					destructive: false,
					details: 'Add a key whose name an excluded removal frees',
					meta: { followsDestructiveChange: true },
				},
			],
		} satisfies SchemaDiff;
		vi.mocked(generateMigrationSQL).mockReturnValue([
			'CREATE TABLE "orders" ("id" integer);',
		]);
		vi.mocked(generateDownSQL).mockImplementation((diff, options) => {
			if (options?.includeDestructive === false) return [];
			return diff.changes
				.filter((change) => change.kind === 'create_table')
				.map((change) => `DROP TABLE "${change.table}";`);
		});

		const result = await handleSchemaDiff(
			{ connectionId: 'test-conn', schemaPath: '/project' },
			comparisonReturning(createTable),
		);

		expect(result.downSQL).toEqual(['DROP TABLE "orders";']);
		expect(generateDownSQL).toHaveBeenCalledWith(
			expect.objectContaining({
				changes: [createTable.changes[0]],
			}),
		);
	});

	it('preserves change metadata for the side-by-side diff', async () => {
		givenLoadedSchema();
		vi.mocked(generateMigrationSQL).mockReturnValue([]);
		vi.mocked(generateDownSQL).mockReturnValue([]);

		const result = await handleSchemaDiff(
			{ connectionId: 'test-conn', schemaPath: '/project' },
			comparisonReturning(diffWithChanges),
		);

		expect(result.changes).toEqual([
			expect.objectContaining({ meta: { someInternalData: true } }),
			expect.objectContaining({ meta: { anotherMeta: 42 } }),
		]);
		expect(result.hasDestructive).toBe(true);
	});

	/** The real comparison and SQL, for "users" with the given row-level security. */
	const givenRowSecurity = async () => {
		givenLoadedSchema();
		const actual = await vi.importActual<typeof import('@dbsp/adapter-pgsql')>(
			'@dbsp/adapter-pgsql',
		);
		vi.mocked(generateMigrationSQL).mockImplementation(
			actual.generateMigrationSQL,
		);
		vi.mocked(generateDownSQL).mockImplementation(actual.generateDownSQL);
		const users = (rowSecurity: PgRowSecurity) =>
			createPgPhysicalModel({
				mode: 'logical',
				model: withRowSecurity(
					{ definition: { users: { id: 'integer' } }, model: minimalModel },
					{ users: rowSecurity },
				).model,
				schema: 'public',
			});
		return { compareSchemata: actual.compareSchemata, users };
	};

	it('leaves row-level security as it is in the SQL, and lists what it leaves out', async () => {
		const { compareSchemata, users } = await givenRowSecurity();
		const diff = compareSchemata(
			users({
				enabled: false,
				policies: [
					{ name: 'changed', using: 'id > 1' },
					{ name: 'added', using: 'id > 2' },
				],
			}),
			users({
				policies: [
					{ name: 'changed', using: 'id > 0' },
					{ name: 'removed', using: 'true' },
				],
			}),
		);

		const result = await handleSchemaDiff(
			{ connectionId: 'test-conn', schemaPath: '/project' },
			comparisonReturning(diff),
		);

		expect(result.upSQL).toEqual([
			'CREATE POLICY "added" ON "public"."users" AS PERMISSIVE FOR ALL USING (id > 2);',
		]);
		expect(result.downSQL).toEqual([
			'DROP POLICY IF EXISTS "added" ON "public"."users";',
		]);
		expect(
			result.changes.map(({ details, destructive }) => [details, destructive]),
		).toEqual([
			['Disable RLS on table "users"', true],
			['Drop policy "changed" on "users" (changed)', true],
			['Create policy "changed" on "users"', true],
			['Create policy "added" on "users"', false],
			['Drop policy "removed" on "users"', true],
		]);
		expect(result.hasDestructive).toBe(true);
	});

	it('turns row-level security on in the SQL with a new policy', async () => {
		const { compareSchemata, users } = await givenRowSecurity();
		const diff = compareSchemata(
			users({ policies: [{ name: 'own', using: 'id > 2' }] }),
			users({ enabled: false, policies: [] }),
		);

		const result = await handleSchemaDiff(
			{ connectionId: 'test-conn', schemaPath: '/project' },
			comparisonReturning(diff),
		);

		expect(result.upSQL).toEqual([
			'ALTER TABLE "public"."users" ENABLE ROW LEVEL SECURITY;',
			'CREATE POLICY "own" ON "public"."users" AS PERMISSIVE FOR ALL USING (id > 2);',
		]);
		expect(result.hasDestructive).toBe(false);
	});

	it('rejects a missing schema path before it starts a comparison', async () => {
		await expect(
			handleSchemaDiff({ connectionId: 'test-conn' }),
		).rejects.toThrow('No schema path provided');
	});

	it('rejects a directory with no schema file before it starts a comparison', async () => {
		vi.mocked(findSchemaFile).mockReturnValue(null);
		const compare = comparisonReturning(emptyDiff);

		await expect(
			handleSchemaDiff(
				{ connectionId: 'test-conn', schemaPath: '/empty-project' },
				compare,
			),
		).rejects.toThrow('No schema file found');
		expect(compare).not.toHaveBeenCalled();
	});

	it('propagates schema-load failures', async () => {
		vi.mocked(findSchemaFile).mockReturnValue('/project/dbsp.schema.ts');
		vi.mocked(loadSchema).mockRejectedValue(
			new SchemaLoadError('Invalid schema format'),
		);

		await expect(
			handleSchemaDiff(
				{ connectionId: 'test-conn', schemaPath: '/project' },
				comparisonReturning(emptyDiff),
			),
		).rejects.toThrow('Invalid schema format');
	});

	it('propagates comparison failures', async () => {
		givenLoadedSchema();
		const compare = vi
			.fn<SchemaDiffComparisonOperation>()
			.mockRejectedValue(new Error('Not connected'));

		await expect(
			handleSchemaDiff(
				{ connectionId: 'bad-conn', schemaPath: '/project' },
				compare,
			),
		).rejects.toThrow('Not connected');
	});

	it('lists the foreign-key diagnostics without SQL and renders a validation with the real renderers', async () => {
		const actual = await vi.importActual<typeof import('@dbsp/adapter-pgsql')>(
			'@dbsp/adapter-pgsql',
		);
		vi.mocked(generateMigrationSQL).mockImplementation(
			actual.generateMigrationSQL,
		);
		vi.mocked(generateDownSQL).mockImplementation(actual.generateDownSQL);
		givenLoadedSchema();
		vi.mocked(getConnectionInfo).mockReturnValue({
			database: 'app',
			host: 'localhost',
			port: 5432,
			user: 'app',
			schema: 'tenant_1',
			transport: 'tls',
		});
		const fk = {
			name: 'fk_users_parent_id',
			columns: ['parent_id'],
			references: { table: 'parents', columns: ['id'] },
		};
		const diagnostic = (
			kind: 'foreign_key_not_enforced' | 'foreign_key_name_mismatch',
		) =>
			({
				kind,
				table: 'users',
				destructive: false,
				details: `foreign key live_fk on users: ${kind}`,
				meta: {
					fk,
					liveName: 'live_fk',
					declaredName: 'fk_users_parent_id',
					repair:
						'ALTER TABLE "tenant_1"."users" RENAME CONSTRAINT "live_fk" TO "fk_users_parent_id"',
				},
			}) as const;
		const diffOf = (changes: SchemaDiff['changes']) => ({
			...emptyDiff,
			changes,
			summary: {
				...emptyDiff.summary,
				constraints: { added: 0, dropped: 0, altered: changes.length },
			},
		});

		for (const kind of [
			'foreign_key_not_enforced',
			'foreign_key_name_mismatch',
		] as const) {
			const change = diagnostic(kind);
			const result = await handleSchemaDiff(
				{ connectionId: 'test-conn', schemaPath: '/project' },
				comparisonReturning(diffOf([change]), 'tenant_1'),
			);
			expect(result.changes).toEqual([change]);
			expect(result.upSQL).toEqual([]);
			expect(result.downSQL).toEqual([]);
		}

		const validation = await handleSchemaDiff(
			{ connectionId: 'test-conn', schemaPath: '/project' },
			comparisonReturning(
				diffOf([
					{
						kind: 'validate_constraint',
						table: 'users',
						destructive: false,
						details: 'Validate FK constraint fk_users_parent_id',
						meta: { fk },
					},
				]),
				'tenant_1',
			),
		);
		expect(validation.upSQL).toEqual([
			'ALTER TABLE "tenant_1"."users" VALIDATE CONSTRAINT "fk_users_parent_id";',
		]);
	});

	it.each([
		{ kind: 'partition_change', destructive: true },
		{ kind: 'enum_value_removal', destructive: true },
		{ kind: 'undeclared_partition', destructive: false },
	] as const)(
		'lists $kind with its details and renders the rest',
		async ({ kind, destructive }) => {
			const actual = await vi.importActual<
				typeof import('@dbsp/adapter-pgsql')
			>('@dbsp/adapter-pgsql');
			vi.mocked(generateMigrationSQL).mockImplementation(
				actual.generateMigrationSQL,
			);
			vi.mocked(generateDownSQL).mockImplementation(actual.generateDownSQL);
			givenLoadedSchema();
			const diagnostic = {
				kind,
				table: 'events',
				destructive,
				details: 'why PostgreSQL cannot do it',
			};
			const nullable = {
				kind: 'alter_column_nullable',
				table: 'users',
				column: 'email',
				destructive: false,
				details: 'email becomes nullable',
				meta: { nullable: true, oldNullable: false },
			} as const;

			const result = await handleSchemaDiff(
				{ connectionId: 'test-conn', schemaPath: '/project' },
				comparisonReturning({ ...emptyDiff, changes: [diagnostic, nullable] }),
			);

			expect(result.changes).toEqual([diagnostic, nullable]);
			expect(result.upSQL).toEqual([
				'ALTER TABLE "public"."users" ALTER COLUMN "email" DROP NOT NULL;',
			]);
			expect(result.downSQL).toEqual([
				'ALTER TABLE "public"."users" ALTER COLUMN "email" SET NOT NULL;',
			]);
		},
	);

	it('lists an extension installed in another schema beside the other statements', async () => {
		const actual = await vi.importActual<typeof import('@dbsp/adapter-pgsql')>(
			'@dbsp/adapter-pgsql',
		);
		vi.mocked(generateMigrationSQL).mockImplementation(
			actual.generateMigrationSQL,
		);
		vi.mocked(generateDownSQL).mockImplementation(actual.generateDownSQL);
		givenLoadedSchema();
		const mismatch = {
			kind: 'extension_schema_mismatch',
			table: '',
			destructive: false,
			details: 'extension "hstore": it is installed in schema "tenant"',
			meta: {
				extension: 'hstore',
				schema: 'managed',
				installedSchema: 'tenant',
			},
		} as const;
		const creation = {
			kind: 'create_extension',
			table: '',
			destructive: false,
			details: 'Create extension "citext"',
			meta: { extension: 'citext', schema: 'managed' },
		} as const;

		const result = await handleSchemaDiff(
			{ connectionId: 'test-conn', schemaPath: '/project' },
			comparisonReturning({ ...emptyDiff, changes: [mismatch, creation] }),
		);
		expect(result.changes).toEqual([mismatch, creation]);
		expect(result.upSQL).toEqual([
			'CREATE EXTENSION IF NOT EXISTS "citext" WITH SCHEMA "managed";',
		]);
		expect(result.downSQL).toEqual(['DROP EXTENSION IF EXISTS "citext";']);
	});

	it('does not generate SQL for an empty diff', async () => {
		givenLoadedSchema();

		const result = await handleSchemaDiff(
			{ connectionId: 'test-conn', schemaPath: '/project' },
			comparisonReturning(emptyDiff),
		);

		expect(result.upSQL).toEqual([]);
		expect(result.downSQL).toEqual([]);
		expect(generateMigrationSQL).not.toHaveBeenCalled();
		expect(generateDownSQL).not.toHaveBeenCalled();
	});
});
