/** Restored live guarantees for the current PostgreSQL DDL generator. */

import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
	camelCaseNaming,
	comparePgDatabaseSchema,
	compareSchemata as comparePhysicalSchemata,
	createPgAdapter,
	createPgGeneratedManagedStep,
	createPgPhysicalModel,
	DataMigrationRequiredError,
	derivePgCapabilitiesForVersion,
	generateDDL as generatePhysicalDDL,
	generateDownSQL as generatePhysicalDownSQL,
	generateMigrationSQL as generatePhysicalMigrationSQL,
	IndexFeatureUnsupportedError,
	migratePg,
	type PgPolicy,
	type PgRowSecurity,
	type PgTableIR,
	PolicyRolesUndeclaredError,
	readGeneratedPostcondition,
	withGeneratedPostconditionSession,
	withRowSecurity,
} from '@dbsp/adapter-pgsql';
import {
	compareSchemata,
	generateDDL,
	generateDownSQL,
	generateMigrationSQL,
	rowSecurityOf,
} from '@dbsp/adapter-pgsql/internal';
import {
	schema as declaring,
	getSchemaFromDb,
	ModelIRImpl,
	schema,
} from '@dbsp/core';
import type {
	ColumnIR,
	EnumIR,
	ForeignKeyIR,
	ModelIR,
	SequenceIR,
	TableIR,
} from '@dbsp/types';
import pg from 'pg';
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from 'vitest';
import { guardedDrop } from '../../packages/adapter-pgsql/src/__tests__/helpers/guarded-drop.js';
import { CliFixtures, executeCli } from './testkit/cli.js';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	getTestPool,
} from './testkit/index.js';

const cliFixtures = new CliFixtures('ddl_policy');
const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
const NAMING_SCHEMA = `MixedCaseSchema${suffix}`;
const INDEX_SCHEMA = `ddl_index_features_${suffix}`;

function quoteIdent(value: string): string {
	return `"${value.replaceAll('"', '""')}"`;
}

async function executeDdl(statements: readonly string[]): Promise<void> {
	const pool = await getTestPool();
	for (const statement of statements) await pool.query(statement);
}

afterAll(async () => {
	await dropSchema(NAMING_SCHEMA);
	await dropSchema(INDEX_SCHEMA);
	await closeTestDb();
});

describe('#484 generated DROP guards', () => {
	const target = `ddl_drop_${suffix}`;
	const namespace = quoteIdent(target);
	const id = { name: 'id', type: 'integer', nullable: false } as const;
	const table = (name: string, fields: Partial<PgTableIR> = {}): PgTableIR => ({
		name,
		columns: [id],
		foreignKeys: [],
		indexes: [],
		...fields,
	});
	const enumModel = new Map<string, EnumIR>([
		['shade', { name: 'shade', values: ['red'] }],
	]);

	beforeEach(() => createSchema(target));
	afterEach(() => dropSchema(target));

	async function compare(
		tables: readonly TableIR[] = [],
		enums?: Map<string, EnumIR>,
		extensions?: ModelIR['extensions'],
		sequences?: Map<string, SequenceIR>,
		pool?: pg.Pool,
	) {
		const physical = createPgPhysicalModel({
			mode: 'logical',
			schema: target,
			model: new ModelIRImpl(
				new Map(tables.map((item) => [item.name, item])),
				new Map(),
				enums,
				extensions,
				sequences,
			),
		});
		return comparePgDatabaseSchema(
			createPgAdapter(pool ?? (await getTestPool())),
			physical,
		);
	}

	async function checkGuardedDrop(sql: string, bare: string, code: string) {
		const pool = await getTestPool();
		await pool.query(sql);
		await expect(pool.query(bare)).rejects.toMatchObject({ code });
	}

	describe('policies of a live table', () => {
		const [reader, writer] = [`a_reader_${suffix}`, `z_writer_${suffix}`];
		type Policy = PgPolicy;
		const declare = (policy: Policy, columns: TableIR['columns'] = [id]) =>
			table('employees', { columns, rowSecurity: { policies: [policy] } });

		beforeEach(async () => {
			await executeDdl([
				`CREATE ROLE ${writer}`,
				`CREATE ROLE ${reader}`,
				`CREATE TABLE ${namespace}.employees (id integer NOT NULL)`,
				`ALTER TABLE ${namespace}.employees ENABLE ROW LEVEL SECURITY`,
			]);
		});
		afterEach(async () => {
			await cliFixtures.cleanup();
			await dropSchema(target);
			await executeDdl([
				`DROP ROLE IF EXISTS ${reader}`,
				`DROP ROLE IF EXISTS ${writer}`,
			]);
		});

		async function liveRoles() {
			const { rows } = await (await getTestPool()).query(
				'SELECT ARRAY(SELECT unnest(roles)::text COLLATE "C" ORDER BY 1) AS roles FROM pg_policies WHERE schemaname = $1',
				[target],
			);
			return rows;
		}

		async function livePolicy() {
			const { rows } = await (await getTestPool()).query(
				'SELECT cmd, permissive, qual, with_check, ARRAY(SELECT unnest(roles)::text COLLATE "C" ORDER BY 1) AS roles FROM pg_policies WHERE schemaname = $1',
				[target],
			);
			return rows;
		}

		it.each<[string, string, Policy]>([
			['no option', '', { name: 'p' }],
			[
				'the default options',
				'',
				{ name: 'p', command: 'ALL', permissive: true, roles: ['public'] },
			],
			['one role', `TO ${reader}`, { name: 'p', roles: [reader] }],
			[
				'two roles in the other order',
				`TO ${reader}, ${writer}`,
				{ name: 'p', roles: [writer, reader] },
			],
			[
				'a role written twice',
				`TO ${reader}`,
				{ name: 'p', roles: [reader, reader] },
			],
			['public beside a role', '', { name: 'p', roles: [reader, 'public'] }],
		])('finds no change for %s', async (_, to, policy) => {
			await executeDdl([
				`CREATE POLICY p ON ${namespace}.employees ${to} USING (true)`,
			]);
			const diff = await compare([declare({ ...policy, using: 'true' })]);
			expect(diff.changes).toEqual([]);
		});

		it('reports a policy whose role the declaration leaves out', async () => {
			await executeDdl([
				`CREATE POLICY p ON ${namespace}.employees TO ${reader} USING (true)`,
			]);
			const same = { name: 'p', using: 'true' };
			for (const policy of [
				same,
				{ ...same, roles: [] },
				{ ...same, using: 'false' },
				{ ...same, withCheck: 'false' },
				{ ...same, command: 'SELECT' as const },
				{ ...same, permissive: false, roles: [] },
			]) {
				const diff = await compare([declare(policy)]);
				expect(diff.changes.map(({ kind }) => kind)).toEqual([
					'policy_roles_undeclared',
				]);
				const message = `policy "p" on "employees": the database limits it to the roles ["${reader}"], and the schema does not declare its roles; write roles: ["${reader}"] to keep them, or roles: ["public"] to open the policy to all roles`;
				for (const render of [
					generatePhysicalMigrationSQL,
					generatePhysicalDownSQL,
				]) {
					expect(() => render(diff)).toThrow(PolicyRolesUndeclaredError);
					expect(() => render(diff)).toThrow(
						expect.objectContaining({
							name: 'PolicyRolesUndeclaredError',
							message: `${message}\nOr pass includeDestructive: false to leave the policy as it is.`,
							changes: diff.changes,
						}),
					);
				}
			}
		});

		it('renders the rest of the diff and leaves the policy when removals are excluded', async () => {
			await executeDdl([
				`CREATE POLICY p ON ${namespace}.employees TO ${reader} USING (true)`,
			]);
			const diff = await compare([
				declare({ name: 'p', using: 'false' }, [
					id,
					{ name: 'note', type: 'text', nullable: true },
				]),
			]);
			const options = { includeDestructive: false };
			expect(generatePhysicalMigrationSQL(diff, options)).toEqual([
				`ALTER TABLE ${namespace}."employees" ADD COLUMN "note" TEXT;`,
			]);
			expect(generatePhysicalDownSQL(diff, options)).toEqual([]);
			for (const render of [
				generatePhysicalMigrationSQL,
				generatePhysicalDownSQL,
			])
				expect(() => render(diff)).toThrow(PolicyRolesUndeclaredError);
		});

		it('keeps row-level security and the reversible changes when removals are excluded', async () => {
			await executeDdl([
				`CREATE POLICY p ON ${namespace}.employees TO ${reader} USING (true)`,
			]);
			const diff = await compare([
				table('employees', {
					columns: [{ ...id, default: 1 }],
					rowSecurity: {
						policies: [{ name: 'p', using: 'true' }],
						enabled: false,
					},
				}),
			]);
			expect(diff.changes.map(({ kind }) => kind)).toContain('disable_rls');
			const options = { includeDestructive: false };
			expect(generatePhysicalMigrationSQL(diff, options)).toEqual([
				`ALTER TABLE ${namespace}."employees" ALTER COLUMN "id" SET DEFAULT 1;`,
			]);
			expect(generatePhysicalDownSQL(diff, options)).toEqual([
				`ALTER TABLE ${namespace}."employees" ALTER COLUMN "id" DROP DEFAULT;`,
			]);
		});

		it('plans no change for another writing of the same policies (#2150)', async () => {
			const { databaseUrl, directory, pool, schema } =
				await cliFixtures.prepared('');
			await pool.query(`
				CREATE TABLE ${schema}.employees (id integer PRIMARY KEY);
				ALTER TABLE ${schema}.employees ENABLE ROW LEVEL SECURITY;
				CREATE POLICY a ON ${schema}.employees FOR SELECT USING (id > 1);
				CREATE POLICY p ON ${schema}.employees TO ${reader}, ${writer} USING (id > 0) WITH CHECK (id > 5);
				CREATE POLICY c ON ${schema}.employees`);
			const plan = async (
				policies: readonly PgPolicy[] | undefined,
				enabled = true,
			) => {
				const file = join(directory, 'policies.ts');
				await writeFile(
					file,
					`import { withRowSecurity } from '@dbsp/adapter-pgsql';
import { schema } from '@dbsp/core';
export default withRowSecurity(
	schema({ employees: { id: { type: 'integer', dbType: 'int4', primaryKey: true } } }),
	${JSON.stringify(policies === undefined ? {} : { employees: { policies, enabled } })},
);
`,
				);
				const { stdout } = executeCli(directory, [
					'plan',
					file,
					'--db',
					databaseUrl,
					'--schema',
					schema,
					'--dry-run',
					'--format',
					'json',
				]);
				return JSON.parse(stdout).compareKind;
			};
			const a: PgPolicy = { name: 'a', command: 'SELECT', using: '(id > 1)' };
			const p: PgPolicy = {
				name: 'p',
				roles: [reader, writer],
				using: '(id > 0)',
				withCheck: '(id > 5)',
			};
			const c: PgPolicy = { name: 'c' };
			const { withCheck: _check, ...unchecked } = p;
			const { using: _using, ...unfiltered } = a;
			const outcomes: Record<string, unknown> = {};
			for (const [label, policies] of Object.entries({
				'as in the database': [a, { ...p, command: 'ALL' as const }],
				'roles in the other order': [a, { ...p, roles: [writer, reader] }],
				'a role twice': [a, { ...p, roles: [reader, writer, reader] }],
				'policies in the other order': [p, c, a],
				'permissive written': [{ ...a, permissive: true }, p],
				'public written': [{ ...a, roles: ['public'] }, p],
				'no role written': [{ ...a, roles: [] }, p],
				'public beside a role': [{ ...a, roles: [reader, 'public'] }, p],
				'a role removed': [a, { ...p, roles: [reader] }],
				'a role added': [{ ...a, roles: [reader] }, p],
				'roles not declared': [a, { name: 'p', using: '(id > 0)' }],
				'opened to all': [a, { ...p, roles: ['public'] }],
				restrictive: [{ ...a, permissive: false }, p],
				'another predicate': [{ ...a, using: '(id > 2)' }, p],
				'another role': [a, { ...p, roles: [reader, 'public_reader'] }],
				'one role more': [
					a,
					{ ...p, roles: [reader, writer, 'public_reader'] },
				],
				'another command': [{ ...a, command: 'DELETE' as const }, p],
				'a check more': [{ ...a, withCheck: '(id > 5)' }, p],
				'another check': [a, { ...p, withCheck: '(id > 6)' }],
				'a check less': [a, unchecked],
				'a predicate more': [a, p, { ...c, using: '(id > 2)' }],
				'a predicate less': [unfiltered, p],
				'another name': [{ ...a, name: 'b' }, p],
				'a policy more': [a, p, { ...a, name: 'b' }],
				'a policy less': [a, c],
			}))
				outcomes[label] = await plan(
					policies.some(({ name }) => name === 'c')
						? policies
						: [...policies, c],
				);
			expect(outcomes).toEqual({
				'as in the database': 'no-drift',
				'roles in the other order': 'no-drift',
				'a role twice': 'no-drift',
				'policies in the other order': 'no-drift',
				'permissive written': 'no-drift',
				'public written': 'no-drift',
				'no role written': 'no-drift',
				'public beside a role': 'no-drift',
				'a role removed': 'unsupported',
				'a role added': 'unsupported',
				'roles not declared': 'unsupported',
				'opened to all': 'unsupported',
				restrictive: 'unsupported',
				'another predicate': 'unsupported',
				'another role': 'unsupported',
				'one role more': 'unsupported',
				'another command': 'unsupported',
				'a check more': 'unsupported',
				'another check': 'unsupported',
				'a check less': 'unsupported',
				'a predicate more': 'unsupported',
				'a predicate less': 'unsupported',
				'another name': 'unsupported',
				'a policy more': 'unsupported',
				'a policy less': 'unsupported',
			});
			// A table without an entry is not compared (#2150).
			expect(await plan(undefined)).toBe('no-drift');
			const live = [a, p, c];
			expect(await plan(live, false)).toBe('unsupported');
			expect(await plan([])).toBe('unsupported');
			await pool.query(
				`ALTER TABLE ${schema}.employees DISABLE ROW LEVEL SECURITY`,
			);
			expect(await plan(live, false)).toBe('no-drift');
			expect(await plan([a, c], false)).toBe('unsupported');
			await pool.query(`
				DROP POLICY a ON ${schema}.employees;
				DROP POLICY p ON ${schema}.employees;
				DROP POLICY c ON ${schema}.employees`);
			expect(await plan([], false)).toBe('no-drift');
			expect(await plan([], true)).toBe('unsupported');
			expect(await plan([a], false)).toBe('unsupported');
		}, 120_000);

		describe('a schema of withRowSecurity', () => {
			const REFUSAL =
				'dbsp does not execute changes of row-level security. On a new schema, execute the SQL of generateDDL() for the same model, which dbsp generate ddl prints. On an existing one, write the change yourself, then check it with dbsp verify.';

			/** The source of a schema file, with these columns and this entry for `employees`. */
			const own = 'badge: { type: "integer", dbType: "int4" }';
			const source = (entry: unknown, columns = own, options = '{}') =>
				`import { withRowSecurity } from '@dbsp/adapter-pgsql';
import { schema } from '@dbsp/core';
export default withRowSecurity(
	schema({ employees: { ${columns} } }, { employees: ${options} }),
	${JSON.stringify(entry === undefined ? {} : { employees: entry })},
);
`;

			async function prepared() {
				const fixture = await cliFixtures.prepared(
					source({ policies: [{ name: 'own', using: 'true' }] }),
				);
				const { databaseUrl, directory, pool, schema, schemaFile } = fixture;
				const cliAt = (url: string, ...args: string[]) =>
					executeCli(directory, [...args, '--db', url]);
				const cli = (...args: string[]) => cliAt(databaseUrl, ...args);
				return {
					...fixture,
					cli,
					write: (text: string) => writeFile(schemaFile, text),
					plan: (url = databaseUrl) =>
						JSON.parse(
							cliAt(
								url,
								'plan',
								schemaFile,
								'--schema',
								schema,
								'--dry-run',
								'--format',
								'json',
							).stdout,
						),
					apply: () =>
						cli(
							'apply',
							'--schema-file',
							schemaFile,
							'--schema',
							schema,
							'--yes',
							'--format',
							'json',
						),
					tables: async () =>
						(
							await pool.query(
								`SELECT relname, relrowsecurity FROM pg_class
								 WHERE relnamespace = $1::regnamespace AND relkind = 'r' AND relname = 'employees'`,
								[schema],
							)
						).rows,
					policies: async () =>
						(
							await pool.query(
								'SELECT policyname, qual FROM pg_policies WHERE schemaname = $1',
								[schema],
							)
						).rows,
				};
			}

			it.each([
				[
					'row-level security that is on',
					undefined,
					'enable_rls, create_policy',
					true,
				],
				['a policy only', false, 'create_policy', false],
			] as const)(
				'refuses to create a table with %s, and says how to create it',
				async (_case, enabled, kinds, relrowsecurity) => {
					const fixture = await prepared();
					const { cli, pool, schema, schemaFile } = fixture;
					const entry = {
						policies: [{ name: 'own', using: 'true' }],
						...(enabled === undefined ? {} : { enabled }),
					};
					await fixture.write(source(entry));

					const migrated = cli(
						'migrate',
						schemaFile,
						'--schema',
						schema,
						'--format',
						'json',
					);
					expect(migrated.status).not.toBe(0);
					expect(migrated.stdout).toContain(
						`converge refuses change ${kinds}: ${REFUSAL}`,
					);
					const applied = fixture.apply();
					expect(applied.status).not.toBe(0);
					expect(applied.stdout + applied.stderr).toContain(
						`generator planning refuses ${kinds.split(',')[0]}: ${REFUSAL}`,
					);
					const physical = createPgPhysicalModel({
						mode: 'logical',
						schema,
						model: withRowSecurity(
							declaring({ employees: { badge: 'integer' } }),
							{
								employees: entry,
							},
						).model,
					});
					await expect(migratePg(pool, { physical })).rejects.toThrow(
						`converge refuses change ${kinds}: ${REFUSAL}`,
					);
					expect(await fixture.tables()).toEqual([]);

					// What the message says to execute.
					await executeDdl(generatePhysicalDDL(physical));
					expect(await fixture.tables()).toEqual([
						{ relname: 'employees', relrowsecurity },
					]);
					expect(await fixture.policies()).toEqual([
						{ policyname: 'own', qual: 'true' },
					]);
					const diff = await comparePgDatabaseSchema(
						createPgAdapter(pool),
						physical,
					);
					expect(
						diff.changes.filter(({ kind }) => /rls|policy/.test(kind)),
					).toEqual([]);
				},
				60_000,
			);

			it('creates the table of a schema in snake_case with its policy', async () => {
				const fixture = await prepared();
				const { model } = withRowSecurity(
					declaring({
						employees: {
							id: { type: 'integer', primaryKey: true },
							tenantId: 'text',
						},
					}),
					{
						employees: {
							policies: [
								{
									name: 'tenant_rows',
									using: "tenant_id = current_setting('app.tenant')",
								},
							],
						},
					},
				);
				const physicalOf = (wanted: typeof model) =>
					createPgPhysicalModel({
						mode: 'logical',
						schema: fixture.schema,
						model: wanted,
						dbCasing: 'snake_case',
					});
				const physical = physicalOf(model);
				await executeDdl(generatePhysicalDDL(physical));
				expect(await fixture.tables()).toEqual([
					{ relname: 'employees', relrowsecurity: true },
				]);
				expect(await fixture.policies()).toEqual([
					{
						policyname: 'tenant_rows',
						qual: "(tenant_id = current_setting('app.tenant'::text))",
					},
				]);
				const diff = await comparePgDatabaseSchema(
					createPgAdapter(fixture.pool),
					physical,
				);
				expect(diff.changes).toEqual([]);

				const adopted = {
					physical: physicalOf(
						new ModelIRImpl(
							new Map(
								[...model.tables].map(([name, item]) => [
									name,
									{ ...item, adopt: true },
								]),
							),
							new Map(),
						) as unknown as typeof model,
					),
				};
				expect(
					await migratePg(fixture.pool, adopted, {
						initialize: 'adopt-existing',
					}),
				).toEqual({ kind: 'applied', applied: ['adopt_table'] });
				expect(await migratePg(fixture.pool, adopted)).toMatchObject({
					kind: 'no-drift',
				});
			}, 60_000);

			it.each([
				['public', 'a function of public'],
				[
					'own',
					'a function of a schema that only the connection has in its path',
				],
			])(
				'reads in the plan as in the comparison %s: %s (#2365)',
				async (place) => {
					const fixture = await prepared();
					const { databaseUrl, schema } = fixture;
					const known = `${schema}_known`;
					const owner =
						place === 'public' ? 'public' : cliFixtures.schemaName();
					if (owner !== 'public') await createSchema(owner);
					// It has a function of the same name and arguments.
					const elsewhere = cliFixtures.schemaName();
					await createSchema(elsewhere);
					await fixture.pool.query(`
					CREATE FUNCTION ${owner}.${known}(integer) RETURNS boolean LANGUAGE sql AS 'SELECT true';
					CREATE FUNCTION ${elsewhere}.${known}(integer) RETURNS boolean LANGUAGE sql AS 'SELECT false';
					CREATE TABLE ${schema}.employees (badge integer NOT NULL);
					ALTER TABLE ${schema}.employees ENABLE ROW LEVEL SECURITY;
					CREATE POLICY own ON ${schema}.employees USING (${owner}.${known}(badge) AND badge > 0)`);
					const connection = (path?: string) => {
						const url = new URL(databaseUrl);
						if (path !== undefined)
							url.searchParams.set('options', `-c search_path=${path}`);
						const pool = new pg.Pool({ connectionString: url.href });
						return { url: url.href, pool };
					};
					const usual = connection(owner === 'public' ? undefined : owner);
					const other = connection(elsewhere);
					onTestFinished(async () => {
						await usual.pool.end();
						await other.pool.end();
						await fixture.pool.query(
							`DROP FUNCTION IF EXISTS ${owner}.${known} CASCADE`,
						);
					});
					const answers = async (using: string, { url, pool } = usual) => {
						const entry = { policies: [{ name: 'own', using }] };
						await fixture.write(source(entry));
						const { compareKind, proveKind } = fixture.plan(url);
						const { model } = withRowSecurity(
							declaring({ employees: { badge: 'integer' } }),
							{ employees: entry },
						);
						const { changes } = await comparePgDatabaseSchema(
							createPgAdapter(pool),
							createPgPhysicalModel({ mode: 'logical', schema, model }),
						);
						return [compareKind, proveKind, changes.map(({ kind }) => kind)];
					};
					const answerBoth = async () => {
						expect(await answers(`${known}(badge) and badge>0`)).toEqual([
							'no-drift',
							'no-drift',
							[],
						]);
						const different = [
							'unsupported',
							'blocked',
							['drop_policy', 'create_policy'],
						];
						expect(await answers(`${known}(badge) and badge>1`)).toEqual(
							different,
						);
						// The same text, which names the other function there.
						expect(await answers(`${known}(badge) and badge>0`, other)).toEqual(
							different,
						);
					};
					await answerBoth();
					// The same on a table that dbsp manages.
					const { model } = withRowSecurity(
						declaring(
							{ employees: { badge: 'integer' } },
							{ employees: { adopt: true } },
						),
						{
							employees: {
								policies: [
									{ name: 'own', using: `${known}(badge) and badge>0` },
								],
							},
						},
					);
					expect(
						await migratePg(
							usual.pool,
							{
								physical: createPgPhysicalModel({
									mode: 'logical',
									schema,
									model,
								}),
							},
							{ initialize: 'adopt-existing' },
						),
					).toEqual({ kind: 'applied', applied: ['adopt_table'] });
					const { rows: adoptions } = await fixture.pool.query(
						`SELECT address_name FROM ${schema}.dbsp_ledger_event WHERE event_kind = 'adopt'`,
					);
					expect(adoptions).toEqual([{ address_name: 'employees' }]);
					await answerBoth();
				},
				120_000,
			);

			it('plans another change only beside row-level security that is the same', async () => {
				const fixture = await prepared();
				const { cli, pool, schema, schemaFile } = fixture;
				await pool.query(String.raw`
					CREATE FUNCTION ${schema}.known(integer) RETURNS boolean LANGUAGE sql AS 'SELECT true';
					CREATE TABLE ${schema}.employees (badge integer NOT NULL);
					ALTER TABLE ${schema}.employees ENABLE ROW LEVEL SECURITY;
					CREATE POLICY own ON ${schema}.employees USING (${schema}.known(badge) AND current_user <> 'a\b')`);
				const same = {
					name: 'own',
					using: String.raw`(${schema}.known(badge) AND (CURRENT_USER <> E'a\\b'::name))`,
					boundTo: {
						schema,
						objects: [`function ${schema}.known(integer)`],
					},
				};
				const other = { name: 'own', using: 'true' };
				// `dbsp plan` has a transition for a unique index, on every version.
				const unique =
					'{ indexes: [{ name: "one_badge", columns: ["badge"], unique: true }] }';
				const outcome = async (entry: unknown, options = unique) => {
					await fixture.write(source(entry, own, options));
					const { compareKind, assessment, plan } = fixture.plan();
					return {
						compareKind,
						decision: assessment.decision,
						reasons: assessment.reasons.map(
							({ code }: { code: string }) => code,
						),
						steps: plan?.steps.map(
							(step: { operation: { operationKind: { name: string } } }) =>
								step.operation.operationKind.name,
						),
					};
				};
				const planned = {
					compareKind: 'transitions',
					decision: 'applicable',
					steps: ['CreateUniqueIndexConcurrently'],
				};
				const blocked = {
					compareKind: 'unsupported',
					decision: 'blocked',
					reasons: ['unsupported-transition'],
					steps: undefined,
				};
				const columns = async () =>
					(
						await pool.query(
							`SELECT column_name FROM information_schema.columns
							 WHERE table_schema = $1 AND table_name = 'employees' ORDER BY ordinal_position`,
							[schema],
						)
					).rows.map(({ column_name }) => column_name);
				const withName = `${own}, name: { type: "text", dbType: "text", nullable: true }`;
				/** `dbsp apply`, `dbsp migrate` and `migratePg()` of this entry, which change nothing. */
				const refuses = async (
					entry: PgRowSecurity,
					kinds: string,
					file = own,
				) => {
					const before = [await fixture.tables(), await fixture.policies()];
					await fixture.write(source(entry, file));
					const applied = fixture.apply();
					expect(applied.status).not.toBe(0);
					expect(applied.stdout + applied.stderr).toContain(
						`generator planning refuses ${kinds.split(',')[0]}: ${REFUSAL}`,
					);
					const message = `converge refuses change ${kinds}: ${REFUSAL}`;
					const migrated = cli(
						'migrate',
						schemaFile,
						'--schema',
						schema,
						'--format',
						'json',
					);
					expect(migrated.status).not.toBe(0);
					expect(migrated.stdout).toContain(message);
					const physical = createPgPhysicalModel({
						mode: 'logical',
						schema,
						model: withRowSecurity(
							declaring({ employees: { badge: 'integer' } }),
							{ employees: entry },
						).model,
					});
					await expect(migratePg(pool, { physical })).rejects.toThrow(message);
					expect([await fixture.tables(), await fixture.policies()]).toEqual(
						before,
					);
					expect(await columns()).toEqual(['badge']);
				};
				expect(await outcome(undefined)).toMatchObject(planned);
				expect(await outcome({ policies: [same] })).toMatchObject(planned);
				// Another writing, which PostgreSQL reads as the same (#2365).
				const respelled = {
					name: 'own',
					using: String.raw`${schema}.known(badge) and current_user <> E'a\\b'`,
				};
				expect(await outcome({ policies: [respelled] })).toMatchObject(planned);
				expect(await outcome({ policies: [respelled] }, '{}')).toMatchObject({
					compareKind: 'no-drift',
				});
				expect(await outcome({ policies: [other] })).toMatchObject(blocked);
				expect(await outcome({ policies: [other] }, '{}')).toMatchObject(
					blocked,
				);
				for (const options of [unique, '{}'])
					expect(
						await outcome({ enabled: false, policies: [same] }, options),
					).toMatchObject(blocked);

				await refuses({ policies: [other] }, 'drop_policy, create_policy');
				await refuses({ enabled: false, policies: [same] }, 'disable_rls');
				// A column to add is added only beside the same policy.
				await refuses(
					{ policies: [other] },
					'drop_policy, create_policy',
					withName,
				);
				await fixture.write(source({ policies: [same] }, withName));
				const applied = fixture.apply();
				expect(applied.status, applied.stderr).toBe(0);
				expect(await columns()).toEqual(['badge', 'name']);
				await pool.query(`ALTER TABLE ${schema}.employees DROP COLUMN name`);

				await pool.query(`
					DROP POLICY own ON ${schema}.employees;
					ALTER TABLE ${schema}.employees DISABLE ROW LEVEL SECURITY`);
				expect(await outcome({ enabled: false, policies: [] })).toMatchObject(
					planned,
				);
				for (const options of [unique, '{}'])
					expect(await outcome({ policies: [] }, options)).toMatchObject(
						blocked,
					);
				await refuses({ policies: [] }, 'enable_rls');
				await refuses({ enabled: false, policies: [same] }, 'create_policy');
			}, 180_000);

			it('writes the name of a policy on one line in verify, and as it is in JSON', async () => {
				const fixture = await prepared();
				const { cli, pool, schema, schemaFile } = fixture;
				const policy = { name: 'own\nrows', using: 'true' };
				await pool.query(`
					CREATE TABLE ${schema}.employees (badge integer NOT NULL);
					ALTER TABLE ${schema}.employees ENABLE ROW LEVEL SECURITY;
					CREATE POLICY "own\nrows" ON ${schema}.employees USING (true)`);
				const verify = (...args: string[]) =>
					cli(
						'verify',
						'--schema',
						schemaFile,
						'--schema-name',
						schema,
						...args,
					).stdout;
				const report = () => JSON.parse(verify('--json'));
				const messages = (): string[] =>
					report().issues.map(({ message }: { message: string }) => message);

				/** The lines of the text that have a part of the name. */
				const named = (text: string) =>
					text.split('\n').filter((printed) => /own|rows/.test(printed));

				await fixture.write(source({ policies: [policy] }));
				expect(messages()).toEqual([]);
				await fixture.write(source({ policies: [] }));
				expect(messages()).toEqual(['Drop policy "own\nrows" on "employees"']);
				expect(report().hasDestructive).toBe(true);
				expect(named(verify())).toEqual([
					String.raw`   Drop policy "own\nrows" on "employees"`,
				]);
				await pool.query(`DROP POLICY "own\nrows" ON ${schema}.employees`);
				await fixture.write(source({ policies: [policy] }));
				expect(messages()).toEqual([
					'Create policy "own\nrows" on "employees"',
				]);
				expect(named(verify())).toEqual([
					String.raw`   Create policy "own\nrows" on "employees"`,
				]);
			}, 60_000);
		});

		it('leaves the policy as it is in verify, apply and migratePg', async () => {
			const { databaseUrl, directory, pool, schema, schemaFile } =
				await cliFixtures.prepared(`import { withRowSecurity } from '@dbsp/adapter-pgsql';
import { schema } from '@dbsp/core';
export default withRowSecurity(
	schema({ employees: { id: { type: 'integer', nullable: true }, name: { type: 'text', nullable: true } } }),
	{ employees: { policies: [{ name: 'p', using: 'true' }] } },
);
`);
			await pool.query(`
				CREATE TABLE ${schema}.employees (id integer);
				ALTER TABLE ${schema}.employees ENABLE ROW LEVEL SECURITY;
				CREATE POLICY p ON ${schema}.employees TO ${reader} USING (true)`);
			const details = `policy "p" on "employees": the database limits it to the roles ["${reader}"], and the schema does not declare its roles; write roles: ["${reader}"] to keep them, or roles: ["public"] to open the policy to all roles`;
			const cli = (...args: string[]) =>
				executeCli(directory, [...args, '--db', databaseUrl]);
			const unchanged = async (step: string) => {
				const { rows } = await pool.query(
					`SELECT p.policyname, p.roles::text[] AS roles, p.cmd, p.permissive, p.qual, p.with_check,
					        c.relrowsecurity, (SELECT count(*)::int FROM pg_attribute WHERE attrelid = c.oid AND attnum > 0) AS columns
					 FROM pg_policies p JOIN pg_class c ON c.oid = '${schema}.employees'::regclass
					 WHERE p.schemaname = $1`,
					[schema],
				);
				expect(rows, step).toEqual([
					{
						policyname: 'p',
						roles: [reader],
						cmd: 'ALL',
						permissive: 'PERMISSIVE',
						qual: 'true',
						with_check: null,
						relrowsecurity: true,
						columns: 1,
					},
				]);
			};

			const text = cli(
				'verify',
				'--schema',
				schemaFile,
				'--schema-name',
				schema,
			);
			expect(text.status, text.stderr).toBe(1);
			expect(text.stdout).toContain(details);
			const planned = cli(
				'plan',
				schemaFile,
				'--schema',
				schema,
				'--dry-run',
				'--format',
				'json',
			);
			expect(planned.status, planned.stderr).toBe(1);
			expect(JSON.parse(planned.stdout)).toMatchObject({
				compareKind: 'unsupported',
				proveKind: 'blocked',
			});
			await unchanged('verify and plan');
			const verified = cli(
				'verify',
				'--schema',
				schemaFile,
				'--schema-name',
				schema,
				'--json',
			);
			expect(verified.status, verified.stderr).toBe(1);
			expect(JSON.parse(verified.stdout).issues).toContainEqual({
				severity: 'error',
				type: 'policy_roles_undeclared',
				table: 'employees',
				message: details,
			});
			const adopting = join(directory, 'adopting.ts');
			await writeFile(
				adopting,
				(await readFile(schemaFile, 'utf8')).replace(
					' } } }),',
					' } } }, { employees: { adopt: true } }),',
				),
			);
			for (const file of [schemaFile, adopting]) {
				const applied = cli(
					'apply',
					'--schema-file',
					file,
					'--schema',
					schema,
					'--yes',
					'--format',
					'json',
				);
				expect(applied.status, applied.stderr).not.toBe(0);
				expect(applied.stdout).toContain(JSON.stringify(details).slice(1, -1));
				await unchanged(file);
			}
			const model = (policy: Policy) =>
				createPgPhysicalModel({
					mode: 'logical',
					schema,
					model: new ModelIRImpl(
						new Map([
							['employees', declare(policy, [{ ...id, nullable: true }])],
						]),
						new Map(),
					),
				});
			await expect(
				migratePg(
					pool,
					{ physical: model({ name: 'p', using: 'true' }) },
					{ initialize: 'adopt-existing' },
				),
			).rejects.toThrow(
				`declared adoption for employees refuses live shape mismatch; ${details}`,
			);
			await unchanged('first adoption');
			const live = { name: 'p', using: 'true', roles: [reader] };
			await migratePg(
				pool,
				{ physical: model(live) },
				{ initialize: 'adopt-existing' },
			);
			for (const mode of ['check', 'apply'] as const) {
				await expect(
					migratePg(
						pool,
						{ physical: model({ name: 'p', using: 'true' }) },
						{ mode },
					),
				).rejects.toThrow(`converge refuses ${details}`);
				await unchanged(mode);
			}
		});

		it('renders the declared roles when the declaration names public', async () => {
			await executeDdl([
				`CREATE POLICY p ON ${namespace}.employees TO ${reader} USING (true)`,
			]);
			const diff = await compare([
				declare({ name: 'p', using: 'true', roles: ['public'] }),
			]);
			await executeDdl(generatePhysicalMigrationSQL(diff));
			expect(await liveRoles()).toEqual([{ roles: ['public'] }]);
			await executeDdl(generatePhysicalDownSQL(diff));
			expect(await liveRoles()).toEqual([{ roles: [reader] }]);
		});

		it('creates a new policy without roles for all roles', async () => {
			const diff = await compare([declare({ name: 'p', using: 'true' })]);
			await executeDdl(generatePhysicalMigrationSQL(diff));
			expect(await liveRoles()).toEqual([{ roles: ['public'] }]);
		});

		it.each<[string, Partial<Policy>, object]>([
			['USING', { using: 'false' }, { qual: 'false' }],
			['WITH CHECK', { withCheck: 'false' }, { with_check: 'false' }],
			['command', { command: 'SELECT' }, { cmd: 'SELECT' }],
			['permissive', { permissive: false }, { permissive: 'RESTRICTIVE' }],
			['roles', { roles: [writer] }, { roles: [writer] }],
			['public', { roles: [reader, 'public'] }, { roles: ['public'] }],
		])(
			'changes the policy as declared, and back, for %s',
			async (_, change, expected) => {
				await executeDdl([
					`CREATE POLICY p ON ${namespace}.employees TO ${reader}, ${writer} USING (true)`,
				]);
				const roles = [writer, reader, reader];
				const diff = await compare([
					declare({ name: 'p', using: 'true', roles, ...change }),
				]);
				await executeDdl(generatePhysicalMigrationSQL(diff));
				const live = {
					cmd: 'ALL',
					permissive: 'PERMISSIVE',
					qual: 'true',
					with_check: null,
					roles: [reader, writer],
				};
				expect(await livePolicy()).toEqual([{ ...live, ...expected }]);
				await executeDdl(generatePhysicalDownSQL(diff));
				expect(await livePolicy()).toEqual([live]);
			},
		);

		it.each(['on', 'off'])(
			'compares a backslash of a literal by its value, and creates its policy and CHECK again in DOWN, with standard_conforming_strings %s (#2092)',
			async (setting) => {
				const pool = new pg.Pool({
					connectionString: process.env.DATABASE_URL,
					max: 1,
					options: `-c standard_conforming_strings=${setting}`,
				});
				onTestFinished(() => pool.end());
				expect(
					(await pool.query('SHOW standard_conforming_strings')).rows,
				).toEqual([{ standard_conforming_strings: setting }]);
				const run = async (statements: readonly string[]) => {
					for (const statement of statements) await pool.query(statement);
				};
				const read = (tables: readonly PgTableIR[]) =>
					compare(tables, undefined, undefined, undefined, pool);
				const policy = {
					name: 'p',
					using: String.raw`(note <> E'C:\\temp; --'::text)`,
					withCheck: String.raw`(note <> E'\\'::text)`,
				};
				const columns: TableIR['columns'] = [
					id,
					{ name: 'note', type: 'text', nullable: true },
				];
				const declared = {
					...declare(policy, columns),
					checkConstraints: [
						{ name: 'digits', expression: String.raw`note ~ E'^\\d+$'` },
					],
				};
				const checks = async () =>
					(
						await (
							await getTestPool()
						).query(
							"SELECT pg_get_constraintdef(oid) AS sql FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'c'",
							[`${namespace}.employees`],
						)
					).rows;
				const digits = [{ sql: String.raw`CHECK ((note ~ '^\d+$'::text))` }];
				await run(generatePhysicalMigrationSQL(await read([declared])));
				const before = await livePolicy();
				expect(before).toMatchObject([
					{
						qual: String.raw`(note <> 'C:\temp; --'::text)`,
						with_check: String.raw`(note <> '\'::text)`,
					},
				]);
				expect((await read([declared])).changes).toEqual([]);
				for (const other of [
					{ ...policy, using: String.raw`(note <> E'C:\\tmp'::text)` },
					{ ...policy, withCheck: String.raw`(note <> E'\\\\'::text)` },
				])
					expect(
						(
							await read([{ ...declared, rowSecurity: { policies: [other] } }])
						).changes.map(({ kind }) => kind),
					).toEqual(['drop_policy', 'create_policy']);
				expect(await checks()).toEqual(digits);
				const removed = await read([
					{
						...declared,
						rowSecurity: { policies: [] },
						checkConstraints: [],
					},
				]);
				await run(generatePhysicalMigrationSQL(removed));
				expect([await livePolicy(), await checks()]).toEqual([[], []]);
				await run(generatePhysicalDownSQL(removed));
				expect(await livePolicy()).toEqual(before);
				expect(await checks()).toEqual(digits);
			},
		);

		describe('a removed policy', () => {
			async function removed() {
				await executeDdl([
					`CREATE POLICY p ON ${namespace}.employees TO ${reader} USING (true)`,
				]);
				return compare([table('employees', { rowSecurity: { policies: [] } })]);
			}

			it('is created again in DOWN with its role', async () => {
				const diff = await removed();
				await executeDdl(generatePhysicalMigrationSQL(diff));
				expect(await liveRoles()).toEqual([]);
				await executeDdl(generatePhysicalDownSQL(diff));
				expect(await liveRoles()).toEqual([{ roles: [reader] }]);
			});

			it('stays when removals are excluded, and DOWN has nothing to create', async () => {
				const diff = await removed();
				const options = { includeDestructive: false };
				expect(diff.hasDestructive).toBe(true);
				expect(generatePhysicalMigrationSQL(diff, options)).toEqual([]);
				expect(generatePhysicalDownSQL(diff, options)).toEqual([]);
			});
		});

		it('does not touch a policy when another change is made and reversed', async () => {
			await executeDdl([
				`CREATE POLICY p ON ${namespace}.employees TO ${reader} USING (true)`,
			]);
			const diff = await compare([
				declare({ name: 'p', using: 'true', roles: [reader] }, [
					id,
					{ name: 'note', type: 'text', nullable: true },
				]),
			]);
			expect(generatePhysicalMigrationSQL(diff)).toEqual([
				`ALTER TABLE ${namespace}."employees" ADD COLUMN "note" TEXT;`,
			]);
			expect(generatePhysicalDownSQL(diff)).toEqual([
				`ALTER TABLE ${namespace}."employees" DROP COLUMN "note";`,
			]);
		});

		it('creates the policies that it read on a new database with their roles', async () => {
			const spaced = `Read Only ${suffix}`;
			await executeDdl([
				`CREATE ROLE "${spaced}"`,
				`CREATE POLICY p ON ${namespace}.employees TO ${reader}, "${spaced}" USING (true)`,
			]);
			try {
				const { model } = await getSchemaFromDb(
					createPgAdapter(await getTestPool()),
					{ schema: target },
				);
				await dropSchema(target);
				await createSchema(target);
				await executeDdl(
					generatePhysicalDDL(
						createPgPhysicalModel({ mode: 'logical', schema: target, model }),
					),
				);
				expect(await liveRoles()).toEqual([{ roles: [spaced, reader] }]);
			} finally {
				await dropSchema(target);
				await executeDdl([`DROP ROLE "${spaced}"`]);
			}
		});

		it('renders the row-level security of a partitioned table in DOWN and on a new database', async () => {
			const pool = await getTestPool();
			const enabled = async () =>
				(
					await pool.query(
						'SELECT relrowsecurity AS enabled FROM pg_class WHERE oid = $1::regclass',
						[`${namespace}.employees`],
					)
				).rows;
			await executeDdl([
				`DROP TABLE ${namespace}.employees`,
				`CREATE TABLE ${namespace}.employees (id integer NOT NULL) PARTITION BY RANGE (id)`,
				`ALTER TABLE ${namespace}.employees ENABLE ROW LEVEL SECURITY`,
				`CREATE POLICY p ON ${namespace}.employees TO ${reader} USING (true)`,
			]);
			const diff = await compare([
				table('employees', {
					columns: [id, { name: 'note', type: 'text', nullable: true }],
					partition: { strategy: 'RANGE', columns: ['id'] },
					rowSecurity: {
						policies: [{ name: 'p', using: 'true', roles: [reader] }],
					},
				}),
			]);
			await executeDdl(generatePhysicalMigrationSQL(diff));
			await executeDdl(generatePhysicalDownSQL(diff));
			expect(await enabled()).toEqual([{ enabled: true }]);

			const { model } = await getSchemaFromDb(createPgAdapter(pool), {
				schema: target,
			});
			await dropSchema(target);
			await createSchema(target);
			await executeDdl(
				generatePhysicalDDL(
					createPgPhysicalModel({ mode: 'logical', schema: target, model }),
				),
			);
			expect(await enabled()).toEqual([{ enabled: true }]);
			expect(await liveRoles()).toEqual([{ roles: [reader] }]);
		});
	});

	describe('a policy written in another way than PostgreSQL stores it (#2365)', () => {
		const lib = `${target}_lib`;
		const member = `proof_member_${suffix}`;
		const column = (name: string, type: string): ColumnIR =>
			({ name, type, nullable: true }) as ColumnIR;
		const employees: TableIR['columns'] = [
			column('id', 'integer'),
			column('tenant_id', 'integer'),
			column('owner_id', 'integer'),
			column('a', 'boolean'),
			column('b', 'boolean'),
			column('c', 'boolean'),
			column('kind', 'text'),
			{ ...column('rate', 'float'), originalDbType: 'double precision' },
		];
		const declare = (policy: Omit<PgPolicy, 'name'>) =>
			table('employees', {
				columns: employees,
				rowSecurity: { policies: [{ name: 'p', ...policy }] },
			});
		const changed = ['drop_policy', 'create_policy'];

		beforeEach(async () => {
			await createSchema(lib);
			await executeDdl([
				`CREATE ROLE ${member}`,
				`CREATE TABLE ${namespace}.employees (id integer, tenant_id integer, owner_id integer, a boolean, b boolean, c boolean, kind text, rate double precision)`,
				`ALTER TABLE ${namespace}.employees ENABLE ROW LEVEL SECURITY`,
				...[target, lib].map(
					(owner) =>
						`CREATE FUNCTION ${owner}.known(integer) RETURNS boolean STABLE LANGUAGE sql AS 'SELECT true'`,
				),
			]);
		});
		afterEach(async () => {
			await dropSchema(target);
			await dropSchema(lib);
			await executeDdl([`DROP OWNED BY ${member}`, `DROP ROLE ${member}`]);
		});

		/** A session whose path has the schema of the table, with these settings. */
		function session(...settings: string[]) {
			const pool = new pg.Pool({
				connectionString: process.env.DATABASE_URL,
				options: [`search_path=${target}`, ...settings]
					.map((setting) => `-c ${setting}`)
					.join(' '),
			});
			onTestFinished(() => pool.end());
			return pool;
		}

		/** The statements that the clients of a pool send; `before` runs ahead of each one. */
		function recorded(pool: pg.Pool, before = async (_sql: string) => {}) {
			const sent: string[] = [];
			pool.on('connect', (client) => {
				const query = client.query.bind(client) as (
					...args: unknown[]
				) => Promise<unknown>;
				Object.assign(client, {
					query: async (...args: unknown[]) => {
						const [first] = args;
						const sql =
							typeof first === 'string'
								? first
								: (first as pg.QueryConfig).text;
						sent.push(sql);
						await before(sql);
						return query(...args);
					},
				});
			});
			return sent;
		}
		const views = (sent: readonly string[]) =>
			sent.filter((sql) => sql.startsWith('CREATE TEMP VIEW')).length;

		async function diffOf(
			tables: readonly TableIR[],
			pool: pg.Pool | pg.PoolClient = session(),
			options: Parameters<typeof comparePgDatabaseSchema>[2] = {},
		) {
			return comparePgDatabaseSchema(
				'release' in pool
					? createPgAdapter(pool, { borrowedClient: true })
					: createPgAdapter(pool),
				createPgPhysicalModel({
					mode: 'logical',
					schema: target,
					model: new ModelIRImpl(
						new Map(tables.map((item) => [item.name, item])),
						new Map(),
					),
				}),
				options,
			);
		}
		const kinds = async (...args: Parameters<typeof diffOf>) =>
			(await diffOf(...args)).changes.map(({ kind }) => kind);
		const live = (sql: string, name = 'employees') =>
			executeDdl([
				`CREATE POLICY p ON ${namespace}.${name} ${sql.replaceAll('@lib', lib).replaceAll('@', target)}`,
			]);

		it.each<[string, string, Omit<PgPolicy, 'name'>]>([
			[
				'the policy of the guide',
				`USING (kind = current_setting('app.tenant'))`,
				{ using: "kind = current_setting('app.tenant')" },
			],
			[
				'two clauses on other columns',
				'USING (tenant_id = 1) WITH CHECK (owner_id = 2)',
				{ using: 'tenant_id=1', withCheck: 'owner_id=2' },
			],
			[
				'a function that the path finds',
				'USING (@.known(id) AND a)',
				{ using: 'known(id) and a' },
			],
			[
				'a subquery on the table of the policy',
				'USING (EXISTS (SELECT 1 FROM @.employees e WHERE e.id = employees.owner_id))',
				{
					using:
						'exists (select 1 from employees e where e.id = employees.owner_id)',
				},
			],
			[
				'the name of the table in a subquery on it, with a group and an order',
				'USING (tenant_id IN (SELECT max(e.tenant_id) FROM @.employees e WHERE e.owner_id = employees.owner_id GROUP BY e.kind ORDER BY e.kind))',
				{
					using:
						'tenant_id in (select max(e.tenant_id) from employees e where e.owner_id = employees.owner_id group by e.kind order by e.kind)',
				},
			],
			[
				'expressions that PostgreSQL has a syntax for',
				"USING (CASE WHEN coalesce(kind, 'x') LIKE 'a%' THEN greatest(id, 2) = ANY (ARRAY[1, owner_id]) ELSE nullif(id, 1) IS DISTINCT FROM 2 AND (a IS TRUE) AND current_user <> 'x' COLLATE \"C\" END)",
				{
					using:
						"case when coalesce(kind, 'x') like 'a%' then greatest(id, 2) = any (array[1, owner_id]) else nullif(id, 1) is distinct from 2 and (a is true) and current_user <> 'x' collate \"C\" end",
				},
			],
			[
				'a name that looks like a part of a stored expression',
				'USING (EXISTS (SELECT 1 FROM @.employees "{X :opno 5}" WHERE "{X :opno 5}".a))',
				{
					using:
						'exists (select 1 from employees "{X :opno 5}" where "{X :opno 5}".a)',
				},
			],
			[
				'a check alone',
				'FOR INSERT WITH CHECK (tenant_id = 1)',
				{ command: 'INSERT', withCheck: 'tenant_id=1' },
			],
		])('finds no change for %s', async (_, sql, policy) => {
			await live(sql);
			expect((await diffOf([declare(policy)])).changes).toEqual([]);
		});

		describe('a list that PostgreSQL writes in two ways', () => {
			/** The changes of a policy with the list and `rest`, stored as after a dump and its restoration. */
			const changesWith = async (rest: string, pool = session()) => {
				await executeDdl([
					`CREATE TABLE ${namespace}.badges (kind varchar(9), owner_id integer)`,
					`ALTER TABLE ${namespace}.badges ENABLE ROW LEVEL SECURITY`,
				]);
				await live(`USING (kind IN ('x', 'y')${rest})`, 'badges');
				const text = async () =>
					(
						await (
							await getTestPool()
						).query(
							"SELECT qual FROM pg_policies WHERE schemaname = $1 AND tablename = 'badges'",
							[target],
						)
					).rows[0].qual as string;
				const first = await text();
				await executeDdl([`DROP POLICY p ON ${namespace}.badges`]);
				await live(`USING (${first})`, 'badges');
				expect(await text()).not.toBe(first);
				const badges = table('badges', {
					columns: [
						{ ...column('kind', 'text'), originalDbType: 'varchar(9)' },
						column('owner_id', 'integer'),
					],
					rowSecurity: {
						policies: [{ name: 'p', using: `kind in ('x', 'y')${rest}` }],
					},
				});
				return kinds(
					[badges, table('employees', { columns: employees })],
					pool,
				);
			};

			it('finds no change', async () => {
				expect(await changesWith('')).toEqual([]);
			});

			it('reports another operator that the text does not name', async () => {
				await executeDdl([
					`CREATE OPERATOR ${lib}.= (LEFTARG = integer, RIGHTARG = integer, FUNCTION = pg_catalog.int4eq)`,
				]);
				const rest = ` and owner_id is distinct from 2 and owner_id operator(${lib}.=) 1`;
				expect(
					await changesWith(
						rest,
						session(`search_path=${lib},pg_catalog,${target}`),
					),
				).toEqual(changed);
			});
		});

		it('finds no change on a table whose name is not a plain identifier', async () => {
			await executeDdl([
				`CREATE TABLE ${namespace}."café ""1""" (id integer)`,
				`ALTER TABLE ${namespace}."café ""1""" ENABLE ROW LEVEL SECURITY`,
				`CREATE POLICY p ON ${namespace}."café ""1""" USING (id = 1)`,
			]);
			const answer = async (using: string) =>
				(
					await comparePgDatabaseSchema(
						createPgAdapter(session()),
						createPgPhysicalModel({
							mode: 'physical',
							schema: target,
							model: new ModelIRImpl(
								new Map([
									[
										'café "1"',
										table('café "1"', {
											columns: [column('id', 'integer')],
											rowSecurity: { policies: [{ name: 'p', using }] },
										}),
									],
								]),
								new Map(),
							),
						}),
					)
				).changes
					// The table that every test of this block has is not declared here.
					.filter(({ table: name }) => name !== 'employees')
					.map(({ kind }) => kind);
			expect(await answer('id=1')).toEqual([]);
			expect(await answer('id=2')).toEqual(changed);
		});

		it('finds no change on a partitioned table and its partition', async () => {
			await executeDdl([
				`CREATE TABLE ${namespace}.events (id integer NOT NULL) PARTITION BY RANGE (id)`,
				`CREATE TABLE ${namespace}.events_low PARTITION OF ${namespace}.events FOR VALUES FROM (0) TO (10)`,
				`ALTER TABLE ${namespace}.events ENABLE ROW LEVEL SECURITY`,
				`ALTER TABLE ${namespace}.events_low ENABLE ROW LEVEL SECURITY`,
			]);
			await live('USING (id > 1)', 'events');
			await live('USING (id > 2)', 'events_low');
			const policies = (using: string) => ({
				rowSecurity: { policies: [{ name: 'p', using }] },
			});
			const answer = async (parent: string, partition: string) =>
				(
					await diffOf([
						table('events', {
							...policies(parent),
							partition: { strategy: 'RANGE', columns: ['id'] },
						}),
						table('events_low', policies(partition)),
						table('employees', { columns: employees }),
					])
				).changes.map(({ kind, table: name }) => `${kind} ${name}`);
			expect(await answer('id>1', 'id>2')).toEqual([]);
			expect(await answer('id>1', 'id>3')).toEqual([
				'drop_policy events_low',
				'create_policy events_low',
			]);
		});

		it.each<[string, string, Omit<PgPolicy, 'name'>]>([
			['another constant', 'USING (tenant_id = 1)', { using: 'tenant_id=2' }],
			[
				'a function of another schema',
				'USING (@lib.known(id))',
				{ using: 'known(id)' },
			],
			[
				'the functions of the two clauses exchanged',
				'USING (@.known(id)) WITH CHECK (@lib.known(id))',
				{ using: `${lib}.known( id )`, withCheck: 'known( id )' },
			],
			[
				'a condition moved to the other clause',
				'USING (a AND b) WITH CHECK (c)',
				{ using: 'a', withCheck: 'b and c' },
			],
			[
				'a check that the database does not have',
				'USING (a AND b)',
				{ using: 'a and b', withCheck: 'c' },
			],
			[
				'a check that the schema does not declare',
				'USING (a AND b) WITH CHECK (b)',
				{ using: 'a and b' },
			],
			[
				'another command',
				'FOR SELECT USING (a AND b)',
				{ command: 'UPDATE', using: 'a and b' },
			],
			['another kind', 'AS RESTRICTIVE USING (a AND b)', { using: 'a and b' }],
			[
				'other declared roles',
				'TO pg_read_all_data USING (a AND b)',
				{ roles: ['pg_monitor'], using: 'a and b' },
			],
			[
				'a comparison of two rows, which dbsp does not read',
				'USING ((id, tenant_id) < (10, 20))',
				{ using: '(id, tenant_id) < (10, 20)' },
			],
		])('reports %s', async (_, sql, policy) => {
			await live(sql);
			expect(await kinds([declare(policy)])).toEqual(changed);
		});

		it('reports another constant that the session would round', async () => {
			await live("USING (rate = '0.30000000000000004'::float8)");
			const rounding = session('extra_float_digits=0');
			expect(
				await kinds([declare({ using: "rate = '0.3'::float8" })], rounding),
			).toEqual(changed);
			expect(
				await kinds(
					[declare({ using: "rate = '0.30000000000000004'::float8" })],
					rounding,
				),
			).toEqual([]);
		});

		it('reports a call that now has another function of the same name', async () => {
			const overload = (type: string, answer: boolean) =>
				`CREATE FUNCTION ${target}.h(${type}) RETURNS boolean STABLE LANGUAGE sql AS 'SELECT ${answer}'`;
			await executeDdl([overload('anyelement', false)]);
			await live('USING (@.h(id) AND @.h(kind))');
			const using = `${target}.h(id) and ${target}.h(kind)`;
			expect(await kinds([declare({ using })])).toEqual([]);
			await executeDdl([overload('integer', true)]);
			expect(await kinds([declare({ using })])).toEqual(changed);
			// The policy now uses the two functions, as the declared SQL does.
			await executeDdl([
				`ALTER POLICY p ON ${namespace}.employees WITH CHECK (${target}.h(owner_id))`,
			]);
			expect(
				await kinds([declare({ using, withCheck: `${target}.h(owner_id)` })]),
			).toEqual(changed);
		});

		it('reports two calls that are exchanged in the same text', async () => {
			const mark = `${target}.mark`;
			const casts = (ofText: string, ofVarchar: string) => [
				`CREATE CAST (text AS ${mark}) WITH FUNCTION ${target}.${ofText}(text)`,
				`CREATE CAST (varchar AS ${mark}) WITH FUNCTION ${target}.${ofVarchar}(text)`,
			];
			await executeDdl([
				`CREATE TYPE ${mark} AS (ok boolean)`,
				...['yes', 'no'].map(
					(name) =>
						`CREATE FUNCTION ${target}.${name}(text) RETURNS ${mark} IMMUTABLE LANGUAGE sql AS 'SELECT ROW(${name === 'yes'})::${mark}'`,
				),
				...casts('yes', 'no'),
			]);
			await live('USING ((kind::@.mark).ok AND ((kind::varchar)::@.mark).ok)');
			const using = `(kind::${mark}).ok and ((kind::varchar)::${mark}).ok`;
			expect(await kinds([declare({ using })])).toEqual([]);
			await executeDdl([
				`DROP CAST (text AS ${mark})`,
				`DROP CAST (varchar AS ${mark})`,
				...casts('no', 'yes'),
			]);
			expect(await kinds([declare({ using })])).toEqual(changed);
		});

		describe('when PostgreSQL does not answer', () => {
			const policy = { using: `${lib}.known(id) and a` };
			const both = async (pool: pg.Pool) => [
				await kinds([declare(policy)], pool),
				await kinds([declare(policy)], pool, {
					requireExpressionCanonicalization: true,
				}),
			];
			const trigger = async (body: string) => {
				await executeDdl([
					`CREATE FUNCTION ${lib}.on_view() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN ${body} END $$`,
					`CREATE EVENT TRIGGER view_${suffix} ON ddl_command_start WHEN TAG IN ('CREATE VIEW') EXECUTE FUNCTION ${lib}.on_view()`,
				]);
				onTestFinished(() =>
					executeDdl([`DROP EVENT TRIGGER IF EXISTS view_${suffix}`]),
				);
			};

			beforeEach(async () => {
				await live('USING (@lib.known(id) AND a)');
				await executeDdl([
					`GRANT USAGE ON SCHEMA ${target}, ${lib} TO ${member}`,
					`GRANT INSERT ON ${namespace}.employees TO ${member}`,
					// Another test file of this database may have created it.
					`DO $$ BEGIN IF to_regnamespace('dbsp_meta') IS NOT NULL THEN
						GRANT USAGE ON SCHEMA dbsp_meta TO ${member};
						GRANT SELECT ON ALL TABLES IN SCHEMA dbsp_meta TO ${member};
					END IF; END $$`,
				]);
				expect(await both(session())).toEqual([[], []]);
				expect(await both(session(`role=${member}`))).toEqual([[], []]);
			});
			afterEach(() =>
				executeDdl([`DROP EVENT TRIGGER IF EXISTS view_${suffix}`]),
			);

			it('reports the difference in a read-only session', async () => {
				expect(await both(session('default_transaction_read_only=on'))).toEqual(
					[changed, changed],
				);
			});

			it('reports the difference to a role without TEMP', async () => {
				const { rows } = await (await getTestPool()).query(
					'SELECT quote_ident(current_database()) AS name',
				);
				const right = (grant: string) =>
					executeDdl([grant.replace('@', rows[0].name)]);
				await right('REVOKE TEMP ON DATABASE @ FROM PUBLIC');
				try {
					expect(await both(session(`role=${member}`))).toEqual([
						changed,
						changed,
					]);
				} finally {
					await right('GRANT TEMP ON DATABASE @ TO PUBLIC');
				}
			});

			it('reports the difference to a role without USAGE on a schema', async () => {
				await executeDdl([`REVOKE USAGE ON SCHEMA ${lib} FROM ${member}`]);
				expect(await both(session(`role=${member}`))).toEqual([
					changed,
					changed,
				]);
			});

			it('reports the difference when an event trigger refuses the view', async () => {
				await trigger("RAISE EXCEPTION 'no view here';");
				expect(await both(session())).toEqual([changed, changed]);
			});

			it('throws when the query is cancelled', async () => {
				await trigger(
					'PERFORM pg_cancel_backend(pg_backend_pid()); PERFORM pg_sleep(20);',
				);
				await expect(both(session())).rejects.toMatchObject({ code: '57014' });
			});

			it('reports a text that PostgreSQL refuses', async () => {
				expect(
					await kinds([declare({ using: 'no_such_function(id)' })]),
				).toEqual(changed);
			});

			it('sends no view for a text that dbsp does not write', async () => {
				const pool = session();
				const sent = recorded(pool);
				expect(
					await kinds([declare({ using: `${policy.using} -- same` })], pool),
				).toEqual(changed);
				expect(views(sent)).toBe(0);
				expect(await kinds([declare(policy)], pool)).toEqual([]);
				expect(views(sent)).toBe(2);
			});

			it('sends no view without the canonical forms', async () => {
				const pool = session();
				const sent = recorded(pool);
				expect(
					await kinds([declare(policy)], pool, {
						canonicalizeExpressions: false,
					}),
				).toEqual(changed);
				expect(sent.filter((sql) => /\bCREATE\b/i.test(sql))).toEqual([]);
				// The option holds for its call only.
				expect(await kinds([declare(policy)], pool)).toEqual([]);
				expect(views(sent)).toBe(2);
			});
		});

		it.each([
			['the check', { using: 'tenant_id=1', withCheck: 'owner_id=3' }],
			['the filter', { using: 'tenant_id=3', withCheck: 'owner_id=2' }],
		])(
			'creates again in DOWN the two texts that it read when %s differs',
			async (_, policy) => {
				await live('USING (tenant_id = 1) WITH CHECK (owner_id = 2)');
				const diff = await diffOf([declare(policy)]);
				expect(generatePhysicalDownSQL(diff)).toEqual([
					`DROP POLICY IF EXISTS "p" ON ${namespace}."employees";`,
					`CREATE POLICY "p" ON ${namespace}."employees" AS PERMISSIVE FOR ALL USING ((tenant_id = 1)) WITH CHECK ((owner_id = 2));`,
				]);
			},
		);

		it.each([
			[2, 1, []],
			[1, 2, changed],
		])(
			'reports a policy that changed after it was read, from %i to %i',
			async (before, after, next) => {
				await live(`USING (tenant_id = ${before})`);
				let alterations = 0;
				const pool = session();
				recorded(pool, async (sql) => {
					if (alterations > 0 || !sql.startsWith('CREATE TEMP VIEW')) return;
					alterations += 1;
					await executeDdl([
						`ALTER POLICY p ON ${namespace}.employees USING (tenant_id = ${after})`,
					]);
				});
				const declared = [declare({ using: 'tenant_id=1' })];
				expect(await kinds(declared, pool)).toEqual(changed);
				expect(alterations).toBe(1);
				expect(await kinds(declared, pool)).toEqual(next);
			},
		);

		it('makes a change of the policy wait for the end of the proof', async () => {
			const observer = await getTestPool();
			// As a dump and its restoration store it: the proof then reads a third view.
			const using = "kind::varchar in ('x', 'y')";
			await live(`USING (${using})`);
			const { rows: stored } = await observer.query(
				"SELECT qual FROM pg_policies WHERE schemaname = $1 AND tablename = 'employees'",
				[target],
			);
			await executeDdl([
				`ALTER POLICY p ON ${namespace}.employees USING (${stored[0].qual})`,
			]);
			const other = await session(
				'lock_timeout=20s',
				'application_name=change',
			).connect();
			const waitsForProof = async () => {
				const blocking = await observer.query(
					`SELECT proof.application_name AS by
					   FROM pg_stat_activity waiting, pg_stat_activity proof
					  WHERE waiting.application_name = 'change' AND proof.pid = ANY(pg_blocking_pids(waiting.pid))`,
				);
				expect(blocking.rows).toEqual([{ by: 'proof' }]);
			};
			let altered: Promise<unknown> | undefined;
			let created = 0;
			let ended = false;
			const pool = session('application_name=proof');
			recorded(pool, async (sql) => {
				if (sql.startsWith('CREATE TEMP VIEW')) created += 1;
				// The first view is there, and the second one is not.
				if (created === 2 && altered === undefined) {
					altered = other
						.query(
							`ALTER POLICY p ON ${namespace}.employees USING (tenant_id = 2)`,
						)
						.then(
							() => 'done',
							(error: unknown) => error,
						);
					await vi.waitFor(waitsForProof, { timeout: 10_000, interval: 50 });
				}
				// Before each statement, and the one that gives the lock back.
				if (altered === undefined || ended) return;
				await waitsForProof();
				ended = created === 3 && sql.startsWith('ROLLBACK');
			});
			try {
				const declared = [declare({ using })];
				expect(await kinds(declared, pool)).toEqual([]);
				expect([created, ended]).toEqual([3, true]);
				expect(await altered).toBe('done');
				expect(await kinds(declared)).toEqual(changed);
			} finally {
				await altered;
				other.release();
			}
		});

		it('leaves a lent client and its transaction as they were', async () => {
			await live('USING (tenant_id = 1)');
			const client = await session().connect();
			try {
				await client.query('BEGIN');
				await client.query(`SET LOCAL search_path TO ${target}, ${lib}`);
				await client.query('SET LOCAL extra_float_digits TO 0');
				await client.query(`SET LOCAL DateStyle TO 'SQL, DMY'`);
				await client.query('SET LOCAL IntervalStyle TO iso_8601');
				await client.query('CREATE TEMP VIEW own_view AS SELECT 1 AS one');
				await client.query(
					`INSERT INTO ${namespace}.employees (id) VALUES (7)`,
				);
				const state = async () =>
					(
						await client.query(
							`SELECT current_setting('search_path') AS path, current_setting('extra_float_digits') AS digits,
							        current_setting('DateStyle') AS dates, current_setting('IntervalStyle') AS intervals,
							        (SELECT one FROM pg_temp.own_view) AS one,
							        ARRAY(SELECT relname::text FROM pg_class WHERE relnamespace = pg_my_temp_schema()) AS temporary,
							        ARRAY(SELECT id FROM ${namespace}.employees) AS ids`,
						)
					).rows[0];
				const expected = {
					path: `${target}, ${lib}`,
					digits: '0',
					dates: 'SQL, DMY',
					intervals: 'iso_8601',
					one: 1,
					temporary: ['own_view'],
					ids: [7],
				};
				expect(await state()).toEqual(expected);
				expect(
					await kinds([declare({ using: 'tenant_id=1' })], client),
				).toEqual([]);
				expect(await state()).toEqual(expected);
				expect(
					await kinds([declare({ using: 'no_such_function(id)' })], client),
				).toEqual(changed);
				expect(await state()).toEqual(expected);
				// The server ends the second view of the proof, and the error is thrown.
				await executeDdl([
					`CREATE FUNCTION ${lib}.on_view() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN
						IF EXISTS (SELECT FROM pg_catalog.pg_class WHERE relnamespace = pg_my_temp_schema() AND relname LIKE '\\_dbsp\\_policy\\_%') THEN
							RAISE WARNING 'second view'; PERFORM pg_cancel_backend(pg_backend_pid()); PERFORM pg_sleep(20);
						END IF; END $$`,
					`CREATE EVENT TRIGGER view_${suffix} ON ddl_command_start WHEN TAG IN ('CREATE VIEW') EXECUTE FUNCTION ${lib}.on_view()`,
				]);
				const notices: unknown[] = [];
				client.on('notice', ({ message }) => notices.push(message));
				try {
					await expect(
						kinds([declare({ using: 'tenant_id=1' })], client),
					).rejects.toMatchObject({ code: '57014' });
					expect(notices).toEqual(['second view']);
				} finally {
					await executeDdl([`DROP EVENT TRIGGER view_${suffix}`]);
				}
				expect(await state()).toEqual(expected);
			} finally {
				// Before the schema is dropped: the transaction has locks on it.
				await client.query('ROLLBACK');
				client.release();
			}
		});

		it('adopts the table with migratePg, which then has nothing to do', async () => {
			await live('USING (tenant_id = 1)');
			const physical = createPgPhysicalModel({
				mode: 'logical',
				schema: target,
				model: new ModelIRImpl(
					new Map([
						[
							'employees',
							{ ...declare({ using: 'tenant_id=1' }), adopt: true },
						],
					]),
					new Map(),
				),
			});
			const pool = session();
			const first = await migratePg(
				pool,
				{ physical },
				{ initialize: 'adopt-existing' },
			);
			expect(first).toEqual({ kind: 'applied', applied: ['adopt_table'] });
			expect(await migratePg(pool, { physical })).toMatchObject({
				kind: 'no-drift',
			});
		});
	});

	it('reports a stale forward enum drop', async () => {
		const pool = await getTestPool();
		await pool.query(`CREATE TYPE ${namespace}.shade AS ENUM ('red')`);
		const sql = generatePhysicalMigrationSQL(await compare());
		expect(sql).toEqual([`DROP TYPE ${namespace}."shade";`]);
		await pool.query(sql[0]!);
		const { rows } = await pool.query('SELECT to_regtype($1) AS type', [
			`${target}.shade`,
		]);
		expect(rows).toEqual([{ type: null }]);
		await expect(pool.query(sql[0]!)).rejects.toMatchObject({ code: '42704' });
	});

	it('renders nothing of a diff that removes enum values', async () => {
		await executeDdl([
			`CREATE TYPE ${namespace}.shade AS ENUM ('red', 'green', 'blue')`,
			`CREATE TYPE ${namespace}.retired AS ENUM ('old')`,
		]);
		const diff = await compare([], enumModel);
		expect(() => generatePhysicalMigrationSQL(diff)).toThrow(
			DataMigrationRequiredError,
		);
	});

	it('reports stale forward identity removal', async () => {
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE ${namespace}.identity_only (id integer GENERATED ALWAYS AS IDENTITY)`,
		);
		const sql = generatePhysicalMigrationSQL(
			await compare([table('identity_only')]),
		);
		expect([
			[
				`ALTER TABLE ${namespace}."identity_only" ALTER COLUMN "id" DROP IDENTITY;`,
			],
			[
				`ALTER TABLE ${namespace}."identity_only" ALTER COLUMN "id" DROP IDENTITY IF EXISTS;`,
			],
		]).toContainEqual(sql);
		await pool.query(sql[0]!);
		const { rows } = await pool.query(
			`SELECT attidentity FROM pg_catalog.pg_attribute
			 WHERE attrelid = $1::regclass AND attname = 'id'`,
			[`${target}.identity_only`],
		);
		expect(rows).toEqual([{ attidentity: '' }]);
		await expect(pool.query(sql[0]!)).rejects.toMatchObject({ code: '55000' });
		expect(sql).toEqual([
			`ALTER TABLE ${namespace}."identity_only" ALTER COLUMN "id" DROP IDENTITY;`,
		]);
	});

	it('tolerates undoing unapplied identity addition', async () => {
		await executeDdl([
			`CREATE TABLE ${namespace}.identity_only (id integer NOT NULL)`,
		]);
		const diff = await compare([
			table('identity_only', { columns: [{ ...id, identity: 'always' }] }),
		]);
		const down = generatePhysicalDownSQL(diff, { includeDestructive: true });
		expect(down).toEqual([
			`ALTER TABLE ${namespace}."identity_only" ALTER COLUMN "id" DROP IDENTITY IF EXISTS;`,
		]);
		await checkGuardedDrop(
			down[0]!,
			`ALTER TABLE ${namespace}."identity_only" ALTER COLUMN "id" DROP IDENTITY;`,
			'55000',
		);
	});

	it('tolerates undoing unapplied enum, extension and sequence creation', async () => {
		const diff = await compare(
			[],
			enumModel,
			[{ name: 'dbsp_484_unapplied_ext', schema: 'public' }],
			new Map([['unapplied_seq', { name: 'unapplied_seq' }]]),
		);
		const down = generatePhysicalDownSQL(diff, { includeDestructive: true });
		expect(down).toEqual([
			`DROP TYPE IF EXISTS ${namespace}."shade";`,
			'DROP EXTENSION IF EXISTS "dbsp_484_unapplied_ext";',
			`DROP SEQUENCE IF EXISTS ${namespace}."unapplied_seq";`,
		]);
		await checkGuardedDrop(
			down[0]!,
			`DROP TYPE ${namespace}."shade";`,
			'42704',
		);
		await checkGuardedDrop(
			down[1]!,
			'DROP EXTENSION "dbsp_484_unapplied_ext";',
			'42704',
		);
		await checkGuardedDrop(
			down[2]!,
			`DROP SEQUENCE ${namespace}."unapplied_seq";`,
			'42P01',
		);
	});

	async function createPartitions() {
		await executeDdl([
			`CREATE TABLE ${namespace}.parted (v integer NOT NULL) PARTITION BY RANGE (v)`,
			`CREATE TABLE ${namespace}.parted_first PARTITION OF ${namespace}.parted FOR VALUES FROM (0) TO (5)`,
		]);
	}

	it('drops a parent with its partitions, and tolerates a second run', async () => {
		await createPartitions();
		const sql = generatePhysicalMigrationSQL(await compare());
		expect(sql).toEqual([
			guardedDrop(`'${namespace}."parted"', '${namespace}."parted_first"'`),
		]);
		const pool = await getTestPool();
		await pool.query(sql[0]!);
		const { rows } = await pool.query(
			'SELECT to_regclass($1) AS parent, to_regclass($2) AS child',
			[`${target}.parted`, `${target}.parted_first`],
		);
		expect(rows).toEqual([{ parent: null, child: null }]);
		await pool.query(sql[0]!);
	});

	it('tolerates an attached index removed by the preceding parent index drop', async () => {
		await createPartitions();
		await executeDdl([`CREATE INDEX p_idx ON ${namespace}.parted (v)`]);
		const columns = [{ ...id, name: 'v' }];
		const sql = generatePhysicalMigrationSQL(
			await compare([
				table('parted', {
					columns,
					partition: { strategy: 'RANGE', columns: ['v'] },
				}),
				table('parted_first', { columns }),
			]),
		);
		expect(sql).toEqual([
			`DROP INDEX IF EXISTS ${namespace}."p_idx";`,
			`DROP INDEX IF EXISTS ${namespace}."parted_first_v_idx";`,
		]);
		const pool = await getTestPool();
		await pool.query(sql[0]!);
		const { rows } = await pool.query('SELECT to_regclass($1) AS attached', [
			`${target}.parted_first_v_idx`,
		]);
		expect(rows).toEqual([{ attached: null }]);
		await checkGuardedDrop(
			sql[1]!,
			`DROP INDEX ${namespace}."parted_first_v_idx";`,
			'42704',
		);
	});

	it('tolerates an inherited check removed with the preceding parent constraint', async () => {
		await executeDdl([
			`CREATE TABLE ${namespace}.inherited (v integer NOT NULL CONSTRAINT inherited_positive CHECK(v > 0))`,
			`CREATE TABLE ${namespace}.inherited_child () INHERITS (${namespace}.inherited)`,
		]);
		const columns = [{ ...id, name: 'v' }];
		const sql = generatePhysicalMigrationSQL(
			await compare([
				table('inherited', { columns }),
				table('inherited_child', { columns }),
			]),
		);
		expect(sql).toEqual([
			`ALTER TABLE ${namespace}."inherited" DROP CONSTRAINT IF EXISTS "inherited_positive";`,
			`ALTER TABLE ${namespace}."inherited_child" DROP CONSTRAINT IF EXISTS "inherited_positive";`,
		]);
		await executeDdl([sql[0]!]);
		const pool = await getTestPool();
		const { rows } = await pool.query(
			`SELECT conname FROM pg_catalog.pg_constraint
			 WHERE conrelid = $1::regclass AND conname = 'inherited_positive'`,
			[`${target}.inherited_child`],
		);
		expect(rows).toEqual([]);
		await checkGuardedDrop(
			sql[1]!,
			`ALTER TABLE ${namespace}."inherited_child" DROP CONSTRAINT "inherited_positive";`,
			'42704',
		);
	});

	it('drops a policy before the column it reads', async () => {
		await executeDdl([
			`CREATE TABLE ${namespace}.policy_parent (id integer NOT NULL, old_policy_column integer)`,
			`CREATE POLICY dependent_policy ON ${namespace}.policy_parent USING (old_policy_column > 0)`,
		]);
		const sql = generatePhysicalMigrationSQL(
			await compare([
				table('policy_parent', {
					rowSecurity: { policies: [], enabled: false },
				}),
			]),
		);
		expect(sql).toEqual([
			`DROP POLICY IF EXISTS "dependent_policy" ON ${namespace}."policy_parent";`,
			`ALTER TABLE ${namespace}."policy_parent" DROP COLUMN "old_policy_column";`,
		]);
		await executeDdl(sql);
		await checkGuardedDrop(
			sql[0]!,
			`DROP POLICY "dependent_policy" ON ${namespace}."policy_parent";`,
			'42704',
		);
	});
});

describe('policies of a model that was read from another schema', () => {
	const source = `policy_source_${suffix}`;
	const target = `policy_target_${suffix}`;
	beforeEach(async () => {
		await createSchema(source);
		await createSchema(target);
		await executeDdl([
			`CREATE TABLE ${source}.teams (member text NOT NULL)`,
			`CREATE TABLE ${source}.employees (id integer NOT NULL, name text NOT NULL)`,
			`CREATE FUNCTION ${source}.known(name text) RETURNS boolean LANGUAGE sql AS 'SELECT true'`,
			`CREATE COLLATION ${source}.plain FROM "C"`,
		]);
	});
	afterEach(async () => {
		await dropSchema(target);
		await dropSchema(source);
	});

	const physical = (model: ModelIR, schemaName: string) =>
		createPgPhysicalModel({ mode: 'physical', model, schema: schemaName });

	it.each([
		[
			'USING reads another table',
			`USING (EXISTS (SELECT 1 FROM ${source}.teams WHERE member = name))`,
			`table ${source}.teams`,
		],
		[
			'WITH CHECK calls a function',
			`FOR INSERT WITH CHECK (${source}.known(name))`,
			`function ${source}.known(text)`,
		],
		[
			'WITH CHECK counts the rows of its own table',
			`FOR INSERT WITH CHECK ((SELECT count(*) FROM ${source}.employees) < 5)`,
			`table ${source}.employees`,
		],
		[
			'WITH CHECK compares the row with the rows of its own table',
			`FOR INSERT WITH CHECK (NOT EXISTS (SELECT 1 FROM ${source}.employees other WHERE other.name = employees.name))`,
			`table ${source}.employees`,
		],
		[
			'USING names its own table',
			`USING (pg_catalog.has_table_privilege('${source}.employees'::regclass, 'INSERT'))`,
			`table ${source}.employees`,
		],
		[
			'USING names a collation',
			`USING (name COLLATE ${source}.plain < 'm')`,
			`collation ${source}.plain`,
		],
	])('refuses another schema when %s', async (_case, clause, object) => {
		await executeDdl([
			`CREATE POLICY "readTeam" ON ${source}.employees ${clause}`,
		]);
		const adapter = createPgAdapter(await getTestPool());
		const read = await adapter.introspect({ schema: source });
		const { model, extras } = await getSchemaFromDb(adapter, {
			schema: source,
		});
		// The definition has no policy, so it has nothing to handle.
		expect(extras?.boundTo).toBeUndefined();
		const refusal = {
			name: 'PgSchemaBindingError',
			message: expect.stringContaining(
				`- policy "readTeam" of table "employees": ${object}\n`,
			),
		};
		for (const bound of [read, model]) {
			expect(() => physical(bound, target)).toThrow(
				expect.objectContaining(refusal),
			);
			expect(() =>
				createPgPhysicalModel({
					mode: 'logical',
					dbCasing: 'snake_case',
					model: bound,
					schema: target,
				}),
			).toThrow(expect.objectContaining(refusal));
			// The internal generator and comparison take a model without the factory.
			expect(() => generateDDL(bound, { schemaName: target })).toThrow(
				expect.objectContaining(refusal),
			);
		}
		// The schema that was read stays a target, forward and back.
		const own = physical(read, source);
		expect(
			generatePhysicalDDL(own).filter((sql) => sql.includes('CREATE POLICY')),
		).toHaveLength(1);
		const diff = await comparePgDatabaseSchema(adapter, own);
		expect(diff.changes).toEqual([]);
		await executeDdl([`DROP POLICY "readTeam" ON ${source}.employees`]);
		const missing = await comparePgDatabaseSchema(adapter, own);
		await executeDdl(generatePhysicalMigrationSQL(missing));
		await expect(comparePgDatabaseSchema(adapter, own)).resolves.toMatchObject({
			changes: [],
		});
		await executeDdl(generatePhysicalDownSQL(missing));
		const { rows } = await (await getTestPool()).query(
			'SELECT policyname FROM pg_policies WHERE schemaname = $1',
			[source],
		);
		expect(rows).toEqual([]);
	});

	it('says what to do with a policy that calls a shared function, and keeps the link without its entry', async () => {
		await executeDdl([
			`CREATE POLICY shared ON ${source}.employees USING (${source}.known(name))`,
			`CREATE POLICY team ON ${source}.employees USING (EXISTS (SELECT 1 FROM ${source}.teams WHERE member = name))`,
		]);
		const adapter = createPgAdapter(await getTestPool());
		const read = await adapter.introspect({
			schema: source,
			include: ['employees'],
		});
		const bound = (model: ModelIR) =>
			rowSecurityOf(model.getTable('employees'))?.policies.map(
				({ name, boundTo }) => [name, boundTo],
			);
		expect(read.boundTo).toBeUndefined();
		expect(bound(read)).toEqual([
			[
				'shared',
				{ schema: source, objects: [`function ${source}.known(text)`] },
			],
			['team', { schema: source, objects: [`table ${source}.teams`] }],
		]);
		const message = (...items: string[]) =>
			[
				`This schema was read from "${source}", and the target is "${target}". These items still use objects of "${source}":`,
				...items,
				'For each item, do one of these, then remove its entry from boundTo (for a policy, the boundTo of the policy itself):',
				`- Create the object in "${target}" if the schema does not declare it, and write the SQL text or the dbType for "${target}".`,
				"- For nextval of a text, point the default at the sequence of the copy: { sequence: '<name>' }.",
				'- For what a declaration cannot say with a schema, such as an operator class, remove the index and create it yourself.',
				`- For a policy, write its SQL for "${target}", or remove it from the schema and create it yourself.`,
				`- To keep the link to "${source}", write the schema of each object listed above where its SQL leaves it out, and change nothing else in the item.`,
			].join('\n');
		const items = [
			`- policy "shared" of table "employees": function ${source}.known(text)`,
			`- policy "team" of table "employees": table ${source}.teams`,
		];
		expect(() => physical(read, target)).toThrow(
			expect.objectContaining({ message: message(...items) }),
		);
		const unbound = (model: ModelIR, freed: string): ModelIR => {
			const table: PgTableIR = model.getTable('employees')!;
			const rowSecurity = {
				...table.rowSecurity,
				policies: table.rowSecurity!.policies.map(({ boundTo, ...policy }) =>
					policy.name === freed || boundTo === undefined
						? policy
						: { ...policy, boundTo },
				),
			};
			return new ModelIRImpl(
				new Map([['employees', { ...table, rowSecurity }]]),
				new Map(),
			);
		};
		// A link that is removed accepts that policy only.
		expect(() => physical(unbound(read, 'shared'), target)).toThrow(
			expect.objectContaining({ message: message(items[1]!) }),
		);
		await executeDdl([`DROP POLICY team ON ${source}.employees`]);
		const shared = unbound(
			await adapter.introspect({ schema: source, include: ['employees'] }),
			'shared',
		);
		await executeDdl(generatePhysicalDDL(physical(shared, target)));
		const { rows } = await (await getTestPool()).query(
			'SELECT policyname, qual FROM pg_policies WHERE schemaname = $1',
			[target],
		);
		expect(rows).toEqual([
			{ policyname: 'shared', qual: `${source}.known(name)` },
		]);
	});

	it('keeps the link of a policy, and its name, when dbCasing changes its table', async () => {
		await executeDdl([
			`CREATE TABLE ${source}."teamRooms" (name text)`,
			`CREATE POLICY "readRooms" ON ${source}."teamRooms" USING (${source}.known(name))`,
		]);
		const read = await createPgAdapter(await getTestPool()).introspect({
			schema: source,
			include: ['teamRooms'],
		});
		const own = createPgPhysicalModel({
			mode: 'logical',
			dbCasing: 'snake_case',
			model: read,
			schema: source,
		});
		expect(() => generateDDL(own.model, { schemaName: target })).toThrow(
			expect.objectContaining({
				message: expect.stringContaining(
					`- policy "readRooms" of table "team_rooms": function ${source}.known(text)\n`,
				),
			}),
		);
	});

	it.each([
		[
			'an enum with a literal',
			(name: string) => `CREATE TYPE ${name}.mood AS ENUM ('ok')`,
			'mood',
			"kind = 'ok'",
			'type',
		],
		[
			'a varchar column that has a collation',
			() => 'SELECT 1',
			'varchar(9) COLLATE "plain"',
			"kind = 'ok'",
			'collation',
		],
	])(
		'refuses another schema when PostgreSQL adds a name of the schema to compare %s',
		async (_case, create, type, using, object) => {
			const name = object === 'type' ? 'mood' : 'plain';
			await executeDdl([
				create(source),
				`ALTER TABLE ${source}.employees ADD kind ${type.replace('"plain"', `${source}.plain`).replace(/^mood/, `${source}.mood`)}`,
				`CREATE POLICY own ON ${source}.employees USING (${using})`,
			]);
			const read = await createPgAdapter(await getTestPool()).introspect({
				schema: source,
			});
			expect(() => physical(read, target)).toThrow(
				expect.objectContaining({
					message: expect.stringContaining(
						`- policy "own" of table "employees": ${object} ${source}.${name}\n`,
					),
				}),
			);
		},
	);

	it('reads row-level security, the policies and their objects by one statement, each for its table', async () => {
		await executeDdl([
			`CREATE TABLE ${source}.badges (id integer NOT NULL)`,
			`ALTER TABLE ${source}.badges ENABLE ROW LEVEL SECURITY`,
			`CREATE POLICY own ON ${source}.badges USING (EXISTS (SELECT 1 FROM ${source}.teams))`,
			`CREATE POLICY own ON ${source}.employees USING (${source}.known(name))`,
		]);
		const pool = await getTestPool();
		const query = vi.spyOn(pool, 'query');
		onTestFinished(() => query.mockRestore());
		const read = await createPgAdapter(pool).introspect({ schema: source });
		const reads = query.mock.calls.flatMap(([sql], call) =>
			/pg_policy|relrowsecurity/.test(String(sql))
				? [query.mock.results[call]?.value]
				: [],
		);
		expect(reads).toHaveLength(1);
		// The same answer has the objects, so no second statement can see another catalogue.
		const answer = JSON.stringify((await reads[0]).rows);
		for (const object of ['teams', 'known(text)'])
			expect(answer).toContain(`${source}.${object}`);
		expect(rowSecurityOf(read.getTable('badges'))).toEqual({
			policies: [
				{
					name: 'own',
					command: 'ALL',
					using: `(EXISTS ( SELECT 1\n   FROM ${source}.teams))`,
					boundTo: { schema: source, objects: [`table ${source}.teams`] },
				},
			],
		});
		expect(rowSecurityOf(read.getTable('employees'))).toEqual({
			enabled: false,
			policies: [
				{
					name: 'own',
					command: 'ALL',
					using: `${source}.known(name)`,
					boundTo: {
						schema: source,
						objects: [`function ${source}.known(text)`],
					},
				},
			],
		});
	});

	it('creates in another schema the policies that use nothing of the one that was read', async () => {
		const outside = `policy_outside_${suffix}`;
		onTestFinished(() => dropSchema(outside));
		await createSchema(outside);
		await executeDdl([
			`CREATE TABLE ${outside}.teams (member text NOT NULL)`,
			`CREATE POLICY p_all ON ${source}.employees USING (true)`,
			`CREATE POLICY p_columns ON ${source}.employees USING (id > 0) WITH CHECK (employees.name = CURRENT_USER)`,
			`CREATE POLICY p_outside ON ${source}.employees USING (EXISTS (SELECT 1 FROM ${outside}.teams WHERE member = name))`,
			`CREATE POLICY p_row ON ${source}.employees USING (employees IS NOT NULL)`,
			`CREATE POLICY p_setting ON ${source}.employees USING (lower(name) = current_setting('app.name', true))`,
			`CREATE POLICY p_text ON ${source}.employees USING (name <> '${source}.teams')`,
		]);
		const adapter = createPgAdapter(await getTestPool());
		const read = await adapter.introspect({
			schema: source,
			include: ['employees'],
		});
		await executeDdl(generatePhysicalDDL(physical(read, target)));
		const policies = async (schemaName: string) =>
			(
				await (
					await getTestPool()
				).query(
					'SELECT policyname, cmd, qual, with_check FROM pg_policies WHERE schemaname = $1 ORDER BY policyname',
					[schemaName],
				)
			).rows;
		const copied = await policies(target);
		expect(copied.map(({ policyname }) => policyname)).toEqual([
			'p_all',
			'p_columns',
			'p_outside',
			'p_row',
			'p_setting',
			'p_text',
		]);
		expect(copied).toEqual(await policies(source));
	});
});

describe('PostgreSQL DDL generator restored guarantees', () => {
	describe('P01 automatic foreign-key index namespace', () => {
		const pk = { name: 'id', type: 'integer', nullable: false } as const;
		const intColumn = (name: string) => ({ ...pk, name });
		const table = (name: string, input: Partial<TableIR> = {}): TableIR => ({
			name,
			columns: [pk],
			primaryKey: 'id',
			foreignKeys: [],
			indexes: [],
			...input,
		});
		const fk = (column: string, target: string) => ({
			columns: [column],
			references: { table: target, columns: ['id'] },
		});
		const model = (...tables: TableIR[]) =>
			new ModelIRImpl(
				new Map(tables.map((item) => [item.name, item])),
				new Map(),
			);

		async function checkIndexes(
			render: (target: string) => readonly string[],
			expected: readonly {
				table_name: string;
				index_name: string;
				key: string;
				second_key?: string;
			}[],
		) {
			const target = `p01_ddl_${randomUUID().replaceAll('-', '')}`;
			await createSchema(target);
			try {
				await executeDdl(render(target));
				const pool = await getTestPool();
				const { rows } = await pool.query(
					`
					SELECT t.relname AS table_name, c.relname AS index_name,
					       pg_catalog.pg_get_indexdef(c.oid, 1, false) AS key,
					       CASE WHEN i.indnkeyatts > 1 THEN pg_catalog.pg_get_indexdef(c.oid, 2, false) END AS second_key
					FROM pg_catalog.pg_index i
					JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
					JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
					JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
					WHERE n.nspname = $1 AND NOT i.indisprimary
					ORDER BY t.relname, c.relname
				`,
					[target],
				);
				expect(rows).toEqual(
					expected.map((index) => ({ second_key: null, ...index })),
				);
			} finally {
				await dropSchema(target);
			}
		}

		it('A6 allocates raw migration indexes in the full namespace (#1380)', async () => {
			const desired = model(
				table('parents', {
					indexes: [{ name: 'idx_children_parent_id', columns: ['id'] }],
				}),
				table('children', {
					columns: [pk, intColumn('parent_id')],
					foreignKeys: [fk('parent_id', 'parents')],
					indexes: [
						{
							name: 'children_partial',
							columns: ['parent_id'],
							where: 'parent_id > 0',
						},
					],
				}),
			);
			await checkIndexes(
				(schemaName) =>
					generateMigrationSQL(
						compareSchemata(desired, model(), { schema: schemaName }),
						{ schemaName },
					),
				[
					{
						table_name: 'children',
						index_name: 'children_partial',
						key: 'parent_id',
					},
					{
						table_name: 'children',
						index_name: 'idx_children_parent_id_fk',
						key: 'parent_id',
					},
					{
						table_name: 'parents',
						index_name: 'idx_children_parent_id',
						key: 'id',
					},
				],
			);
			await checkIndexes(
				(schemaName) => {
					const diff = compareSchemata(desired, model(), {
						schema: schemaName,
					});
					const options = { schemaName, fkAutoIndex: false };
					const down = generateDownSQL(diff, options).filter((sql) =>
						sql.startsWith('DROP INDEX'),
					);
					expect(down).toEqual([
						`DROP INDEX IF EXISTS "${schemaName}"."idx_children_parent_id";`,
						`DROP INDEX IF EXISTS "${schemaName}"."children_partial";`,
					]);
					return generateMigrationSQL(diff, options);
				},
				[
					{
						table_name: 'children',
						index_name: 'children_partial',
						key: 'parent_id',
					},
					{
						table_name: 'parents',
						index_name: 'idx_children_parent_id',
						key: 'id',
					},
				],
			);
		});

		it('A7 gives truncation collisions distinct physical addresses in FK order (#1379)', async () => {
			const first = `${'x'.repeat(50)}a`;
			const second = `${'x'.repeat(50)}b`;
			const desired = model(
				table('parents'),
				table('children', {
					columns: [pk, intColumn(first), intColumn(second)],
					foreignKeys: [fk(first, 'parents'), fk(second, 'parents')],
				}),
			);
			await checkIndexes(
				(schema) =>
					generatePhysicalDDL(
						createPgPhysicalModel({
							mode: 'logical',
							model: desired,
							schema,
						}),
					),
				[
					{
						table_name: 'children',
						index_name: `idx_children_${'x'.repeat(47)}_fk`,
						key: second,
					},
					{
						table_name: 'children',
						index_name: `idx_children_${'x'.repeat(50)}`,
						key: first,
					},
				],
			);
		});

		it.each(['posts', 'users'] as const)(
			'A8 gives the explicit claim on %s precedence (#1387)',
			async (owner) => {
				const partial = {
					name: 'idx_posts_user_id',
					columns: ['id'],
					where: 'id > 0',
				};
				const desired = model(
					table('users', { indexes: owner === 'users' ? [partial] : [] }),
					table('posts', {
						columns: [pk, intColumn('user_id')],
						foreignKeys: [fk('user_id', 'users')],
						indexes:
							owner === 'posts'
								? [{ ...partial, columns: ['id', 'user_id'] }]
								: [],
					}),
				);
				const explicit = {
					table_name: owner,
					index_name: 'idx_posts_user_id',
					key: 'id',
					...(owner === 'posts' ? { second_key: 'user_id' } : {}),
				};
				const automatic = {
					table_name: 'posts',
					index_name: 'idx_posts_user_id_fk',
					key: 'user_id',
				};
				await checkIndexes(
					(schema) =>
						generatePhysicalDDL(
							createPgPhysicalModel({
								mode: 'logical',
								model: desired,
								schema,
							}),
						),
					owner === 'posts' ? [explicit, automatic] : [automatic, explicit],
				);
			},
		);

		it('keeps the physical and logical namespaces distinct after casing and truncation', async () => {
			const name = 'customerOrderFulfillmentItemArchive';
			const column = 'primaryParentEntity';
			const authored =
				'idx_customerOrderFulfillmentItemArchive_primaryParentEntity_fk';
			const declaration = model(
				table('parents'),
				table(name, {
					columns: [pk, intColumn(column)],
					foreignKeys: [fk(column, 'parents')],
					indexes: [{ name: authored, columns: ['id'], where: 'id > 0' }],
				}),
			);
			await checkIndexes(
				(schemaName) =>
					generatePhysicalDDL(
						createPgPhysicalModel({
							mode: 'logical',
							model: declaration,
							schema: schemaName,
							dbCasing: 'snake_case',
						}),
					),
				[
					{
						table_name: 'customer_order_fulfillment_item_archive',
						index_name:
							'idx_customer_order_fulfillment_item_archive_primary_parent__fk1',
						key: 'primary_parent_entity',
					},
					{
						table_name: 'customer_order_fulfillment_item_archive',
						index_name:
							'idx_customer_order_fulfillment_item_archive_primary_parent_enti',
						key: 'id',
					},
				],
			);
		});
	});

	it('executes permissive and restrictive policies with valid PostgreSQL clause ordering', async () => {
		const schemaName = `policy_order_${randomUUID().replaceAll('-', '')}`;
		await createSchema(schemaName);
		const table: PgTableIR = {
			name: 'policy_events',
			columns: [{ name: 'created_at', type: 'timestamp', nullable: true }],
			foreignKeys: [],
			indexes: [],
			rowSecurity: {
				policies: [
					{
						name: 'events_permissive',
						command: 'ALL',
						permissive: true,
						using: 'created_at IS NOT NULL',
						withCheck: 'created_at IS NOT NULL',
					},
					{
						name: 'events_restrictive',
						command: 'ALL',
						permissive: false,
						using: 'created_at IS NOT NULL',
						withCheck: 'created_at IS NOT NULL',
					},
				],
			},
		};
		try {
			const statements = generateDDL(
				new ModelIRImpl(new Map([[table.name, table]]), new Map()),
				{ schemaName },
			);
			await executeDdl(statements);

			const result = await (await getTestPool()).query<{
				policyname: string;
				permissive: string;
				qual: string | null;
				with_check: string | null;
			}>(
				`SELECT policyname, permissive, qual, with_check FROM pg_policies WHERE schemaname = $1 AND tablename = $2 ORDER BY policyname`,
				[schemaName, 'policy_events'],
			);
			expect(result.rows).toHaveLength(2);
			expect(result.rows).toEqual([
				expect.objectContaining({
					policyname: 'events_permissive',
					permissive: 'PERMISSIVE',
					qual: expect.stringContaining('created_at IS NOT NULL'),
					with_check: expect.stringContaining('created_at IS NOT NULL'),
				}),
				expect.objectContaining({
					policyname: 'events_restrictive',
					permissive: 'RESTRICTIVE',
					qual: expect.stringContaining('created_at IS NOT NULL'),
					with_check: expect.stringContaining('created_at IS NOT NULL'),
				}),
			]);
		} finally {
			await dropSchema(schemaName);
		}
	});

	it('OBL-GEN-POST1 mutation: raw catalogue spellings must not reject a numeric/function-default/CHECK quoted table read-back', async () => {
		const schemaName = `postcondition_${randomUUID().replaceAll('-', '')}`;
		await createSchema(schemaName);
		try {
			const step = createPgGeneratedManagedStep({
				change: {
					kind: 'create_table',
					table: 'QuotedTable',
					destructive: false,
					details: 'create quoted postcondition fixture',
					meta: {
						table: {
							name: 'QuotedTable',
							columns: [
								{
									name: 'Amount',
									type: 'number',
									originalDbType: 'numeric(10,2)',
									nullable: false,
								},
								{
									name: 'CreatedAt',
									type: 'timestamp',
									nullable: false,
									default: { sql: 'now()' },
								},
							],
							primaryKey: undefined,
							foreignKeys: [],
							indexes: [],
							checkConstraints: [
								{
									name: 'quoted_amount_nonnegative',
									expression: '"Amount" >= 0',
								},
							],
						},
					},
				},
				database: await getTestPool().then(async (pool) =>
					String(
						(await pool.query('SELECT current_database() AS name')).rows[0]
							?.name,
					),
				),
				schema: schemaName,
				stepKey: 'generator:quoted-postcondition',
				order: 0,
				statements: [
					`CREATE TABLE ${quoteIdent(schemaName)}."QuotedTable" ("Amount" numeric(10,2) NOT NULL, "CreatedAt" timestamptz NOT NULL DEFAULT now(), CONSTRAINT "quoted_amount_nonnegative" CHECK ("Amount" >= 0))`,
				],
			});
			const pool = await getTestPool();
			await executeDdl(step.statementBundle.statements.map((item) => item.sql));
			await expect(
				withGeneratedPostconditionSession(pool, (session) =>
					readGeneratedPostcondition(session, step, step.address!),
				),
			).resolves.toMatchObject({ value: { kind: 'table' } });
			await expect(
				pool.query(
					`SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass AND conname = 'quoted_amount_nonnegative'`,
					[`${schemaName}."QuotedTable"`],
				),
			).resolves.toMatchObject({
				rows: [{ conname: 'quoted_amount_nonnegative' }],
			});
		} finally {
			await dropSchema(schemaName);
		}
	});

	it('provisions a verbatim mixed-case schemaName while camel-case object names transform', async () => {
		const desired = schema({
			orderEvents: {
				id: { type: 'integer', primaryKey: true },
				createdAt: 'timestamp',
			},
		});
		await createSchema(NAMING_SCHEMA);

		const statements = generateDDL(desired.model, {
			schemaName: NAMING_SCHEMA,
			naming: camelCaseNaming,
		});
		expect(statements).toEqual(
			expect.arrayContaining([
				expect.stringContaining(
					`CREATE TABLE ${quoteIdent(NAMING_SCHEMA)}."order_events"`,
				),
			]),
		);
		expect(statements.join('\n')).toContain('"created_at"');
		await executeDdl(statements);

		const pool = await getTestPool();
		await expect(
			pool.query(
				`SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
				[NAMING_SCHEMA, 'order_events'],
			),
		).resolves.toMatchObject({
			rows: [{ table_schema: NAMING_SCHEMA, table_name: 'order_events' }],
		});
	});

	it('preserves index capability overrides and provisions INCLUDE with NULLS NOT DISTINCT', async () => {
		const tables = {
			accounts: {
				id: { type: 'integer', primaryKey: true },
				email: { type: 'string', nullable: true },
				displayName: 'string',
			},
		} as const;
		const index = {
			name: 'uq_accounts_email_covering',
			columns: ['email'],
			unique: true,
			nullsNotDistinct: true,
		};
		const desired = schema(tables, {
			accounts: {
				indexes: [{ ...index, include: ['displayName'] }],
			},
		});
		await createSchema(INDEX_SCHEMA);

		const physical = createPgPhysicalModel({
			mode: 'physical',
			model: desired.model,
			schema: INDEX_SCHEMA,
		});
		const withoutIndex = createPgPhysicalModel({
			mode: 'physical',
			model: schema(tables).model,
			schema: INDEX_SCHEMA,
		});
		const added = comparePhysicalSchemata(physical, withoutIndex);
		const removed = comparePhysicalSchemata(withoutIndex, physical);
		const previousIndex = createPgPhysicalModel({
			mode: 'physical',
			model: schema(tables, { accounts: { indexes: [index] } }).model,
			schema: INDEX_SCHEMA,
		});
		const replaced = comparePhysicalSchemata(physical, previousIndex);
		const capabilities = derivePgCapabilitiesForVersion('18');
		const withoutInclude = {
			dialectCapabilities: { ...capabilities, supportsDDLIndexInclude: false },
		};
		expect(() =>
			generatePhysicalMigrationSQL(replaced, withoutInclude),
		).toThrow(
			expect.objectContaining({
				name: IndexFeatureUnsupportedError.name,
				unsupportedFeatures: ['INCLUDE'],
			}),
		);
		expect(generatePhysicalDownSQL(added, withoutInclude)).toStrictEqual([
			`DROP INDEX IF EXISTS ${quoteIdent(INDEX_SCHEMA)}."uq_accounts_email_covering";`,
		]);

		for (const [flag, feature] of [
			['supportsDDLIndexInclude', 'INCLUDE'],
			['supportsDDLIndexNullsNotDistinct', 'NULLS NOT DISTINCT'],
		] as const) {
			const options = {
				dialectCapabilities: { ...capabilities, [flag]: false },
			};
			for (const generate of [
				() => generatePhysicalDDL(physical, options),
				() => generatePhysicalMigrationSQL(added, options),
				() => generatePhysicalDownSQL(removed, options),
			]) {
				expect(generate).toThrow(
					expect.objectContaining({
						name: IndexFeatureUnsupportedError.name,
						unsupportedFeatures: [feature],
						message: `index \`uq_accounts_email_covering\`: ${feature} is not enabled in the supplied dialect capabilities`,
					}),
				);
			}
		}

		const defaultDdl = generateDDL(desired.model, {
			schemaName: INDEX_SCHEMA,
		});
		const latestDdl = generateDDL(desired.model, {
			schemaName: INDEX_SCHEMA,
			dialectCapabilities: capabilities,
		});
		expect(defaultDdl).toEqual(latestDdl);
		expect(defaultDdl.join('\n')).toContain('INCLUDE ("displayName")');
		expect(defaultDdl.join('\n')).toContain('NULLS NOT DISTINCT');

		const pool = await getTestPool();
		const version = await pool.query<{ server_version_num: string }>(
			'SHOW server_version_num',
		);
		expect(Number(version.rows[0]?.server_version_num)).toBeGreaterThanOrEqual(
			150000,
		);
		await executeDdl(latestDdl);
		await expect(
			pool.query<{ definition: string; nulls_not_distinct: boolean }>(
				`SELECT pg_catalog.pg_get_indexdef(index_meta.indexrelid) AS definition, index_meta.indnullsnotdistinct AS nulls_not_distinct FROM pg_catalog.pg_index index_meta JOIN pg_catalog.pg_class index_relation ON index_relation.oid = index_meta.indexrelid JOIN pg_catalog.pg_namespace namespace ON namespace.oid = index_relation.relnamespace WHERE namespace.nspname = $1 AND index_relation.relname = $2`,
				[INDEX_SCHEMA, 'uq_accounts_email_covering'],
			),
		).resolves.toMatchObject({
			rows: [
				{
					nulls_not_distinct: true,
					definition: expect.stringContaining('INCLUDE ("displayName")'),
				},
			],
		});
	});
});

describe('generated migration SQL keeps what the plan does not remove', () => {
	const target = `ddl_keep_${suffix}`;
	const other = `ddl_keep_other_${suffix}`;
	const integer = (name: string) =>
		({ name, type: 'integer', nullable: true }) as const;
	const text = (name: string, fields: Partial<ColumnIR> = {}): ColumnIR => ({
		name,
		type: 'string',
		nullable: true,
		...fields,
	});
	const table = (
		name: string,
		columns: readonly ColumnIR[],
		fields: Partial<PgTableIR> = {},
	): PgTableIR => ({ name, columns, foreignKeys: [], indexes: [], ...fields });
	const byId = { partition: { strategy: 'RANGE', columns: ['id'] } } as const;

	beforeEach(async () => {
		await createSchema(target);
		await createSchema(other);
	});
	afterEach(async () => {
		await dropSchema(other);
		await dropSchema(target);
	});

	/** `$S` is the compared schema, `$X` another schema. */
	const at = (sql: string) =>
		sql.replaceAll('$S', target).replaceAll('$X', other);

	async function compare(
		tables: readonly TableIR[],
		fields: {
			enums?: Map<string, EnumIR>;
			extensions?: ModelIR['extensions'];
			sequences?: Map<string, SequenceIR>;
			externalTables?: Iterable<string>;
		} = {},
		options: Parameters<typeof comparePgDatabaseSchema>[2] = {},
	) {
		return comparePgDatabaseSchema(
			createPgAdapter(await getTestPool()),
			createPgPhysicalModel({
				mode: 'logical',
				schema: target,
				model: new ModelIRImpl(
					new Map(tables.map((item) => [item.name, item])),
					new Map(),
					fields.enums,
					fields.extensions,
					fields.sequences,
					fields.externalTables,
				),
			}),
			options,
		);
	}

	/** Renders the UP and runs it in one transaction; returns what refused it. */
	async function migrate(
		diff: Awaited<ReturnType<typeof compare>>,
		render: typeof generatePhysicalMigrationSQL = generatePhysicalMigrationSQL,
	): Promise<unknown> {
		const client = await (await getTestPool()).connect();
		try {
			await client.query('BEGIN');
			for (const sql of render(diff)) await client.query(sql);
			await client.query('COMMIT');
			return undefined;
		} catch (error) {
			await client.query('ROLLBACK');
			return error;
		} finally {
			client.release();
		}
	}

	async function rows(sql: string): Promise<unknown[]> {
		const pool = await getTestPool();
		return (await pool.query(at(sql))).rows;
	}

	const summary = (diff: Awaited<ReturnType<typeof compare>>) =>
		diff.changes.map(({ kind, table: name }) => ({ kind, table: name }));

	describe('partitions', () => {
		it.each([
			{
				name: 'removed',
				live: 'PARTITION BY RANGE (id)',
				bounds: 'FROM (0) TO (10)',
				desired: {},
			},
			{
				name: 'changed',
				live: 'PARTITION BY LIST (id)',
				bounds: 'IN (1)',
				desired: byId,
			},
		])(
			'keeps the rows when a partition configuration is $name (#1653)',
			async ({ live, bounds, desired }) => {
				await executeDdl([
					at(`CREATE TABLE $S.orders (id integer) ${live}`),
					at(
						`CREATE TABLE $S.orders_p PARTITION OF $S.orders FOR VALUES ${bounds}`,
					),
					at('INSERT INTO $S.orders VALUES (1)'),
				]);
				const diff = await compare([table('orders', [integer('id')], desired)]);
				const refusal = await migrate(diff);
				expect(
					await rows("SELECT to_regclass('$S.orders_p') IS NOT NULL AS kept"),
				).toEqual([{ kept: true }]);
				expect(await rows('SELECT id FROM $S.orders')).toEqual([{ id: 1 }]);
				expect(summary(diff)).toEqual([
					{ kind: 'partition_change', table: 'orders' },
					{ kind: 'undeclared_partition', table: 'orders_p' },
				]);
				expect(refusal).toMatchObject({ name: 'DataMigrationRequiredError' });
			},
		);

		it('keeps the rows of an ordinary table declared as partitioned (#1653)', async () => {
			await executeDdl([
				at('CREATE TABLE $S.orders (id integer)'),
				at('INSERT INTO $S.orders VALUES (1)'),
			]);
			const diff = await compare([table('orders', [integer('id')], byId)]);
			const refusal = await migrate(diff);
			expect(
				await rows("SELECT to_regclass('$S.orders') IS NOT NULL AS kept"),
			).toEqual([{ kept: true }]);
			expect(await rows('SELECT id FROM $S.orders')).toEqual([{ id: 1 }]);
			expect(summary(diff)).toEqual([
				{ kind: 'partition_change', table: 'orders' },
			]);
			expect(refusal).toMatchObject({ name: 'DataMigrationRequiredError' });
		});

		it.each([
			{
				name: 'of a declared parent',
				ddl: [
					'CREATE TABLE $S.leaf PARTITION OF $S.orders FOR VALUES FROM (0) TO (10)',
				],
				undeclared: ['leaf'],
			},
			{
				name: 'under an undeclared intermediate',
				ddl: [
					'CREATE TABLE $S.mid PARTITION OF $S.orders FOR VALUES FROM (0) TO (10) PARTITION BY RANGE (id)',
					'CREATE TABLE $S.leaf PARTITION OF $S.mid FOR VALUES FROM (0) TO (5)',
				],
				undeclared: ['leaf', 'mid'],
			},
			{
				name: 'under an intermediate in another schema',
				ddl: [
					'CREATE TABLE $X.mid PARTITION OF $S.orders FOR VALUES FROM (0) TO (10) PARTITION BY RANGE (id)',
					'CREATE TABLE $S.leaf PARTITION OF $X.mid FOR VALUES FROM (0) TO (5)',
				],
				undeclared: ['leaf'],
			},
		])(
			'leaves alone an undeclared partition $name (#1800)',
			async ({ ddl, undeclared }) => {
				await executeDdl(
					[
						'CREATE TABLE $S.orders (id integer) PARTITION BY RANGE (id)',
						...ddl,
						'INSERT INTO $S.orders VALUES (1)',
					].map(at),
				);
				const diff = await compare([table('orders', [integer('id')], byId)]);
				const refusal = await migrate(diff);
				expect(await rows('SELECT id FROM $S.orders')).toEqual([{ id: 1 }]);
				expect(refusal).toBeUndefined();
				expect(summary(diff)).toEqual(
					undeclared.map((name) => ({
						kind: 'undeclared_partition',
						table: name,
					})),
				);
				expect(generatePhysicalMigrationSQL(diff)).toEqual([]);
				expect(generatePhysicalDownSQL(diff)).toEqual([]);
			},
		);

		it('refuses to remove a parent whose partition is declared (#1665)', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.orders (id integer) PARTITION BY RANGE (id)',
					'CREATE TABLE $S.kept PARTITION OF $S.orders FOR VALUES FROM (0) TO (10)',
					'CREATE POLICY old_policy ON $S.kept USING (true)',
					'INSERT INTO $S.orders VALUES (1)',
				].map(at),
			);
			const kept = table('kept', [integer('id')], {
				rowSecurity: { policies: [], enabled: false },
			});
			const refusal = await migrate(await compare([kept]));
			expect(
				await rows("SELECT to_regclass('$S.kept') IS NOT NULL AS kept"),
			).toEqual([{ kept: true }]);
			expect(await rows('SELECT id FROM $S.orders')).toEqual([{ id: 1 }]);
			expect(
				await rows(
					"SELECT policyname FROM pg_policies WHERE schemaname = '$S'",
				),
			).toEqual([{ policyname: 'old_policy' }]);
			expect(refusal).toMatchObject({
				code: '2BP01',
				message: expect.stringContaining(`${target}.kept`),
			});

			await executeDdl([at('ALTER TABLE $S.orders DETACH PARTITION $S.kept')]);
			expect(await migrate(await compare([kept]))).toBeUndefined();
			expect(await rows("SELECT to_regclass('$S.orders') AS parent")).toEqual([
				{ parent: null },
			]);
			expect(await rows('SELECT id FROM $S.kept')).toEqual([{ id: 1 }]);
		});

		it('refuses to remove a parent with a partition in another schema', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.orders (id integer) PARTITION BY RANGE (id)',
					'CREATE TABLE $S.leaf PARTITION OF $S.orders FOR VALUES FROM (0) TO (10)',
					'CREATE TABLE $X.leaf PARTITION OF $S.orders FOR VALUES FROM (10) TO (20)',
					'INSERT INTO $S.orders VALUES (11)',
				].map(at),
			);
			const refusal = await migrate(await compare([]));
			expect(
				await rows("SELECT to_regclass('$X.leaf') IS NOT NULL AS kept"),
			).toEqual([{ kept: true }]);
			expect(await rows('SELECT id FROM $X.leaf')).toEqual([{ id: 11 }]);
			expect(refusal).toMatchObject({
				code: '2BP01',
				message: expect.stringContaining(`${other}.leaf`),
			});
		});

		it('leaves alone an undeclared partition of an external table (#1800)', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.orders (id integer) PARTITION BY RANGE (id)',
					'CREATE TABLE $S.leaf PARTITION OF $S.orders FOR VALUES FROM (0) TO (10)',
					'INSERT INTO $S.orders VALUES (1)',
				].map(at),
			);
			const diff = await compare([], { externalTables: ['orders'] });
			expect(summary(diff)).toEqual([
				{ kind: 'undeclared_partition', table: 'leaf' },
			]);
			expect(generatePhysicalMigrationSQL(diff)).toEqual([]);
			expect(await migrate(diff)).toBeUndefined();
			expect(await rows('SELECT id FROM $S.orders')).toEqual([{ id: 1 }]);
		});

		it('refuses to remove a parent whose declared partition has partitions (#1665)', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.orders (id integer) PARTITION BY RANGE (id)',
					'CREATE TABLE $S.kept PARTITION OF $S.orders FOR VALUES FROM (0) TO (10) PARTITION BY RANGE (id)',
					'CREATE TABLE $S.leaf PARTITION OF $S.kept FOR VALUES FROM (0) TO (5)',
					'INSERT INTO $S.orders VALUES (1)',
				].map(at),
			);
			const desired = [table('kept', [integer('id')], byId)];
			expect(await migrate(await compare(desired))).toMatchObject({
				code: '2BP01',
				message: expect.stringContaining(`${target}.kept`),
			});
			expect(await rows('SELECT id FROM $S.orders')).toEqual([{ id: 1 }]);

			await executeDdl([at('ALTER TABLE $S.orders DETACH PARTITION $S.kept')]);
			expect(await migrate(await compare(desired))).toBeUndefined();
			expect(await rows("SELECT to_regclass('$S.orders') AS parent")).toEqual([
				{ parent: null },
			]);
			expect(await rows('SELECT id FROM $S.leaf')).toEqual([{ id: 1 }]);
		});

		it('refuses a plan that takes an inherited index from a declared partition', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.orders (id integer, gone integer) PARTITION BY RANGE (id)',
					'CREATE INDEX orders_id ON $S.orders (id)',
					'CREATE TABLE $S.kept PARTITION OF $S.orders FOR VALUES FROM (0) TO (10)',
					'INSERT INTO $S.orders VALUES (1, 2)',
				].map(at),
			);
			const diff = await compare([table('kept', [integer('id')])]);
			expect(summary(diff)).toContainEqual({
				kind: 'drop_index',
				table: 'kept',
			});
			const refusal = await migrate(diff);
			expect(await rows('SELECT id, gone FROM $S.kept')).toEqual([
				{ id: 1, gone: 2 },
			]);
			expect(
				await rows(
					"SELECT count(*)::int AS indexes FROM pg_index WHERE indrelid = '$S.kept'::regclass",
				),
			).toEqual([{ indexes: 1 }]);
			// PostgreSQL refuses the index or the column, whichever comes first.
			expect(refusal).toMatchObject({
				code: expect.stringMatching(/^(2BP01|42P16)$/),
			});
		});

		describe('under a role that only owns the tables, with names to quote', () => {
			const role = `ddl_owner_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
			const asOwner = (statements: readonly string[]) => [
				at(`SET LOCAL ROLE ${role}`),
				...statements,
			];
			beforeEach(() =>
				executeDdl(
					[
						`CREATE ROLE ${role}`,
						`GRANT USAGE, CREATE ON SCHEMA $S TO ${role}`,
						'CREATE TABLE $S."Orders$$1" (id integer) PARTITION BY RANGE (id)',
						'CREATE TABLE $S."leaf$$" PARTITION OF $S."Orders$$1" FOR VALUES FROM (0) TO (10)',
						`ALTER TABLE $S."Orders$$1" OWNER TO ${role}`,
						`ALTER TABLE $S."leaf$$" OWNER TO ${role}`,
					].map(at),
				),
			);
			afterEach(() =>
				executeDdl([`DROP OWNED BY ${role}`, `DROP ROLE ${role}`]),
			);

			it('removes the whole tree', async () => {
				const diff = await compare([]);
				expect(
					await migrate(diff, (value) =>
						asOwner(generatePhysicalMigrationSQL(value)),
					),
				).toBeUndefined();
				expect(
					await rows(
						"SELECT count(*)::int AS tables FROM pg_tables WHERE schemaname = '$S'",
					),
				).toEqual([{ tables: 0 }]);
			});

			it('refuses the parent alone', async () => {
				const diff = await compare([table('leaf$$', [integer('id')])]);
				expect(
					await migrate(diff, (value) =>
						asOwner(generatePhysicalMigrationSQL(value)),
					),
				).toMatchObject({
					code: '2BP01',
					message: at(
						'cannot drop "$S"."Orders$$1": this migration does not remove $S."leaf$$"',
					),
				});
			});
		});

		it('refuses a partition in another schema below a removed partition', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.orders (id integer) PARTITION BY RANGE (id)',
					'CREATE TABLE $S.mid PARTITION OF $S.orders FOR VALUES FROM (0) TO (10) PARTITION BY RANGE (id)',
					'CREATE TABLE $X.leaf PARTITION OF $S.mid FOR VALUES FROM (0) TO (5)',
					'INSERT INTO $S.orders VALUES (1)',
				].map(at),
			);
			const refusal = await migrate(await compare([]));
			expect(await rows('SELECT id FROM $S.orders')).toEqual([{ id: 1 }]);
			expect(refusal).toMatchObject({
				code: '2BP01',
				message: expect.stringContaining(`${other}.leaf`),
			});
		});

		it('refuses a partition of a parent partitioned by an expression', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.orders (id integer) PARTITION BY RANGE ((id + 1))',
					'CREATE TABLE $S.kept PARTITION OF $S.orders FOR VALUES FROM (0) TO (10)',
					'INSERT INTO $S.orders VALUES (1)',
				].map(at),
			);
			const refusal = await migrate(
				await compare([table('kept', [integer('id')])]),
			);
			expect(await rows('SELECT id FROM $S.orders')).toEqual([{ id: 1 }]);
			expect(refusal).toMatchObject({
				code: '2BP01',
				message: expect.stringContaining(`${target}.kept`),
			});
		});

		it('refuses a partition attached after the snapshot of the transaction', async () => {
			await executeDdl([
				at('CREATE TABLE $S.orders (id integer) PARTITION BY RANGE (id)'),
			]);
			const sql = generatePhysicalMigrationSQL(await compare([]));
			const client = await (await getTestPool()).connect();
			let refusal: unknown;
			try {
				await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
				await client.query('SELECT count(*) FROM pg_class');
				await executeDdl(
					[
						'CREATE TABLE $S.late (id integer)',
						'INSERT INTO $S.late VALUES (3)',
						'ALTER TABLE $S.orders ATTACH PARTITION $S.late FOR VALUES FROM (0) TO (10)',
					].map(at),
				);
				for (const statement of sql) await client.query(statement);
				await client.query('COMMIT');
			} catch (error) {
				refusal = error;
				await client.query('ROLLBACK');
			} finally {
				client.release();
			}
			expect(await rows('SELECT id FROM $S.orders')).toEqual([{ id: 3 }]);
			expect(refusal).toMatchObject({
				code: '2BP01',
				message: expect.stringContaining(`${target}.late`),
			});
		});

		it('refuses a partition whatever the search_path puts before pg_catalog', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.orders (id integer) PARTITION BY RANGE (id)',
					'CREATE TABLE $S.kept PARTITION OF $S.orders FOR VALUES FROM (0) TO (10)',
					'INSERT INTO $S.orders VALUES (1)',
					'CREATE DOMAIN $X.text AS pg_catalog.int4',
					'CREATE DOMAIN $X.regclass AS pg_catalog.int4',
					'CREATE FUNCTION $X.same(pg_catalog.oid, pg_catalog.regclass) RETURNS pg_catalog.bool LANGUAGE sql AS $$ SELECT false $$',
					'CREATE OPERATOR $X.<> (FUNCTION = $X.same, LEFTARG = pg_catalog.oid, RIGHTARG = pg_catalog.regclass)',
				].map(at),
			);
			const diff = await compare([table('kept', [integer('id')])]);
			const refusal = await migrate(diff, (plan) => [
				at('SET LOCAL search_path = $X, pg_catalog'),
				...generatePhysicalMigrationSQL(plan),
			]);
			expect(await rows('SELECT id FROM $S.orders')).toEqual([{ id: 1 }]);
			expect(refusal).toMatchObject({
				code: '2BP01',
				message: expect.stringContaining(`${target}.kept`),
			});
		});

		it('blocks an attachment under a sub-parent between the check and the drop', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.orders (id integer) PARTITION BY RANGE (id)',
					'CREATE TABLE $S.mid PARTITION OF $S.orders FOR VALUES FROM (0) TO (10) PARTITION BY RANGE (id)',
					'CREATE TABLE $S.late (id integer)',
					'INSERT INTO $S.late VALUES (3)',
				].map(at),
			);
			const statements = generatePhysicalMigrationSQL(
				await compare([table('late', [integer('id')])]),
			);
			expect(statements).toHaveLength(1);
			// Everything the statement does before its drop.
			const check = statements[0]!.replace(
				/ {2}EXECUTE pg_catalog\.format\('DROP TABLE [^;]+;\n/,
				'',
			);
			expect(check).not.toBe(statements[0]);
			const pool = await getTestPool();
			const dropping = await pool.connect();
			const attaching = await pool.connect();
			try {
				await dropping.query('BEGIN');
				await dropping.query(check);
				await attaching.query("SET lock_timeout = '300ms'");
				await expect(
					attaching.query(
						at(
							'ALTER TABLE $S.mid ATTACH PARTITION $S.late FOR VALUES FROM (0) TO (5)',
						),
					),
				).rejects.toMatchObject({ code: '55P03' });
				await dropping.query(statements[0]!);
				await dropping.query('COMMIT');
			} finally {
				await attaching.query('RESET lock_timeout');
				attaching.release();
				await dropping.query('ROLLBACK');
				dropping.release();
			}
			expect(
				await rows("SELECT id, to_regclass('$S.orders') AS gone FROM $S.late"),
			).toEqual([{ id: 3, gone: null }]);
		});

		describe('without catalogue facts', () => {
			/** The same diff as a caller that writes the live model by hand. */
			const byHand = (live: readonly TableIR[], desired: readonly TableIR[]) =>
				comparePhysicalSchemata(
					...([desired, live].map((tables) =>
						createPgPhysicalModel({
							mode: 'physical',
							schema: target,
							model: new ModelIRImpl(
								new Map(tables.map((item) => [item.name, item])),
								new Map(),
							),
						}),
					) as [
						ReturnType<typeof createPgPhysicalModel>,
						ReturnType<typeof createPgPhysicalModel>,
					]),
				);
			const orders = table('orders', [integer('id')]);
			const leaf = table('leaf', [integer('id')]);
			const tree = [
				'CREATE TABLE $S.orders (id integer) PARTITION BY RANGE (id)',
				'CREATE TABLE $S.leaf PARTITION OF $S.orders FOR VALUES FROM (0) TO (10)',
				'INSERT INTO $S.orders VALUES (1)',
			];

			it.each([
				{ name: 'a parent, naming its partition', gone: orders, names: 'leaf' },
				{ name: 'a partition, naming its parent', gone: leaf, names: 'orders' },
			])('refuses to remove $name', async ({ gone, names }) => {
				await executeDdl(tree.map(at));
				const refusal = await migrate(byHand([gone], []));
				expect(await rows('SELECT id FROM $S.orders')).toEqual([{ id: 1 }]);
				expect(refusal).toMatchObject({
					code: '2BP01',
					message: expect.stringContaining(`${target}.${names}`),
				});
			});

			it.each([
				{
					name: 'got a partition',
					ddl: [
						'CREATE TABLE $S.orders (id integer) PARTITION BY RANGE (id)',
						'CREATE TABLE $S.leaf PARTITION OF $S.orders FOR VALUES FROM (0) TO (10)',
					],
					created: table('orders', [integer('id')], byId),
					read: 'orders',
					names: 'leaf',
				},
				{
					name: 'was attached to a kept parent',
					ddl: [
						'CREATE TABLE $S.orders (id integer) PARTITION BY RANGE (id)',
						'CREATE TABLE $S.leaf (id integer)',
						'ALTER TABLE $S.orders ATTACH PARTITION $S.leaf FOR VALUES FROM (0) TO (10)',
					],
					created: leaf,
					read: 'orders',
					names: 'orders',
				},
				{
					name: 'existed before the UP failed on it',
					ddl: tree.slice(0, 2),
					created: orders,
					read: 'orders',
					names: 'leaf',
				},
			])(
				'refuses to undo the creation of a table that $name',
				async ({ ddl, created, read, names }) => {
					await executeDdl(ddl.map(at));
					await executeDdl([at(`INSERT INTO $S.${read} VALUES (1)`)]);
					const refusal = await migrate(
						byHand([], [created]),
						generatePhysicalDownSQL,
					);
					expect(await rows('SELECT id FROM $S.orders')).toEqual([{ id: 1 }]);
					expect(refusal).toMatchObject({
						code: '2BP01',
						message: expect.stringContaining(`${target}.${names}`),
					});
				},
			);

			it.each([
				{ name: 'the UP created', apply: true },
				{ name: 'the UP never created', apply: false },
			])('undoes the creation of a table $name', async ({ apply }) => {
				const diff = byHand([], [orders]);
				if (apply) expect(await migrate(diff)).toBeUndefined();
				expect(await migrate(diff, generatePhysicalDownSQL)).toBeUndefined();
				expect(await rows("SELECT to_regclass('$S.orders') AS gone")).toEqual([
					{ gone: null },
				]);
			});
		});
	});

	describe('changes that PostgreSQL carries to a declared partition (#1807)', () => {
		const id = { name: 'id', type: 'integer', nullable: false } as const;
		const note = (fields: Partial<ColumnIR> = {}) =>
			text('note', { originalDbType: 'text', ...fields });
		const references = {
			foreignKeys: [
				{ columns: ['ref'], references: { table: 'r', columns: ['id'] } },
			],
		};
		const positive = {
			checkConstraints: [{ name: 'positive', expression: 'id > 0' }],
		};
		const byNote = { indexes: [{ columns: ['note'], unique: false }] };
		const r = table('r', [id], { primaryKey: 'id' });

		async function live(columns: string, ...more: readonly string[]) {
			await executeDdl(
				[
					'CREATE TABLE $S.r (id integer PRIMARY KEY)',
					`CREATE TABLE $S.p (${columns}) PARTITION BY RANGE (id)`,
					'CREATE TABLE $S.l PARTITION OF $S.p FOR VALUES FROM (0) TO (5)',
					...more,
					'INSERT INTO $S.p (id) VALUES (1)',
				].map(at),
			);
		}
		const declared = (
			columns: readonly ColumnIR[],
			fields: Partial<TableIR> = {},
			partitionColumns = columns,
		) => [
			r,
			table('l', partitionColumns, fields),
			table('p', columns, { ...fields, ...byId }),
		];

		const cases: readonly {
			name: string;
			live: string;
			more?: readonly string[];
			columns: readonly ColumnIR[];
			fields?: Partial<TableIR>;
			sql: readonly string[];
			lossy?: true;
		}[] = [
			{
				name: 'a removed column',
				lossy: true,
				live: 'id integer NOT NULL, note text',
				columns: [id],
				sql: ['ALTER TABLE "$S"."p" DROP COLUMN "note";'],
			},
			{
				name: 'an added column',
				live: 'id integer NOT NULL',
				columns: [id, note()],
				sql: ['ALTER TABLE "$S"."p" ADD COLUMN "note" TEXT;'],
			},
			{
				name: 'a type',
				live: 'id integer NOT NULL, note text',
				columns: [id, note({ originalDbType: 'varchar(20)' })],
				sql: ['ALTER TABLE "$S"."p" ALTER COLUMN "note" TYPE VARCHAR(20);'],
			},
			{
				name: 'a collation',
				lossy: true,
				live: 'id integer NOT NULL, note text',
				columns: [id, note({ collation: 'C' })],
				sql: [
					'ALTER TABLE "$S"."p" ALTER COLUMN "note" TYPE TEXT COLLATE "C";',
				],
			},
			{
				name: 'a removed NOT NULL',
				live: "id integer NOT NULL, note text NOT NULL DEFAULT 'x'",
				columns: [id, note({ default: 'x' })],
				sql: [
					'ALTER TABLE "$S"."p" ALTER COLUMN "note" DROP NOT NULL;',
					'ALTER TABLE "$S"."l" ALTER COLUMN "note" DROP NOT NULL;',
				],
			},
			{
				name: 'an added NOT NULL',
				live: "id integer NOT NULL, note text DEFAULT 'x'",
				columns: [id, note({ nullable: false, default: 'x' })],
				sql: [
					'ALTER TABLE "$S"."l" ALTER COLUMN "note" SET NOT NULL;',
					'ALTER TABLE "$S"."p" ALTER COLUMN "note" SET NOT NULL;',
				],
			},
			{
				name: 'an added CHECK constraint',
				live: 'id integer NOT NULL',
				columns: [id],
				fields: positive,
				sql: [
					'DO $$ BEGIN ALTER TABLE "$S"."l" ADD CONSTRAINT "positive" CHECK ((id > 0)); EXCEPTION WHEN duplicate_object THEN IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = \'"$S"."l"\'::pg_catalog.regclass AND conname = \'positive\' AND contype = \'c\') THEN RAISE; END IF; END $$;',
					'DO $$ BEGIN ALTER TABLE "$S"."p" ADD CONSTRAINT "positive" CHECK ((id > 0)); EXCEPTION WHEN duplicate_object THEN IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = \'"$S"."p"\'::pg_catalog.regclass AND conname = \'positive\' AND contype = \'c\') THEN RAISE; END IF; END $$;',
				],
			},
			{
				name: 'an index',
				live: 'id integer NOT NULL, note text',
				columns: [id, note()],
				fields: byNote,
				sql: [
					'CREATE INDEX "idx_l_note" ON "$S"."l" ("note");',
					'CREATE INDEX "idx_p_note" ON "$S"."p" ("note");',
				],
			},
			{
				name: 'a removed index',
				live: 'id integer NOT NULL, note text',
				more: ['CREATE INDEX idx_p_note ON $S.p (note)'],
				columns: [id, note()],
				sql: [
					'DROP INDEX IF EXISTS "$S"."idx_p_note";',
					'DROP INDEX IF EXISTS "$S"."l_note_idx";',
				],
			},
			{
				name: 'a primary key',
				live: 'id integer NOT NULL',
				columns: [id],
				fields: { primaryKey: 'id' },
				sql: [
					'ALTER TABLE "$S"."l" ADD CONSTRAINT "pk_l" PRIMARY KEY ("id");',
					'ALTER TABLE "$S"."p" ADD CONSTRAINT "pk_p" PRIMARY KEY ("id");',
				],
			},
			{
				name: 'a UNIQUE constraint',
				live: 'id integer NOT NULL',
				columns: [{ ...id, unique: true }],
				sql: [
					'ALTER TABLE "$S"."l" ADD CONSTRAINT "l_id_key" UNIQUE ("id");',
					'ALTER TABLE "$S"."p" ADD CONSTRAINT "p_id_key" UNIQUE ("id");',
				],
			},
			{
				name: 'a foreign key and its index',
				live: 'id integer NOT NULL, ref integer',
				columns: [id, integer('ref')],
				fields: references,
				sql: [
					'CREATE INDEX "idx_l_ref" ON "$S"."l" ("ref");',
					'CREATE INDEX "idx_p_ref" ON "$S"."p" ("ref");',
					'ALTER TABLE "$S"."l" ADD CONSTRAINT "fk_l_ref" FOREIGN KEY ("ref") REFERENCES "$S"."r" ("id");',
					'ALTER TABLE "$S"."p" ADD CONSTRAINT "fk_p_ref" FOREIGN KEY ("ref") REFERENCES "$S"."r" ("id");',
				],
			},
			{
				name: 'a removed foreign key and its index',
				live: 'id integer NOT NULL, ref integer, CONSTRAINT fk_p_ref FOREIGN KEY (ref) REFERENCES $S.r (id)',
				more: ['CREATE INDEX idx_p_ref ON $S.p (ref)'],
				columns: [id, integer('ref')],
				sql: [
					'ALTER TABLE "$S"."p" DROP CONSTRAINT IF EXISTS "fk_p_ref";',
					'DROP INDEX IF EXISTS "$S"."idx_p_ref";',
					'DROP INDEX IF EXISTS "$S"."l_ref_idx";',
				],
			},
			{
				name: 'a removed CHECK constraint',
				live: 'id integer NOT NULL, CONSTRAINT positive CHECK (id > 0)',
				columns: [id],
				sql: [
					'ALTER TABLE "$S"."p" DROP CONSTRAINT IF EXISTS "positive";',
					'ALTER TABLE "$S"."l" DROP CONSTRAINT IF EXISTS "positive";',
				],
			},
			{
				name: 'a foreign key that the partition already inherits',
				live: 'id integer NOT NULL, ref integer, CONSTRAINT fk_p_ref FOREIGN KEY (ref) REFERENCES $S.r (id)',
				more: ['CREATE INDEX idx_p_ref ON $S.p (ref)'],
				columns: [id, integer('ref')],
				fields: references,
				sql: [],
			},
		];

		/** Constraints, indexes and columns of the tree, with what the partition inherits. */
		const tree = async () => ({
			constraints: await rows(
				"SELECT conrelid::regclass::text AS name, contype::text, pg_get_constraintdef(oid) AS definition, convalidated, coninhcount > 0 AS inherited FROM pg_constraint WHERE connamespace = '$S'::regnamespace AND conrelid <> '$S.r'::regclass ORDER BY 1, 2, 3",
			),
			indexes: await rows(
				"SELECT x.indrelid::regclass::text AS name, regexp_replace(pg_get_indexdef(x.indexrelid), 'INDEX \\S+ ON', 'INDEX ON') AS definition, x.indisvalid, EXISTS (SELECT FROM pg_inherits WHERE inhrelid = x.indexrelid) AS attached FROM pg_index x JOIN pg_class c ON c.oid = x.indrelid WHERE c.relnamespace = '$S'::regnamespace AND c.relname <> 'r' ORDER BY 1, 2",
			),
			columns: await rows(
				"SELECT a.attrelid::regclass::text AS name, a.attname::text AS column, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, a.attcollation::regcollation::text AS collation FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = '$S'::regnamespace AND c.relname IN ('p', 'l') AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 1, 2",
			),
		});

		it.each(
			cases.flatMap((item) => [
				{ ...item, first: 'partition' },
				{ ...item, first: 'parent' },
			]),
		)(
			'plans $name for the parent and its partition, the $first declared first',
			async (item) => {
				await live(item.live, ...(item.more ?? []));
				const before = await tree();
				const tables = declared(item.columns, item.fields);
				if (item.first === 'parent') tables.reverse();
				const diff = await compare(tables);
				expect(generatePhysicalMigrationSQL(diff)).toEqual(item.sql.map(at));
				expect(await migrate(diff)).toBeUndefined();
				expect(summary(await compare(tables))).toEqual([]);
				expect(await rows('SELECT id FROM $S.l')).toEqual([{ id: 1 }]);
				expect(await migrate(diff, generatePhysicalDownSQL)).toBeUndefined();
				expect(await rows('SELECT id FROM $S.l')).toEqual([{ id: 1 }]);
				// DOWN restores neither the data of a column nor its former collation.
				if (item.lossy !== true) expect(await tree()).toEqual(before);
			},
		);

		it.each(['partition', 'parent'])(
			'adds a UNIQUE constraint over two columns once, the %s declared first',
			async (first) => {
				await live('id integer NOT NULL, note text');
				const before = await tree();
				const unique = (name: string) => ({
					uniqueConstraints: [{ name, columns: ['id', 'note'] }],
				});
				const tables = [
					table('l', [id, note()], unique('one_l')),
					table('p', [id, note()], { ...byId, ...unique('one_p') }),
					r,
				];
				if (first === 'parent') tables.reverse();
				const diff = await compare(tables);
				expect(generatePhysicalMigrationSQL(diff)).toEqual([
					at(
						'ALTER TABLE "$S"."l" ADD CONSTRAINT "one_l" UNIQUE ("id", "note");',
					),
					at(
						'ALTER TABLE "$S"."p" ADD CONSTRAINT "one_p" UNIQUE ("id", "note");',
					),
				]);
				expect(await migrate(diff)).toBeUndefined();
				expect(summary(await compare(tables))).toEqual([]);
				expect(
					await rows(
						"SELECT conname AS name FROM pg_constraint WHERE connamespace = '$S'::regnamespace AND contype = 'u' ORDER BY 1",
					),
				).toEqual([{ name: 'one_l' }, { name: 'one_p' }]);
				expect(await migrate(diff, generatePhysicalDownSQL)).toBeUndefined();
				expect(await tree()).toEqual(before);
				expect(await rows('SELECT id FROM $S.l')).toEqual([{ id: 1 }]);
			},
		);

		it('orders the changes of two levels of partitions', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.p (id integer NOT NULL, note text) PARTITION BY RANGE (id)',
					'CREATE TABLE $S.m PARTITION OF $S.p FOR VALUES FROM (0) TO (5) PARTITION BY RANGE (id)',
					'CREATE TABLE $S.l PARTITION OF $S.m FOR VALUES FROM (0) TO (5)',
					"INSERT INTO $S.p VALUES (1, 'x')",
				].map(at),
			);
			const tables = [
				table('l', [id], { primaryKey: 'id' }),
				table('m', [id], { primaryKey: 'id', ...byId }),
				table('p', [id], { primaryKey: 'id', ...byId }),
			];
			const diff = await compare(tables);
			expect(generatePhysicalMigrationSQL(diff)).toEqual(
				[
					'ALTER TABLE "$S"."p" DROP COLUMN "note";',
					'ALTER TABLE "$S"."l" ADD CONSTRAINT "pk_l" PRIMARY KEY ("id");',
					'ALTER TABLE "$S"."m" ADD CONSTRAINT "pk_m" PRIMARY KEY ("id");',
					'ALTER TABLE "$S"."p" ADD CONSTRAINT "pk_p" PRIMARY KEY ("id");',
				].map(at),
			);
			expect(await migrate(diff)).toBeUndefined();
			expect(summary(await compare(tables))).toEqual([]);
			expect(await rows('SELECT to_jsonb(l) AS row FROM $S.l l')).toEqual([
				{ row: { id: 1 } },
			]);
		});

		it.each([
			{
				name: 'the same default',
				live: '',
				declaredDefault: 'parent',
				sql: [
					`ALTER TABLE ONLY "$S"."p" ALTER COLUMN "note" SET DEFAULT 'parent'::text;`,
					`ALTER TABLE "$S"."l" ALTER COLUMN "note" SET DEFAULT 'parent'::text;`,
				],
			},
			{
				name: 'another default',
				live: '',
				declaredDefault: 'partition',
				sql: [
					`ALTER TABLE ONLY "$S"."p" ALTER COLUMN "note" SET DEFAULT 'parent'::text;`,
					`ALTER TABLE "$S"."l" ALTER COLUMN "note" SET DEFAULT 'partition'::text;`,
				],
			},
			{
				name: 'the default it already has',
				live: "ALTER TABLE $S.l ALTER COLUMN note SET DEFAULT 'partition'",
				declaredDefault: 'partition',
				sql: [
					`ALTER TABLE ONLY "$S"."p" ALTER COLUMN "note" SET DEFAULT 'parent'::text;`,
				],
			},
		])(
			'gives a partition $name when the one of its parent changes',
			async ({ live: own, declaredDefault, sql }) => {
				await live(
					'id integer NOT NULL, note text',
					...(own === '' ? [] : [own]),
				);
				const defaults =
					"SELECT c.relname AS name, pg_get_expr(d.adbin, d.adrelid) AS value FROM pg_attrdef d JOIN pg_class c ON c.oid = d.adrelid WHERE c.relnamespace = '$S'::regnamespace ORDER BY 1";
				const before = await rows(defaults);
				const tables = declared([id, note({ default: 'parent' })], {}, [
					id,
					note({ default: declaredDefault }),
				]);
				const diff = await compare(tables);
				expect([...generatePhysicalMigrationSQL(diff)].sort()).toEqual(
					sql.map(at).sort(),
				);
				expect(await migrate(diff)).toBeUndefined();
				expect(await rows(defaults)).toEqual([
					{ name: 'l', value: `'${declaredDefault}'::text` },
					{ name: 'p', value: "'parent'::text" },
				]);
				expect(summary(await compare(tables))).toEqual([]);
				expect(await migrate(diff, generatePhysicalDownSQL)).toBeUndefined();
				expect(await rows(defaults)).toEqual(before);
			},
		);

		it('removes the default of the parent only', async () => {
			await live("id integer NOT NULL, note text DEFAULT 'old'");
			const defaults = () =>
				rows(
					"SELECT c.relname AS name, pg_get_expr(d.adbin, d.adrelid) AS value FROM pg_attrdef d JOIN pg_class c ON c.oid = d.adrelid WHERE c.relnamespace = '$S'::regnamespace ORDER BY 1",
				);
			const diff = await compare(
				declared([id, note()], {}, [id, note({ default: 'old' })]),
			);
			expect(generatePhysicalMigrationSQL(diff)).toEqual([
				at('ALTER TABLE ONLY "$S"."p" ALTER COLUMN "note" DROP DEFAULT;'),
			]);
			expect(await migrate(diff)).toBeUndefined();
			expect(await defaults()).toEqual([{ name: 'l', value: "'old'::text" }]);

			await executeDdl([
				at("ALTER TABLE $S.l ALTER COLUMN note SET DEFAULT 'own'"),
			]);
			expect(await migrate(diff, generatePhysicalDownSQL)).toBeUndefined();
			expect(await defaults()).toEqual([
				{ name: 'l', value: "'own'::text" },
				{ name: 'p', value: "'old'::text" },
			]);
		});

		it('leaves a type that differs from the parent to PostgreSQL, which refuses it', async () => {
			await live('id integer NOT NULL, note text');
			const diff = await compare(
				declared([id, note({ originalDbType: 'varchar(20)' })], {}, [
					id,
					note({ originalDbType: 'varchar(30)' }),
				]),
			);
			expect(await migrate(diff)).toMatchObject({ code: '42P16' });
		});

		it('gives a partition the index that its parent has on itself only', async () => {
			await live(
				'id integer NOT NULL, note text',
				'CREATE INDEX idx_p_note ON ONLY $S.p (note)',
			);
			const tables = declared([id, note()], byNote);
			const diff = await compare(tables);
			expect(generatePhysicalMigrationSQL(diff)).toEqual([
				at('CREATE INDEX "idx_l_note" ON "$S"."l" ("note");'),
			]);
			expect(await migrate(diff)).toBeUndefined();
			expect(summary(await compare(tables))).toEqual([]);
		});

		it('creates two equal indexes of a partition beside the one of its parent', async () => {
			await live('id integer NOT NULL, note text');
			const index = (name: string) => ({
				name,
				columns: ['note'],
				unique: false,
			});
			const diff = await compare([
				r,
				table('l', [id, note()], { indexes: [index('one'), index('two')] }),
				table('p', [id, note()], { indexes: [index('whole')], ...byId }),
			]);
			expect(await migrate(diff)).toBeUndefined();
			expect(
				await rows(
					"SELECT indexname FROM pg_indexes WHERE schemaname = '$S' AND tablename = 'l' ORDER BY 1",
				),
			).toEqual([{ indexname: 'one' }, { indexname: 'two' }]);
			expect(await migrate(diff, generatePhysicalDownSQL)).toBeUndefined();
			expect(
				await rows(
					"SELECT indexname FROM pg_indexes WHERE schemaname = '$S' AND tablename <> 'r'",
				),
			).toEqual([]);
		});

		it('removes a NOT NULL that the partition also has of its own', async () => {
			await live(
				"id integer NOT NULL, note text NOT NULL DEFAULT 'x'",
				'ALTER TABLE $S.l ALTER COLUMN note SET NOT NULL',
			);
			const tables = declared([id, note({ default: 'x' })]);
			expect(await migrate(await compare(tables))).toBeUndefined();
			expect(summary(await compare(tables))).toEqual([]);
		});

		it('compares the spellings of a type, not their text', async () => {
			await live('id integer NOT NULL, note text');
			const diff = await compare(
				declared([id, note({ originalDbType: 'varchar(20)' })], {}, [
					id,
					note({ originalDbType: 'character varying(20)' }),
				]),
			);
			expect(generatePhysicalMigrationSQL(diff)).toEqual([
				at('ALTER TABLE "$S"."p" ALTER COLUMN "note" TYPE VARCHAR(20);'),
			]);
			expect(await migrate(diff)).toBeUndefined();
		});

		it('keeps the order of independent foreign keys on an ordinary table', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.people (id integer PRIMARY KEY)',
					'CREATE TABLE $S.employees (manager integer, mentor integer)',
					'ALTER TABLE $S.employees ADD CONSTRAINT fk_employees_manager FOREIGN KEY (manager) REFERENCES $S.people (id)',
					'CREATE INDEX idx_employees_manager ON $S.employees (manager)',
					'CREATE INDEX idx_employees_mentor ON $S.employees (mentor)',
					'INSERT INTO $S.people VALUES (1)',
					'INSERT INTO $S.employees VALUES (1, 1)',
				].map(at),
			);
			const to = { table: 'people', columns: ['id'] };
			const diff = await compare([
				table('people', [id], { primaryKey: 'id' }),
				table('employees', [integer('manager'), integer('mentor')], {
					foreignKeys: [
						{ columns: ['manager'], references: to, onDelete: 'CASCADE' },
						{ columns: ['mentor'], references: to, onDelete: 'RESTRICT' },
					],
				}),
			]);
			expect(await migrate(diff)).toBeUndefined();
			await expect(executeDdl([at('DELETE FROM $S.people')])).rejects.toThrow(
				'violates',
			);
			expect(await rows('SELECT manager, mentor FROM $S.employees')).toEqual([
				{ manager: 1, mentor: 1 },
			]);
		});

		describe('a foreign key that the partition inherits', () => {
			const columns = [id, integer('ref')];
			const fk = (fields: object = {}) => ({
				foreignKeys: [{ ...references.foreignKeys[0]!, ...fields }],
			});
			const inherited = (suffix: string) =>
				live(
					'id integer NOT NULL, ref integer',
					`ALTER TABLE $S.p ADD CONSTRAINT fk_p_ref FOREIGN KEY (ref) REFERENCES $S.r (id) ${suffix}`,
					'CREATE INDEX idx_p_ref ON $S.p (ref)',
				);
			const trees = (parent: Partial<TableIR>, partition = parent) => [
				r,
				table('l', columns, partition),
				table('p', columns, { ...parent, ...byId }),
			];
			const actions = () =>
				rows(
					"SELECT conrelid::regclass::text AS name, confdeltype::text AS action FROM pg_constraint WHERE contype = 'f' AND connamespace = '$S'::regnamespace ORDER BY 1, 2",
				);

			it('keeps its own when the parent loses it', async () => {
				await inherited('');
				const tables = trees({}, fk());
				expect(await migrate(await compare(tables))).toBeUndefined();
				expect(await actions()).toEqual([{ name: `${target}.l`, action: 'a' }]);
			});

			it('gets the new action of the parent once', async () => {
				await inherited('');
				const tables = trees(fk({ onDelete: 'CASCADE' }));
				const diff = await compare(tables);
				expect(summary(diff)).toEqual([
					{ kind: 'alter_foreign_key', table: 'p' },
				]);
				expect(await migrate(diff)).toBeUndefined();
				expect(await actions()).toEqual([
					{ name: `${target}.l`, action: 'c' },
					{ name: `${target}.p`, action: 'c' },
				]);
				expect(summary(await compare(tables))).toEqual([]);
			});

			it('adds one of its own for another action', async () => {
				await inherited('');
				const tables = trees(fk(), fk({ onDelete: 'CASCADE' }));
				expect(await migrate(await compare(tables))).toBeUndefined();
				expect(await actions()).toEqual([
					{ name: `${target}.l`, action: 'a' },
					{ name: `${target}.l`, action: 'c' },
					{ name: `${target}.p`, action: 'a' },
				]);
				expect(summary(await compare(tables))).toEqual([]);
			});

			it('keeps the one of a middle partition when the root loses another', async () => {
				await executeDdl(
					[
						'CREATE TABLE $S.r (id integer PRIMARY KEY)',
						'CREATE TABLE $S.p (id integer NOT NULL, ref integer) PARTITION BY RANGE (id)',
						'CREATE TABLE $S.m PARTITION OF $S.p FOR VALUES FROM (0) TO (5) PARTITION BY RANGE (id)',
						'CREATE TABLE $S.l PARTITION OF $S.m FOR VALUES FROM (0) TO (5)',
						'ALTER TABLE $S.m ADD CONSTRAINT fk_m_ref FOREIGN KEY (ref) REFERENCES $S.r (id) ON DELETE CASCADE',
						'ALTER TABLE $S.p ADD CONSTRAINT fk_p_ref FOREIGN KEY (ref) REFERENCES $S.r (id)',
						'CREATE INDEX idx_p_ref ON $S.p (ref)',
					].map(at),
				);
				const cascade = fk({ onDelete: 'CASCADE' });
				const tables = [
					r,
					table('l', columns, cascade),
					table('m', columns, { ...cascade, ...byId }),
					table('p', columns, byId),
				];
				const diff = await compare(tables);
				expect(
					summary(diff).filter(({ kind }) => kind.endsWith('foreign_key')),
				).toEqual([{ kind: 'drop_foreign_key', table: 'p' }]);
				expect(await migrate(diff)).toBeUndefined();
				expect(await actions()).toEqual([
					{ name: `${target}.l`, action: 'c' },
					{ name: `${target}.m`, action: 'c' },
				]);
			});

			it('gets its former action back after the new one of the parent', async () => {
				await live('id integer NOT NULL, ref integer');
				expect(await migrate(await compare(trees(fk())))).toBeUndefined();
				const before = await actions();
				const tables = trees(fk({ onDelete: 'CASCADE' }), fk());
				const diff = await compare(tables);
				expect(await migrate(diff)).toBeUndefined();
				expect(await actions()).toEqual([
					{ name: `${target}.l`, action: 'a' },
					{ name: `${target}.l`, action: 'c' },
					{ name: `${target}.p`, action: 'c' },
				]);
				expect(summary(await compare(tables))).toEqual([]);
				expect(await migrate(diff, generatePhysicalDownSQL)).toBeUndefined();
				expect(await actions()).toEqual(before);
			});

			it.each([
				['MATCH FULL', {}],
				['ON DELETE SET NULL (ref)', {}],
				['', { notValid: true }],
			])(
				'has the replacement of %s on the parent only once (%o)',
				async (clause, parent) => {
					// Before version 18 a partitioned table has no NOT VALID foreign key.
					const [version] = (await rows(
						"SELECT current_setting('server_version_num')::int AS number",
					)) as { number: number }[];
					if ('notValid' in parent && version!.number < 180000) return;
					await inherited(clause);
					const cascade = { onDelete: 'CASCADE' } as const;
					const tables = trees(fk({ ...cascade, ...parent }), fk(cascade));
					expect(await migrate(await compare(tables))).toBeUndefined();
					expect(
						await rows(
							"SELECT conrelid::regclass::text AS name, confdeltype::text AS action, convalidated FROM pg_constraint WHERE contype = 'f' AND connamespace = '$S'::regnamespace ORDER BY 1, 2",
						),
					).toEqual([
						{ name: `${target}.l`, action: 'c', convalidated: true },
						{
							name: `${target}.p`,
							action: 'c',
							convalidated: !('notValid' in parent),
						},
					]);
				},
			);

			it('gives the partition its own after the different one of the parent, and removes it first', async () => {
				await inherited('');
				const before = await actions();
				const tables = trees(
					fk({ onDelete: 'CASCADE' }),
					fk({ name: 'fk_l_own' }),
				);
				const diff = await compare(tables);
				expect(await migrate(diff)).toBeUndefined();
				expect(await actions()).toEqual([
					{ name: `${target}.l`, action: 'a' },
					{ name: `${target}.l`, action: 'c' },
					{ name: `${target}.p`, action: 'c' },
				]);
				expect(summary(await compare(tables))).toEqual([]);
				expect(await migrate(diff, generatePhysicalDownSQL)).toBeUndefined();
				expect(await actions()).toEqual(before);
			});

			it.each([
				['the parent', { notEnforced: true }, {}],
				['the partition', {}, { notEnforced: true }],
			])(
				'adds both when only %s declares it not enforced',
				async (_label, parent, partition) => {
					const [version] = (await rows(
						"SELECT current_setting('server_version_num')::int AS number",
					)) as { number: number }[];
					if (version!.number < 180000) return;
					await live('id integer NOT NULL, ref integer');
					const tables = trees(fk(parent), fk(partition));
					expect(await migrate(await compare(tables))).toBeUndefined();
					expect(
						await rows(
							"SELECT conrelid::regclass::text AS name, conenforced AS enforced FROM pg_constraint WHERE contype = 'f' AND connamespace = '$S'::regnamespace ORDER BY 1, 2",
						),
					).toEqual([
						{ name: `${target}.l`, enforced: false },
						{ name: `${target}.l`, enforced: true },
						{ name: `${target}.p`, enforced: !('notEnforced' in parent) },
					]);
					expect(summary(await compare(tables))).toEqual([]);
				},
			);

			it('goes up and down between every pair of states, but for the known ones', async () => {
				const states = {
					none: undefined,
					plain: {},
					cascade: { onDelete: 'CASCADE' },
				} as const;
				const names = ['none', 'plain', 'cascade'] as const;
				const pairs = names.flatMap((parent) =>
					names.map((partition) => [parent, partition] as const),
				);
				/** The distinct actions in effect: two equal keys do what one does. */
				const inEffect = async () => [
					...new Set((await actions()).map((row) => JSON.stringify(row))),
				];
				const declare = (state: (typeof names)[number]) =>
					states[state] === undefined ? {} : fk(states[state]);
				const foreignKeyChanges = async (tables: readonly TableIR[]) => {
					const diff = await compare(tables);
					return {
						...diff,
						changes: diff.changes.filter(({ kind }) =>
							kind.endsWith('foreign_key'),
						),
					};
				};
				const upRefused: string[] = [];
				const upIncomplete: string[] = [];
				const downRefused: string[] = [];
				const downIncomplete: string[] = [];
				for (const start of pairs)
					for (const end of pairs) {
						const label = `${start.join('/')} to ${end.join('/')}`;
						await executeDdl(
							['DROP TABLE IF EXISTS $S.p', 'DROP TABLE IF EXISTS $S.r'].map(
								at,
							),
						);
						await live('id integer NOT NULL, ref integer');
						// The parent first: a key added to the partition then stays its own.
						for (const [name, state] of [
							['p', start[0]],
							['l', start[1]],
						] as const)
							if (state !== 'none')
								await executeDdl([
									at(
										`ALTER TABLE $S.${name} ADD CONSTRAINT fk_${name}_ref FOREIGN KEY (ref) REFERENCES $S.r (id) ${state === 'cascade' ? 'ON DELETE CASCADE' : ''}`,
									),
								]);
						const before = await inEffect();
						const tables = trees(declare(end[0]), declare(end[1]));
						const diff = await foreignKeyChanges(tables);
						if ((await migrate(diff)) !== undefined) {
							upRefused.push(label);
							expect(await inEffect()).toEqual(before);
							continue;
						}
						if ((await foreignKeyChanges(tables)).changes.length > 0)
							upIncomplete.push(label);
						if ((await migrate(diff, generatePhysicalDownSQL)) !== undefined)
							downRefused.push(label);
						else if (
							JSON.stringify(await inEffect()) !== JSON.stringify(before)
						)
							downIncomplete.push(label);
					}
				expect({
					upRefused,
					upIncomplete,
					downRefused,
					downIncomplete,
				}).toEqual({
					// PostgreSQL attaches the partition's key to the new one of the parent,
					// then refuses to change it.
					upRefused: [
						'none/plain to plain/cascade',
						'none/cascade to cascade/plain',
					],
					upIncomplete: [],
					downRefused: [
						'plain/plain to cascade/cascade',
						'cascade/cascade to plain/plain',
					],
					// #1953
					downIncomplete: [
						'none/plain to plain/plain',
						'none/cascade to cascade/cascade',
						'plain/cascade to cascade/cascade',
						'cascade/plain to plain/plain',
					],
				});
			}, 120_000);

			describe('with a list of ON DELETE columns', () => {
				const pair = [id, integer('a'), integer('b')];
				const pairs = table(
					'pairs',
					[
						{ ...integer('a'), nullable: false },
						{ ...integer('b'), nullable: false },
					],
					{ primaryKey: ['a', 'b'] },
				);
				const setNull = (column: string): Partial<TableIR> => ({
					foreignKeys: [
						{
							columns: ['a', 'b'],
							references: { table: 'pairs', columns: ['a', 'b'] },
							onDelete: 'SET NULL',
							onDeleteColumns: [column],
						},
					],
				});
				const byPair = 'CREATE INDEX idx_p_a_b ON $S.p (a, b)';
				const data = [
					'INSERT INTO $S.pairs VALUES (1, 1)',
					'INSERT INTO $S.p (id, a, b) VALUES (1, 1, 1)',
				];
				beforeEach(async () => {
					await executeDdl([
						at(
							'CREATE TABLE $S.pairs (a integer, b integer, PRIMARY KEY (a, b))',
						),
					]);
				});

				it('keeps the key of the partition beside a different list on the parent', async () => {
					await executeDdl(
						[
							'CREATE TABLE $S.p (id integer NOT NULL, a integer, b integer) PARTITION BY RANGE (id)',
							'CREATE TABLE $S.l PARTITION OF $S.p FOR VALUES FROM (0) TO (5)',
							...data,
						].map(at),
					);
					const tables = [
						pairs,
						table('l', pair, setNull('b')),
						table('p', pair, { ...setNull('a'), ...byId }),
					];
					expect(await migrate(await compare(tables))).toBeUndefined();
					expect(
						await rows(
							"SELECT conrelid::regclass::text AS name, conparentid <> 0 AS inherited, pg_get_constraintdef(oid) LIKE '%SET NULL (b)' AS sets_b FROM pg_constraint WHERE contype = 'f' AND connamespace = '$S'::regnamespace ORDER BY 1, 2",
						),
					).toEqual([
						{ name: `${target}.l`, inherited: false, sets_b: true },
						{ name: `${target}.l`, inherited: true, sets_b: false },
						{ name: `${target}.p`, inherited: false, sets_b: false },
					]);
					expect(summary(await compare(tables))).toEqual([]);
				});

				it('changes both keys when only their lists differ afterwards', async () => {
					const own =
						'FOREIGN KEY (a, b) REFERENCES $S.pairs (a, b) ON DELETE CASCADE';
					await executeDdl(
						[
							'CREATE TABLE $S.p (id integer NOT NULL, a integer, b integer) PARTITION BY RANGE (id)',
							'CREATE TABLE $S.l PARTITION OF $S.p FOR VALUES FROM (0) TO (5)',
							`ALTER TABLE $S.p ADD CONSTRAINT fk_p_a_b ${own}`,
							`ALTER TABLE $S.l ADD CONSTRAINT fk_l_a_b ${own}`,
							...data,
						].map(at),
					);
					const tables = [
						pairs,
						table('l', pair, setNull('b')),
						table('p', pair, { ...setNull('a'), ...byId }),
					];
					expect(await migrate(await compare(tables))).toBeUndefined();
					expect(
						await rows(
							"SELECT conname AS name, conparentid <> 0 AS inherited, pg_get_constraintdef(oid) LIKE '%SET NULL (b)' AS sets_b FROM pg_constraint WHERE contype = 'f' AND conrelid = '$S.l'::regclass ORDER BY 1",
						),
					).toEqual([
						{ name: 'fk_l_a_b', inherited: false, sets_b: true },
						{ name: 'fk_p_a_b', inherited: true, sets_b: false },
					]);
					expect(summary(await compare(tables))).toEqual([]);
				});

				it.each([
					[
						'has its columns in another order',
						'CREATE TABLE $S.p (id integer NOT NULL, a integer, b integer) PARTITION BY RANGE (id)',
						'CREATE TABLE $S.l (a integer, b integer, id integer NOT NULL)',
					],
					[
						'has fewer columns than its parent had',
						'CREATE TABLE $S.p (x integer, y integer, id integer NOT NULL, b integer, a integer) PARTITION BY RANGE (id)',
						'CREATE TABLE $S.l (id integer NOT NULL, b integer, a integer)',
					],
				])(
					'reads the list of the parent when the partition %s',
					async (_label, parent, partition) => {
						await executeDdl(
							[
								parent,
								'ALTER TABLE $S.p DROP COLUMN IF EXISTS x, DROP COLUMN IF EXISTS y',
								'CREATE TABLE $S.m (b integer, id integer NOT NULL, a integer) PARTITION BY RANGE (id)',
								partition,
								'ALTER TABLE $S.m ATTACH PARTITION $S.l FOR VALUES FROM (0) TO (5)',
								'ALTER TABLE $S.p ATTACH PARTITION $S.m FOR VALUES FROM (0) TO (5)',
								byPair,
								'ALTER TABLE $S.p ADD CONSTRAINT fk_p_a_b FOREIGN KEY (a, b) REFERENCES $S.pairs (a, b) ON DELETE SET NULL (a)',
								...data,
							].map(at),
						);
						const diff = await compare([
							pairs,
							table('l', pair, setNull('a')),
							table('m', pair, { ...setNull('a'), ...byId }),
							table('p', pair, { ...setNull('a'), ...byId }),
						]);
						expect(
							summary(diff).filter(({ kind }) => kind.endsWith('foreign_key')),
						).toEqual([]);
						await executeDdl([at('DELETE FROM $S.pairs')]);
						expect(await rows('SELECT a, b FROM $S.l')).toEqual([
							{ a: null, b: 1 },
						]);
					},
				);
			});

			it('gets none of its own while the removal on the parent is left out', async () => {
				await inherited('');
				const diff = await compare(trees({}, fk()));
				const options = { includeDestructive: false };
				expect(
					generatePhysicalMigrationSQL(diff, options).filter((sql) =>
						sql.includes('FOREIGN KEY'),
					),
				).toEqual([]);
				expect(
					generatePhysicalDownSQL(diff, options).filter((sql) =>
						sql.includes('CONSTRAINT'),
					),
				).toEqual([]);
			});

			it.each<[string, Partial<ForeignKeyIR>, Partial<ForeignKeyIR>]>([
				['MATCH FULL', { match: 'FULL' }, {}],
				['DEFERRABLE INITIALLY IMMEDIATE', { deferrable: true }, {}],
				[
					'ON DELETE SET NULL (ref)',
					{ onDelete: 'SET NULL', onDeleteColumns: ['ref'] },
					{ onDelete: 'CASCADE' },
				],
			])(
				'keeps one key when both declare %s, and when both stop',
				async (clause, same, other) => {
					await inherited(clause);
					expect(summary(await compare(trees(fk(same))))).toEqual([]);

					const tables = trees(fk(other));
					const diff = await compare(tables);
					expect(
						summary(diff).filter(({ kind }) => kind.endsWith('foreign_key')),
					).toEqual([{ kind: 'alter_foreign_key', table: 'p' }]);
					expect(await migrate(diff)).toBeUndefined();
					const action = other.onDelete === 'CASCADE' ? 'c' : 'a';
					expect(
						await rows(
							"SELECT conrelid::regclass::text AS name, confdeltype::text AS action, confmatchtype::text AS match, condeferrable FROM pg_constraint WHERE contype = 'f' AND connamespace = '$S'::regnamespace ORDER BY 1",
						),
					).toEqual(
						['l', 'p'].map((name) => ({
							name: `${target}.${name}`,
							action,
							match: 's',
							condeferrable: false,
						})),
					);
					expect(summary(await compare(tables))).toEqual([]);
				},
			);

			it('takes one that is not enforced for the same declaration only', async (context) => {
				const [version] = (await rows(
					"SELECT current_setting('server_version_num')::int AS number",
				)) as { number: number }[];
				if (version!.number < 180000) context.skip();
				await inherited('NOT ENFORCED');
				expect(
					summary(await compare(trees(fk({ notEnforced: true })))),
				).toEqual([]);

				const tables = trees(fk());
				const diff = await compare(tables);
				const reported = { kind: 'foreign_key_not_enforced', table: 'p' };
				expect(summary(diff)).toEqual(
					expect.arrayContaining([
						{ kind: 'add_foreign_key', table: 'l' },
						reported,
					]),
				);
				expect(await migrate(diff)).toBeUndefined();
				expect(
					await rows(
						"SELECT conrelid::regclass::text AS name, conenforced AS enforced FROM pg_constraint WHERE contype = 'f' AND connamespace = '$S'::regnamespace ORDER BY 1, 2",
					),
				).toEqual([
					{ name: `${target}.l`, enforced: false },
					{ name: `${target}.l`, enforced: true },
					{ name: `${target}.p`, enforced: false },
				]);
				expect(summary(await compare(tables))).toEqual([reported]);
			});

			it('validates it when only the partition declares it valid', async (context) => {
				const [version] = (await rows(
					"SELECT current_setting('server_version_num')::int AS number",
				)) as { number: number }[];
				// Before version 18 a partitioned table has no NOT VALID foreign key.
				if (version!.number < 180000) context.skip();
				await inherited('NOT VALID');
				const tables = trees(fk({ notValid: true }), fk());
				const diff = await compare(tables);
				expect(summary(diff)).toEqual([
					{ kind: 'validate_constraint', table: 'l' },
				]);
				expect(await migrate(diff)).toBeUndefined();
				expect(
					await rows(
						"SELECT conrelid::regclass::text AS name, convalidated FROM pg_constraint WHERE contype = 'f' AND connamespace = '$S'::regnamespace ORDER BY 1",
					),
				).toEqual([
					{ name: `${target}.l`, convalidated: true },
					{ name: `${target}.p`, convalidated: false },
				]);
				expect(summary(await compare(tables))).toEqual([]);
			});
		});
	});

	describe('enums', () => {
		const shade = (...values: string[]) =>
			new Map<string, EnumIR>([['shade', { name: 'shade', values }]]);

		it('keeps the column when a label is removed (#1655)', async () => {
			await executeDdl(
				[
					"CREATE TYPE $S.shade AS ENUM ('red', 'blue', 'green')",
					'CREATE TABLE $S.paint (color $S.shade)',
					"INSERT INTO $S.paint VALUES ('red')",
				].map(at),
			);
			const diff = await compare(
				[table('paint', [text('color', { originalDbType: 'shade' })])],
				{ enums: shade('red') },
			);
			const refusal = await migrate(diff);
			expect(await rows('SELECT to_jsonb(p) AS row FROM $S.paint p')).toEqual([
				{ row: { color: 'red' } },
			]);
			expect(diff.changes).toMatchObject([
				{
					kind: 'enum_value_removal',
					meta: { removedValues: ['blue', 'green'] },
				},
			]);
			expect(diff.changes).toHaveLength(1);
			expect(refusal).toMatchObject({ name: 'DataMigrationRequiredError' });
		});

		const labels = async () =>
			rows('SELECT enum_range(NULL::$S.shade)::text AS labels');

		it('adds a label before the first existing one (#1831)', async () => {
			await executeDdl(
				["CREATE TYPE $S.shade AS ENUM ('blue', 'green')"].map(at),
			);
			const diff = await compare([], { enums: shade('red', 'blue', 'green') });
			expect(generatePhysicalMigrationSQL(diff)).toEqual([
				at(
					`ALTER TYPE "$S"."shade" ADD VALUE IF NOT EXISTS 'red' BEFORE 'blue';`,
				),
			]);
			expect(await migrate(diff)).toBeUndefined();
			expect(await labels()).toEqual([{ labels: '{red,blue,green}' }]);
			expect(
				(await compare([], { enums: shade('red', 'blue', 'green') })).changes,
			).toEqual([]);
		});

		it('adds several labels before the first existing one, in order (#1831)', async () => {
			await executeDdl(["CREATE TYPE $S.shade AS ENUM ('green')"].map(at));
			const diff = await compare([], { enums: shade('red', 'blue', 'green') });
			expect(generatePhysicalMigrationSQL(diff)).toEqual([
				at(
					`ALTER TYPE "$S"."shade" ADD VALUE IF NOT EXISTS 'red' BEFORE 'green';`,
				),
				at(
					`ALTER TYPE "$S"."shade" ADD VALUE IF NOT EXISTS 'blue' AFTER 'red';`,
				),
			]);
			expect(await migrate(diff)).toBeUndefined();
			expect(await labels()).toEqual([{ labels: '{red,blue,green}' }]);
		});

		it('adds an empty label before the first existing one (#1846)', async () => {
			await executeDdl(["CREATE TYPE $S.shade AS ENUM ('red')"].map(at));
			const diff = await compare([], { enums: shade('', 'red') });
			expect(generatePhysicalMigrationSQL(diff)).toEqual([
				at(`ALTER TYPE "$S"."shade" ADD VALUE IF NOT EXISTS '' BEFORE 'red';`),
			]);
			expect(await migrate(diff)).toBeUndefined();
			expect(await labels()).toEqual([{ labels: '{"",red}' }]);
		});

		it('adds an empty label, and the label after it (#1846)', async () => {
			await executeDdl(["CREATE TYPE $S.shade AS ENUM ('red')"].map(at));
			const diff = await compare([], { enums: shade('red', '', 'blue') });
			expect(generatePhysicalMigrationSQL(diff)).toEqual([
				at(`ALTER TYPE "$S"."shade" ADD VALUE IF NOT EXISTS '' AFTER 'red';`),
				at(`ALTER TYPE "$S"."shade" ADD VALUE IF NOT EXISTS 'blue' AFTER '';`),
			]);
			expect(await migrate(diff)).toBeUndefined();
			expect(await labels()).toEqual([{ labels: '{red,"",blue}' }]);
		});

		it('refuses labels the database holds in another order (#1831)', async () => {
			await executeDdl(
				[
					"CREATE TYPE $S.shade AS ENUM ('red', 'blue')",
					'CREATE TABLE $S.paint (color $S.shade)',
					"INSERT INTO $S.paint VALUES ('red')",
				].map(at),
			);
			const diff = await compare(
				[table('paint', [text('color', { originalDbType: 'shade' })])],
				{ enums: shade('blue', 'red') },
			);
			expect(diff.changes).toMatchObject([
				{
					kind: 'enum_value_order',
					destructive: true,
					meta: { declaredOrder: ['blue', 'red'], dbOrder: ['red', 'blue'] },
				},
			]);
			expect(diff.changes).toHaveLength(1);
			expect(await migrate(diff)).toMatchObject({
				name: 'DataMigrationRequiredError',
			});
			expect(await labels()).toEqual([{ labels: '{red,blue}' }]);
			expect(await rows('SELECT to_jsonb(p) AS row FROM $S.paint p')).toEqual([
				{ row: { color: 'red' } },
			]);
		});

		it('repairs an enum that an earlier release left out of order (#1831)', async () => {
			// What an earlier release left: 'red' appended after the labels it preceded.
			await executeDdl(
				[
					"CREATE TYPE $S.shade AS ENUM ('blue', 'green', 'red')",
					'CREATE TABLE $S.paint (id integer, color $S.shade)',
					"INSERT INTO $S.paint VALUES (1, 'red'), (2, 'green')",
				].map(at),
			);
			const paint = [
				table('paint', [
					integer('id'),
					text('color', { originalDbType: 'shade' }),
				]),
			];
			const declared = { enums: shade('red', 'blue', 'green') };
			const refusal = await migrate(await compare(paint, declared));
			expect(refusal).toMatchObject({ name: 'DataMigrationRequiredError' });
			expect((refusal as Error).message).toBe(
				`Cannot reorder enum "shade": the labels that the database and the schema both hold are in the order ('blue', 'green', 'red') in the database and ('red', 'blue', 'green') in the schema, and PostgreSQL has no statement that moves a label. Write a data migration that replaces the type with one in the declared order; the schema versioning guide shows it for a column with a default and an index\nWrite this data migration by hand, or pass includeDestructive: false to render the rest of the diff without its removals.`,
			);
			await executeDdl(
				[
					"CREATE TYPE $S.shade_ordered AS ENUM ('red', 'blue', 'green')",
					'ALTER TABLE $S.paint ALTER COLUMN color TYPE $S.shade_ordered USING color::text::$S.shade_ordered',
					'DROP TYPE $S.shade',
					'ALTER TYPE $S.shade_ordered RENAME TO shade',
				].map(at),
			);
			expect(await labels()).toEqual([{ labels: '{red,blue,green}' }]);
			expect(
				await rows(
					'SELECT id, color::text AS label FROM $S.paint ORDER BY color',
				),
			).toEqual([
				{ id: 1, label: 'red' },
				{ id: 2, label: 'green' },
			]);
			expect((await compare(paint, declared)).changes).toEqual([]);
		});

		it('refuses a reorder that also adds a label (#1831)', async () => {
			await executeDdl(
				["CREATE TYPE $S.shade AS ENUM ('red', 'blue')"].map(at),
			);
			const diff = await compare([], { enums: shade('blue', 'green', 'red') });
			expect(diff.changes).toMatchObject([
				{
					kind: 'alter_enum_add_value',
					meta: { value: 'green', after: 'blue' },
				},
				{
					kind: 'enum_value_order',
					meta: { declaredOrder: ['blue', 'red'], dbOrder: ['red', 'blue'] },
				},
			]);
			expect(diff.changes).toHaveLength(2);
			expect(diff.changes[1]?.details).toBe(
				`Cannot reorder enum "shade": the labels that the database and the schema both hold are in the order ('red', 'blue') in the database and ('blue', 'red') in the schema, and PostgreSQL has no statement that moves a label. Write a data migration that replaces the type with one in the declared order; the schema versioning guide shows it for a column with a default and an index`,
			);
			expect(await migrate(diff)).toMatchObject({
				name: 'DataMigrationRequiredError',
			});
			expect(await labels()).toEqual([{ labels: '{red,blue}' }]);
		});

		it('refuses a reorder and a removal together, naming both in each direction (#1831)', async () => {
			await executeDdl(
				["CREATE TYPE $S.shade AS ENUM ('red', 'old', 'blue')"].map(at),
			);
			const diff = await compare([], { enums: shade('blue', 'red') });
			expect(diff.changes).toMatchObject([
				{
					kind: 'enum_value_order',
					meta: { declaredOrder: ['blue', 'red'], dbOrder: ['red', 'blue'] },
				},
				{ kind: 'enum_value_removal', meta: { removedValues: ['old'] } },
			]);
			expect(diff.changes).toHaveLength(2);
			const [order, removal] = diff.changes;
			const refusal = {
				name: 'DataMigrationRequiredError',
				changes: [order, removal],
				message: `${order!.details}\n${removal!.details}\nWrite this data migration by hand, or pass includeDestructive: false to render the rest of the diff without its removals.`,
			};
			expect(await migrate(diff)).toMatchObject(refusal);
			expect(() => generatePhysicalDownSQL(diff)).toThrow(
				expect.objectContaining(refusal),
			);
			expect(await labels()).toEqual([{ labels: '{red,old,blue}' }]);
		});

		it('adds a label in its place while removals are excluded, over labels out of order (#1831)', async () => {
			await executeDdl(
				["CREATE TYPE $S.shade AS ENUM ('old', 'red', 'blue')"].map(at),
			);
			const diff = await compare([], {
				enums: shade('green', 'blue', 'red'),
			});
			const render = (value: typeof diff) =>
				generatePhysicalMigrationSQL(value, { includeDestructive: false });
			expect(render(diff)).toEqual([
				at(
					`ALTER TYPE "$S"."shade" ADD VALUE IF NOT EXISTS 'green' BEFORE 'blue';`,
				),
			]);
			expect(await migrate(diff, render)).toBeUndefined();
			expect(await labels()).toEqual([{ labels: '{old,red,green,blue}' }]);
		});

		it('refuses to remove an enum used in another schema (#1658)', async () => {
			await executeDdl(
				[
					"CREATE TYPE $S.shade AS ENUM ('red')",
					'CREATE TABLE $X.paint (id integer, color $S.shade)',
					"INSERT INTO $X.paint VALUES (1, 'red')",
				].map(at),
			);
			const refusal = await migrate(await compare([], { enums: new Map() }));
			expect(await rows('SELECT to_jsonb(p) AS row FROM $X.paint p')).toEqual([
				{ row: { id: 1, color: 'red' } },
			]);
			expect(refusal).toMatchObject({
				code: '2BP01',
				detail: expect.stringContaining(`column color of table ${other}.paint`),
			});
		});

		it('refuses to remove an enum used by a function, a domain and a composite type (#1658)', async () => {
			await executeDdl(
				[
					"CREATE TYPE $S.shade AS ENUM ('red')",
					"CREATE FUNCTION $S.mix(value $S.shade) RETURNS text LANGUAGE sql AS 'SELECT value::text'",
					'CREATE DOMAIN $S.tone AS $S.shade',
					'CREATE TYPE $S.coat AS (id integer, color $S.shade)',
				].map(at),
			);
			const refusal = await migrate(await compare([], { enums: new Map() }));
			expect(
				await rows(
					"SELECT to_regproc('$S.mix') IS NOT NULL AS mix, to_regtype('$S.tone') IS NOT NULL AS tone, (SELECT array_agg(attname::text ORDER BY attnum) FROM pg_attribute WHERE attrelid = '$S.coat'::regclass AND NOT attisdropped) AS coat",
				),
			).toEqual([{ mix: true, tone: true, coat: ['id', 'color'] }]);
			for (const dependent of [
				'function $S.mix($S.shade) depends',
				'type $S.tone depends',
				'column color of composite type $S.coat depends',
			].map(at))
				expect(refusal).toMatchObject({
					code: '2BP01',
					detail: expect.stringContaining(dependent),
				});
		});
	});

	describe('order of a plan that removes dependents too', () => {
		/** Every installed extension, so that only the one a test adds is removed. */
		async function installed(...removed: readonly string[]) {
			const found = await rows(
				'SELECT extname AS name, extnamespace::regnamespace::text AS schema FROM pg_extension',
			);
			return (found as { name: string; schema: string }[]).filter(
				({ name }) => !removed.includes(name),
			);
		}
		const all = { ignoreUnmanagedExtensions: false };
		const orNull = (default_: string | undefined) =>
			default_ === undefined ? {} : { default: default_ };

		it('removes a policy, then the column it reads', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.t (id integer, owner text)',
					'CREATE POLICY own ON $S.t USING (owner = current_user)',
				].map(at),
			);
			const diff = await compare([
				table('t', [integer('id')], {
					rowSecurity: { policies: [], enabled: false },
				}),
			]);
			expect(generatePhysicalMigrationSQL(diff)).toEqual([
				at('DROP POLICY IF EXISTS "own" ON "$S"."t";'),
				at('ALTER TABLE "$S"."t" DROP COLUMN "owner";'),
			]);
			expect(await migrate(diff)).toBeUndefined();
		});

		it('removes a default, then the sequence it reads', async () => {
			await executeDdl(
				[
					'CREATE SEQUENCE $S.counter',
					"CREATE TABLE $S.t (id integer DEFAULT nextval('$S.counter'))",
				].map(at),
			);
			const diff = await compare([table('t', [integer('id')])], {
				sequences: new Map(),
			});
			expect(generatePhysicalMigrationSQL(diff)).toEqual([
				at('ALTER TABLE "$S"."t" ALTER COLUMN "id" DROP DEFAULT;'),
				at('DROP SEQUENCE IF EXISTS "$S"."counter";'),
			]);
			expect(await migrate(diff)).toBeUndefined();
			expect(await rows("SELECT to_regclass('$S.counter') AS gone")).toEqual([
				{ gone: null },
			]);
		});

		it('removes a sequence, then creates a table under its name', async () => {
			await executeDdl([at('CREATE SEQUENCE $S.ticket')]);
			const diff = await compare([table('ticket', [integer('id')])], {
				sequences: new Map(),
			});
			expect(await migrate(diff)).toBeUndefined();
			expect(
				await rows(
					"SELECT relkind::text FROM pg_class WHERE oid = '$S.ticket'::regclass",
				),
			).toEqual([{ relkind: 'r' }]);
		});

		it('removes a referencing table, then the referenced column', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.k (id integer, u integer UNIQUE)',
					'CREATE TABLE $S.gone (r integer REFERENCES $S.k (u))',
				].map(at),
			);
			const diff = await compare([table('k', [integer('id')])]);
			expect(generatePhysicalMigrationSQL(diff)).toEqual([
				at('DROP TABLE "$S"."gone";'),
				at('ALTER TABLE "$S"."k" DROP COLUMN "u";'),
			]);
			expect(await migrate(diff)).toBeUndefined();
		});

		it.each([
			{
				name: 'an inheritance parent and its child',
				ddl: [
					'CREATE TABLE $S.a (id integer)',
					'CREATE TABLE $S.b () INHERITS ($S.a)',
				],
			},
			{
				name: 'two tables in a foreign key cycle',
				ddl: [
					'CREATE TABLE $S.a (id integer PRIMARY KEY, b integer)',
					'CREATE TABLE $S.b (id integer PRIMARY KEY, a integer REFERENCES $S.a)',
					'ALTER TABLE $S.a ADD FOREIGN KEY (b) REFERENCES $S.b',
				],
			},
		])('removes $name in one statement', async ({ ddl }) => {
			await executeDdl(ddl.map(at));
			const diff = await compare([]);
			expect(generatePhysicalMigrationSQL(diff)).toEqual([
				at('DROP TABLE "$S"."a", "$S"."b";'),
			]);
			expect(await migrate(diff)).toBeUndefined();
			expect(
				await rows("SELECT to_regclass('$S.a') AS a, to_regclass('$S.b') AS b"),
			).toEqual([{ a: null, b: null }]);
		});

		it('drops every table of generateDDL in one statement, a foreign key cycle included', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.a (id integer PRIMARY KEY, b integer)',
					'CREATE TABLE $S.b (id integer PRIMARY KEY, a integer REFERENCES $S.a)',
					'ALTER TABLE $S.a ADD FOREIGN KEY (b) REFERENCES $S.b',
				].map(at),
			);
			const model = new ModelIRImpl(
				new Map(['a', 'b'].map((name) => [name, table(name, [integer('id')])])),
				new Map(),
			);
			const sql = generatePhysicalDDL(
				createPgPhysicalModel({ mode: 'logical', schema: target, model }),
				{ includeDropStatements: true },
			);
			expect(sql.filter((statement) => statement.includes('DROP'))).toEqual([
				at('DROP TABLE IF EXISTS "$S"."b", "$S"."a";'),
			]);
			await executeDdl(sql);
			expect(
				await rows(
					"SELECT count(*)::int AS columns FROM information_schema.columns WHERE table_schema = '$S'",
				),
			).toEqual([{ columns: 2 }]);
		});

		describe('extensions', () => {
			const gone = ['citext', 'earthdistance', 'cube'];
			const clean = () =>
				executeDdl([`DROP EXTENSION IF EXISTS ${gone.join(', ')} CASCADE`]);
			beforeAll(async () => {
				// The cleanup removes what depends on them: never do that to a
				// database that had them before.
				expect(
					await rows(
						`SELECT extname FROM pg_extension WHERE extname IN ('${gone.join("', '")}')`,
					),
				).toEqual([]);
			});
			afterEach(clean);

			it('removes an extension once the column has left its type', async () => {
				await executeDdl(
					[
						'CREATE EXTENSION citext SCHEMA $X',
						'CREATE TABLE $S.t (c $X.citext)',
						"INSERT INTO $S.t VALUES ('Ab')",
					].map(at),
				);
				const diff = await compare(
					[table('t', [text('c', { originalDbType: 'text' })])],
					{ extensions: await installed('citext') },
					all,
				);
				expect(generatePhysicalMigrationSQL(diff)).toEqual([
					at('ALTER TABLE "$S"."t" ALTER COLUMN "c" TYPE TEXT;'),
					'DROP EXTENSION "citext";',
				]);
				expect(await migrate(diff)).toBeUndefined();
				expect(
					await rows('SELECT c, pg_typeof(c)::text AS type FROM $S.t'),
				).toEqual([{ c: 'Ab', type: 'text' }]);
			});

			it('removes two extensions, one needing the other', async () => {
				await executeDdl(
					[
						'CREATE EXTENSION cube SCHEMA $X',
						'CREATE EXTENSION earthdistance SCHEMA $X',
					].map(at),
				);
				const diff = await compare(
					[],
					{ extensions: await installed('cube', 'earthdistance') },
					all,
				);
				expect(generatePhysicalMigrationSQL(diff)).toEqual([
					'DROP EXTENSION "cube", "earthdistance";',
				]);
				expect(await migrate(diff)).toBeUndefined();
			});

			it('undoes the creation of two extensions, one needing the other, after what uses them', async () => {
				await executeDdl([at('CREATE TABLE $S.kept (id integer)')]);
				const place = text('place', {
					originalDbType: 'cube',
					originalDbTypeSchema: 'public',
				});
				const diff = await compare(
					[
						table('kept', [integer('id'), { ...place, default: '(1,2)' }]),
						table('created', [place]),
					],
					{
						extensions: ['cube', 'earthdistance'].map((name) => ({
							name,
							schema: 'public',
						})),
					},
				);
				expect(generatePhysicalDownSQL(diff)).toEqual([
					at('ALTER TABLE "$S"."kept" DROP COLUMN "place";'),
					guardedDrop(at(`'"$S"."created"'`)),
					'DROP EXTENSION IF EXISTS "cube", "earthdistance";',
				]);
				expect(await migrate(diff)).toBeUndefined();
				await executeDdl([at('INSERT INTO $S.kept DEFAULT VALUES')]);
				expect(await migrate(diff, generatePhysicalDownSQL)).toBeUndefined();
				expect(await rows('SELECT * FROM $S.kept')).toEqual([{ id: null }]);
				expect(
					await rows(
						"SELECT extname FROM pg_extension WHERE extname IN ('cube', 'earthdistance')",
					),
				).toEqual([]);
			});

			it('refuses to remove an extension used by a declared column', async () => {
				await executeDdl(
					[
						'CREATE EXTENSION citext SCHEMA $X',
						'CREATE TABLE $S.t (c $X.citext)',
						"INSERT INTO $S.t VALUES ('Ab')",
					].map(at),
				);
				const refusal = await migrate(
					await compare(
						[table('t', [text('c')])],
						{ extensions: await installed('citext') },
						all,
					),
				);
				expect(await rows('SELECT to_jsonb(t) AS row FROM $S.t t')).toEqual([
					{ row: { c: 'Ab' } },
				]);
				expect(refusal).toMatchObject({ code: '2BP01' });
			});

			it('refuses to remove an extension used by a retained index', async () => {
				await executeDdl(
					[
						'CREATE EXTENSION IF NOT EXISTS pg_trgm',
						'CREATE TABLE $S.t (title text)',
						'CREATE INDEX t_title ON $S.t USING gin (title gin_trgm_ops)',
					].map(at),
				);
				const diff = await compare(
					[
						table('t', [text('title', { originalDbType: 'text' })], {
							indexes: [
								{
									name: 't_title',
									columns: ['title'],
									method: 'gin',
									opclass: { title: 'gin_trgm_ops' },
								},
							],
						}),
					],
					{ extensions: await installed('pg_trgm') },
					all,
				);
				expect(summary(diff)).toEqual([{ kind: 'drop_extension', table: '' }]);
				const refusal = await migrate(diff);
				expect(
					await rows("SELECT to_regclass('$S.t_title') IS NOT NULL AS kept"),
				).toEqual([{ kept: true }]);
				expect(refusal).toMatchObject({ code: '2BP01' });
			});

			it('creates an enum under the name that a removed extension frees, beside a changed sequence', async () => {
				await executeDdl(
					[
						'CREATE EXTENSION citext SCHEMA $S',
						'CREATE SEQUENCE $S.numbers INCREMENT BY 1',
					].map(at),
				);
				const diff = await compare(
					[],
					{
						sequences: new Map([
							['numbers', { name: 'numbers', incrementBy: 5 }],
						]),
						enums: new Map([['citext', { name: 'citext', values: ['red'] }]]),
						extensions: await installed('citext'),
					},
					all,
				);
				expect(generatePhysicalMigrationSQL(diff)).toEqual([
					at('ALTER SEQUENCE "$S"."numbers" INCREMENT BY 5;'),
					'DROP EXTENSION "citext";',
					at(`CREATE TYPE "$S"."citext" AS ENUM ('red');`),
				]);
				const kind =
					"SELECT typtype::text AS kind FROM pg_type WHERE oid = '$S.citext'::regtype";
				expect(await migrate(diff)).toBeUndefined();
				expect(await rows(kind)).toEqual([{ kind: 'e' }]);
				expect(await migrate(diff, generatePhysicalDownSQL)).toBeUndefined();
				expect(await rows(kind)).toEqual([{ kind: 'b' }]);
			});

			it('changes a sequence before the removal of its extension', async () => {
				await executeDdl(
					[
						'CREATE EXTENSION citext SCHEMA $S',
						'CREATE SEQUENCE $S.numbers INCREMENT BY 1',
						'ALTER EXTENSION citext ADD SEQUENCE $S.numbers',
					].map(at),
				);
				const diff = await compare(
					[],
					{
						sequences: new Map([
							['numbers', { name: 'numbers', incrementBy: 5 }],
						]),
						extensions: await installed('citext'),
					},
					all,
				);
				expect(generatePhysicalMigrationSQL(diff)).toEqual([
					at('ALTER SEQUENCE "$S"."numbers" INCREMENT BY 5;'),
					'DROP EXTENSION "citext";',
				]);
				expect(await migrate(diff)).toBeUndefined();

				const down = generatePhysicalDownSQL(diff);
				expect(down).toEqual([
					at('CREATE EXTENSION IF NOT EXISTS "citext" WITH SCHEMA "$S";'),
					at(
						'ALTER SEQUENCE "$S"."numbers" START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 NO CYCLE;',
					),
				]);
				// The script of an extension creates its sequences: citext has none.
				expect(
					await migrate(diff, () => [
						down[0]!,
						at('CREATE SEQUENCE $S.numbers INCREMENT BY 7'),
						at('ALTER EXTENSION citext ADD SEQUENCE $S.numbers'),
						down[1]!,
					]),
				).toBeUndefined();
				expect(
					await rows(
						"SELECT increment_by::int AS step FROM pg_sequences WHERE schemaname = '$S'",
					),
				).toEqual([{ step: 1 }]);
			});

			it('says to use two migrations when a column change keeps the name taken', async () => {
				await executeDdl(
					[
						'CREATE EXTENSION citext SCHEMA $S',
						'CREATE TABLE $S.kept (id integer NOT NULL)',
						'INSERT INTO $S.kept VALUES (1)',
					].map(at),
				);
				const tables = [table('kept', [integer('id')])];
				const extensions = await installed('citext');
				const enums = new Map([
					['citext', { name: 'citext', values: ['red'] }],
				]);
				const diff = await compare(tables, { enums, extensions }, all);
				expect(generatePhysicalMigrationSQL(diff)).toEqual([
					at(`DO $$ BEGIN
  CREATE TYPE "$S"."citext" AS ENUM ('red');
EXCEPTION WHEN duplicate_object OR duplicate_table OR duplicate_function THEN
  RAISE EXCEPTION USING
    ERRCODE = SQLSTATE,
    MESSAGE = SQLERRM,
    HINT = 'If this migration also removes the object that has this name, use two migrations: the first frees the name, the second creates the new object and what uses it.';
END $$;`),
					at('ALTER TABLE "$S"."kept" ALTER COLUMN "id" DROP NOT NULL;'),
					'DROP EXTENSION "citext";',
				]);
				const refusal = await migrate(diff);
				expect(
					await rows("SELECT id, 'x'::$S.citext AS c FROM $S.kept"),
				).toEqual([{ id: 1, c: 'x' }]);
				expect(refusal).toMatchObject({
					code: '42710',
					message: 'type "citext" already exists',
					hint: 'If this migration also removes the object that has this name, use two migrations: the first frees the name, the second creates the new object and what uses it.',
				});

				expect(
					await migrate(await compare(tables, { extensions }, all)),
				).toBeUndefined();
				expect(
					await migrate(await compare(tables, { enums, extensions }, all)),
				).toBeUndefined();
				expect(await rows('SELECT id FROM $S.kept')).toEqual([{ id: 1 }]);
				expect(
					await rows(
						"SELECT typtype::text AS kind FROM pg_type WHERE oid = '$S.citext'::regtype",
					),
				).toEqual([{ kind: 'e' }]);
			});

			it('removes a member table with its extension', async () => {
				await executeDdl(
					[
						'CREATE EXTENSION citext SCHEMA $X',
						'CREATE TABLE $S.settings (id integer)',
						'ALTER EXTENSION citext ADD TABLE $S.settings',
					].map(at),
				);
				const diff = await compare(
					[],
					{ extensions: await installed('citext') },
					all,
				);
				expect(generatePhysicalMigrationSQL(diff)).toEqual([
					'DROP EXTENSION "citext";',
				]);
				expect(await migrate(diff)).toBeUndefined();
				expect(await rows("SELECT to_regclass('$S.settings') AS gone")).toEqual(
					[{ gone: null }],
				);
			});
		});

		describe('enum of a kept column', () => {
			it.each<{
				name: string;
				declared?: string;
				written: Partial<ColumnIR>;
				type: string;
			}>([
				{
					name: 'its declared default',
					declared: 'red',
					written: { type: 'text', originalDbType: 'text' },
					type: 'text',
				},
				{
					name: 'its declared default, without an explicit SQL type',
					declared: 'red',
					written: { type: 'string' },
					type: 'character varying',
				},
				{
					name: 'no default when none is declared',
					written: { type: 'text', originalDbType: 'text' },
					type: 'text',
				},
			])(
				'converts the column and sets $name',
				async ({ declared, written, type }) => {
					await executeDdl(
						[
							"CREATE TYPE $S.shade AS ENUM ('red', 'blue')",
							"CREATE TABLE $S.paint (color $S.shade DEFAULT 'red')",
							"INSERT INTO $S.paint VALUES ('blue')",
						].map(at),
					);
					const diff = await compare(
						[
							table('paint', [
								text('color', { ...written, ...orNull(declared) }),
							]),
						],
						{ enums: new Map() },
					);
					expect(await migrate(diff)).toBeUndefined();
					await executeDdl([at('INSERT INTO $S.paint DEFAULT VALUES')]);
					expect(
						await rows(
							"SELECT color, pg_typeof(color)::text AS type, to_regtype('$S.shade') AS shade FROM $S.paint",
						),
					).toEqual([
						{ color: 'blue', type, shade: null },
						{ color: declared ?? null, type, shade: null },
					]);
				},
			);

			it('converts an array column to its explicit type', async () => {
				await executeDdl(
					[
						"CREATE TYPE $S.shade AS ENUM ('red', 'blue')",
						"CREATE TABLE $S.paint (colors $S.shade[] DEFAULT '{red}')",
						"INSERT INTO $S.paint VALUES ('{blue,red}')",
					].map(at),
				);
				const diff = await compare(
					[table('paint', [text('colors', { originalDbType: 'text[]' })])],
					{ enums: new Map() },
				);
				expect(await migrate(diff)).toBeUndefined();
				await executeDdl([at('INSERT INTO $S.paint DEFAULT VALUES')]);
				expect(
					await rows(
						'SELECT colors, pg_typeof(colors)::text AS type FROM $S.paint',
					),
				).toEqual([
					{ colors: ['blue', 'red'], type: 'text[]' },
					{ colors: null, type: 'text[]' },
				]);
			});

			it('refuses a value the declared type cannot hold', async () => {
				await executeDdl(
					[
						"CREATE TYPE $S.shade AS ENUM ('red')",
						'CREATE TABLE $S.paint (color $S.shade)',
						"INSERT INTO $S.paint VALUES ('red')",
					].map(at),
				);
				const diff = await compare(
					[table('paint', [text('color', { originalDbType: 'varchar(2)' })])],
					{ enums: new Map() },
				);
				expect(await migrate(diff)).toMatchObject({ code: '22001' });
				expect(
					await rows(
						'SELECT color::text, pg_typeof(color) = to_regtype($1) AS kept FROM $S.paint'.replace(
							'$1',
							"'$S.shade'",
						),
					),
				).toEqual([{ color: 'red', kept: true }]);
			});

			it('renders an explicit default change as its own when the removal is not rendered', async () => {
				await executeDdl(
					[
						"CREATE TYPE $S.shade AS ENUM ('red', 'blue')",
						"CREATE TABLE $S.paint (color $S.shade DEFAULT 'red')",
					].map(at),
				);
				const diff = await compare(
					[
						table('paint', [
							text('color', { originalDbType: 'text', default: 'blue' }),
						]),
					],
					{ enums: new Map() },
				);
				expect(
					generatePhysicalMigrationSQL(diff, { includeDestructive: false }),
				).toEqual([
					at(
						`ALTER TABLE "$S"."paint" ALTER COLUMN "color" SET DEFAULT 'blue'::text;`,
					),
				]);
			});

			it('leaves a built-in column alone when a removed enum has the name of its type', async () => {
				await executeDdl(
					[
						"CREATE TYPE $S.numeric AS ENUM ('red')",
						'CREATE TABLE $S.prices (amount pg_catalog.numeric(12,2) DEFAULT 0, history pg_catalog.numeric(12,2)[])',
						'INSERT INTO $S.prices VALUES (1.5, ARRAY[2.5])',
					].map(at),
				);
				const diff = await compare(
					[
						table('prices', [
							{ name: 'amount', type: 'decimal', nullable: true, default: 0 },
							text('history', { originalDbType: 'numeric(12,2)[]' }),
						]),
					],
					{ enums: new Map() },
				);
				expect(generatePhysicalMigrationSQL(diff)).toEqual([
					at('DROP TYPE "$S"."numeric";'),
				]);
				expect(await migrate(diff)).toBeUndefined();
				expect(
					await rows(
						"SELECT format_type(atttypid, atttypmod) AS type, (SELECT amount::text FROM $S.prices) AS amount FROM pg_attribute WHERE attrelid = '$S.prices'::regclass AND attnum > 0 ORDER BY attnum",
					),
				).toEqual([
					{ type: 'numeric(12,2)', amount: '1.50' },
					{ type: 'numeric(12,2)[]', amount: '1.50' },
				]);
			});

			it('converts type and collation in one change', async () => {
				await executeDdl(
					[
						"CREATE TYPE $S.shade AS ENUM ('red')",
						'CREATE TABLE $S.paint (color $S.shade)',
						"INSERT INTO $S.paint VALUES ('red')",
					].map(at),
				);
				const diff = await compare(
					[
						table('paint', [
							text('color', { originalDbType: 'varchar(20)', collation: 'C' }),
						]),
					],
					{ enums: new Map() },
				);
				expect(await migrate(diff)).toBeUndefined();
				expect(
					await rows(
						"SELECT format_type(atttypid, atttypmod) AS type, collname, (SELECT color FROM $S.paint) AS value FROM pg_attribute JOIN pg_collation c ON c.oid = attcollation WHERE attrelid = '$S.paint'::regclass AND attname = 'color'",
					),
				).toEqual([
					{ type: 'character varying(20)', collname: 'C', value: 'red' },
				]);
			});

			it.each([
				{
					name: 'its column',
					ddl: ["CREATE TABLE $S.t (id integer, c $S.shade DEFAULT 'red')"],
					desired: [table('t', [integer('id')])],
					kept: true,
				},
				{
					name: 'its table',
					ddl: ["CREATE TABLE $S.t (c $S.shade DEFAULT 'red')"],
					desired: [],
					kept: false,
				},
			])('removes an enum with $name', async ({ ddl, desired, kept }) => {
				await executeDdl(
					["CREATE TYPE $S.shade AS ENUM ('red')", ...ddl].map(at),
				);
				expect(
					await migrate(await compare(desired, { enums: new Map() })),
				).toBeUndefined();
				expect(
					await rows(
						"SELECT to_regtype('$S.shade') AS shade, to_regclass('$S.t') IS NOT NULL AS kept, (SELECT count(*)::int FROM information_schema.columns WHERE table_schema = '$S' AND column_name = 'c') AS columns",
					),
				).toEqual([{ shade: null, kept, columns: 0 }]);
			});

			const paint = [
				"CREATE TYPE $S.shade AS ENUM ('red', 'blue')",
				"CREATE TABLE $S.p (id integer, c $S.shade DEFAULT 'red') PARTITION BY RANGE (id)",
			];
			const parent = (
				fields: Partial<ColumnIR> = { originalDbType: 'text', default: 'red' },
			) => table('p', [integer('id'), text('c', fields)], byId);
			const state =
				"SELECT c.oid::regclass::text AS name, format_type(a.atttypid, a.atttypmod) AS type, pg_get_expr(d.adbin, d.adrelid) AS default FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'c' LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum WHERE c.relnamespace IN ('$S'::regnamespace, '$X'::regnamespace) AND c.relkind IN ('r', 'p') ORDER BY 1";

			it.each([
				{ name: 'undeclared', leaf: '$S', desired: [parent()] },
				{
					name: 'declared',
					leaf: '$S',
					desired: [
						parent(),
						table('l', [integer('id'), text('c', { originalDbType: 'text' })]),
					],
				},
				{ name: 'in another schema', leaf: '$X', desired: [parent()] },
			])(
				'converts a partitioned column whose partition is $name',
				async ({ leaf, desired }) => {
					await executeDdl(
						[
							paint[0]!,
							paint[1]!.replace(" DEFAULT 'red'", ''),
							`CREATE TABLE ${leaf}.l PARTITION OF $S.p FOR VALUES FROM (0) TO (5)`,
							"ALTER TABLE ONLY $S.p ALTER COLUMN c SET DEFAULT 'red'",
							"INSERT INTO $S.p VALUES (1, 'blue')",
						].map(at),
					);
					expect(
						await migrate(await compare(desired, { enums: new Map() })),
					).toBeUndefined();
					expect(await rows(state)).toEqual(
						[
							{ name: at(`${leaf}.l`), type: 'text', default: null },
							{ name: at('$S.p'), type: 'text', default: "'red'::text" },
						].sort((a, b) => (a.name < b.name ? -1 : 1)),
					);
					expect(await rows('SELECT id, c FROM $S.p')).toEqual([
						{ id: 1, c: 'blue' },
					]);
				},
			);

			it.each([
				{ name: 'same', type: 'varchar(20)', refused: undefined },
				{
					name: 'same collation and',
					type: 'varchar(20)',
					collation: 'C',
					parentCollation: 'C',
					refused: undefined,
				},
				{
					name: 'same type but another collation in',
					type: 'varchar(20)',
					collation: 'C',
					refused: { code: '42P16' },
				},
				{
					name: 'same, spelled differently,',
					type: 'character varying(20)',
					refused: undefined,
				},
				{
					name: 'different',
					type: 'varchar(30)',
					refused: { code: '42P16' },
				},
			])(
				'handles a partition that declares the $name type change',
				async ({
					type,
					collation,
					parentCollation,
					refused,
				}: {
					type: string;
					collation?: string;
					parentCollation?: string;
					refused: { code: string } | undefined;
				}) => {
					await executeDdl(
						[
							paint[0]!,
							'CREATE TABLE $S.p (id integer, c $S.shade) PARTITION BY RANGE (id)',
							'CREATE TABLE $S.l PARTITION OF $S.p FOR VALUES FROM (0) TO (5)',
							"INSERT INTO $S.p VALUES (1, 'blue')",
						].map(at),
					);
					const before = await rows(state);
					const refusal = await migrate(
						await compare(
							[
								parent({
									originalDbType: 'varchar(20)',
									...(parentCollation && { collation: parentCollation }),
								}),
								table('l', [
									integer('id'),
									text('c', {
										originalDbType: type,
										...(collation && { collation }),
									}),
								]),
							],
							{ enums: new Map() },
						),
					);
					const converted = ['l', 'p'].map((name) => ({
						name: at(`$S.${name}`),
						type: 'character varying(20)',
						default: null,
					}));
					expect(await rows(state)).toEqual(refused ? before : converted);
					if (parentCollation)
						expect(
							await rows(
								"SELECT collation_name FROM information_schema.columns WHERE table_schema = '$S' AND column_name = 'c'",
							),
						).toEqual([{ collation_name: 'C' }, { collation_name: 'C' }]);
					expect(await rows('SELECT id, c::text AS c FROM $S.p')).toEqual([
						{ id: 1, c: 'blue' },
					]);
					if (refused) expect(refusal).toMatchObject(refused);
					else expect(refusal).toBeUndefined();
				},
			);

			it.each([
				{ name: 'removed', fields: {}, sql: 'DROP DEFAULT' },
				{
					name: 'changed',
					fields: { default: 'blue' },
					sql: "SET DEFAULT 'blue'::text",
				},
			])(
				'refuses to remove an enum in the default of an undeclared partition whose parent has its default $name',
				async ({ fields, sql }) => {
					await executeDdl(
						[
							...paint,
							"CREATE TABLE $S.m PARTITION OF $S.p (c DEFAULT 'red') FOR VALUES FROM (0) TO (5) PARTITION BY RANGE (id)",
							"CREATE TABLE $S.l PARTITION OF $S.m (c DEFAULT 'red') FOR VALUES FROM (0) TO (5)",
							"INSERT INTO $S.p VALUES (1, 'blue')",
						].map(at),
					);
					const before = await rows(state);
					const diff = await compare(
						[
							parent({ originalDbType: 'text' }),
							table(
								'm',
								[
									integer('id'),
									text('c', { originalDbType: 'text', ...fields }),
								],
								byId,
							),
						],
						{ enums: new Map() },
					);
					expect(generatePhysicalMigrationSQL(diff)).toContain(
						at(`ALTER TABLE ONLY "$S"."m" ALTER COLUMN "c" ${sql};`),
					);
					const refusal = await migrate(diff);
					expect(await rows(state)).toEqual(before);
					expect(await rows('SELECT id, c::text AS c FROM $S.l')).toEqual([
						{ id: 1, c: 'blue' },
					]);
					expect(refusal).toMatchObject({ code: '2BP01' });
				},
			);

			it.each([
				{
					name: 'its own default',
					ddl: ["ALTER TABLE $S.l ALTER COLUMN c SET DEFAULT 'blue'"],
					value: 'blue',
				},
				{ name: 'the default copied from its parent', ddl: [], value: 'red' },
			])(
				'refuses to remove an enum that a partition uses in $name',
				async ({ ddl, value }) => {
					await executeDdl(
						[
							...paint,
							'CREATE TABLE $S.l PARTITION OF $S.p FOR VALUES FROM (0) TO (5)',
							...ddl,
							"INSERT INTO $S.p VALUES (1, 'blue')",
						].map(at),
					);
					const before = await rows(state);
					expect(before).toContainEqual({
						name: at('$S.l'),
						type: at('$S.shade'),
						default: at(`'${value}'::$S.shade`),
					});
					const plan = () => compare([parent()], { enums: new Map() });
					expect(await migrate(await plan())).toMatchObject({
						code: '2BP01',
						detail: at(
							'default value for column c of table $S.l depends on type $S.shade',
						),
					});
					expect(await rows(state)).toEqual(before);
					expect(await rows('SELECT id, c::text AS c FROM $S.p')).toEqual([
						{ id: 1, c: 'blue' },
					]);

					await executeDdl([
						at('ALTER TABLE $S.l ALTER COLUMN c DROP DEFAULT'),
					]);
					expect(await migrate(await plan())).toBeUndefined();
					expect(await rows(state)).toEqual([
						{ name: at('$S.l'), type: 'text', default: null },
						{ name: at('$S.p'), type: 'text', default: "'red'::text" },
					]);
				},
			);

			it.each([
				{ name: 'without an SQL type', column: text('c'), code: '2BP01' },
				{
					name: 'with an explicit SQL type',
					column: text('c', { originalDbType: 'text' }),
					code: '42P16',
				},
			])(
				'refuses to remove an enum used by a partition of an external table, declared $name',
				async ({ column, code }) => {
					await executeDdl(
						[
							paint[0]!,
							'CREATE TABLE $S.p (id integer, c $S.shade) PARTITION BY RANGE (id)',
							'CREATE TABLE $S.l PARTITION OF $S.p FOR VALUES FROM (0) TO (5)',
							"INSERT INTO $S.p VALUES (1, 'blue')",
						].map(at),
					);
					const before = await rows(state);
					const refusal = await migrate(
						await compare([table('l', [integer('id'), column])], {
							enums: new Map(),
							externalTables: ['p'],
						}),
					);
					expect(await rows(state)).toEqual(before);
					expect(await rows('SELECT id, c::text AS c FROM $S.p')).toEqual([
						{ id: 1, c: 'blue' },
					]);
					expect(refusal).toMatchObject({ code });
				},
			);

			it('refuses to remove an enum used by an external table', async () => {
				await executeDdl(
					[
						paint[0]!,
						'CREATE TABLE $S.outside (c $S.shade)',
						"INSERT INTO $S.outside VALUES ('blue')",
					].map(at),
				);
				const refusal = await migrate(
					await compare([], {
						enums: new Map(),
						externalTables: ['outside'],
					}),
				);
				expect(
					await rows(
						'SELECT c::text AS c, pg_typeof(c)::text AS type FROM $S.outside',
					),
				).toEqual([{ c: 'blue', type: at('$S.shade') }]);
				expect(refusal).toMatchObject({ code: '2BP01' });
			});

			it('puts a dropped column back when a later removal is refused', async () => {
				await executeDdl(
					[
						paint[0]!,
						'CREATE TABLE $S.t (id integer, gone integer)',
						'INSERT INTO $S.t VALUES (1, 2)',
						'CREATE TABLE $X.paint (c $S.shade)',
					].map(at),
				);
				const diff = await compare([table('t', [integer('id')])], {
					enums: new Map(),
				});
				expect(generatePhysicalMigrationSQL(diff)).toEqual([
					at('ALTER TABLE "$S"."t" DROP COLUMN "gone";'),
					at('DROP TYPE "$S"."shade";'),
				]);
				expect(await migrate(diff)).toMatchObject({ code: '2BP01' });
				expect(await rows('SELECT * FROM $S.t')).toEqual([{ id: 1, gone: 2 }]);
			});
		});
	});

	describe('DOWN of what the UP created', () => {
		it('removes a type and a sequence after what uses them', async () => {
			await executeDdl([at('CREATE TABLE $S.kept (id integer, code integer)')]);
			const diff = await compare(
				[
					table(
						'kept',
						[
							integer('id'),
							{
								...integer('code'),
								default: { sql: `nextval('${target}.codes')` },
							},
							text('color', {
								originalDbType: 'shade',
								originalDbTypeSchema: target,
								default: 'red',
							}),
						],
						{
							rowSecurity: {
								enabled: false,
								policies: [
									{ name: 'reds', using: `color = 'red'::${target}.shade` },
								],
							},
						},
					),
					table('created', [
						text('color', {
							originalDbType: 'shade',
							originalDbTypeSchema: target,
						}),
					]),
				],
				{
					enums: new Map([['shade', { name: 'shade', values: ['red'] }]]),
					sequences: new Map([['codes', { name: 'codes' }]]),
				},
			);
			expect(generatePhysicalDownSQL(diff)).toEqual([
				at('DROP POLICY IF EXISTS "reds" ON "$S"."kept";'),
				at('ALTER TABLE "$S"."kept" DROP COLUMN "color";'),
				guardedDrop(at(`'"$S"."created"'`)),
				at('ALTER TABLE "$S"."kept" ALTER COLUMN "code" DROP DEFAULT;'),
				at('DROP TYPE IF EXISTS "$S"."shade";'),
				at('DROP SEQUENCE IF EXISTS "$S"."codes";'),
			]);
			expect(await migrate(diff)).toBeUndefined();
			expect(await migrate(diff, generatePhysicalDownSQL)).toBeUndefined();
			expect(
				await rows(
					"SELECT to_regtype('$S.shade') AS shade, to_regclass('$S.codes') AS codes, to_regclass('$S.created') AS created, (SELECT count(*)::int FROM pg_policies WHERE schemaname = '$S') AS policies",
				),
			).toEqual([{ shade: null, codes: null, created: null, policies: 0 }]);
			expect(
				await rows(
					"SELECT column_name AS name, column_default AS default FROM information_schema.columns WHERE table_schema = '$S' ORDER BY ordinal_position",
				),
			).toEqual([
				{ name: 'id', default: null },
				{ name: 'code', default: null },
			]);
		});
	});

	describe('an enum of the public schema', () => {
		const shade = `ddl_shade_${suffix}`;
		const model = (enums: Map<string, EnumIR>) =>
			createPgPhysicalModel({
				mode: 'physical',
				schema: 'public',
				model: new ModelIRImpl(new Map(), new Map(), enums),
			});
		const declared = model(
			new Map([[shade, { name: shade, values: ['red'], schema: 'public' }]]),
		);
		const absent = model(new Map());
		const types = `SELECT n.nspname AS schema FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = '${shade}' ORDER BY 1`;
		/** Another schema comes first, with a type of the same name. */
		const shadowed =
			(render: typeof generatePhysicalMigrationSQL) =>
			(...input: Parameters<typeof render>) => [
				`SET LOCAL search_path = ${other}, public`,
				...render(...input),
			];
		beforeEach(() =>
			executeDdl([`CREATE TYPE ${other}.${shade} AS ENUM ('own')`]),
		);
		afterEach(() => executeDdl([`DROP TYPE IF EXISTS public.${shade}`]));

		it('is the one removed', async () => {
			await executeDdl([`CREATE TYPE public.${shade} AS ENUM ('red')`]);
			expect(
				await migrate(
					comparePhysicalSchemata(absent, declared),
					shadowed(generatePhysicalMigrationSQL),
				),
			).toBeUndefined();
			expect(await rows(types)).toEqual([{ schema: other }]);
		});

		it('is the one created, and the one its DOWN removes', async () => {
			const diff = comparePhysicalSchemata(declared, absent);
			expect(
				await migrate(diff, shadowed(generatePhysicalMigrationSQL)),
			).toBeUndefined();
			expect(await rows(types)).toEqual([
				{ schema: other },
				{ schema: 'public' },
			]);
			expect(
				await migrate(diff, shadowed(generatePhysicalDownSQL)),
			).toBeUndefined();
			expect(await rows(types)).toEqual([{ schema: other }]);
		});

		it.each(['absolute', 'target'] as const)(
			'is the type of a column that the same UP adds, with the label it adds (%s)',
			async (scope) => {
				await executeDdl([
					`CREATE TYPE public.${shade} AS ENUM ('red')`,
					`CREATE TABLE public.${shade}_t (id integer)`,
				]);
				const side = (values: string[], columns: ColumnIR[]) =>
					createPgPhysicalModel({
						mode: 'physical',
						schema: 'public',
						model: new ModelIRImpl(
							new Map([[`${shade}_t`, table(`${shade}_t`, columns)]]),
							new Map(),
							new Map([[shade, { name: shade, values, schema: 'public' }]]),
						),
					});
				try {
					const refusal = await migrate(
						comparePhysicalSchemata(
							side(
								['red', 'blue'],
								[
									integer('id'),
									{
										name: 'c',
										type: 'string',
										nullable: true,
										originalDbType: shade,
										originalDbTypeSchema: 'public',
										originalDbTypeSchemaScope: scope,
									},
								],
							),
							side(['red'], [integer('id')]),
						),
						shadowed(generatePhysicalMigrationSQL),
					);
					expect(
						await rows(
							`SELECT n.nspname AS schema, (SELECT array_agg(enumlabel::text ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid = t.oid) AS labels, EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.${shade}_t') AND attname = 'c' AND atttypid = t.oid) AS used FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = '${shade}' ORDER BY 1`,
						),
					).toEqual([
						{ schema: other, labels: ['own'], used: false },
						{ schema: 'public', labels: ['red', 'blue'], used: true },
					]);
					expect(refusal).toBeUndefined();
				} finally {
					await executeDdl([`DROP TABLE public.${shade}_t`]);
				}
			},
		);
	});

	describe('relations that are not tables (#1722)', () => {
		const wrapper = `ddl_keep_fdw_${suffix}`;
		const server = `ddl_keep_server_${suffix}`;
		const foreign = (sql: string) => [
			`CREATE FOREIGN DATA WRAPPER ${wrapper}`,
			`CREATE SERVER ${server} FOREIGN DATA WRAPPER ${wrapper}`,
			`${sql} SERVER ${server}`,
		];
		afterEach(async () => {
			await executeDdl([
				`DROP SERVER IF EXISTS ${server} CASCADE`,
				`DROP FOREIGN DATA WRAPPER IF EXISTS ${wrapper} CASCADE`,
			]);
		});
		const relations = [
			{
				name: 'a view',
				ddl: ['CREATE VIEW $S.other AS SELECT 1 AS x'],
			},
			{
				name: 'a foreign table',
				ddl: foreign('CREATE FOREIGN TABLE $S.other (x integer)'),
			},
		];

		it('reads what each relation is', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.kept (id integer)',
					'CREATE VIEW $S.reader AS SELECT 1 AS x',
					'CREATE TABLE $S.events (id integer) PARTITION BY RANGE (id)',
					...foreign('CREATE FOREIGN TABLE $S.remote (x integer)'),
					`CREATE FOREIGN TABLE $S.events_remote PARTITION OF $S.events FOR VALUES FROM (0) TO (10) SERVER ${server}`,
					`CREATE FOREIGN TABLE $S.kept_remote () INHERITS ($S.kept) SERVER ${server}`,
					'CREATE TABLE $S.kept_child () INHERITS ($S.kept)',
					'CREATE TABLE $S.events_local PARTITION OF $S.events FOR VALUES FROM (10) TO (20)',
				].map(at),
			);
			const live = await createPgAdapter(await getTestPool()).introspect({
				schema: target,
			});
			expect(
				[...live.tables.values()]
					.map(({ name, catalog }) => [
						name,
						catalog?.relation,
						catalog?.inherits,
					])
					.sort(),
			).toEqual([
				['events', 'table', false],
				['events_local', 'table', true],
				['events_remote', 'foreign-table', true],
				['kept', 'table', false],
				['kept_child', 'table', true],
				['kept_remote', 'foreign-table', true],
				['reader', 'view', false],
				['remote', 'foreign-table', false],
			]);
		});

		it.each(relations)(
			'proposes nothing for $name the model does not declare, and still the rest',
			async ({ ddl }) => {
				await executeDdl(['CREATE TABLE $S.kept (id integer)', ...ddl].map(at));
				const diff = await compare([
					table('kept', [integer('id'), integer('added')]),
				]);
				expect(summary(diff)).toEqual([{ kind: 'add_column', table: 'kept' }]);
				expect(generatePhysicalMigrationSQL(diff)).toEqual([
					`ALTER TABLE "${target}"."kept" ADD COLUMN "added" INTEGER;`,
				]);
			},
		);

		it.each(relations)('compares $name the model declares', async ({ ddl }) => {
			await executeDdl(ddl.map(at));
			const diff = await compare([table('other', [text('x')])]);
			expect(summary(diff)).toEqual([
				{ kind: 'alter_column_type', table: 'other' },
			]);
		});

		it('reports a foreign partition of a kept table, without SQL', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.events (id integer) PARTITION BY RANGE (id)',
					...foreign(
						'CREATE FOREIGN TABLE $S.events_remote PARTITION OF $S.events FOR VALUES FROM (0) TO (10)',
					),
				].map(at),
			);
			const diff = await compare([table('events', [integer('id')], byId)]);
			expect(summary(diff)).toEqual([
				{ kind: 'undeclared_partition', table: 'events_remote' },
			]);
			expect(generatePhysicalMigrationSQL(diff)).toEqual([]);
		});

		it('proposes removing a foreign partition with its table, as any partition', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.events (id integer) PARTITION BY RANGE (id)',
					...foreign(
						'CREATE FOREIGN TABLE $S.events_remote PARTITION OF $S.events FOR VALUES FROM (0) TO (10)',
					),
				].map(at),
			);
			const diff = await compare([]);
			expect(summary(diff)).toEqual([
				{ kind: 'drop_table', table: 'events' },
				{ kind: 'drop_table', table: 'events_remote' },
			]);
		});

		it('compares a foreign table that inherits from a declared table', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.kept (id integer, gone integer)',
					...foreign(
						'CREATE FOREIGN TABLE $S.kept_remote () INHERITS ($S.kept)',
					),
				].map(at),
			);
			const diff = await compare([table('kept', [integer('id')])]);
			expect(summary(diff)).toEqual([
				{ kind: 'drop_column', table: 'kept' },
				{ kind: 'drop_table', table: 'kept_remote' },
			]);
		});

		it('removes a column a view reads only with the view, which it leaves', async () => {
			await executeDdl(
				[
					'CREATE TABLE $S.kept (id integer, gone integer)',
					'CREATE VIEW $S.reader AS SELECT gone FROM $S.kept',
				].map(at),
			);
			const diff = await compare([table('kept', [integer('id')])]);
			expect(summary(diff)).toEqual([{ kind: 'drop_column', table: 'kept' }]);
			expect(generatePhysicalMigrationSQL(diff)).toEqual([
				`ALTER TABLE "${target}"."kept" DROP COLUMN "gone";`,
			]);
			expect(await migrate(diff)).toMatchObject({ code: '2BP01' });
			expect(
				await rows("SELECT to_regclass('$S.reader') IS NOT NULL AS kept"),
			).toEqual([{ kept: true }]);
		});
	});

	describe('dependents of a removed object', () => {
		it.each([
			{
				name: 'a table read by a view',
				ddl: [
					'CREATE TABLE $S.gone (id integer)',
					'CREATE VIEW $X.reader AS SELECT id FROM $S.gone',
				],
				desired: [],
				kept: "SELECT to_regclass('$X.reader') IS NOT NULL AS kept",
			},
			{
				name: 'a column read by a view',
				ddl: [
					'CREATE TABLE $S.kept (id integer, gone integer)',
					'CREATE VIEW $X.reader AS SELECT gone FROM $S.kept',
				],
				desired: [table('kept', [integer('id')])],
				kept: "SELECT to_regclass('$X.reader') IS NOT NULL AS kept",
			},
			{
				name: 'a table referenced by a foreign key',
				ddl: [
					'CREATE TABLE $S.gone (id integer PRIMARY KEY)',
					'CREATE TABLE $X.child (id integer CONSTRAINT child_fk REFERENCES $S.gone)',
				],
				desired: [],
				kept: "SELECT count(*) = 1 AS kept FROM pg_constraint WHERE conname = 'child_fk' AND connamespace = '$X'::regnamespace",
			},
			{
				name: 'a primary key referenced by a foreign key',
				ddl: [
					'CREATE TABLE $S.kept (id integer CONSTRAINT pk_kept PRIMARY KEY)',
					'CREATE TABLE $X.child (id integer CONSTRAINT child_fk REFERENCES $S.kept)',
				],
				desired: [table('kept', [{ ...integer('id'), nullable: false }])],
				kept: "SELECT count(*) = 1 AS kept FROM pg_constraint WHERE conname = 'child_fk' AND connamespace = '$X'::regnamespace",
			},
			{
				name: 'a sequence read by a default',
				ddl: [
					'CREATE SEQUENCE $S.gone',
					"CREATE TABLE $X.child (id integer DEFAULT nextval('$S.gone'))",
				],
				desired: [],
				kept: "SELECT column_default IS NOT NULL AS kept FROM information_schema.columns WHERE table_schema = '$X' AND table_name = 'child'",
			},
			{
				name: 'a column read by a policy the model does not manage',
				ddl: [
					'CREATE TABLE $S.kept (id integer, owner text)',
					'CREATE POLICY own ON $S.kept USING (owner = current_user)',
				],
				desired: [table('kept', [integer('id')])],
				kept: "SELECT count(*) = 1 AS kept FROM pg_policies WHERE schemaname = '$S' AND policyname = 'own'",
			},
		])('refuses to remove $name', async ({ ddl, desired, kept }) => {
			await executeDdl(ddl.map(at));
			const refusal = await migrate(
				await compare(desired, { sequences: new Map() }),
			);
			expect(await rows(kept)).toEqual([{ kept: true }]);
			expect(refusal).toMatchObject({ code: '2BP01' });
		});
	});
});
