import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPgPhysicalModel, migratePg } from '@dbsp/adapter-pgsql';
import { schema as defineSchema, ref } from '@dbsp/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
	CliFixtures,
	executeCli as execute,
	quoteIdent,
} from './testkit/cli.js';
import { createSchema, getTestPool } from './testkit/index.js';

const fixtures = new CliFixtures('cli_migrate');

function readOnlyDatabaseUrl(databaseUrl: string): string {
	const url = new URL(databaseUrl);
	url.searchParams.set('options', '-c default_transaction_read_only=on');
	return url.toString();
}

function schemaSource(includeExtraIndex = false): string {
	return `import { ModelIRImpl, schema } from '@dbsp/core';
export const dbCasing = 'snake_case';
const base = schema({});
const parent = {
  name: 'cli_migrate_parent',
  columns: [{ name: 'id', type: 'integer', nullable: false }],
  primaryKey: 'id', foreignKeys: [], indexes: ${includeExtraIndex ? "[{ name: 'cli_migrate_parent_extra_index', columns: ['id'] }]" : '[]'},
};
const child = {
  name: 'cliMigrateChild',
  columns: [{ name: 'id', type: 'integer', nullable: false }, { name: 'parent_id', type: 'integer', nullable: false }],
  primaryKey: 'id',
  foreignKeys: [{ columns: ['parent_id'], references: { table: 'cli_migrate_parent', columns: ['id'] } }],
  indexes: [{ name: 'cli_migrate_child_parent_id_index', columns: ['parent_id'] }],
};
export default { ...base, model: new ModelIRImpl(new Map([['cli_migrate_parent', parent], ['cliMigrateChild', child]]), new Map(), new Map()) };
`;
}

function externalOnlySource(): string {
	return `import { ModelIRImpl, schema } from '@dbsp/core';
const base = schema({});
export default { ...base, model: new ModelIRImpl(new Map([['declared_table', { name: 'declared_table', columns: [{ name: 'id', type: 'integer', nullable: false }], primaryKey: 'id', foreignKeys: [], indexes: [] }]]), new Map(), new Map()) };
`;
}

function prepared() {
	return fixtures.prepared(schemaSource());
}

afterEach(() => fixtures.cleanup());

describe('the removal of a column that a kept key includes', () => {
	const employees = (columns: string) =>
		`{ employees: { id: { type: 'integer', primaryKey: true }, area: 'integer', code: ${columns} } }`;
	const source = (body: string, pair: boolean) =>
		`import { schema } from '@dbsp/core';
export default schema(${body}, { employees: { primaryKey: { name: 'e_id' }${pair ? ", uniqueConstraints: [{ name: 'e_pair', columns: ['area', 'code'] }]" : ''} } });
`;

	it.each([
		{
			key: 'the primary key',
			name: 'e_id',
			clause: 'PRIMARY KEY (id)',
			code: "'integer'",
			verifyExit: 0,
			drift: ['key_option_mismatch', 'warning'],
			applyExit: 59,
			applied: 'containment closure is undecidable',
			allowed: 'dependent object constraint e_id on table',
		},
		{
			key: 'a UNIQUE constraint',
			name: 'employees_code_key',
			clause: 'UNIQUE (code)',
			code: "{ type: 'integer', unique: true }",
			verifyExit: 0,
			drift: ['key_option_mismatch', 'warning'],
			applyExit: 59,
			applied: 'containment closure is undecidable',
			allowed: 'dependent object constraint employees_code_key on table',
		},
		{
			key: 'a UNIQUE constraint over several columns',
			name: 'e_pair',
			clause: 'UNIQUE (area, code)',
			code: "'integer'",
			verifyExit: 1,
			drift: ['unique_constraint_mismatch', 'error'],
			applyExit: 29,
			applied: 'generator planning refuses UNIQUE constraint',
			allowed: 'converge refuses UNIQUE constraint "e_pair"',
		},
	])(
		'is refused by every command and changes nothing, for $key',
		async ({
			name,
			clause,
			code,
			verifyExit,
			drift,
			applyExit,
			applied,
			allowed,
		}) => {
			const pair = name === 'e_pair';
			const fixture = await fixtures.prepared(
				source(employees(`${code}, badge: 'integer'`), pair),
			);
			const { databaseUrl, directory, pool, schema, schemaFile } = fixture;
			const cli = (...args: string[]) => {
				const { status, stdout, stderr } = execute(directory, args);
				return { status, output: `${stdout}${stderr}` };
			};
			const db = ['--db', databaseUrl];
			const migrate = ['migrate', './schema.ts', ...db, '--schema', schema];
			expect(cli(...migrate)).toMatchObject({ status: 0 });
			const table = `"${schema}".employees`;
			await pool.query(
				`ALTER TABLE ${table} DROP CONSTRAINT ${name}, ADD CONSTRAINT ${name} ${clause} INCLUDE (badge)`,
			);
			await writeFile(schemaFile, source(employees(code), pair), 'utf8');
			const catalogue = async () =>
				(
					await pool.query(
						`SELECT attname::text AS object FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped
						 UNION ALL SELECT oid || conname || pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = $1::regclass
						 ORDER BY 1`,
						[table],
					)
				).rows;
			const before = await catalogue();
			const model = (
				await import(`${pathToFileURL(schemaFile).href}?${schema}`)
			).default.model;
			const physical = createPgPhysicalModel({
				mode: 'logical',
				model,
				schema,
			});

			const verified = cli(
				...['verify', '-s', './schema.ts', ...db, '--schema-name', schema],
				'--json',
			);
			expect(verified.status, verified.output).toBe(verifyExit);
			expect(
				JSON.parse(verified.output).issues.map(
					({ type, severity }: { type: string; severity: string }) => [
						type,
						severity,
					],
				),
			).toEqual([drift, ['missing_column_in_schema', 'info']]);
			const apply = ['apply', ...db, '--schema-file', './schema.ts'];
			const args = [...apply, '--schema', schema, '--format', 'json'];
			// A plan that exists is accepted, so the refusal is about the column itself.
			const digest = /destructive-plan-accepted:[0-9a-f]{64}/.exec(
				cli(...args, '--dry-run').output,
			)?.[0];
			expect(digest !== undefined).toBe(!pair);
			const answer = cli(
				...args,
				'--yes',
				...(digest === undefined ? [] : ['--accept', digest]),
			);
			expect(answer.output).toContain(applied);
			expect(answer.status).toBe(applyExit);
			expect(cli(...migrate)).toMatchObject({
				status: 74,
				output: expect.stringContaining('converge refuses'),
			});
			const triggers = await pool.query('SELECT evtname FROM pg_event_trigger');
			for (const [options, detail] of [
				[{}, 'converge refuses change drop_column'],
				[
					{
						allowDropColumns: [{ table: 'employees', column: 'badge' }],
						// The image has some: without this, they refuse the removal first.
						allowEventTriggers: triggers.rows.map(({ evtname }) => evtname),
					},
					allowed,
				],
			] as const)
				await expect(
					migratePg(pool, { physical }, { mode: 'apply', ...options }),
				).rejects.toMatchObject({
					refusal: 'unsupported-change',
					detail: expect.stringContaining(detail),
				});
			expect(await catalogue()).toEqual(before);
		},
	);
});

describe('dbsp migrate CLI convergence', { concurrent: false }, () => {
	it.each([
		{ route: 'SDK check after adoption', fresh: false, check: true },
		{ route: 'CLI after adoption', fresh: false, check: false },
		{ route: 'CLI after a fresh install', fresh: true, check: false },
	])(
		'reports no drift through $route with two lookups (#1718)',
		async ({ fresh, check }) => {
			const databaseUrl = process.env.DATABASE_URL;
			if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
			const schema = fixtures.schemaName();
			const pool = await getTestPool();
			await createSchema(schema);
			const tables = {
				parents: { id: { type: 'integer', primaryKey: true } },
				children: {
					id: { type: 'integer', primaryKey: true },
					parent_id: ref('parents', { as: 'parent', onDelete: 'CASCADE' }),
					guardian_id: ref('parents', { as: 'guardian', onDelete: 'CASCADE' }),
				},
			} as const;
			const declaredIndexes = [
				{ name: 'idx_children_parent', columns: ['parent_id'] },
				{ name: 'idx_children_guardian', columns: ['guardian_id'] },
			];
			const declared = defineSchema(tables, {
				children: { indexes: declaredIndexes },
			});
			const physical = (model: ReturnType<typeof defineSchema>['model']) =>
				createPgPhysicalModel({ mode: 'logical', schema, model });
			if (fresh) {
				await expect(
					migratePg(
						pool,
						{ physical: physical(declared.model) },
						{
							initialize: 'pristine',
						},
					),
				).resolves.toMatchObject({ kind: 'applied' });
			} else {
				await pool.query(`
				CREATE TABLE "${schema}".parents (id integer PRIMARY KEY);
				CREATE TABLE "${schema}".children (
					id integer PRIMARY KEY,
					parent_id integer NOT NULL REFERENCES "${schema}".parents(id) ON DELETE CASCADE,
					guardian_id integer NOT NULL REFERENCES "${schema}".parents(id) ON DELETE CASCADE
				);
				CREATE INDEX idx_children_parent_id ON "${schema}".children (parent_id);
				CREATE INDEX idx_children_guardian_id ON "${schema}".children (guardian_id);
			`);
				// Reproduce a legacy adoption ledger with two table records.
				await expect(
					migratePg(
						pool,
						{ physical: physical(defineSchema(tables).model) },
						{
							initialize: 'adopt-existing',
						},
					),
				).resolves.toEqual({
					kind: 'applied',
					applied: ['adopt_table', 'adopt_table'],
				});
			}
			await pool.query(`
				INSERT INTO "${schema}".parents VALUES (1), (3);
				INSERT INTO "${schema}".children VALUES (2,1,3);
			`);
			const indexes = async () =>
				(
					await pool.query(
						`SELECT c.oid::text AS oid, c.relname AS name, pg_get_indexdef(c.oid) AS definition
						FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
						WHERE i.indrelid = $1::regclass ORDER BY c.relname`,
						[`${schema}.children`],
					)
				).rows;
			const ledger = async () =>
				(
					await pool.query(
						`SELECT event_id, address_kind, xmin::text, ctid::text
						FROM "${schema}".dbsp_ledger_event ORDER BY event_id`,
					)
				).rows;
			const beforeIndexes = await indexes();
			const beforeLedger = await ledger();
			expect(beforeIndexes.map(({ name }) => name)).toEqual(
				fresh
					? ['idx_children_guardian', 'idx_children_parent', 'pk_children']
					: [
							'children_pkey',
							'idx_children_guardian_id',
							'idx_children_parent_id',
						],
			);
			if (!fresh) {
				expect(beforeLedger.map((row) => row.address_kind)).toEqual([
					'table',
					'table',
					'table',
					'table',
				]);
			}
			if (check) {
				await expect(
					migratePg(
						pool,
						{
							physical: physical(declared.model),
							existingTableIndexes: 'build-in-transaction',
						},
						{ mode: 'check' },
					),
				).resolves.toEqual({ kind: 'no-drift' });
			} else {
				const directory = await fixtures.directory();
				await writeFile(
					join(directory, 'schema.ts'),
					`
					import { ref, schema } from '@dbsp/core';
					export default schema({
						parents: { id: { type: 'integer', primaryKey: true } },
						children: {
							id: { type: 'integer', primaryKey: true },
							parent_id: ref('parents', { as: 'parent', onDelete: 'CASCADE' }),
							guardian_id: ref('parents', { as: 'guardian', onDelete: 'CASCADE' }),
						},
					}, { children: { indexes: ${JSON.stringify(declaredIndexes)} } });
				`,
				);
				const completed = execute(directory, [
					'migrate',
					'./schema.ts',
					'--db',
					databaseUrl,
					'--schema',
					schema,
					'--format',
					'json',
				]);
				expect(
					completed.status,
					`${completed.stdout}\n${completed.stderr}`,
				).toBe(0);
				expect(JSON.parse(completed.stdout)).toMatchObject({
					outcome: 'no-drift',
					exitCode: 0,
				});
			}
			expect(await indexes()).toEqual(beforeIndexes);
			expect(await ledger()).toEqual(beforeLedger);
			await expect(
				pool.query(`SELECT * FROM "${schema}".children`),
			).resolves.toMatchObject({
				rows: [{ id: 2, parent_id: 1, guardian_id: 3 }],
			});
		},
	);

	it.each(['migrate', 'apply'] as const)(
		'handles a missing recorded index through %s despite a historical lookup (#1718)',
		async (command) => {
			const { databaseUrl, directory, pool, schema } = await prepared();
			const args = [
				'migrate',
				'./schema.ts',
				'--db',
				databaseUrl,
				'--schema',
				schema,
				'--format',
				'json',
			];
			const first = execute(directory, args);
			expect(first.status, `${first.stdout}\n${first.stderr}`).toBe(0);
			const ledger = async () =>
				(
					await pool.query(
						`SELECT event_id, event_kind, address_kind, address_name, xmin::text, ctid::text
					FROM "${schema}".dbsp_ledger_event ORDER BY event_id`,
					)
				).rows;
			const events = await ledger();
			expect(events).toContainEqual(
				expect.objectContaining({
					event_kind: 'observed',
					address_kind: 'index',
					address_name: 'cli_migrate_child_parent_id_index',
				}),
			);
			await pool.query(`
			CREATE INDEX idx_cli_migrate_child_parent_id ON "${schema}".cli_migrate_child(parent_id);
			DROP INDEX "${schema}".cli_migrate_child_parent_id_index;
		`);
			const indexOid = async (name: string) =>
				(
					await pool.query(
						'SELECT pg_catalog.to_regclass($1)::oid::text AS oid',
						[`${schema}.${name}`],
					)
				).rows[0]?.oid;
			const historicalName = 'idx_cli_migrate_child_parent_id';
			const historical = await indexOid(historicalName);
			expect(historical).toBeTruthy();
			if (command === 'migrate') {
				const completed = execute(directory, args);
				expect(
					completed.status,
					`${completed.stdout}\n${completed.stderr}`,
				).toBe(74);
				expect(JSON.parse(completed.stdout)).toMatchObject({
					outcome: 'unsupported-change',
					exitCode: 74,
					changes: [
						{
							kind: 'create_index',
							table: 'cli_migrate_child',
							index: 'cli_migrate_child_parent_id_index',
						},
					],
				});
			} else {
				const completed = execute(directory, [
					'apply',
					'--schema-file',
					'./schema.ts',
					'--db',
					databaseUrl,
					'--schema',
					schema,
					'--dry-run',
					'--format',
					'json',
				]);
				expect(
					completed.status,
					`${completed.stdout}\n${completed.stderr}`,
				).toBe(0);
				expect(JSON.parse(completed.stdout)).toMatchObject({
					outcome: 'dry-run',
					exitCode: 0,
					plan: {
						compareKind: 'transitions',
						persisted: false,
						plan: {
							generator: {
								changes: [
									{
										kind: 'create_index',
										table: 'cli_migrate_child',
										statements: [
											`CREATE INDEX "cli_migrate_child_parent_id_index" ON "${schema}"."cli_migrate_child" ("parent_id");`,
										],
									},
								],
							},
						},
					},
				});
			}
			expect(await indexOid('cli_migrate_child_parent_id_index')).toBeNull();
			expect(await indexOid(historicalName)).toBe(historical);
			expect(await ledger()).toEqual(events);
		},
	);

	it('creates related tables, the declared index and foreign key, then reports no drift', async () => {
		const { databaseUrl, directory, pool, schema } = await prepared();
		const args = [
			'migrate',
			'./schema.ts',
			'--db',
			databaseUrl,
			'--schema',
			schema,
			'--format',
			'json',
		];
		const first = execute(directory, args);
		expect(first.status, `${first.stdout}\n${first.stderr}`).toBe(0);
		expect(JSON.parse(first.stdout)).toMatchObject({
			outcome: 'applied',
			exitCode: 0,
			schema,
		});
		const tables = await pool.query(
			"SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = $1 AND tablename IN ('cli_migrate_parent', 'cli_migrate_child') ORDER BY tablename",
			[schema],
		);
		expect(tables.rows.map((row) => row.tablename)).toEqual([
			'cli_migrate_child',
			'cli_migrate_parent',
		]);
		const index = await pool.query(
			'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND tablename = $2 AND indexname = $3) AS exists',
			[schema, 'cli_migrate_child', 'cli_migrate_child_parent_id_index'],
		);
		expect(index.rows[0]?.exists).toBe(true);
		const foreignKey = await pool.query(
			'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class t ON t.oid = c.conrelid JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = $1 AND t.relname = $2 AND c.contype = $3) AS exists',
			[schema, 'cli_migrate_child', 'f'],
		);
		expect(foreignKey.rows[0]?.exists).toBe(true);
		const second = execute(directory, args);
		expect(second.status, `${second.stdout}\n${second.stderr}`).toBe(0);
		expect(JSON.parse(second.stdout)).toMatchObject({
			outcome: 'no-drift',
			exitCode: 0,
		});
	});

	it('creates a table with the declared name of its key, then changes nothing (#1742)', async () => {
		const { databaseUrl, directory, pool, schema } = await fixtures.prepared(
			`import { schema } from '@dbsp/core';
export default schema({ areas: { id: { type: 'integer', primaryKey: true } } });
`,
		);
		const migrate = () => {
			const completed = execute(directory, [
				'migrate',
				'./schema.ts',
				'--db',
				databaseUrl,
				'--schema',
				schema,
				'--format',
				'json',
			]);
			expect(completed.status, `${completed.stdout}\n${completed.stderr}`).toBe(
				0,
			);
			return JSON.parse(completed.stdout).outcome;
		};
		expect(migrate()).toBe('applied');
		await writeFile(
			join(directory, 'schema.ts'),
			`import { schema } from '@dbsp/core';
export default schema({
	areas: { id: { type: 'integer', primaryKey: true } },
	visits: {
		areaId: { type: 'integer', primaryKey: true },
		day: { type: 'date', primaryKey: true },
	},
}, { visits: { primaryKey: { columns: ['day', 'areaId'], name: 'Visit key' } } });
`,
		);
		expect(migrate()).toBe('applied');
		expect(
			(
				await pool.query(
					`SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
					  WHERE contype = 'p' AND conrelid = $1::regclass`,
					[`"${schema}".visits`],
				)
			).rows,
		).toEqual([
			{ conname: 'Visit key', definition: 'PRIMARY KEY (day, "areaId")' },
		]);
		expect(migrate()).toBe('no-drift');
	});

	it('refuses an uninitialized ledger before creating declared tables', async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const schema = fixtures.schemaName();
		const directory = await fixtures.directory();
		const pool = await getTestPool();
		await createSchema(schema);
		await writeFile(join(directory, 'schema.ts'), schemaSource(), 'utf8');
		const completed = execute(directory, [
			'migrate',
			'./schema.ts',
			'--db',
			databaseUrl,
			'--schema',
			schema,
			'--format',
			'json',
		]);
		expect(completed.status, `${completed.stdout}\n${completed.stderr}`).toBe(
			71,
		);
		expect(JSON.parse(completed.stdout)).toMatchObject({
			outcome: 'ledger-absent',
			exitCode: 71,
		});
		const table = await pool.query('SELECT to_regclass($1) AS table_name', [
			`${schema}.cli_migrate_parent`,
		]);
		expect(table.rows[0]?.table_name).toBeNull();
	});

	it('reports database-read-only before creating declared tables', async () => {
		const { databaseUrl, directory, pool, schema } = await prepared();
		const completed = execute(directory, [
			'migrate',
			'./schema.ts',
			'--db',
			readOnlyDatabaseUrl(databaseUrl),
			'--schema',
			schema,
			'--format',
			'json',
		]);

		expect(completed.status, `${completed.stdout}\n${completed.stderr}`).toBe(
			34,
		);
		expect(JSON.parse(completed.stdout)).toMatchObject({
			outcome: 'database-read-only',
			exitCode: 34,
		});
		const table = await pool.query('SELECT to_regclass($1) AS table_name', [
			`${schema}.cli_migrate_parent`,
		]);
		expect(table.rows[0]?.table_name).toBeNull();
	});

	it('refuses an additional managed-table index after convergence', async () => {
		const { databaseUrl, directory, pool, schema, schemaFile } =
			await prepared();
		expect(
			execute(directory, [
				'migrate',
				'./schema.ts',
				'--db',
				databaseUrl,
				'--schema',
				schema,
				'--format',
				'json',
			]).status,
		).toBe(0);
		await writeFile(schemaFile, schemaSource(true), 'utf8');
		const completed = execute(directory, [
			'migrate',
			'./schema.ts',
			'--db',
			databaseUrl,
			'--schema',
			schema,
			'--format',
			'json',
		]);
		expect(completed.status, `${completed.stdout}\n${completed.stderr}`).toBe(
			74,
		);
		expect(JSON.parse(completed.stdout)).toMatchObject({
			outcome: 'unsupported-change',
			exitCode: 74,
		});
		const index = await pool.query('SELECT to_regclass($1) AS index_name', [
			`${schema}.cli_migrate_parent_extra_index`,
		]);
		expect(index.rows[0]?.index_name).toBeNull();
	});

	it('adopts a hand-created index only when it is declared external', async () => {
		const { databaseUrl, directory, pool, schema } = await prepared();
		expect(
			execute(directory, [
				'migrate',
				'./schema.ts',
				'--db',
				databaseUrl,
				'--schema',
				schema,
				'--format',
				'json',
			]).status,
		).toBe(0);
		await pool.query(
			`CREATE INDEX ${quoteIdent('operator_created_index')} ON ${quoteIdent(schema)}.${quoteIdent('cli_migrate_parent')} (${quoteIdent('id')})`,
		);
		const refused = execute(directory, [
			'migrate',
			'./schema.ts',
			'--db',
			databaseUrl,
			'--schema',
			schema,
			'--format',
			'json',
		]);
		expect(refused.status).toBe(75);
		expect(JSON.parse(refused.stdout)).toMatchObject({
			outcome: 'unmanaged-object',
		});
		const accepted = execute(directory, [
			'migrate',
			'./schema.ts',
			'--db',
			databaseUrl,
			'--schema',
			schema,
			'--external-index',
			'cli_migrate_parent:operator_created_index',
			'--format',
			'json',
		]);
		expect(accepted.status, `${accepted.stdout}\n${accepted.stderr}`).toBe(0);
		expect(JSON.parse(accepted.stdout)).toMatchObject({ outcome: 'no-drift' });
		const externalIndex = await pool.query(
			'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND tablename = $2 AND indexname = $3) AS exists',
			[schema, 'cli_migrate_parent', 'operator_created_index'],
		);
		expect(externalIndex.rows[0]?.exists).toBe(true);
	});

	it('redacts a wrong database password', async () => {
		const { databaseUrl, directory, schema } = await prepared();
		const url = new URL(databaseUrl);
		url.password = 'wrong-password-for-cli-migrate';
		const completed = execute(directory, [
			'migrate',
			'./schema.ts',
			'--db',
			url.toString(),
			'--schema',
			schema,
			'--format',
			'json',
		]);
		expect(completed.status).toBe(29);
		expect(JSON.parse(completed.stdout)).toMatchObject({
			outcome: 'migrate-failed',
			exitCode: 29,
		});
		expect(`${completed.stdout}\n${completed.stderr}`).not.toContain(
			'wrong-password-for-cli-migrate',
		);
	});

	it('rejects an external index table that the model does not declare', async () => {
		const { databaseUrl, directory, pool, schema, schemaFile } =
			await prepared();
		await writeFile(schemaFile, externalOnlySource(), 'utf8');
		const completed = execute(directory, [
			'migrate',
			'./schema.ts',
			'--db',
			databaseUrl,
			'--schema',
			schema,
			'--external-index',
			'missing_table:operator_index',
			'--format',
			'json',
		]);
		expect(completed.status, `${completed.stdout}\n${completed.stderr}`).toBe(
			70,
		);
		expect(JSON.parse(completed.stdout)).toMatchObject({
			outcome: 'invalid-options',
			exitCode: 70,
		});
		const table = await pool.query('SELECT to_regclass($1) AS table_name', [
			`${schema}.declared_table`,
		]);
		expect(table.rows[0]?.table_name).toBeNull();
	});
});

describe('a column declared with a serial word (#2194)', () => {
	const noSequence =
		'Enable generated auto-increment for "n": its default is not the one of a serial column on a sequence that the column owns. Write an integer type without autoIncrement and without a serial word, or give the column that default';
	const nullable =
		'Remove nullable: true from the column "n", or write its integer type without autoIncrement and without a serial word';
	const plain = 'int NOT NULL';
	const serial = "nextval('items_n_seq'::regclass)";

	const mismatch = 'declared adoption for items refuses live shape mismatch';
	const optional = ', nullable: true';

	it.each([
		{ command: 'verify', live: plain, status: 1, says: noSequence },
		{
			command: 'verify',
			live: `${plain} DEFAULT 1`,
			status: 1,
			says: noSequence,
		},
		{ command: 'verify', live: 'serial', status: 0, says: 'No issues found' },
		{
			command: 'verify',
			live: 'serial',
			option: optional,
			status: 1,
			says: nullable,
		},
		{
			command: 'migrate',
			live: plain,
			status: 62,
			says: `${mismatch}; ${noSequence}`,
		},
		{ command: 'migrate', live: '', status: 0, says: 'applied', made: serial },
		{
			command: 'migrate',
			live: 'serial',
			option: optional,
			status: 29,
			says: nullable,
		},
		{ command: 'apply', live: plain, status: 62, says: mismatch },
		{ command: 'apply', live: '', status: 0, says: 'completed', made: serial },
		{
			command: 'apply',
			live: 'serial',
			option: optional,
			status: 29,
			says: nullable,
		},
	])(
		'dbsp $command, live "$live", exits with $status and says "$says"',
		async ({ command, live, option = '', status, says, made }) => {
			const { databaseUrl, directory, pool, schema, schemaFile } =
				await fixtures.prepared(`import { schema } from '@dbsp/core';
export default schema(
  { items: { id: { type: 'integer', primaryKey: true }, n: { type: 'integer', dbType: 'serial'${option} } } },
  { items: { adopt: ${live !== ''} } },
);
`);
			if (live !== '')
				await pool.query(
					`CREATE TABLE "${schema}".items (id int CONSTRAINT pk_items PRIMARY KEY, n ${live})`,
				);
			const column = async () =>
				(
					await pool.query(
						`SELECT a.attnotnull AS required, replace(pg_get_expr(d.adbin, d.adrelid), $2, '') AS value
						   FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
						  WHERE a.attrelid = to_regclass($1) AND a.attname = 'n'`,
						[`${schema}.items`, `${schema}.`],
					)
				).rows;
			const before = await column();
			const at = ['--db', databaseUrl, '--schema'];
			const completed = execute(
				directory,
				{
					verify: ['verify', ...at, schemaFile, '--schema-name', schema],
					migrate: ['migrate', schemaFile, ...at, schema],
					apply: ['apply', ...at, schema, '--schema-file', schemaFile, '--yes'],
				}[command]!,
			);
			const output = completed.stdout + completed.stderr;
			expect(output).toContain(says);
			// dbsp apply has no more to say than the shape: dbsp verify has the reason.
			if (says === mismatch) expect(output).not.toContain('auto-increment');
			expect(completed.status, output).toBe(status);
			expect(await column()).toEqual(
				made === undefined ? before : [{ required: true, value: made }],
			);
		},
	);
});
