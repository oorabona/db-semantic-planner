/**
 * A managed live foreign key's catalogue state (NOT VALID, NOT ENFORCED, its
 * name, a reference naming the schema) driven through `dbsp verify`,
 * `dbsp apply` and the GUI's live comparison, and through the SQL rendered from
 * a comparison with the live schema.
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
	comparePgDatabaseSchema,
	compareSchemata,
	createPgAdapter,
	createPgPhysicalModel,
	generateDDL,
	generateDownSQL,
	migratePg,
	generateMigrationSQL as renderMigrationSQL,
} from '@dbsp/adapter-pgsql';
import {
	generateMigrationSQL,
	migratePgInternal,
} from '@dbsp/adapter-pgsql/internal';
import { ModelIRImpl, ref, schema } from '@dbsp/core';
import { recordForeignKeyName } from '@dbsp/core/internal';
import type { ForeignKeyIR, TableIR } from '@dbsp/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runGeneratorPlan } from '../../packages/cli/src/commands/generator-plan.js';
import {
	connect,
	disconnect,
} from '../../packages/gui/sidecar/connection-manager.js';
import { parsePostgresUrl } from '../../packages/gui/sidecar/profile-resolver.js';
import { handleSchemaDiff } from '../../packages/gui/sidecar/schema-diff-handler.js';
import { CliFixtures, executeCli, quoteIdent } from './testkit/cli.js';
import {
	COMPOSITE_FOREIGN_KEY_CASES,
	createForeignKeySource,
	readForeignKeys,
	SINGLE_COLUMN_FOREIGN_KEY_CASES,
} from './testkit/foreign-key-attributes.js';
import { createSchema, getTestPool } from './testkit/index.js';

vi.mock('@dbsp/adapter-pgsql/internal', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('@dbsp/adapter-pgsql/internal')>();
	return {
		...actual,
		generateMigrationSQL: vi.fn(actual.generateMigrationSQL),
	};
});

const fixtures = new CliFixtures('fk_live');
afterEach(() => fixtures.cleanup());

const DECLARED = 'fk_fk_child_parent_id';
const DECLARED_OTHER = 'fk_fk_child_other_id';
/** `dbsp apply` with nothing to do: the generator plan compares no drift and is not executed. */
const NO_DRIFT = {
	outcome: 'not-executable',
	plan: { compareKind: 'no-drift' },
} as const;

const parentTable: TableIR = {
	name: 'fk_parent',
	columns: [{ name: 'id', type: 'integer', nullable: false }],
	primaryKey: 'id',
	foreignKeys: [],
	indexes: [],
};

function childTable(
	foreignKeys: readonly ForeignKeyIR[],
	extra: Partial<TableIR> = {},
): TableIR {
	return {
		name: 'fk_child',
		columns: [
			{ name: 'id', type: 'integer', nullable: false },
			{ name: 'parent_id', type: 'integer', nullable: true },
			{ name: 'other_id', type: 'integer', nullable: true },
		],
		primaryKey: 'id',
		foreignKeys: [...foreignKeys],
		indexes: [
			{ name: 'fk_child_parent_id_index', columns: ['parent_id'] },
			{ name: 'fk_child_other_id_index', columns: ['other_id'] },
		],
		...extra,
	};
}

function toParent(
	column: 'parent_id' | 'other_id',
	overrides: Partial<ForeignKeyIR> = {},
): ForeignKeyIR {
	return {
		columns: [column],
		references: { table: 'fk_parent', columns: ['id'] },
		...overrides,
	};
}

function sourceFor(tables: readonly TableIR[]): string {
	return `import { ModelIRImpl, schema } from '@dbsp/core';
const base = schema({});
const tables = ${JSON.stringify(tables)};
export default { ...base, model: new ModelIRImpl(new Map(tables.map((table) => [table.name, table])), new Map(), new Map()) };
`;
}

function modelOf(tables: readonly TableIR[]) {
	return new ModelIRImpl(
		new Map(tables.map((table) => [table.name, table])),
		new Map(),
		new Map(),
	);
}

type Prepared = Awaited<ReturnType<CliFixtures['prepared']>>;

async function declare(prepared: Prepared, tables: readonly TableIR[]) {
	await writeFile(prepared.schemaFile, sourceFor(tables), 'utf8');
	// The GUI reads the same declaration from its default file name.
	await writeFile(
		join(prepared.directory, 'dbsp.schema.ts'),
		sourceFor(tables),
		'utf8',
	);
}

function run(prepared: Prepared, args: readonly string[]) {
	const result = executeCli(prepared.directory, args);
	return { ...result, output: `${result.stdout}\n${result.stderr}` };
}

function migrate(prepared: Prepared) {
	const result = run(prepared, [
		'migrate',
		'./schema.ts',
		'--db',
		prepared.databaseUrl,
		'--schema',
		prepared.schema,
		'--format',
		'json',
	]);
	expect(result.status, result.output).toBe(0);
}

function verify(prepared: Prepared, json = true) {
	return run(prepared, [
		'verify',
		'-s',
		'./schema.ts',
		'--db',
		prepared.databaseUrl,
		'--schema-name',
		prepared.schema,
		...(json ? ['--json'] : []),
	]);
}

function apply(prepared: Prepared, extra: readonly string[] = []) {
	return run(prepared, [
		'apply',
		'--db',
		prepared.databaseUrl,
		'--schema-file',
		'./schema.ts',
		'--schema',
		prepared.schema,
		'--yes',
		'--format',
		'json',
		...extra,
	]);
}

function json(result: { stdout: string; output: string }) {
	try {
		return JSON.parse(result.stdout);
	} catch {
		throw new Error(`not JSON: ${result.output}`);
	}
}

async function foreignKeys(prepared: Prepared) {
	return (
		await prepared.pool.query<{
			name: string;
			oid: string;
			validated: boolean;
			enforced: boolean;
		}>(
			`SELECT c.conname AS name, c.oid::text AS oid, c.convalidated AS validated,
			        COALESCE((pg_catalog.to_jsonb(c) ->> 'conenforced')::boolean, true) AS enforced
			   FROM pg_catalog.pg_constraint c
			   JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
			   JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
			  WHERE n.nspname = $1 AND t.relname = 'fk_child' AND c.contype = 'f'
			  ORDER BY c.conname`,
			[prepared.schema],
		)
	).rows;
}

async function sql(prepared: Prepared, statement: string) {
	await prepared.pool.query(statement);
}

function child(prepared: Prepared) {
	return `${quoteIdent(prepared.schema)}.${quoteIdent('fk_child')}`;
}

/** The repair statement the structured detail ends with. */
function repairOf(detail: string): string {
	const match = /then run (ALTER TABLE .*)$/u.exec(detail);
	if (!match?.[1]) throw new Error(`no repair statement in: ${detail}`);
	return match[1];
}

async function guiDiff(prepared: Prepared) {
	const { sslMode, ...params } = parsePostgresUrl(prepared.databaseUrl);
	const { connectionId } = await connect({
		...params,
		sslMode: sslMode === undefined ? 'disable' : (sslMode as 'disable'),
		schema: prepared.schema,
	});
	try {
		return await handleSchemaDiff({
			connectionId,
			schemaPath: prepared.directory,
		});
	} finally {
		await disconnect(connectionId);
	}
}

/** Managed parent and child whose foreign key on parent_id is recorded NOT VALID. */
async function recordedNotValid(): Promise<Prepared> {
	const prepared = await fixtures.prepared('');
	await declare(prepared, [
		parentTable,
		childTable([toParent('parent_id', { notValid: true })]),
	]);
	migrate(prepared);
	return prepared;
}

/** Declares the key on `parent_id` under a name of its own, as only `ref()` can. */
async function declareNamed(
	prepared: Prepared,
	name: string,
	options = '',
	columns = '',
	adopt = false,
) {
	const adopted = adopt ? 'adopt: true, ' : '';
	await writeFile(
		prepared.schemaFile,
		`
import { ref, schema } from '@dbsp/core';
export default schema({
  fk_parent: { id: { type: 'integer', primaryKey: true } },
  fk_child: {
    id: { type: 'integer', primaryKey: true },
    parent_id: ref('fk_parent', { name: ${JSON.stringify(name)}, nullable: true${options} }),
    other_id: { type: 'integer', nullable: true },${columns}
  },
}, { ${adopt ? 'fk_parent: { adopt: true }, ' : ''}fk_child: { ${adopted}indexes: [
  { columns: ['parent_id'], name: 'fk_child_parent_id_index' },
  { columns: ['other_id'], name: 'fk_child_other_id_index' },
] } });
`,
	);
}

describe('live foreign-key facts through the CLI', {
	concurrent: false,
}, () => {
	it('matches a declared reference naming the target schema', async () => {
		const prepared = await fixtures.prepared('');
		const tables = (schema: string) => [
			parentTable,
			childTable([
				{
					columns: ['parent_id'],
					references: { schema, table: 'fk_parent', columns: ['id'] },
				},
			]),
		];
		await declare(prepared, tables(prepared.schema));
		migrate(prepared);

		await expect(
			migratePgInternal(prepared.pool, modelOf(tables(prepared.schema)), {
				schema: prepared.schema,
				mode: 'check',
			}),
		).resolves.toEqual({ kind: 'no-drift' });
		const verifiedResult = verify(prepared);
		expect(verifiedResult.status, verifiedResult.output).toBe(0);
		expect(json(verifiedResult)).toMatchObject({ valid: true, issues: [] });
		const applied = apply(prepared);
		expect(applied.status, applied.output).toBe(0);
		expect(json(applied)).toMatchObject(NO_DRIFT);
	});

	it('plans no validation for a foreign key declared NOT VALID', async () => {
		const prepared = await recordedNotValid();
		expect(await foreignKeys(prepared)).toEqual([
			expect.objectContaining({ name: DECLARED, validated: false }),
		]);
		const applied = apply(prepared);
		expect(applied.status, applied.output).toBe(0);
		expect(json(applied)).toMatchObject(NO_DRIFT);
		expect(await foreignKeys(prepared)).toEqual([
			expect.objectContaining({ name: DECLARED, validated: false }),
		]);
	});

	it('warns in verify when a recorded NOT VALID foreign key is declared valid', async () => {
		const prepared = await recordedNotValid();
		await declare(prepared, [parentTable, childTable([toParent('parent_id')])]);
		const verifiedResult = verify(prepared);
		expect(verifiedResult.status, verifiedResult.output).toBe(0);
		expect(json(verifiedResult)).toMatchObject({
			valid: true,
			issues: [
				expect.objectContaining({
					type: 'constraint_validation_mismatch',
					severity: 'warning',
					table: 'fk_child',
				}),
			],
		});
	});

	it('validates a managed NOT VALID foreign key in place through dbsp apply', async () => {
		const prepared = await recordedNotValid();
		const [before] = await foreignKeys(prepared);
		await declare(prepared, [parentTable, childTable([toParent('parent_id')])]);
		const applied = apply(prepared);
		expect(applied.status, applied.output).toBe(0);
		expect(json(applied)).toMatchObject({ outcome: 'completed' });
		expect(await foreignKeys(prepared)).toEqual([
			{ name: DECLARED, oid: before?.oid, validated: true, enforced: true },
		]);
		const again = apply(prepared);
		expect(again.status, again.output).toBe(0);
		expect(json(again)).toMatchObject(NO_DRIFT);
	});

	it('replaces a renamed NOT VALID foreign key under its live name when a CHECK holds the declared one', async () => {
		const prepared = await recordedNotValid();
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} RENAME CONSTRAINT ${quoteIdent(DECLARED)} TO renamed_fk`,
		);
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} ADD CONSTRAINT ${quoteIdent(DECLARED)} CHECK (id > 0)`,
		);
		await declare(prepared, [
			parentTable,
			childTable([toParent('parent_id', { onDelete: 'CASCADE' })]),
		]);
		const gui = await guiDiff(prepared);
		expect(gui.changes.filter((change) => change.table === 'fk_child')).toEqual(
			[
				expect.objectContaining({
					kind: 'alter_foreign_key',
					details:
						'Alter FK (parent_id) — ON DELETE NO ACTION → ON DELETE CASCADE; NOT VALID → VALID',
				}),
				expect.objectContaining({ kind: 'drop_check_constraint' }),
			],
		);
		expect(gui.upSQL).toEqual([
			`ALTER TABLE ${child(prepared)} DROP CONSTRAINT "renamed_fk", ADD CONSTRAINT "renamed_fk" FOREIGN KEY ("parent_id") REFERENCES ${quoteIdent(prepared.schema)}."fk_parent" ("id") ON DELETE CASCADE;`,
		]);

		const applied = apply(prepared);
		expect(applied.status, applied.output).toBe(29);
		expect(json(applied)).toEqual({
			outcome: 'apply-failed',
			error:
				'generator planning refuses to replace foreign key "renamed_fk" on table "fk_child": dbsp apply cannot do it; run a reviewed manual migration for it, then plan again',
		});
		const check = await prepared.pool.query(
			`SELECT count(*)::int AS count FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass AND conname = $2 AND contype = 'c'`,
			[`${prepared.schema}.fk_child`, DECLARED],
		);
		expect(check.rows).toEqual([{ count: 1 }]);
	});

	it('refuses a named logical FK replacement before generating a plan even when the live name matches', async () => {
		const prepared = await recordedNotValid();
		const before = await foreignKeys(prepared);
		const declaration = (onDelete: 'CASCADE' | 'NO ACTION') => `
import { ref, schema } from '@dbsp/core';
export default schema({
  fk_parent: { id: { type: 'integer', primaryKey: true } },
  fk_child: {
    id: { type: 'integer', primaryKey: true },
    parent_id: ref('fk_parent', { name: '${DECLARED}', nullable: true, onDelete: '${onDelete}' }),
    other_id: { type: 'integer', nullable: true },
    sibling: { type: 'integer', nullable: true },
  },
}, {
  fk_child: { indexes: [
    { columns: ['parent_id'], name: 'fk_child_parent_id_index' },
    { columns: ['other_id'], name: 'fk_child_other_id_index' },
  ] },
});
`;
		await writeFile(prepared.schemaFile, declaration('CASCADE'), 'utf8');
		const render = vi.mocked(generateMigrationSQL);
		render.mockClear();
		const planning = {
			db: prepared.databaseUrl,
			schema: prepared.schema,
			dryRun: true,
		};
		await expect(
			runGeneratorPlan({ ...planning, schemaFile: prepared.schemaFile }),
		).rejects.toThrow(
			`generator planning refuses to replace foreign key "${DECLARED}" on table "fk_child"`,
		);
		expect(render).not.toHaveBeenCalled();
		const controlPath = join(prepared.directory, 'control.ts');
		await writeFile(controlPath, declaration('NO ACTION'), 'utf8');
		await runGeneratorPlan({ ...planning, schemaFile: controlPath });
		expect(render).toHaveBeenCalledWith(
			expect.objectContaining({
				changes: expect.arrayContaining([
					expect.objectContaining({ kind: 'add_column', column: 'sibling' }),
				]),
			}),
			expect.anything(),
		);
		const applied = apply(prepared);
		expect(applied.status, applied.output).toBe(29);
		expect(json(applied)).toMatchObject({
			outcome: 'apply-failed',
			error: expect.stringMatching(
				/refuses to replace foreign key "fk_fk_child_parent_id" on table "fk_child"/,
			),
		});
		expect(await foreignKeys(prepared)).toEqual(before);
		expect(
			(
				await prepared.pool.query(
					'SELECT attname FROM pg_attribute WHERE attrelid = $1::regclass AND attname = $2',
					[`${prepared.schema}.fk_child`, 'sibling'],
				)
			).rows,
		).toEqual([]);
	});

	it('reports the changed action of a named foreign key that has another live name', async () => {
		const prepared = await recordedNotValid();
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} RENAME CONSTRAINT ${quoteIdent(DECLARED)} TO actual_fk`,
		);
		await declareNamed(prepared, DECLARED, ", onDelete: 'CASCADE'");
		const result = verify(prepared);
		expect(result.status, result.output).toBe(1);
		expect(json(result)).toMatchObject({
			valid: false,
			issues: expect.arrayContaining([
				{
					severity: 'error',
					type: 'fk_name_mismatch',
					table: 'fk_child',
					message: `foreign key actual_fk on fk_child: it is named actual_fk, not ${DECLARED}; rename it with ALTER TABLE ${child(prepared)} RENAME CONSTRAINT "actual_fk" TO "${DECLARED}"`,
				},
				{
					severity: 'warning',
					type: 'fk_on_delete_mismatch',
					table: 'fk_child',
					message:
						'Alter FK (parent_id) — ON DELETE NO ACTION → ON DELETE CASCADE; NOT VALID → VALID',
				},
			]),
		});
	});

	it('reports a named logical FK removal as an unsupported migrate change', async () => {
		const prepared = await recordedNotValid();
		const before = await foreignKeys(prepared);
		await writeFile(
			prepared.schemaFile,
			`
import { ref, schema } from '@dbsp/core';
export default schema({
  fk_parent: { id: { type: 'integer', primaryKey: true } },
  fk_child: {
    id: { type: 'integer', primaryKey: true },
    parent_id: { type: 'integer', nullable: true },
    other_id: ref('fk_parent', { name: '${DECLARED_OTHER}', nullable: true }),
  },
});
`,
		);
		const result = run(prepared, [
			'migrate',
			'./schema.ts',
			'--db',
			prepared.databaseUrl,
			'--schema',
			prepared.schema,
			'--format',
			'json',
		]);
		expect(result.status, result.output).toBe(74);
		expect(json(result)).toMatchObject({
			outcome: 'unsupported-change',
			changes: [
				expect.objectContaining({
					table: 'fk_child',
					kind: 'drop_foreign_key',
				}),
			],
		});
		expect(await foreignKeys(prepared)).toEqual(before);
	});

	it('reports a NOT ENFORCED foreign key alone even when its action differs, with no GUI statement', async () => {
		const prepared = await fixtures.prepared('');
		await declare(prepared, [parentTable, childTable([toParent('parent_id')])]);
		migrate(prepared);
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} ALTER CONSTRAINT ${quoteIdent(DECLARED)} NOT ENFORCED`,
		);
		await declare(prepared, [
			parentTable,
			childTable([toParent('parent_id', { onDelete: 'CASCADE' })]),
		]);

		const gui = await guiDiff(prepared);
		expect(gui.changes.filter((change) => change.table === 'fk_child')).toEqual(
			[
				expect.objectContaining({
					kind: 'foreign_key_not_enforced',
					table: 'fk_child',
				}),
			],
		);
		expect(gui.upSQL).toEqual([]);
	});

	it('validates a managed foreign key only under the name dbsp recorded', async () => {
		const prepared = await recordedNotValid();
		const live = 'renamed "fk\\';
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} RENAME CONSTRAINT ${quoteIdent(DECLARED)} TO ${quoteIdent(live)}`,
		);
		const [before] = await foreignKeys(prepared);
		await declare(prepared, [parentTable, childTable([toParent('parent_id')])]);
		const refused = apply(prepared);
		expect(refused.status, refused.output).toBe(29);
		expect(json(refused)).toEqual({
			outcome: 'apply-failed',
			error: `generator planning refuses validate_constraint for foreign key ${live} on fk_child: dbsp does not manage it`,
		});
		expect(await foreignKeys(prepared)).toEqual([before]);

		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} RENAME CONSTRAINT ${quoteIdent(live)} TO ${quoteIdent(DECLARED)}`,
		);
		const applied = apply(prepared);
		expect(applied.status, applied.output).toBe(0);
		expect(json(applied)).toMatchObject({ outcome: 'completed' });
		expect(await foreignKeys(prepared)).toEqual([
			{ name: DECLARED, oid: before?.oid, validated: true, enforced: true },
		]);
		const again = apply(prepared);
		expect(json(again)).toMatchObject(NO_DRIFT);
	});

	it.each([DECLARED, 'declared_fk'])(
		'validates a managed foreign key under its live name through dbsp apply when %s is declared',
		async (declaredName) => {
			const prepared = await recordedNotValid();
			const [before] = await foreignKeys(prepared);
			await declareNamed(prepared, declaredName);
			const steps = async () =>
				(
					await prepared.pool.query<{ name: string }>(
						`SELECT address_name AS name FROM ${quoteIdent(prepared.schema)}.dbsp_ledger_event WHERE address_kind = 'constraint' ORDER BY event_id`,
					)
				).rows.map(({ name }) => name);
			const recorded = await steps();
			const applied = apply(prepared);
			expect(applied.status, applied.output).toBe(0);
			expect(json(applied)).toMatchObject({ outcome: 'completed' });
			expect(new Set((await steps()).slice(recorded.length))).toEqual(
				new Set([DECLARED]),
			);
			expect(await foreignKeys(prepared)).toEqual([
				{ name: DECLARED, oid: before?.oid, validated: true, enforced: true },
			]);
		},
	);

	it('plans a new column beside a managed key that has another name', async () => {
		const prepared = await recordedNotValid();
		await declareNamed(prepared, 'declared_fk', ', notValid: true');
		expect(json(apply(prepared))).toMatchObject(NO_DRIFT);
		await declareNamed(
			prepared,
			'declared_fk',
			', notValid: true',
			"\n    note: { type: 'integer', nullable: true },",
		);
		const planned = apply(prepared, ['--dry-run']);
		expect(planned.status, planned.output).toBe(0);
		expect(planned.stdout).toContain('ADD COLUMN \\"note\\"');
		expect(planned.stdout).not.toContain('CONSTRAINT');
	});

	it('reads the delete list as a set through dbsp apply', async () => {
		const three = ['a', 'b', 'c'];
		const columns = (nullable: boolean) => [
			{ name: 'id', type: 'integer' as const, nullable: false },
			...three.map((name) => ({ name, type: 'integer' as const, nullable })),
		];
		const parent: TableIR = {
			...parentTable,
			columns: columns(false),
			indexes: [{ name: 'fk_parent_key', columns: three, unique: true }],
		};
		const listing = (onDeleteColumns: string[]): TableIR => ({
			name: 'fk_child',
			columns: columns(true),
			primaryKey: 'id',
			foreignKeys: [
				{
					columns: three,
					references: { table: 'fk_parent', columns: three },
					onDelete: 'SET NULL',
					onDeleteColumns,
				},
			],
			indexes: [{ name: 'fk_child_key_index', columns: three }],
		});
		const prepared = await fixtures.prepared('');
		await declare(prepared, [parent]);
		migrate(prepared);
		await declare(prepared, [parent, listing(['c', 'b'])]);
		migrate(prepared);
		await declare(prepared, [parent, listing(['b', 'c'])]);
		expect(json(apply(prepared))).toMatchObject(NO_DRIFT);
		await declare(prepared, [parent, listing(['a', 'c'])]);
		const refused = apply(prepared);
		expect(refused.status, refused.output).toBe(29);
		expect(json(refused).error).toContain(
			'refuses to replace foreign key "fk_fk_child_a_b_c" on table "fk_child"',
		);
	});

	it('refuses to validate a constraint re-created by hand under the renamed name', async () => {
		const prepared = await recordedNotValid();
		const live = 'renamed "fk';
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} DROP CONSTRAINT ${quoteIdent(DECLARED)}`,
		);
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} ADD CONSTRAINT ${quoteIdent(live)} FOREIGN KEY (parent_id) REFERENCES ${quoteIdent(prepared.schema)}.fk_parent (id) NOT VALID`,
		);
		await declare(prepared, [parentTable, childTable([toParent('parent_id')])]);
		const refused = apply(prepared);
		expect(refused.status, refused.output).toBe(29);
		expect(json(refused).error).toBe(
			`generator planning refuses validate_constraint for foreign key ${live} on fk_child: dbsp does not manage it`,
		);
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} RENAME CONSTRAINT ${quoteIdent(live)} TO ${quoteIdent(DECLARED)}`,
		);

		const applied = apply(prepared);
		expect(applied.status, applied.output).toBe(56);
		expect(json(applied)).toMatchObject({
			outcome: 'execution-failed',
			apply: {
				result: {
					outcome: 'execution-failed',
					detail: expect.stringContaining(
						`identity drift for constraint ${DECLARED}: recorded`,
					),
				},
			},
		});
		expect(await foreignKeys(prepared)).toEqual([
			expect.objectContaining({ name: DECLARED, validated: false }),
		]);
	});

	it('refuses to validate a foreign key dbsp does not manage', async () => {
		const prepared = await fixtures.prepared('');
		await declare(prepared, [parentTable, childTable([])]);
		migrate(prepared);
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} ADD CONSTRAINT ${quoteIdent(DECLARED)} FOREIGN KEY (parent_id) REFERENCES ${quoteIdent(prepared.schema)}.fk_parent (id) NOT VALID`,
		);
		await declare(prepared, [parentTable, childTable([toParent('parent_id')])]);
		const applied = apply(prepared);
		expect(applied.status, applied.output).toBe(29);
		expect(json(applied)).toEqual({
			outcome: 'apply-failed',
			error: `generator planning refuses validate_constraint for foreign key ${DECLARED} on fk_child: dbsp does not manage it`,
		});
	});

	it('refuses a replacement of a table with a NOT ENFORCED foreign key, naming what it would lose', async () => {
		const dsl = (replace: boolean) => `import { ref, schema } from '@dbsp/core';
export default schema(
  {
    fk_parent: { id: { type: 'integer', primaryKey: true } },
    fk_child: { id: { type: 'integer', primaryKey: true }, parent_id: ref('fk_parent', { nullable: true }) },
  },
  ${replace ? '{ fk_child: { replace: true } }' : '{}'},
);
`;
		const prepared = await fixtures.prepared(dsl(false));
		migrate(prepared);
		const [created] = await foreignKeys(prepared);
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} ALTER CONSTRAINT ${quoteIdent(created!.name)} NOT ENFORCED`,
		);
		await writeFile(prepared.schemaFile, dsl(true), 'utf8');

		// The replacement would lose the foreign key and its lookup before any plan could restore them.
		const refused = apply(prepared);
		expect(refused.status, refused.output).toBe(29);
		expect(json(refused)).toEqual({
			outcome: 'apply-failed',
			error:
				'generator planning refuses replacement fk_child: the replacement drops the table and re-creates it with CREATE TABLE alone, so it would lose add_foreign_key fk_fk_child_parent_id; create_index idx_fk_child_parent_id; remove replace: true and let the plan change the table (to re-create it, drop the table first)',
		});
		expect(await foreignKeys(prepared)).toEqual([
			expect.objectContaining({ name: created!.name, enforced: false }),
		]);
	});

	it('refuses to validate a foreign key in a schema that has no ledger', async () => {
		const prepared = await fixtures.prepared('');
		await sql(
			prepared,
			`DROP SCHEMA ${quoteIdent(prepared.schema)} CASCADE; CREATE SCHEMA ${quoteIdent(prepared.schema)}; CREATE TABLE ${quoteIdent(prepared.schema)}.fk_parent (id integer PRIMARY KEY); CREATE TABLE ${child(prepared)} (id integer PRIMARY KEY, parent_id integer, other_id integer); CREATE INDEX fk_child_parent_id_index ON ${child(prepared)} (parent_id); CREATE INDEX fk_child_other_id_index ON ${child(prepared)} (other_id); ALTER TABLE ${child(prepared)} ADD CONSTRAINT ${quoteIdent(DECLARED)} FOREIGN KEY (parent_id) REFERENCES ${quoteIdent(prepared.schema)}.fk_parent (id) NOT VALID`,
		);
		await declare(prepared, [parentTable, childTable([toParent('parent_id')])]);
		const applied = apply(prepared);
		expect(applied.status, applied.output).toBe(29);
		expect(json(applied)).toEqual({
			outcome: 'apply-failed',
			error: `generator planning refuses validate_constraint for foreign key ${DECLARED} on fk_child: dbsp does not manage it`,
		});
	});

	it('validates a NOT VALID CHECK as before, without the foreign-key ledger gate', async () => {
		const prepared = await fixtures.prepared('');
		await declare(prepared, [parentTable, childTable([])]);
		migrate(prepared);
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} ADD CONSTRAINT child_id_positive CHECK (id > 0) NOT VALID`,
		);
		await declare(prepared, [
			parentTable,
			childTable([], {
				checkConstraints: [{ name: 'child_id_positive', expression: 'id > 0' }],
			}),
		]);
		const applied = apply(prepared);
		expect(applied.status, applied.output).toBe(0);
		expect(json(applied)).toMatchObject({ outcome: 'completed' });
		const check = await prepared.pool.query(
			`SELECT convalidated FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass AND conname = 'child_id_positive'`,
			[`${prepared.schema}.fk_child`],
		);
		expect(check.rows).toEqual([{ convalidated: true }]);
	});

	describe('NOT ENFORCED', () => {
		async function twoNotEnforced(extra: Partial<TableIR> = {}) {
			const prepared = await fixtures.prepared('');
			const declared = [
				parentTable,
				childTable([
					toParent('parent_id'),
					toParent('other_id', { notValid: true }),
				]),
			];
			await declare(prepared, declared);
			migrate(prepared);
			const clean = json(verify(prepared));
			for (const name of [DECLARED, DECLARED_OTHER])
				await sql(
					prepared,
					`ALTER TABLE ${child(prepared)} ALTER CONSTRAINT ${quoteIdent(name)} NOT ENFORCED`,
				);
			await declare(prepared, [
				parentTable,
				childTable(
					[toParent('parent_id'), toParent('other_id', { notValid: true })],
					extra,
				),
			]);
			return { prepared, clean };
		}
		const enforcedDetails = (prepared: Prepared, name: string) =>
			`foreign key ${name} on fk_child: it is NOT ENFORCED; remove the rows that break it, then run ALTER TABLE ${child(prepared)} ALTER CONSTRAINT ${quoteIdent(name)} ENFORCED`;

		it('reports each NOT ENFORCED foreign key as an error in verify', async () => {
			const { prepared, clean } = await twoNotEnforced();
			const verifiedResult = verify(prepared);
			expect(verifiedResult.status, verifiedResult.output).toBe(1);
			const result = json(verifiedResult);
			expect(result.valid).toBe(false);
			expect(result.issues).toEqual([
				{
					severity: 'error',
					type: 'fk_not_enforced',
					table: 'fk_child',
					message: enforcedDetails(prepared, DECLARED),
				},
				{
					severity: 'error',
					type: 'fk_not_enforced',
					table: 'fk_child',
					message: enforcedDetails(prepared, DECLARED_OTHER),
				},
			]);
			expect(result.summary).toEqual(clean.summary);
		});

		it('refuses dbsp apply with the first diagnostic and leaves the catalogue unchanged', async () => {
			const { prepared } = await twoNotEnforced();
			const before = await foreignKeys(prepared);
			const planned = run(prepared, [
				'plan',
				'./schema.ts',
				'--db',
				prepared.databaseUrl,
				'--schema',
				prepared.schema,
				'--dry-run',
				'--format',
				'json',
			]);
			// dbsp apply reaches the generator through this blocked transition plan.
			expect(json(planned)).toMatchObject({
				assessment: {
					decision: 'blocked',
					reasons: [
						expect.objectContaining({ code: 'unsupported-transition' }),
					],
				},
			});
			const applied = apply(prepared);
			expect(applied.status, applied.output).toBe(29);
			expect(json(applied)).toEqual({
				outcome: 'apply-failed',
				error: `generator planning refuses ${enforcedDetails(prepared, DECLARED)}`,
			});
			expect(await foreignKeys(prepared)).toEqual(before);
		});

		it('refuses with the diagnostic when a comment change is declared as well', async () => {
			const { prepared } = await twoNotEnforced({ comment: 'children' });
			const applied = apply(prepared);
			expect(applied.status, applied.output).toBe(29);
			expect(json(applied)).toEqual({
				outcome: 'apply-failed',
				error: `generator planning refuses ${enforcedDetails(prepared, DECLARED)}`,
			});
		});

		it.each([
			['the declared name', DECLARED],
			['a name holding a double quote', 'enforce "me'],
		])('repairs with the printed statement under %s', async (_label, name) => {
			const prepared = await fixtures.prepared('');
			const declared = [parentTable, childTable([toParent('parent_id')])];
			await declare(prepared, declared);
			migrate(prepared);
			if (name !== DECLARED)
				await sql(
					prepared,
					`ALTER TABLE ${child(prepared)} RENAME CONSTRAINT ${quoteIdent(DECLARED)} TO ${quoteIdent(name)}`,
				);
			await sql(
				prepared,
				`ALTER TABLE ${child(prepared)} ALTER CONSTRAINT ${quoteIdent(name)} NOT ENFORCED`,
			);
			const refused = apply(prepared);
			expect(refused.status, refused.output).toBe(29);
			await sql(prepared, repairOf(json(refused).error as string));

			expect(await foreignKeys(prepared)).toEqual([
				expect.objectContaining({ name, validated: true, enforced: true }),
			]);
			const verifiedResult = verify(prepared);
			expect(verifiedResult.status, verifiedResult.output).toBe(0);
			expect(json(verifiedResult)).toMatchObject({ valid: true });
			await expect(
				migratePgInternal(prepared.pool, modelOf(declared), {
					schema: prepared.schema,
					mode: 'check',
				}),
			).resolves.toEqual({ kind: 'no-drift' });
		});
	});
});

/** Every foreign key of `fk_child`, as the catalogue defines it. */
async function definitions(prepared: Prepared) {
	return (
		await prepared.pool.query<{ name: string; definition: string }>(
			`SELECT c.conname AS name,
			        c.condeferrable AS deferrable, c.condeferred AS deferred,
			        c.convalidated AS validated,
			        COALESCE((pg_catalog.to_jsonb(c) ->> 'conenforced')::boolean, true) AS enforced,
			        pg_catalog.pg_get_constraintdef(c.oid) AS definition
			   FROM pg_catalog.pg_constraint c
			  WHERE c.conrelid = $1::regclass AND c.contype = 'f'
			  ORDER BY c.conname`,
			[child(prepared)],
		)
	).rows;
}

/** `fk_parent` and `fk_child` in a fresh schema, with these foreign keys added by hand. */
async function handWritten(
	constraints: readonly { name: string; clause: string }[],
	columns = '',
): Promise<Prepared> {
	const prepared = await fixtures.prepared('');
	const schema = quoteIdent(prepared.schema);
	await sql(
		prepared,
		`CREATE TABLE ${schema}.fk_parent (id integer PRIMARY KEY, a integer, b integer, CONSTRAINT fk_parent_a_b_key UNIQUE (a, b));
		 CREATE TABLE ${schema}.fk_room (id int4range, held daterange, CONSTRAINT fk_room_pair UNIQUE (id, held), CONSTRAINT fk_room_period UNIQUE (id, held WITHOUT OVERLAPS));
		 CREATE TABLE ${schema}.fk_child (id integer PRIMARY KEY, parent_id integer, other_id integer, room int4range, held daterange${columns});
		 CREATE INDEX fk_child_parent_id_index ON ${schema}.fk_child (parent_id);`,
	);
	for (const { name, clause } of constraints)
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} ADD CONSTRAINT "${name.replaceAll('"', '""')}" ${clause.replaceAll('$S', schema)}`,
		);
	return prepared;
}

const TO_PARENT = 'FOREIGN KEY (parent_id) REFERENCES $S.fk_parent (id)';
const COMPOSITE =
	'FOREIGN KEY (parent_id, other_id) REFERENCES $S.fk_parent (a, b)';
const TEMPORAL =
	'FOREIGN KEY (room, PERIOD held) REFERENCES $S.fk_room (id, PERIOD held)';
const QUOTED = `billing 'link"x`;

/** The table with the UNIQUE constraints of `handWritten`, which introspection does not put on it. */
function withUniqueKeys(table: TableIR): TableIR {
	const constraint = {
		fk_parent: { name: 'fk_parent_a_b_key', columns: ['a', 'b'] },
		fk_room: { name: 'fk_room_pair', columns: ['id', 'held'] },
	}[table.name];
	return constraint === undefined
		? table
		: { ...table, uniqueConstraints: [constraint] };
}

/** The comparison of the live schema with itself, `fk_child` declaring these foreign keys. */
async function compared(
	prepared: Prepared,
	declare: (live: readonly ForeignKeyIR[]) => readonly ForeignKeyIR[],
	mode: 'physical' | 'logical' = 'physical',
	keyName: (table: string) => string = (table) => `${table}_pkey`,
) {
	const adapter = createPgAdapter(prepared.pool);
	const live = await adapter.introspect({ schema: prepared.schema });
	return comparePgDatabaseSchema(
		adapter,
		createPgPhysicalModel({
			mode,
			schema: prepared.schema,
			model: modelOf(
				[...live.tables.values()].map((table) => ({
					...withUniqueKeys(table),
					primaryKeyName: keyName(table.name),
					foreignKeys:
						table.name === 'fk_child'
							? declare(table.foreignKeys)
							: table.foreignKeys,
				})),
			),
		}),
	);
}

type Compared = Awaited<ReturnType<typeof compared>>;

function up(diff: Compared, includeDestructive = true) {
	return renderMigrationSQL(diff, { includeDestructive });
}

function down(diff: Compared, includeDestructive = true) {
	return generateDownSQL(diff, { includeDestructive });
}

async function runAll(prepared: Prepared, statements: readonly string[]) {
	for (const statement of statements) await sql(prepared, statement);
}

const removeAll = () => [];
/** The one live foreign key, declared under `name` with these differences. */
const redeclare =
	(name: string, overrides: Partial<ForeignKeyIR>) =>
	([live]: readonly ForeignKeyIR[]): readonly ForeignKeyIR[] => [
		{ ...(live as ForeignKeyIR), name, ...overrides },
	];

describe('SQL rendered for a live foreign key', { concurrent: false }, () => {
	it.each([
		['a hand-written name', [{ name: 'manual_fk', clause: TO_PARENT }]],
		['a name that needs quoting', [{ name: QUOTED, clause: TO_PARENT }]],
		[
			'two foreign keys of one shape',
			[
				{ name: 'a_fk', clause: `${TO_PARENT} ON UPDATE CASCADE` },
				{ name: 'b_fk', clause: `${TO_PARENT} ON UPDATE RESTRICT` },
			],
		],
	])(
		'removes a live foreign key under its catalogue name: %s',
		async (_label, constraints) => {
			const prepared = await handWritten(constraints);
			const before = await definitions(prepared);
			expect(before.map(({ name }) => name)).toEqual(
				constraints.map(({ name }) => name),
			);
			const diff = await compared(prepared, removeAll);
			expect(up(diff)).toEqual(
				constraints.map(
					({ name }) =>
						`ALTER TABLE "${prepared.schema}"."fk_child" DROP CONSTRAINT IF EXISTS "${name.replaceAll('"', '""')}";`,
				),
			);
			await runAll(prepared, up(diff));
			expect(await definitions(prepared)).toEqual([]);
			await runAll(prepared, down(diff));
			expect(await definitions(prepared)).toEqual(before);
		},
	);

	it.each([
		['validated', 'manual_fk', ''],
		['NOT VALID', 'manual_fk', ' NOT VALID'],
		['deferrable immediate', 'manual_fk', ' DEFERRABLE INITIALLY IMMEDIATE'],
		['deferrable deferred', 'manual_fk', ' DEFERRABLE INITIALLY DEFERRED'],
		['NOT ENFORCED', 'manual_fk', ' NOT ENFORCED'],
		['a name that needs quoting', QUOTED, ''],
	])(
		'restores a removed foreign key as the catalogue had it: %s',
		async (_label, name, suffix) => {
			const prepared = await handWritten([
				{
					name,
					clause: `${TO_PARENT} ON UPDATE CASCADE ON DELETE SET NULL${suffix}`,
				},
			]);
			const before = await definitions(prepared);
			const diff = await compared(prepared, removeAll);
			await runAll(prepared, up(diff));
			expect(await definitions(prepared)).toEqual([]);
			await runAll(prepared, down(diff));
			expect(await definitions(prepared)).toEqual(before);
		},
	);

	it.each([
		['validated', 'manual_fk', '', {}],
		['NOT VALID', 'manual_fk', ' NOT VALID', { notValid: true }],
		[
			'deferrable immediate',
			'manual_fk',
			' DEFERRABLE INITIALLY IMMEDIATE',
			{},
		],
		[
			'deferrable immediate declared deferred',
			'manual_fk',
			' DEFERRABLE INITIALLY IMMEDIATE',
			{ deferred: true },
			' INITIALLY DEFERRED',
		],
		['a name that needs quoting', QUOTED, '', {}],
	])(
		'changes a foreign key and restores it as the catalogue had it: %s',
		async (_label, name, suffix, overrides, timing = '') => {
			const prepared = await handWritten([
				{ name, clause: `${TO_PARENT} ON DELETE RESTRICT${suffix}` },
			]);
			const before = await definitions(prepared);
			const diff = await compared(
				prepared,
				redeclare(name, { onDelete: 'CASCADE', ...overrides }),
			);
			await runAll(prepared, up(diff));
			expect(await definitions(prepared)).toEqual([
				{
					...before[0],
					...(timing === '' ? {} : { deferred: true }),
					definition: `${before[0]?.definition.replace(
						'ON DELETE RESTRICT',
						'ON DELETE CASCADE',
					)}${timing}`,
				},
			]);
			await runAll(prepared, down(diff));
			expect(await definitions(prepared)).toEqual(before);
		},
	);

	it('leaves a CHECK holding the derived name', async () => {
		const prepared = await handWritten(
			[{ name: 'manual_fk', clause: TO_PARENT }],
			`, CONSTRAINT ${DECLARED} CHECK (id > 0)`,
		);
		await runAll(prepared, up(await compared(prepared, removeAll)));
		expect(await definitions(prepared)).toEqual([]);
		expect(
			(
				await prepared.pool.query(
					`SELECT conname FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass AND contype = 'c'`,
					[child(prepared)],
				)
			).rows,
		).toEqual([{ conname: DECLARED }]);
	});

	it.each([
		['a plain name', 'manual_fk', 'manual_fk'],
		[
			'a name holding a line break',
			'manual\nDROP TABLE x; --',
			'manual\\nDROP TABLE x; --',
		],
		[
			'a name holding a carriage return',
			'manual\rDROP TABLE x; --',
			'manual\\rDROP TABLE x; --',
		],
	])(
		'says on one line that it cannot restore a key whose column the identifier rule refuses: %s',
		async (_label, name, printed) => {
			const prepared = await handWritten(
				[
					{
						name,
						clause: 'FOREIGN KEY ("parent id") REFERENCES $S.fk_parent (id)',
					},
				],
				', "parent id" integer',
			);
			const diff = await compared(prepared, removeAll);
			await runAll(prepared, up(diff));
			expect(await definitions(prepared)).toEqual([]);
			expect(down(diff)).toEqual([
				`-- WARNING: Cannot reverse drop_foreign_key "${printed}" on "fk_child" -- dbsp cannot restore its live definition`,
			]);
			expect(down(diff, false)).toEqual([]);
		},
	);

	it('validates a foreign key whose name needs quoting', async () => {
		const prepared = await handWritten([
			{ name: QUOTED, clause: `${TO_PARENT} NOT VALID` },
		]);
		const [before] = await foreignKeys(prepared);
		expect(before?.validated).toBe(false);
		const diff = await compared(
			prepared,
			redeclare(QUOTED, { notValid: false }),
		);
		await runAll(prepared, up(diff));
		expect(await foreignKeys(prepared)).toEqual([
			{ name: QUOTED, oid: before?.oid, validated: true, enforced: true },
		]);
	});

	it.each<[string, Partial<ForeignKeyIR>, string?]>([
		['another ON UPDATE', { onUpdate: 'CASCADE' }],
		['another timing', { deferred: true }],
		['enforced again', { notEnforced: false }, ' NOT ENFORCED'],
		['validated', { notValid: false }, ' NOT VALID'],
	])(
		'refuses to change a PERIOD foreign key: %s',
		async (_label, overrides, state = '') => {
			const prepared = await handWritten([
				{ name: 'manual_fk', clause: `${TEMPORAL}${state}` },
			]);
			const diff = await compared(prepared, redeclare('manual_fk', overrides));
			expect(diff.changes.map(({ kind }) => kind)).toEqual([
				'alter_foreign_key',
			]);
			const message =
				'Cannot change foreign key manual_fk on fk_child: it uses PERIOD, which dbsp cannot render';
			for (const includeDestructive of [true, false]) {
				expect(() => up(diff, includeDestructive)).toThrow(message);
				expect(() => down(diff, includeDestructive)).toThrow(message);
			}
		},
	);
});

/** The keys of `fk_child` that `schema()` makes from these `ref()`. */
const fromRefs = (...keys: ReturnType<typeof ref>[]) => {
	const integer = { type: 'integer', nullable: true } as const;
	const declared = schema(
		{
			fk_parent: { id: 'integer', a: integer, b: integer },
			fk_child: { id: 'integer', parent_id: integer, other_id: integer },
		},
		{ fk_child: { foreignKeys: keys } },
	).model.getTable('fk_child')?.foreignKeys;
	if (!declared) throw new Error('missing fk_child');
	return () => declared;
};

type RefOptions = NonNullable<Parameters<typeof ref>[1]>;
const compositeRef = (options: RefOptions = {}) =>
	ref('fk_parent', {
		columns: ['parent_id', 'other_id'],
		references: ['a', 'b'],
		as: 'parent',
		inverse: 'children',
		...options,
	});

/** The oid of `manual_fk`, which `ALTER CONSTRAINT` keeps and a replacement does not. */
async function oidOf(prepared: Prepared) {
	return (await foreignKeys(prepared)).find(({ name }) => name === 'manual_fk')
		?.oid;
}

describe('attributes of a live foreign key that change (#1255)', {
	concurrent: false,
}, () => {
	const alter = (prepared: Prepared, clauses: string) =>
		`ALTER TABLE ${child(prepared)} ALTER CONSTRAINT "manual_fk" ${clauses};`;
	const replace = (prepared: Prepared, clauses: string) =>
		`ALTER TABLE ${child(prepared)} DROP CONSTRAINT "manual_fk", ADD CONSTRAINT "manual_fk" FOREIGN KEY ("parent_id", "other_id") REFERENCES "${prepared.schema}"."fk_parent" ("a", "b")${clauses};`;

	const TIMINGS = [
		['NOT DEFERRABLE', '', {}],
		[
			'DEFERRABLE INITIALLY IMMEDIATE',
			' DEFERRABLE INITIALLY IMMEDIATE',
			{ deferrable: true },
		],
		[
			'DEFERRABLE INITIALLY DEFERRED',
			' DEFERRABLE INITIALLY DEFERRED',
			{ deferred: true, name: 'declared_fk' },
		],
	] as const;
	const LISTED = {
		match: 'FULL',
		onDelete: 'SET NULL',
		onDeleteColumns: ['other_id'],
	} as const;

	it.each(
		TIMINGS.flatMap(([from, clause]) =>
			TIMINGS.filter(([to]) => to !== from).map(
				([to, , options]) => [from, to, clause, options] as const,
			),
		),
	)(
		'changes the timing in place: %s to %s',
		async (from, to, clause, options) => {
			const prepared = await handWritten([
				{
					name: 'manual_fk',
					clause: `${COMPOSITE} MATCH FULL ON DELETE SET NULL (other_id)${clause}`,
				},
			]);
			const before = await definitions(prepared);
			const oid = await oidOf(prepared);
			const declared = fromRefs(compositeRef({ ...LISTED, ...options }));
			const diff = await compared(prepared, declared);
			expect(diff.changes).toMatchObject([
				{
					kind: 'alter_foreign_key',
					destructive: false,
					details: `Alter FK (parent_id, other_id) — ${from} → ${to}`,
				},
			]);
			expect(up(diff, false)).toEqual([alter(prepared, to)]);
			await runAll(prepared, up(diff, false));
			expect((await compared(prepared, declared)).changes).toEqual([]);
			expect(await definitions(prepared)).toMatchObject([
				{
					definition: expect.stringContaining(
						'MATCH FULL ON DELETE SET NULL (other_id)',
					),
				},
			]);
			expect(await oidOf(prepared)).toBe(oid);
			expect(down(diff, false)).toEqual([alter(prepared, from)]);
			await runAll(prepared, down(diff, false));
			expect(await definitions(prepared)).toEqual(before);
			expect(await oidOf(prepared)).toBe(oid);
		},
	);

	type Change = {
		readonly title: string;
		readonly live: string;
		readonly declared: RefOptions;
		readonly details: string;
		readonly up: readonly ['alter' | 'replace', string];
		readonly down: readonly ['alter' | 'replace', string];
		/** Whether UP, and DOWN, accept rows that the key refused. */
		readonly loses: readonly [boolean, boolean];
	};
	it.each<Change>([
		{
			title: 'MATCH FULL gained',
			live: '',
			declared: { match: 'FULL' },
			details: 'MATCH SIMPLE → MATCH FULL',
			up: ['replace', ' MATCH FULL'],
			down: ['replace', ''],
			loses: [false, true],
		},
		{
			title: 'MATCH FULL lost',
			live: ' MATCH FULL',
			declared: { name: 'declared_fk' },
			details: 'MATCH FULL → MATCH SIMPLE',
			up: ['replace', ''],
			down: ['replace', ' MATCH FULL'],
			loses: [true, false],
		},
		{
			title: 'a column list gained',
			live: ' ON DELETE SET NULL',
			declared: { onDelete: 'SET NULL', onDeleteColumns: ['other_id'] },
			details: 'ON DELETE SET NULL → ON DELETE SET NULL (other_id)',
			up: ['replace', ' ON DELETE SET NULL ("other_id")'],
			down: ['replace', ' ON DELETE SET NULL'],
			loses: [false, false],
		},
		{
			title: 'a column list lost',
			live: ' ON DELETE SET NULL (other_id)',
			declared: { onDelete: 'SET NULL' },
			details: 'ON DELETE SET NULL (other_id) → ON DELETE SET NULL',
			up: ['replace', ' ON DELETE SET NULL'],
			down: ['replace', ' ON DELETE SET NULL ("other_id")'],
			loses: [false, false],
		},
		{
			title: 'the enforcement lost',
			live: '',
			declared: { notEnforced: true },
			details: 'ENFORCED → NOT ENFORCED',
			up: ['alter', 'NOT ENFORCED'],
			down: ['alter', 'ENFORCED'],
			loses: [true, false],
		},
		{
			title: 'the enforcement lost and another timing',
			live: '',
			declared: { notEnforced: true, deferrable: true, name: 'declared_fk' },
			details:
				'NOT DEFERRABLE → DEFERRABLE INITIALLY IMMEDIATE; ENFORCED → NOT ENFORCED',
			up: ['alter', 'DEFERRABLE INITIALLY IMMEDIATE NOT ENFORCED'],
			down: ['alter', 'NOT DEFERRABLE ENFORCED'],
			loses: [true, false],
		},
		{
			title: 'NOT VALID declared notEnforced',
			live: ' NOT VALID',
			declared: { notEnforced: true },
			details: 'ENFORCED → NOT ENFORCED',
			up: ['alter', 'NOT ENFORCED'],
			down: ['replace', ' NOT VALID'],
			loses: [true, false],
		},
		{
			title: 'the enforcement lost with another action',
			live: '',
			declared: { notEnforced: true, onDelete: 'CASCADE' },
			details:
				'ON DELETE NO ACTION → ON DELETE CASCADE; ENFORCED → NOT ENFORCED',
			up: ['replace', ' ON DELETE CASCADE NOT ENFORCED'],
			down: ['replace', ''],
			loses: [true, false],
		},
		{
			title: 'NOT VALID declared valid with another action',
			live: ' NOT VALID',
			declared: { onDelete: 'CASCADE' },
			details: 'ON DELETE NO ACTION → ON DELETE CASCADE; NOT VALID → VALID',
			up: ['replace', ' ON DELETE CASCADE'],
			down: ['replace', ' NOT VALID'],
			loses: [false, true],
		},
		{
			title: 'notValid with another action',
			live: '',
			declared: { onDelete: 'CASCADE', notValid: true },
			details: 'ON DELETE NO ACTION → ON DELETE CASCADE; VALID → NOT VALID',
			up: ['replace', ' ON DELETE CASCADE NOT VALID'],
			down: ['replace', ''],
			loses: [true, false],
		},
	])('gives one statement each way: $title', async (change) => {
		const prepared = await handWritten([
			{ name: 'manual_fk', clause: `${COMPOSITE}${change.live}` },
		]);
		const statement = ([form, clauses]: Change['up']) =>
			form === 'alter' ? alter(prepared, clauses) : replace(prepared, clauses);
		const before = await definitions(prepared);
		const oid = await oidOf(prepared);
		const declared = fromRefs(compositeRef(change.declared));
		const diff = await compared(prepared, declared);
		expect(diff.changes).toMatchObject([
			{
				kind: 'alter_foreign_key',
				destructive: change.loses[0],
				details: `Alter FK (parent_id, other_id) — ${change.details}`,
			},
		]);
		expect(up(diff)).toEqual([statement(change.up)]);
		expect(up(diff, false)).toEqual(change.loses[0] ? [] : up(diff));
		await runAll(prepared, up(diff));
		expect((await compared(prepared, declared)).changes).toEqual([]);
		expect((await oidOf(prepared)) === oid).toBe(change.up[0] === 'alter');
		expect(down(diff)).toEqual([statement(change.down)]);
		// A plan without destructive changes has no DOWN for the UP it leaves out.
		expect(down(diff, false)).toEqual(
			change.loses[0] || change.loses[1] ? [] : down(diff),
		);
		await runAll(prepared, down(diff));
		expect(await definitions(prepared)).toEqual(before);
	});

	it('changes the timing of a NOT VALID key, then validates it', async () => {
		const prepared = await handWritten([
			{ name: 'manual_fk', clause: `${COMPOSITE} NOT VALID` },
		]);
		const [before] = await definitions(prepared);
		const declared = fromRefs(compositeRef({ deferrable: true }));
		const diff = await compared(prepared, declared);
		expect(diff.changes.map(({ kind }) => kind)).toEqual([
			'alter_foreign_key',
			'validate_constraint',
		]);
		expect(diff.changes[0]?.details).toBe(
			'Alter FK (parent_id, other_id) — NOT DEFERRABLE → DEFERRABLE INITIALLY IMMEDIATE',
		);
		expect(diff.changes[1]?.details).toBe(
			'Validate FK constraint on (parent_id, other_id) — NOT VALID → VALID',
		);
		expect(up(diff, false)).toEqual([
			alter(prepared, 'DEFERRABLE INITIALLY IMMEDIATE'),
			`ALTER TABLE ${child(prepared)} VALIDATE CONSTRAINT "manual_fk";`,
		]);
		await runAll(prepared, up(diff, false));
		expect((await compared(prepared, declared)).changes).toEqual([]);
		await runAll(prepared, down(diff));
		expect(await definitions(prepared)).toEqual([
			{
				...before,
				validated: true,
				definition: before?.definition.replace(' NOT VALID', ''),
			},
		]);
	});

	it('only validates a NOT VALID key declared valid', async () => {
		const prepared = await handWritten([
			{ name: 'manual_fk', clause: `${COMPOSITE} NOT VALID` },
		]);
		const declared = fromRefs(compositeRef({ name: 'declared_fk' }));
		const diff = await compared(prepared, declared);
		expect(diff.changes.map(({ kind }) => kind)).toEqual([
			'validate_constraint',
		]);
		expect(up(diff)).toEqual([
			`ALTER TABLE ${child(prepared)} VALIDATE CONSTRAINT "manual_fk";`,
		]);
		await runAll(prepared, up(diff));
		expect((await compared(prepared, declared)).changes).toEqual([]);
	});

	it('changes the timing of a NOT ENFORCED key without validating it', async () => {
		const prepared = await handWritten([
			{ name: 'manual_fk', clause: `${COMPOSITE} NOT ENFORCED` },
		]);
		const before = await definitions(prepared);
		const declared = fromRefs(
			compositeRef({ notEnforced: true, deferrable: true }),
		);
		const diff = await compared(prepared, declared);
		expect(up(diff)).toEqual([
			alter(prepared, 'DEFERRABLE INITIALLY IMMEDIATE'),
		]);
		await runAll(prepared, up(diff));
		expect((await compared(prepared, declared)).changes).toEqual([]);
		await runAll(prepared, down(diff));
		expect(await definitions(prepared)).toEqual(before);
	});

	it('reports a NOT ENFORCED key declared enforced, without SQL', async () => {
		const prepared = await handWritten([
			{ name: 'manual_fk', clause: `${COMPOSITE} NOT ENFORCED` },
		]);
		const diff = await compared(
			prepared,
			fromRefs(compositeRef({ match: 'FULL', deferrable: true })),
		);
		expect(diff.changes.map(({ kind }) => kind)).toEqual([
			'foreign_key_not_enforced',
		]);
		expect(up(diff)).toEqual([]);
		expect(down(diff)).toEqual([]);
	});

	it('gives the same SQL for a snapshot as for the connected database', async () => {
		const prepared = await handWritten([
			{ name: 'manual_fk', clause: `${COMPOSITE} MATCH FULL DEFERRABLE` },
		]);
		const adapter = createPgAdapter(prepared.pool);
		const live = await adapter.introspect({ schema: prepared.schema });
		const [key] = fromRefs(
			compositeRef({ match: 'FULL', name: 'declared_fk', onDelete: 'CASCADE' }),
		)();
		const snapshot = createPgPhysicalModel({
			mode: 'physical',
			schema: prepared.schema,
			model: live,
		});
		const desired = createPgPhysicalModel({
			mode: 'physical',
			schema: prepared.schema,
			model: modelOf(
				[...live.tables.values()].map((table) =>
					table.name === 'fk_child'
						? { ...table, foreignKeys: [key as ForeignKeyIR] }
						: withUniqueKeys(table),
				),
			),
		});
		const pure = compareSchemata(desired, snapshot);
		const connected = await comparePgDatabaseSchema(adapter, desired);
		const expected = [
			[replace(prepared, ' MATCH FULL ON DELETE CASCADE')],
			[replace(prepared, ' MATCH FULL DEFERRABLE')],
		];
		expect([up(connected), down(connected)]).toEqual(expected);
		expect([
			renderMigrationSQL(pure, { includeDestructive: true }),
			generateDownSQL(pure, { includeDestructive: true }),
		]).toEqual(expected);
	});

	it('keeps the old key when rows break the new one', async () => {
		const prepared = await handWritten([
			{ name: 'manual_fk', clause: COMPOSITE },
		]);
		await sql(
			prepared,
			`INSERT INTO ${child(prepared)} (id, parent_id) VALUES (1, 7)`,
		);
		const before = await foreignKeys(prepared);
		const diff = await compared(
			prepared,
			fromRefs(compositeRef({ match: 'FULL' })),
		);
		await expect(runAll(prepared, up(diff))).rejects.toMatchObject({
			code: '23503',
		});
		expect(await foreignKeys(prepared)).toEqual(before);
	});

	it('fails and adds nothing when the live key is gone', async () => {
		const prepared = await handWritten([
			{ name: 'manual_fk', clause: COMPOSITE },
		]);
		const diff = await compared(
			prepared,
			fromRefs(compositeRef({ match: 'FULL' })),
		);
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} DROP CONSTRAINT manual_fk`,
		);
		await expect(runAll(prepared, up(diff))).rejects.toMatchObject({
			code: '42704',
		});
		expect(await foreignKeys(prepared)).toEqual([]);
	});

	it.each([
		['a plain name', 'manual_fk'],
		['a name holding a line break', 'manual\nDROP TABLE x; --'],
	])(
		'restores a removed key with MATCH FULL and a list: %s',
		async (_label, name) => {
			const prepared = await handWritten([
				{
					name,
					clause: `${COMPOSITE} MATCH FULL ON DELETE SET NULL (other_id)`,
				},
			]);
			const before = await definitions(prepared);
			const diff = await compared(prepared, removeAll);
			await runAll(prepared, up(diff));
			expect(await definitions(prepared)).toEqual([]);
			await runAll(prepared, down(diff));
			expect(await definitions(prepared)).toEqual(before);
		},
	);

	it.each<[string, string, (live: ForeignKeyIR) => ForeignKeyIR]>([
		[
			'a list in another order',
			' MATCH FULL ON DELETE SET NULL (other_id, parent_id)',
			(live) => ({ ...live, onDeleteColumns: ['parent_id', 'other_id'] }),
		],
		[
			'a list of every column against none',
			' ON DELETE SET NULL (other_id, parent_id)',
			({ onDeleteColumns: _columns, ...live }) => live,
		],
		[
			'deferrable false against absent',
			'',
			(live) => ({ ...live, deferrable: false }),
		],
		[
			'notValid against a validated key',
			'',
			(live) => ({ ...live, notValid: true }),
		],
	])(
		'gives no change for %s, connected and on a snapshot',
		async (_label, clause, declare) => {
			const prepared = await handWritten([
				{ name: 'manual_fk', clause: `${COMPOSITE}${clause}` },
			]);
			const adapter = createPgAdapter(prepared.pool);
			const live = await adapter.introspect({ schema: prepared.schema });
			const physical = (model: ReturnType<typeof modelOf> | typeof live) =>
				createPgPhysicalModel({
					mode: 'physical',
					schema: prepared.schema,
					model,
				});
			const desired = physical(
				modelOf(
					[...live.tables.values()].map((table) => ({
						...withUniqueKeys(table),
						foreignKeys: table.foreignKeys.map(declare),
					})),
				),
			);
			expect((await comparePgDatabaseSchema(adapter, desired)).changes).toEqual(
				[],
			);
			expect(compareSchemata(desired, physical(live)).changes).toEqual([]);
		},
	);

	it.each([
		['a new action', { onDelete: 'CASCADE' } as const, ' ON DELETE CASCADE'],
		['nothing else', {}, undefined],
	])(
		'keeps a name chosen by PostgreSQL when none is declared: %s',
		async (_label, options, clauses) => {
			const prepared = await handWritten([]);
			await sql(
				prepared,
				`ALTER TABLE ${child(prepared)} ADD ${COMPOSITE.replace('$S', quoteIdent(prepared.schema))}`,
			);
			const [created] = await foreignKeys(prepared);
			expect(created?.name).toBe('fk_child_parent_id_other_id_fkey');
			const diff = await compared(prepared, fromRefs(compositeRef(options)));
			expect(up(diff)).toEqual(
				clauses === undefined
					? []
					: [
							replace(prepared, clauses).replaceAll(
								'"manual_fk"',
								'"fk_child_parent_id_other_id_fkey"',
							),
						],
			);
			expect(diff.changes).toHaveLength(clauses === undefined ? 0 : 1);
		},
	);

	it('gives no change for a snapshot whose key has another name', async () => {
		const source = await handWritten([
			{ name: 'manual_fk', clause: COMPOSITE },
		]);
		const target = await handWritten([{ name: 'other_fk', clause: COMPOSITE }]);
		const model = await createPgAdapter(source.pool).introspect({
			schema: source.schema,
		});
		const adapter = createPgAdapter(target.pool);
		const { changes } = await comparePgDatabaseSchema(
			adapter,
			createPgPhysicalModel({
				mode: 'physical',
				schema: target.schema,
				model,
			}),
		);
		expect(
			changes.filter(
				({ kind }) =>
					kind.includes('foreign_key') || kind === 'validate_constraint',
			),
		).toEqual([]);
	});

	it.each([
		[
			'another timing',
			' DEFERRABLE',
			{},
			'fk_definition_mismatch',
			'DEFERRABLE INITIALLY IMMEDIATE → NOT DEFERRABLE',
		],
		[
			'ON UPDATE alone',
			' ON UPDATE CASCADE',
			{},
			'fk_definition_mismatch',
			'ON UPDATE CASCADE → ON UPDATE NO ACTION',
		],
		[
			'a list alone',
			' ON DELETE SET NULL (other_id)',
			{ onDelete: 'SET NULL' as const },
			'fk_on_delete_mismatch',
			'ON DELETE SET NULL (other_id) → ON DELETE SET NULL',
		],
	])(
		'gives verify --json the type of the difference: %s',
		async (_label, clause, declared, type, difference) => {
			const prepared = await handWritten([
				{ name: 'manual_fk', clause: `${COMPOSITE}${clause}` },
			]);
			await declare(prepared, [
				{
					...parentTable,
					columns: [
						...parentTable.columns,
						{ name: 'a', type: 'integer', nullable: true },
						{ name: 'b', type: 'integer', nullable: true },
					],
				},
				childTable([
					{
						columns: ['parent_id', 'other_id'],
						references: { table: 'fk_parent', columns: ['a', 'b'] },
						...declared,
					},
				]),
			]);
			expect(
				json(verify(prepared)).issues.filter(({ type }: { type: string }) =>
					type.startsWith('fk_'),
				),
			).toMatchObject([
				{
					type,
					severity: 'warning',
					table: 'fk_child',
					message: `Alter FK (parent_id, other_id) — ${difference}`,
				},
			]);
		},
	);
});

describe('declared names of foreign keys (#319)', { concurrent: false }, () => {
	const singleRef = (options: RefOptions = {}) =>
		ref('fk_parent', {
			columns: ['parent_id'],
			references: ['id'],
			as: 'parent',
			inverse: 'children',
			...options,
		});
	const named = (name: string, options: RefOptions = {}) =>
		fromRefs(singleRef({ ...options, name }));
	/** The comparison with declarations, whose names dbsp derives unless `ref()` gives one. */
	const comparedNames = async (
		prepared: Prepared,
		declare: Parameters<typeof compared>[1],
		keyName?: Parameters<typeof compared>[3],
	) => {
		const diff = await compared(prepared, declare, 'logical', keyName);
		return {
			...diff,
			changes: diff.changes.filter(({ kind }) => kind !== 'create_index'),
		};
	};
	const rename = (prepared: Prepared, from: string, to: string) =>
		`ALTER TABLE ${child(prepared)} RENAME CONSTRAINT ${quoteIdent(from)} TO ${quoteIdent(to)}`;
	const mismatch = (prepared: Prepared, live: string, declared: string) => ({
		kind: 'foreign_key_name_mismatch',
		table: 'fk_child',
		destructive: false,
		details: `foreign key ${live} on fk_child: it is named ${live}, not ${declared}; rename it with ${rename(prepared, live, declared)}`,
		meta: expect.objectContaining({ repair: rename(prepared, live, declared) }),
	});
	const add = (prepared: Prepared, name: string) =>
		`ALTER TABLE ${child(prepared)} ADD CONSTRAINT ${quoteIdent(name)} FOREIGN KEY ("parent_id") REFERENCES "${prepared.schema}"."fk_parent" ("id");`;

	it.each(['declared_fk', 'Billing "Link" key', 'back\\slash'])(
		'adds a missing key under its declared name: %s',
		async (name) => {
			const prepared = await handWritten([]);
			const diff = await comparedNames(prepared, named(name));
			expect(up(diff)).toEqual([add(prepared, name)]);
			expect(down(diff)).toEqual([
				`ALTER TABLE ${child(prepared)} DROP CONSTRAINT IF EXISTS ${quoteIdent(name)};`,
			]);
			await runAll(prepared, up(diff));
			expect((await foreignKeys(prepared)).map((key) => key.name)).toEqual([
				name,
			]);
			expect((await comparedNames(prepared, named(name))).changes).toEqual([]);
			await runAll(prepared, down(diff));
			expect(await foreignKeys(prepared)).toEqual([]);
		},
	);

	it.each(['declared_fk', 'Billing "Link" key', 'back\\slash'])(
		'reports another live name with the statement that renames it: %s',
		async (name) => {
			const prepared = await handWritten([
				{ name: 'manual_fk', clause: TO_PARENT },
			]);
			const diff = await comparedNames(prepared, named(name));
			expect(diff.changes).toEqual([mismatch(prepared, 'manual_fk', name)]);
			expect([up(diff), down(diff)]).toEqual([[], []]);
			await sql(prepared, diff.changes[0]?.meta?.repair as string);
			expect((await comparedNames(prepared, named(name))).changes).toEqual([]);
		},
	);

	it('uses the declared name as written under snake_case', async () => {
		const name = 'Billing "Link" key';
		const prepared = await handWritten([
			{ name: 'manual_fk', clause: TO_PARENT },
		]);
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} DROP COLUMN room, DROP COLUMN held;
			 DROP TABLE ${quoteIdent(prepared.schema)}.fk_room`,
		);
		const integer = { type: 'integer', nullable: true } as const;
		const desired = createPgPhysicalModel({
			mode: 'logical',
			schema: prepared.schema,
			dbCasing: 'snake_case',
			model: schema(
				{
					fkParent: { id: 'integer', a: integer, b: integer },
					fkChild: { id: 'integer', parentId: integer, otherId: integer },
				},
				{
					fkChild: {
						foreignKeys: [
							ref('fkParent', {
								columns: ['parentId'],
								references: ['id'],
								name,
							}),
						],
					},
				},
			).model,
		});
		const compareCased = async () => {
			const diff = await comparePgDatabaseSchema(
				createPgAdapter(prepared.pool),
				desired,
			);
			return {
				...diff,
				changes: diff.changes.filter(({ kind }) =>
					kind.includes('foreign_key'),
				),
			};
		};
		expect((await compareCased()).changes).toEqual([
			mismatch(prepared, 'manual_fk', name),
		]);
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} DROP CONSTRAINT manual_fk`,
		);
		const missing = await compareCased();
		expect(up(missing)).toEqual([add(prepared, name)]);
		await runAll(prepared, up(missing));
		expect((await compareCased()).changes).toEqual([]);
	});

	it('says nothing about the name of a key that declares none', async () => {
		const prepared = await handWritten([
			{ name: 'manual_fk', clause: TO_PARENT },
		]);
		expect(
			(await comparedNames(prepared, fromRefs(singleRef()))).changes,
		).toEqual([]);
	});

	it('replaces a changed key under its live name beside the diagnostic', async () => {
		const prepared = await handWritten([
			{ name: 'manual_fk', clause: TO_PARENT },
		]);
		const declared = named('declared_fk', { onDelete: 'CASCADE' });
		const diff = await comparedNames(prepared, declared);
		expect(diff.changes).toEqual([
			mismatch(prepared, 'manual_fk', 'declared_fk'),
			expect.objectContaining({ kind: 'alter_foreign_key' }),
		]);
		expect(up(diff)).toEqual([
			`ALTER TABLE ${child(prepared)} DROP CONSTRAINT "manual_fk", ADD CONSTRAINT "manual_fk" FOREIGN KEY ("parent_id") REFERENCES "${prepared.schema}"."fk_parent" ("id") ON DELETE CASCADE;`,
		]);
		await runAll(prepared, up(diff));
		expect((await comparedNames(prepared, declared)).changes).toEqual([
			mismatch(prepared, 'manual_fk', 'declared_fk'),
		]);
	});

	it('reports the name beside a key that is not enforced', async () => {
		const prepared = await handWritten([
			{ name: 'manual_fk', clause: `${TO_PARENT} NOT ENFORCED` },
		]);
		const diff = await comparedNames(prepared, named('declared_fk'));
		expect(diff.changes).toEqual([
			mismatch(prepared, 'manual_fk', 'declared_fk'),
			expect.objectContaining({ kind: 'foreign_key_not_enforced' }),
		]);
		expect(up(diff)).toEqual([]);
		expect(down(diff)).toEqual([]);
	});

	it('compares the key of the declared name rather than the one that introspection recorded', async () => {
		const prepared = await handWritten([
			{ name: 'a_fk', clause: `${TO_PARENT} ON DELETE CASCADE` },
			{ name: 'z_fk', clause: TO_PARENT },
		]);
		const both = () => [
			recordForeignKeyName(
				toParent('parent_id', { name: 'z_fk', onDelete: 'CASCADE' }),
				{ name: 'a_fk', source: 'declaration' },
			),
		];
		expect((await comparedNames(prepared, both)).changes).toEqual([]);
	});

	it('refuses to choose between keys that differ when none has the declared name', async () => {
		const prepared = await handWritten([
			{ name: 'a_fk', clause: TO_PARENT },
			{ name: 'z_fk', clause: `${TO_PARENT} ON DELETE CASCADE NOT VALID` },
		]);
		const diff = await comparedNames(prepared, named('declared_fk'));
		expect(diff.changes).toEqual([
			{
				kind: 'foreign_key_ambiguous',
				table: 'fk_child',
				destructive: false,
				details: `foreign key declared_fk on fk_child: several foreign keys, a_fk, z_fk, have its columns and its reference, none has its name, and they differ (a_fk → z_fk: ON DELETE NO ACTION → ON DELETE CASCADE; VALID → NOT VALID); rename the right one with ${rename(prepared, 'a_fk', 'declared_fk')} or ${rename(prepared, 'z_fk', 'declared_fk')}, then compare again`,
				meta: expect.objectContaining({ declaredName: 'declared_fk' }),
			},
		]);
		expect(up(diff)).toEqual([]);
		expect(down(diff)).toEqual([]);
		await sql(prepared, rename(prepared, 'a_fk', 'declared_fk'));
		expect(
			(await comparedNames(prepared, named('declared_fk'))).changes,
		).toEqual([]);
	});

	it.each([
		['the timing', 'DEFERRABLE', 'ALTER CONSTRAINT "z_fk" NOT DEFERRABLE'],
		['the validation', 'NOT VALID', 'VALIDATE CONSTRAINT "z_fk"'],
	])(
		'refuses to choose between keys that differ only in %s',
		async (_label, clause, statement) => {
			const prepared = await handWritten([
				{ name: 'a_fk', clause: TO_PARENT },
				{ name: 'z_fk', clause: `${TO_PARENT} ${clause}` },
			]);
			expect(
				(await comparedNames(prepared, named('declared_fk'))).changes,
			).toMatchObject([{ kind: 'foreign_key_ambiguous' }]);
			// Without a name, the last one is compared.
			expect(up(await comparedNames(prepared, fromRefs(singleRef())))).toEqual([
				`ALTER TABLE ${child(prepared)} ${statement};`,
			]);
		},
	);

	it.each([
		['first', 'a_fk'],
		['last', 'z_fk'],
	])(
		'compares the key of the declared name among several on the same columns: %s',
		async (_label, name) => {
			const prepared = await handWritten([
				{
					name: 'a_fk',
					clause: `${TO_PARENT}${name === 'a_fk' ? ' ON DELETE CASCADE' : ''}`,
				},
				{
					name: 'z_fk',
					clause: `${TO_PARENT}${name === 'z_fk' ? ' ON DELETE CASCADE' : ''}`,
				},
			]);
			expect(
				(await comparedNames(prepared, named(name, { onDelete: 'CASCADE' })))
					.changes,
			).toEqual([]);
			// The other key has the declared action.
			expect(up(await comparedNames(prepared, named(name)))).toEqual([
				`ALTER TABLE ${child(prepared)} DROP CONSTRAINT "${name}", ADD CONSTRAINT "${name}" FOREIGN KEY ("parent_id") REFERENCES "${prepared.schema}"."fk_parent" ("id");`,
			]);
		},
	);

	it.each([
		['the primary key', 'fk_child_pkey', []],
		[
			'another foreign key',
			'other_fk',
			[
				{
					name: 'other_fk',
					clause: 'FOREIGN KEY (other_id) REFERENCES $S.fk_parent (id)',
				},
			],
		],
	])(
		'gives no statement when %s has the declared name',
		async (_label, name, others) => {
			const prepared = await handWritten([
				{ name: 'manual_fk', clause: TO_PARENT },
				...others,
			]);
			// The declared key has another name: a schema with one name twice is refused.
			const diff = await comparedNames(
				prepared,
				(live) => [
					...named(name)(),
					...live.filter(({ columns }) => columns[0] === 'other_id'),
				],
				(table) => `${table}_key`,
			);
			expect(diff.changes).toEqual([
				{
					kind: 'foreign_key_name_mismatch',
					table: 'fk_child',
					destructive: false,
					details: `foreign key manual_fk on fk_child: it is named manual_fk, not ${name}, and another constraint of the table has that name; rename or remove that one, then compare again`,
					meta: expect.not.objectContaining({ repair: expect.anything() }),
				},
			]);
		},
	);

	it('does not add a key whose declared name is taken, and keeps the other changes', async () => {
		const prepared = await handWritten([
			{
				name: 'declared_fk',
				clause: 'FOREIGN KEY (other_id) REFERENCES $S.fk_parent (id)',
			},
		]);
		const desired = (live: readonly ForeignKeyIR[]) => [
			...live.filter(({ columns }) => columns[0] === 'other_id'),
			...named('declared_fk')(),
		];
		const taken = {
			kind: 'foreign_key_name_taken',
			table: 'fk_child',
			destructive: false,
			details:
				'foreign key declared_fk on fk_child: it cannot be added, because another constraint of the table is named declared_fk; rename or remove that one, then compare again',
			meta: expect.objectContaining({ declaredName: 'declared_fk' }),
		};
		const adapter = createPgAdapter(prepared.pool);
		const live = await adapter.introspect({ schema: prepared.schema });
		const model = createPgPhysicalModel({
			mode: 'logical',
			schema: prepared.schema,
			model: modelOf(
				[...live.tables.values()].map((table) =>
					table.name === 'fk_child'
						? {
								...table,
								columns: [
									...table.columns,
									{ name: 'note', type: 'integer', nullable: true },
								],
								foreignKeys: desired(table.foreignKeys),
							}
						: withUniqueKeys(table),
				),
			),
		});
		const snapshot = createPgPhysicalModel({
			mode: 'physical',
			schema: prepared.schema,
			model: live,
		});
		for (const diff of [
			await comparePgDatabaseSchema(adapter, model),
			compareSchemata(model, snapshot),
		]) {
			expect(
				diff.changes.filter(({ kind }) => kind.startsWith('foreign_key')),
			).toEqual([taken]);
			expect(
				renderMigrationSQL(diff).filter((statement) =>
					statement.startsWith('ALTER TABLE'),
				),
			).toEqual([`ALTER TABLE ${child(prepared)} ADD COLUMN "note" INTEGER;`]);
			expect(
				generateDownSQL(diff, { includeDestructive: true }).filter(
					(statement) => statement.startsWith('ALTER TABLE'),
				),
			).toEqual([`ALTER TABLE ${child(prepared)} DROP COLUMN "note";`]);
		}
		await sql(prepared, rename(prepared, 'declared_fk', 'other_fk'));
		const again = await comparedNames(prepared, desired);
		expect(up(again)).toEqual([add(prepared, 'declared_fk')]);
		await runAll(prepared, up(again));
		expect((await comparedNames(prepared, desired)).changes).toEqual([]);
	});

	it('adds a key once the constraint that has its name is removed', async () => {
		const prepared = await fixtures.prepared('');
		const target = quoteIdent(prepared.schema);
		await sql(
			prepared,
			`CREATE TABLE ${target}.fk_parent (id integer PRIMARY KEY);
			 CREATE TABLE ${target}.fk_child (id integer PRIMARY KEY, parent_id integer, other_id integer, CONSTRAINT declared_fk CHECK (id > 0));`,
		);
		const desired = createPgPhysicalModel({
			mode: 'logical',
			schema: prepared.schema,
			model: modelOf([
				parentTable,
				{ ...childTable(named('declared_fk')()), indexes: [] },
			]),
		});
		const compare = async () => {
			const diff = await comparePgDatabaseSchema(
				createPgAdapter(prepared.pool),
				desired,
			);
			return {
				...diff,
				changes: diff.changes.filter(
					({ kind, table }) =>
						table === 'fk_child' && /foreign_key|check_constraint/u.test(kind),
				),
			};
		};
		const first = await compare();
		expect(first.changes.map(({ kind }) => kind).sort()).toEqual([
			'drop_check_constraint',
			'foreign_key_name_taken',
		]);
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} DROP CONSTRAINT declared_fk`,
		);
		const again = await compare();
		expect(up(again)).toEqual([add(prepared, 'declared_fk')]);
		await runAll(prepared, up(again));
		expect((await compare()).changes).toEqual([]);
	});

	/** A key declared under this name, as `ref()` records it. */
	const underName = (name: string, fk: ForeignKeyIR) =>
		recordForeignKeyName({ ...fk, name }, { name, source: 'declaration' });

	it.each([
		[
			'an ordinary key of another name',
			'FOREIGN KEY (room, held) REFERENCES $S.fk_room (id, held)',
			['foreign_key_name_mismatch', 'z_fk'],
		],
		[
			'the one of that name, among temporal keys only',
			TEMPORAL,
			['alter_foreign_key', 'manual_fk'],
		],
	])(
		'compares %s when a temporal key has the declared name',
		async (_label, clause, expected) => {
			const prepared = await handWritten([
				{ name: 'manual_fk', clause: TEMPORAL },
				{ name: 'z_fk', clause },
			]);
			const { changes } = await comparedNames(prepared, () => [
				underName('manual_fk', {
					columns: ['room', 'held'],
					references: { table: 'fk_room', columns: ['id', 'held'] },
				}),
			]);
			expect(
				changes
					.filter(({ kind }) => kind !== 'undeclared_temporal_foreign_key')
					.map(({ kind, meta }) => [
						kind,
						meta?.liveName ??
							(meta?.live as { name: string } | undefined)?.name,
					]),
			).toEqual([expected]);
		},
	);

	it('says to check the names of a table that were not read', () => {
		const [declared] = named('declared_fk')();
		const physical = (mode: 'logical' | 'physical', key: ForeignKeyIR) =>
			createPgPhysicalModel({
				mode,
				schema: 'hr',
				model: modelOf([parentTable, childTable([key])]),
			});
		const { changes } = compareSchemata(
			physical('logical', declared as ForeignKeyIR),
			physical('physical', toParent('parent_id', { name: 'manual_fk' })),
		);
		expect(changes).toEqual([
			{
				kind: 'foreign_key_name_mismatch',
				table: 'fk_child',
				destructive: false,
				details:
					'foreign key manual_fk on fk_child: it is named manual_fk, not declared_fk; check that no other constraint of the table has that name, then rename it',
				meta: expect.not.objectContaining({ repair: expect.anything() }),
			},
		]);
	});

	it('gives verify the exact statement in JSON and an escaped one in text', async () => {
		const prepared = await recordedNotValid();
		const name = 'back\\slash';
		await declareNamed(prepared, name, ', notValid: true');
		const result = verify(prepared);
		expect(result.status, result.output).toBe(1);
		const [issue, ...others] = json(result).issues;
		expect(others).toEqual([]);
		const statement = rename(prepared, DECLARED, name);
		expect(issue).toEqual({
			severity: 'error',
			type: 'fk_name_mismatch',
			table: 'fk_child',
			message: `foreign key ${DECLARED} on fk_child: it is named ${DECLARED}, not ${name}; rename it with ${statement}`,
		});
		expect(verify(prepared, false).output).toContain(
			`rename it with ${statement.replace('\\', '\\\\')}`,
		);
		await sql(prepared, issue.message.split('rename it with ')[1]);
		expect(json(verify(prepared))).toMatchObject({ valid: true, issues: [] });
	});

	/** A managed table with a CHECK that has the name `parent_id` declares, and a new column. */
	const takenName = async (name: string) => {
		const prepared = await fixtures.prepared('');
		await declare(prepared, [parentTable, childTable([])]);
		migrate(prepared);
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} ADD CONSTRAINT ${quoteIdent(name)} CHECK (id > 0)`,
		);
		await declareNamed(
			prepared,
			name,
			'',
			"\n    note: { type: 'integer', nullable: true },",
		);
		return prepared;
	};
	/** The columns and constraints of the table, and what dbsp recorded about the schema. */
	const state = async (prepared: Prepared) =>
		(
			await prepared.pool.query(
				`SELECT 'column' AS kind, attname::text AS value FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0
				 UNION ALL SELECT 'constraint', conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = $1::regclass
				 UNION ALL SELECT 'event', to_jsonb(e)::text FROM ${quoteIdent(prepared.schema)}.dbsp_ledger_event e
				 ORDER BY 1, 2`,
				[`${prepared.schema}.fk_child`],
			)
		).rows;

	it('prints a taken name on one line in verify', async () => {
		const prepared = await takenName('two\nlines');
		const result = verify(prepared, false);
		expect(result.status, result.output).toBe(1);
		expect(result.output).toContain(
			String.raw`foreign key two\nlines on fk_child: it cannot be added, because another constraint of the table is named two\nlines; rename or remove that one, then compare again`,
		);
		expect(json(verify(prepared)).issues).toContainEqual(
			expect.objectContaining({ type: 'fk_name_taken', severity: 'error' }),
		);
	});

	it('says which name is taken when it refuses to migrate a managed table', async () => {
		const prepared = await takenName('declared_fk');
		const { default: declared } = await import(prepared.schemaFile);
		await expect(
			migratePgInternal(prepared.pool, declared.model, {
				schema: prepared.schema,
			}),
		).rejects.toMatchObject({
			refusal: 'unsupported-change',
			message: expect.stringContaining(
				'converge refuses foreign key declared_fk on fk_child: it cannot be added, because another constraint of the table is named declared_fk; rename or remove that one, then compare again',
			),
		});
	});

	it.each(['migrate', 'apply'])(
		'refuses a managed key whose declared name is taken, through dbsp %s',
		async (command) => {
			const prepared = await takenName('declared_fk');
			const before = await state(prepared);
			expect(before).toContainEqual({
				kind: 'constraint',
				value: 'declared_fk CHECK ((id > 0))',
			});
			const result =
				command === 'apply'
					? apply(prepared)
					: run(prepared, [
							'migrate',
							'./schema.ts',
							'--db',
							prepared.databaseUrl,
							'--schema',
							prepared.schema,
							'--format',
							'json',
						]);
			expect(result.status, result.output).toBe(command === 'apply' ? 29 : 74);
			expect(result.stdout).toContain(
				'another constraint of the table is named declared_fk; rename or remove that one, then compare again',
			);
			expect(await state(prepared)).toEqual(before);
		},
	);

	const planned = (prepared: Prepared) =>
		run(prepared, [
			'plan',
			'./schema.ts',
			'--db',
			prepared.databaseUrl,
			'--schema',
			prepared.schema,
			'--dry-run',
			'--format',
			'json',
		]);

	/** The live tables as the declaration, with the key of `fk_child` declared as `declared_fk`. */
	const declareLive = async (
		prepared: Prepared,
		options: Partial<ForeignKeyIR> = {},
	) => {
		const live = await createPgAdapter(prepared.pool).introspect({
			schema: prepared.schema,
		});
		await writeFile(
			prepared.schemaFile,
			`import { ModelIRImpl, schema } from '@dbsp/core';
import { recordForeignKeyName } from '@dbsp/core/internal';
const tables = ${JSON.stringify([...live.tables.values()])};
const child = tables.find(({ name }) => name === 'fk_child');
child.foreignKeys = child.foreignKeys.slice(0, 1).map((fk) =>
  recordForeignKeyName({ ...fk, ...${JSON.stringify(options)}, name: 'declared_fk' }, { name: 'declared_fk', source: 'declaration' }));
export default { ...schema({}), model: new ModelIRImpl(new Map(tables.map((table) => [table.name, table])), new Map(${JSON.stringify([...live.relations])}), new Map()) };
`,
		);
	};

	it('finds no drift in dbsp plan for a key that has only another name', async () => {
		const prepared = await fixtures.prepared('');
		const target = quoteIdent(prepared.schema);
		await sql(
			prepared,
			`CREATE TABLE ${target}.fk_parent (id integer PRIMARY KEY);
			 CREATE TABLE ${target}.fk_child (id integer PRIMARY KEY, parent_id integer CONSTRAINT manual_fk REFERENCES ${target}.fk_parent (id));
			 CREATE INDEX fk_child_parent_id_index ON ${target}.fk_child (parent_id);`,
		);
		await declareLive(prepared);
		expect(json(planned(prepared))).toMatchObject({ compareKind: 'no-drift' });
		await declareLive(prepared, { onDelete: 'CASCADE' });
		expect(json(planned(prepared))).toMatchObject({
			compareKind: 'unsupported',
		});
	});

	it('leaves the name of a managed key to the user and applies the other changes', async () => {
		const prepared = await recordedNotValid();
		const before = await foreignKeys(prepared);
		await declareNamed(prepared, 'declared_fk', ', notValid: true');
		const { default: declared } = await import(prepared.schemaFile);
		await expect(
			migratePg(
				prepared.pool,
				{
					physical: createPgPhysicalModel({
						mode: 'logical',
						schema: prepared.schema,
						model: declared.model,
					}),
				},
				{ mode: 'check' },
			),
		).resolves.toEqual({ kind: 'no-drift' });
		expect(json(apply(prepared))).toMatchObject(NO_DRIFT);
		await declareNamed(
			prepared,
			'declared_fk',
			', notValid: true',
			"\n    note: { type: 'integer', nullable: true },",
		);
		migrate(prepared);
		expect(
			(
				await prepared.pool.query(
					'SELECT attname FROM pg_attribute WHERE attrelid = $1::regclass AND attname = $2',
					[`${prepared.schema}.fk_child`, 'note'],
				)
			).rows,
		).toEqual([{ attname: 'note' }]);
		expect(await foreignKeys(prepared)).toEqual(before);
	});

	it('adds a named key to a managed table under its declared name', async () => {
		const prepared = await fixtures.prepared('');
		await declare(prepared, [parentTable, childTable([])]);
		migrate(prepared);
		await declareNamed(prepared, 'Billing "Link" key', ", onDelete: 'CASCADE'");
		migrate(prepared);
		expect(await state(prepared)).toContainEqual({
			kind: 'constraint',
			value: `Billing "Link" key FOREIGN KEY (parent_id) REFERENCES ${prepared.schema}.fk_parent(id) ON DELETE CASCADE`,
		});
		expect(await foreignKeys(prepared)).toEqual([
			expect.objectContaining({ name: 'Billing "Link" key', validated: true }),
		]);
		const { default: declared } = await import(prepared.schemaFile);
		await expect(
			migratePgInternal(prepared.pool, declared.model, {
				schema: prepared.schema,
				mode: 'check',
			}),
		).resolves.toEqual({ kind: 'no-drift' });
		expect(json(verify(prepared))).toMatchObject({ valid: true, issues: [] });
		expect(json(apply(prepared))).toMatchObject(NO_DRIFT);
	});

	/** Unmanaged tables that match `declareNamed`, whose key PostgreSQL named. */
	const unmanaged = async () => {
		const prepared = await fixtures.prepared('');
		const target = quoteIdent(prepared.schema);
		await sql(
			prepared,
			`CREATE TABLE ${target}.fk_parent (id integer PRIMARY KEY);
			 CREATE TABLE ${target}.fk_child (id integer PRIMARY KEY, parent_id integer REFERENCES ${target}.fk_parent (id), other_id integer);
			 CREATE INDEX fk_child_parent_id_index ON ${target}.fk_child (parent_id);
			 CREATE INDEX fk_child_other_id_index ON ${target}.fk_child (other_id);`,
		);
		await declareNamed(prepared, 'declared_fk', '', '', true);
		return prepared;
	};
	const LIVE = [expect.objectContaining({ name: 'fk_child_parent_id_fkey' })];
	const adoptions = async (prepared: Prepared) =>
		(
			await prepared.pool.query(
				`SELECT DISTINCT address_name AS name FROM ${quoteIdent(prepared.schema)}.dbsp_ledger_event WHERE event_kind LIKE 'adopt%' ORDER BY 1`,
			)
		).rows.map(({ name }) => name);
	const ADOPTED = ['fk_child', 'fk_parent'];
	/** Plans the adoption, changes the database, then runs the recorded plan. */
	const adoptedAfter = async (
		prepared: Prepared,
		change: (prepared: Prepared) => string,
	) => {
		const { runId, planDigest } = json(
			run(prepared, [
				'apply',
				'--schema-file',
				'./schema.ts',
				'--db',
				prepared.databaseUrl,
				'--schema',
				prepared.schema,
				'--format',
				'json',
			]),
		);
		await sql(prepared, change(prepared));
		return run(prepared, [
			'apply',
			runId,
			'--plan-digest',
			planDigest,
			'--db',
			prepared.databaseUrl,
			'--format',
			'json',
		]);
	};

	it('gives both errors in verify for a key that is not enforced under another name', async () => {
		const prepared = await unmanaged();
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} DROP CONSTRAINT fk_child_parent_id_fkey, ADD CONSTRAINT manual_fk FOREIGN KEY (parent_id) REFERENCES ${quoteIdent(prepared.schema)}.fk_parent (id) NOT ENFORCED`,
		);
		expect(json(verify(prepared)).issues).toEqual([
			expect.objectContaining({
				type: 'fk_name_mismatch',
				message: mismatch(prepared, 'manual_fk', 'declared_fk').details,
			}),
			expect.objectContaining({
				type: 'fk_not_enforced',
				message: `foreign key manual_fk on fk_child: it is NOT ENFORCED; remove the rows that break it, then run ALTER TABLE ${child(prepared)} ALTER CONSTRAINT "manual_fk" ENFORCED`,
			}),
		]);
	});

	it('adopts a table whose key has another name, through dbsp migrate', async () => {
		const prepared = await unmanaged();
		migrate(prepared);
		expect(await adoptions(prepared)).toEqual(expect.arrayContaining(ADOPTED));
		expect(await foreignKeys(prepared)).toEqual(LIVE);
		expect(json(verify(prepared)).issues).toMatchObject([
			{ type: 'fk_name_mismatch' },
		]);
	});

	it('adopts a table whose key has another name, through dbsp apply', async () => {
		const prepared = await unmanaged();
		const applied = apply(prepared);
		expect(applied.status, applied.output).toBe(0);
		expect(json(applied)).toMatchObject({ outcome: 'completed' });
		expect(await adoptions(prepared)).toEqual(expect.arrayContaining(ADOPTED));
		expect(await foreignKeys(prepared)).toEqual(LIVE);
	});

	it('adopts a table whose key is renamed between the plan and its execution', async () => {
		const prepared = await unmanaged();
		const applied = await adoptedAfter(prepared, () =>
			rename(prepared, 'fk_child_parent_id_fkey', 'renamed_fk'),
		);
		expect(applied.status, applied.output).toBe(0);
		expect(json(applied)).toMatchObject({ outcome: 'completed' });
		expect(await foreignKeys(prepared)).toEqual([
			expect.objectContaining({ name: 'renamed_fk' }),
		]);
		expect(await adoptions(prepared)).toEqual(expect.arrayContaining(ADOPTED));
	});

	it('refuses to adopt a table whose key gets another match type after the plan', async () => {
		const prepared = await unmanaged();
		const applied = await adoptedAfter(
			prepared,
			() =>
				`ALTER TABLE ${child(prepared)} DROP CONSTRAINT fk_child_parent_id_fkey, ADD CONSTRAINT fk_child_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES ${quoteIdent(prepared.schema)}.fk_parent (id) MATCH FULL`,
		);
		expect(json(applied)).toMatchObject({ outcome: 'adoption-refused' });
		expect(await adoptions(prepared)).not.toContain('fk_child');
	});

	it.each([
		['the database is unchanged', 'CASCADE', 'completed'],
		['that key gets another action', 'NO ACTION', 'adoption-refused'],
	])(
		'compares the key of the declared name again when a recorded adoption runs and %s',
		async (_label, action, outcome) => {
			const prepared = await unmanaged();
			const keys = (a: string, z: string) =>
				`ADD CONSTRAINT a_fk FOREIGN KEY (parent_id) REFERENCES ${quoteIdent(prepared.schema)}.fk_parent (id) ON DELETE ${a}, ADD CONSTRAINT z_fk FOREIGN KEY (parent_id) REFERENCES ${quoteIdent(prepared.schema)}.fk_parent (id) ON DELETE ${z}`;
			await sql(
				prepared,
				`ALTER TABLE ${child(prepared)} DROP CONSTRAINT fk_child_parent_id_fkey, ${keys('CASCADE', 'NO ACTION')}`,
			);
			await declareNamed(prepared, 'a_fk', ", onDelete: 'CASCADE'", '', true);
			const applied = await adoptedAfter(
				prepared,
				() =>
					`ALTER TABLE ${child(prepared)} DROP CONSTRAINT a_fk, DROP CONSTRAINT z_fk, ${keys(action, action === 'CASCADE' ? 'NO ACTION' : 'CASCADE')}`,
			);
			expect(json(applied)).toMatchObject({ outcome });
		},
	);

	describe.each([
		['alike', 'NO ACTION'],
		['different', 'CASCADE'],
	])('two keys on the same columns that are %s', (label, action) => {
		const alike = label === 'alike';
		const twins = async (declaredName: string) => {
			const prepared = await unmanaged();
			const key = (name: string, onDelete: string) =>
				`ADD CONSTRAINT ${name} FOREIGN KEY (parent_id) REFERENCES ${quoteIdent(prepared.schema)}.fk_parent (id) ON DELETE ${onDelete}`;
			await sql(
				prepared,
				`ALTER TABLE ${child(prepared)} DROP CONSTRAINT fk_child_parent_id_fkey, ${key('a_fk', 'NO ACTION')}, ${key('z_fk', action)}`,
			);
			await declareNamed(prepared, declaredName, '', '', true);
			return prepared;
		};
		const AMBIGUOUS =
			'several foreign keys, a_fk, z_fk, have its columns and its reference';

		it.each(['migrate', 'apply'])(
			'plans the adoption only if they are alike when none has the declared name: %s',
			async (command) => {
				const prepared = await twins('declared_fk');
				expect(json(verify(prepared)).issues).toMatchObject([
					{ type: alike ? 'fk_name_mismatch' : 'fk_ambiguous' },
				]);
				const result =
					command === 'apply'
						? apply(prepared)
						: run(prepared, [
								'migrate',
								'./schema.ts',
								'--db',
								prepared.databaseUrl,
								'--schema',
								prepared.schema,
								'--format',
								'json',
							]);
				if (alike) {
					expect(result.status, result.output).toBe(0);
					expect(await adoptions(prepared)).toEqual(
						expect.arrayContaining(ADOPTED),
					);
				} else {
					expect(result.status, result.output).toBe(
						command === 'apply' ? 29 : 62,
					);
					expect(await adoptions(prepared)).toEqual([]);
					expect(result.output).toContain(AMBIGUOUS);
				}
				expect((await foreignKeys(prepared)).map(({ name }) => name)).toEqual([
					'a_fk',
					'z_fk',
				]);
			},
		);

		it('replaces a key renamed after the plan only by one that is alike', async () => {
			const prepared = await twins('a_fk');
			const applied = await adoptedAfter(prepared, () =>
				// The last of the two, the one that is compared when none is chosen.
				rename(prepared, 'a_fk', 'zz_renamed_fk'),
			);
			expect(json(applied)).toMatchObject({
				outcome: alike ? 'completed' : 'adoption-refused',
			});
			expect(await adoptions(prepared)).toEqual(
				alike
					? expect.arrayContaining(ADOPTED)
					: expect.not.arrayContaining(['fk_child']),
			);
		});
	});

	it.each([
		['keeps the key', ' DEFERRABLE', { deferrable: true }],
		['changes only its timing', '', { deferrable: true }],
	])(
		'does not add a key to a partition under the name of the one its parent has, when the parent %s',
		async (_label, clause, parent) => {
			const prepared = await fixtures.prepared('');
			const schema = quoteIdent(prepared.schema);
			await sql(
				prepared,
				`CREATE TABLE ${schema}.r (id integer PRIMARY KEY);
				 CREATE TABLE ${schema}.p (id integer NOT NULL, ref integer, CONSTRAINT fk_l_ref FOREIGN KEY (ref) REFERENCES ${schema}.r (id)${clause}) PARTITION BY RANGE (id);
				 CREATE TABLE ${schema}.l PARTITION OF ${schema}.p FOR VALUES FROM (0) TO (5);`,
			);
			const columns: TableIR['columns'] = [
				{ name: 'id', type: 'integer', nullable: false },
				{ name: 'ref', type: 'integer', nullable: true },
			];
			const key = (extra: Partial<ForeignKeyIR>): ForeignKeyIR => ({
				columns: ['ref'],
				references: { table: 'r', columns: ['id'] },
				...extra,
			});
			const desired = createPgPhysicalModel({
				mode: 'logical',
				schema: prepared.schema,
				model: modelOf([
					{
						name: 'r',
						columns: [{ name: 'id', type: 'integer', nullable: false }],
						primaryKey: 'id',
						foreignKeys: [],
						indexes: [],
					},
					{
						name: 'p',
						columns,
						partition: { strategy: 'RANGE', columns: ['id'] },
						foreignKeys: [key(parent)],
						indexes: [],
					},
					{ name: 'l', columns, foreignKeys: [key({})], indexes: [] },
				]),
			});
			const adapter = createPgAdapter(prepared.pool);
			const compare = async () =>
				(await comparePgDatabaseSchema(adapter, desired)).changes.filter(
					({ kind }) => kind.includes('foreign_key'),
				);
			const taken = {
				kind: 'foreign_key_name_taken',
				table: 'l',
				destructive: false,
				details:
					'foreign key fk_l_ref on l: it cannot be added, because another constraint of the table is named fk_l_ref; rename or remove that one, then compare again',
				meta: expect.objectContaining({ declaredName: 'fk_l_ref' }),
			};
			const diff = await comparePgDatabaseSchema(adapter, desired);
			expect(await compare()).toContainEqual(taken);
			await runAll(
				prepared,
				renderMigrationSQL(diff, { includeDestructive: true }),
			);
			expect(await compare()).toEqual([taken]);
		},
	);

	/** Partition `l` of `p` has the key of `p` under the name `fk_l_ref`, the one dbsp derives for `l`. */
	const partitioned = async (
		parent: readonly ForeignKeyIR[],
		leaf: readonly ForeignKeyIR[],
		parentName = 'fk_l_ref',
	) => {
		const prepared = await fixtures.prepared('');
		const target = quoteIdent(prepared.schema);
		await sql(
			prepared,
			`CREATE TABLE ${target}.r (id integer PRIMARY KEY);
			 CREATE TABLE ${target}.p (id integer NOT NULL, ref integer, CONSTRAINT fk_l_ref FOREIGN KEY (ref) REFERENCES ${target}.r (id)) PARTITION BY RANGE (id);
			 CREATE TABLE ${target}.l PARTITION OF ${target}.p FOR VALUES FROM (0) TO (5);`,
		);
		if (parentName !== 'fk_l_ref')
			await sql(
				prepared,
				`ALTER TABLE ${target}.p RENAME CONSTRAINT fk_l_ref TO ${quoteIdent(parentName)}`,
			);
		const columns: TableIR['columns'] = [
			{ name: 'id', type: 'integer', nullable: false },
			{ name: 'ref', type: 'integer', nullable: true },
		];
		const desired = createPgPhysicalModel({
			mode: 'logical',
			schema: prepared.schema,
			model: modelOf([
				{
					name: 'r',
					columns: [{ name: 'id', type: 'integer', nullable: false }],
					primaryKey: 'id',
					foreignKeys: [],
					indexes: [],
				},
				{
					name: 'p',
					columns,
					partition: { strategy: 'RANGE', columns: ['id'] },
					foreignKeys: parent,
					indexes: [],
				},
				{ name: 'l', columns, foreignKeys: leaf, indexes: [] },
			]),
		});
		const compare = async () => {
			const diff = await comparePgDatabaseSchema(
				createPgAdapter(prepared.pool),
				desired,
			);
			const changes = diff.changes.filter(({ kind }) =>
				/foreign_key|validate_constraint/u.test(kind),
			);
			return {
				diff: { ...diff, changes },
				kinds: changes.map(({ kind, table }) => `${kind} ${table}`).sort(),
			};
		};
		const leafKeys = async () =>
			(
				await prepared.pool.query(
					`SELECT conname AS name, conparentid <> 0 AS inherited, condeferrable AS deferrable, confdeltype AS action FROM pg_constraint WHERE conrelid = '${target}.l'::regclass AND contype = 'f' ORDER BY 1`,
				)
			).rows;
		return { prepared, compare, leafKeys };
	};
	const toR = (extra: Partial<ForeignKeyIR> = {}): ForeignKeyIR => ({
		columns: ['ref'],
		references: { table: 'r', columns: ['id'] },
		...extra,
	});

	it('adds a key to a partition under the name that the removal of its parent key frees', async () => {
		const { prepared, compare, leafKeys } = await partitioned(
			[],
			[toR({ deferrable: true })],
		);
		const { diff, kinds } = await compare();
		expect(kinds).toEqual(['add_foreign_key l', 'drop_foreign_key p']);
		// The name is still taken when the removal is left out.
		expect(renderMigrationSQL(diff, { includeDestructive: false })).toEqual([]);
		await runAll(
			prepared,
			renderMigrationSQL(diff, { includeDestructive: true }),
		);
		expect((await compare()).kinds).toEqual([]);
		expect(await leafKeys()).toEqual([
			{ name: 'fk_l_ref', inherited: false, deferrable: true, action: 'a' },
		]);
	});

	it('adds no key to a partition under the name that the replaced key of its parent takes again', async () => {
		const { prepared, compare, leafKeys } = await partitioned(
			[toR({ onDelete: 'CASCADE' })],
			[toR({ deferrable: true })],
		);
		const { diff, kinds } = await compare();
		expect(kinds).toEqual(['alter_foreign_key p', 'foreign_key_name_taken l']);
		await runAll(
			prepared,
			renderMigrationSQL(diff, { includeDestructive: true }),
		);
		expect(await leafKeys()).toEqual([
			{ name: 'fk_l_ref', inherited: true, deferrable: false, action: 'c' },
		]);
		expect((await compare()).kinds).toEqual(['foreign_key_name_taken l']);
	});

	it('adds a key to a partition when the replaced key of its parent has another name', async () => {
		const { prepared, compare, leafKeys } = await partitioned(
			[toR({ onDelete: 'CASCADE' })],
			[toR({ deferrable: true })],
			'parent_fk',
		);
		const { diff, kinds } = await compare();
		expect(kinds).toEqual(['add_foreign_key l', 'alter_foreign_key p']);
		await runAll(
			prepared,
			renderMigrationSQL(diff, { includeDestructive: true }),
		);
		expect(await leafKeys()).toEqual([
			{ name: 'fk_l_ref', inherited: false, deferrable: true, action: 'a' },
			{ name: 'parent_fk', inherited: true, deferrable: false, action: 'c' },
		]);
		expect((await compare()).kinds).toEqual([]);
	});

	it('reports another name of the key that a partition has through its parent', async () => {
		const [named] = schema(
			{
				r: { id: 'integer' },
				l: { id: 'integer', ref: { type: 'integer', nullable: true } },
			},
			{
				l: {
					foreignKeys: [
						ref('r', { columns: ['ref'], references: ['id'], name: 'leaf_fk' }),
					],
				},
			},
		).model.getTable('l')!.foreignKeys;
		const { prepared, compare, leafKeys } = await partitioned(
			[toR()],
			[named!],
		);
		const rename = `ALTER TABLE ${quoteIdent(prepared.schema)}."l" RENAME CONSTRAINT "fk_l_ref" TO "leaf_fk"`;
		const { diff } = await compare();
		expect(diff.changes).toEqual([
			{
				kind: 'foreign_key_name_mismatch',
				table: 'l',
				destructive: false,
				details: `foreign key fk_l_ref on l: it is named fk_l_ref, not leaf_fk; rename it with ${rename}`,
				meta: expect.objectContaining({ repair: rename }),
			},
		]);
		await sql(prepared, rename);
		expect((await compare()).kinds).toEqual([]);
		expect(await leafKeys()).toEqual([
			{ name: 'leaf_fk', inherited: true, deferrable: false, action: 'a' },
		]);
	});

	it.each([
		[
			'changes its timing',
			toR({ deferrable: true }),
			toR({ deferrable: true }),
			'',
			['alter_foreign_key p', 'foreign_key_name_mismatch l'],
		],
		[
			'replaces it',
			toR({ onDelete: 'CASCADE' }),
			toR({ onDelete: 'CASCADE' }),
			'',
			// The next comparison reads the name.
			['alter_foreign_key p'],
		],
		[
			'validates it',
			toR(),
			toR(),
			' NOT VALID',
			[
				'foreign_key_name_mismatch l',
				'validate_constraint l',
				'validate_constraint p',
			],
		],
	])(
		'reports the name of the key of a partition when its parent %s',
		async (_label, parent, leaf, clause, expected) => {
			const { prepared, compare } = await partitioned(
				[parent],
				[underName('leaf_fk', leaf)],
			);
			const target = quoteIdent(prepared.schema);
			await sql(
				prepared,
				`ALTER TABLE ${target}.p DROP CONSTRAINT fk_l_ref;
				 ALTER TABLE ${target}.p ADD CONSTRAINT fk_l_ref FOREIGN KEY (ref) REFERENCES ${target}.r (id)${clause}`,
			);
			const { diff, kinds } = await compare();
			expect(kinds).toEqual(expected);
			await runAll(
				prepared,
				renderMigrationSQL(diff, { includeDestructive: true }),
			);
			const [left, ...others] = (await compare()).diff.changes;
			expect([left?.kind, others]).toEqual(['foreign_key_name_mismatch', []]);
			await sql(prepared, left?.meta?.repair as string);
			expect((await compare()).kinds).toEqual([]);
		},
	);

	it('compares the inherited key of the declared name rather than another one of the partition', async () => {
		const { prepared, compare } = await partitioned(
			[toR()],
			[underName('fk_l_ref', toR())],
		);
		const target = quoteIdent(prepared.schema);
		await sql(
			prepared,
			`ALTER TABLE ${target}.l ADD CONSTRAINT local_fk FOREIGN KEY (ref) REFERENCES ${target}.r (id) ON DELETE CASCADE`,
		);
		expect((await compare()).kinds).toEqual([]);
	});

	it('adds no key to a partition under the name of the one that its parent gets', async () => {
		const { prepared, compare, leafKeys } = await partitioned(
			[underName('new_fk', toR())],
			[underName('new_fk', toR({ onDelete: 'CASCADE' }))],
		);
		await sql(
			prepared,
			`ALTER TABLE ${quoteIdent(prepared.schema)}.p DROP CONSTRAINT fk_l_ref`,
		);
		const { diff, kinds } = await compare();
		expect(kinds).toEqual(['add_foreign_key p', 'foreign_key_name_taken l']);
		expect(diff.changes.find(({ table }) => table === 'l')?.details).toBe(
			'foreign key new_fk on l: it cannot be added, because the partition gets a foreign key named new_fk from its parent; declare another name for one of them, then compare again',
		);
		await runAll(prepared, renderMigrationSQL(diff));
		expect(await leafKeys()).toEqual([
			{ name: 'new_fk', inherited: true, deferrable: false, action: 'a' },
		]);
		expect((await compare()).kinds).toEqual(['foreign_key_name_taken l']);
	});

	const byId = (extra: Partial<ForeignKeyIR> = {}): ForeignKeyIR => ({
		columns: ['id'],
		references: { table: 'r', columns: ['id'] },
		...extra,
	});

	it('adds a key to a partition under the name of the one that its parent gets on other columns', async () => {
		const { prepared, compare, leafKeys } = await partitioned(
			[underName('new_fk', toR())],
			[underName('new_fk', byId())],
		);
		await sql(
			prepared,
			`ALTER TABLE ${quoteIdent(prepared.schema)}.p DROP CONSTRAINT fk_l_ref`,
		);
		const { diff, kinds } = await compare();
		expect(kinds).toEqual(['add_foreign_key l', 'add_foreign_key p']);
		await runAll(prepared, renderMigrationSQL(diff));
		// PostgreSQL gives the copy of the parent's key another name.
		expect(await leafKeys()).toEqual([
			expect.objectContaining({ name: 'new_fk', inherited: false }),
			expect.objectContaining({ inherited: true }),
		]);
		expect((await compare()).kinds).toEqual([]);
	});

	it('adds a key to a partition when the name is taken on its parent only', async () => {
		const { prepared, compare, leafKeys } = await partitioned(
			[toR(), underName('new_fk', byId())],
			[underName('new_fk', byId({ onDelete: 'CASCADE' }))],
			'new_fk',
		);
		const { diff, kinds } = await compare();
		expect(kinds).toEqual(['add_foreign_key l', 'foreign_key_name_taken p']);
		await runAll(prepared, renderMigrationSQL(diff));
		expect(await leafKeys()).toEqual([
			{ name: 'fk_l_ref', inherited: true, deferrable: false, action: 'a' },
			{ name: 'new_fk', inherited: false, deferrable: false, action: 'c' },
		]);
		expect((await compare()).kinds).toEqual(['foreign_key_name_taken p']);
	});

	it('says nothing about a partition that has the declared key when another of its parent changes', async () => {
		const { prepared, compare } = await partitioned(
			[underName('a_fk', toR({ deferrable: true }))],
			[underName('z_fk', toR({ deferrable: true }))],
		);
		const target = quoteIdent(prepared.schema);
		await sql(
			prepared,
			`ALTER TABLE ${target}.p DROP CONSTRAINT fk_l_ref;
			 ALTER TABLE ${target}.p ADD CONSTRAINT a_fk FOREIGN KEY (ref) REFERENCES ${target}.r (id);
			 ALTER TABLE ${target}.p ADD CONSTRAINT z_fk FOREIGN KEY (ref) REFERENCES ${target}.r (id) DEFERRABLE`,
		);
		const { diff, kinds } = await compare();
		expect(kinds).toEqual(['alter_foreign_key p']);
		await runAll(prepared, renderMigrationSQL(diff));
		expect((await compare()).kinds).toEqual([]);
	});

	it.each([
		['z_fk', 'z_fk', 'a_fk'],
		['a_fk', 'leaf_fk', 'z_fk'],
	])(
		'leaves the name of a partition to the next comparison when its parent changes %s of two alike keys and it declares %s',
		async (changed, declaredName, kept) => {
			const { prepared, compare, leafKeys } = await partitioned(
				[underName(changed, toR({ onDelete: 'CASCADE' }))],
				[underName(declaredName, toR())],
			);
			const target = quoteIdent(prepared.schema);
			const key = `FOREIGN KEY (ref) REFERENCES ${target}.r (id)`;
			await sql(
				prepared,
				`ALTER TABLE ${target}.p DROP CONSTRAINT fk_l_ref;
			 ALTER TABLE ${target}.p ADD CONSTRAINT a_fk ${key};
			 ALTER TABLE ${target}.p ADD CONSTRAINT z_fk ${key}`,
			);
			const { diff, kinds } = await compare();
			expect(kinds).toEqual(['alter_foreign_key p']);
			await runAll(
				prepared,
				renderMigrationSQL(diff, { includeDestructive: true }),
			);
			expect(await leafKeys()).toEqual([
				{
					name: 'a_fk',
					inherited: true,
					deferrable: false,
					action: kept === 'a_fk' ? 'a' : 'c',
				},
				{
					name: 'z_fk',
					inherited: true,
					deferrable: false,
					action: kept === 'z_fk' ? 'a' : 'c',
				},
			]);
			const next = (await compare()).diff.changes;
			expect(next).toMatchObject([
				{ kind: 'foreign_key_name_mismatch', table: 'l' },
			]);
			expect(next[0]?.details).toContain(
				`it is named ${kept}, not ${declaredName}`,
			);
		},
	);

	it.each(['', ' NOT VALID'])(
		'validates the key of the declared name on a partition beside another one:%s',
		async (other) => {
			const { prepared, compare } = await partitioned(
				[underName('z_fk', toR())],
				[underName('z_fk', toR())],
			);
			const target = quoteIdent(prepared.schema);
			const key = `FOREIGN KEY (ref) REFERENCES ${target}.r (id)`;
			await sql(
				prepared,
				`ALTER TABLE ${target}.p DROP CONSTRAINT fk_l_ref;
				 ALTER TABLE ${target}.p ADD CONSTRAINT a_fk ${key}${other};
				 ALTER TABLE ${target}.p ADD CONSTRAINT z_fk ${key} NOT VALID`,
			);
			const { diff, kinds } = await compare();
			expect(kinds).toEqual(['validate_constraint l', 'validate_constraint p']);
			expect([...renderMigrationSQL(diff)].sort()).toEqual([
				`ALTER TABLE ${target}."l" VALIDATE CONSTRAINT "z_fk";`,
				`ALTER TABLE ${target}."p" VALIDATE CONSTRAINT "z_fk";`,
			]);
			await runAll(prepared, renderMigrationSQL(diff));
			expect((await compare()).kinds).toEqual([]);
		},
	);

	it('adds no key under a name that the removed key of one of two ancestors may not free', async () => {
		const { prepared, compare } = await partitioned(
			[],
			[toR({ deferrable: true })],
			'parent_fk',
		);
		const target = quoteIdent(prepared.schema);
		await sql(
			prepared,
			`ALTER TABLE ${target}.p DETACH PARTITION ${target}.l;
			 ALTER TABLE ${target}.l DROP CONSTRAINT fk_l_ref;
			 CREATE TABLE ${target}.m PARTITION OF ${target}.p FOR VALUES FROM (0) TO (5) PARTITION BY RANGE (id);
			 ALTER TABLE ${target}.m ADD CONSTRAINT fk_l_ref FOREIGN KEY (ref) REFERENCES ${target}.r (id);
			 ALTER TABLE ${target}.m ATTACH PARTITION ${target}.l FOR VALUES FROM (0) TO (5)`,
		);
		const { diff, kinds } = await compare();
		expect(kinds).toEqual(['drop_foreign_key p', 'foreign_key_name_taken l']);
		await runAll(
			prepared,
			renderMigrationSQL(diff, { includeDestructive: true }),
		);
		expect((await compare()).kinds).toEqual(['foreign_key_name_taken l']);
	});

	it('takes the names that a hand-built database side gives its keys', () => {
		const physical = (
			mode: 'logical' | 'physical',
			keys: readonly ForeignKeyIR[],
		) =>
			createPgPhysicalModel({
				mode,
				schema: 'hr',
				model: modelOf([parentTable, childTable(keys)]),
			});
		const live = (name: string, extra: Partial<ForeignKeyIR> = {}) =>
			toParent('parent_id', { name, ...extra });
		expect(
			compareSchemata(
				physical('logical', named('a_fk', { onDelete: 'CASCADE' })()),
				physical('physical', [
					live('a_fk', { onDelete: 'CASCADE' }),
					live('z_fk'),
				]),
			).changes,
		).toEqual([]);
		// The other names of the table were not read.
		expect(
			compareSchemata(
				physical('logical', named('declared_fk')()),
				physical('physical', [
					live('a_fk'),
					live('b_fk'),
					live('z_fk', { onDelete: 'CASCADE' }),
				]),
			).changes.map(({ details }) => details),
		).toEqual([
			'foreign key declared_fk on fk_child: several foreign keys, a_fk, b_fk, z_fk, have its columns and its reference, none has its name, and they differ (a_fk → z_fk: ON DELETE NO ACTION → ON DELETE CASCADE); check that no other constraint of the table has that name, rename the right one, then compare again',
		]);
		const diff = compareSchemata(
			physical('logical', named('declared_fk')()),
			physical('physical', [live('manual_fk', { notValid: true })]),
		);
		expect(diff.changes.map(({ kind }) => kind)).toEqual([
			'foreign_key_name_mismatch',
			'validate_constraint',
		]);
		expect(renderMigrationSQL(diff)).toEqual([
			'ALTER TABLE "hr"."fk_child" VALIDATE CONSTRAINT "manual_fk";',
		]);
	});
});

describe('temporal foreign keys', { concurrent: false }, () => {
	const plain = (): ForeignKeyIR => ({
		columns: ['room', 'held'],
		references: { table: 'fk_room', columns: ['id', 'held'] },
	});
	const details = (name: string) =>
		`foreign key ${name} on fk_child: it is temporal (PERIOD); dbsp cannot declare it and does not plan its removal`;

	it('reports an undeclared key and plans no removal of it', async () => {
		const prepared = await handWritten([
			{ name: 'manual_fk', clause: TEMPORAL },
		]);
		const before = await foreignKeys(prepared);
		const diff = await compared(prepared, removeAll);
		expect(diff.changes).toMatchObject([
			{
				kind: 'undeclared_temporal_foreign_key',
				table: 'fk_child',
				destructive: false,
				details: details('manual_fk'),
			},
		]);
		expect([up(diff), down(diff)]).toEqual([[], []]);
		expect(await foreignKeys(prepared)).toEqual(before);
	});

	it('refuses to render a plain declaration on the columns of a temporal key', async () => {
		const prepared = await handWritten([
			{ name: 'manual_fk', clause: TEMPORAL },
		]);
		const diff = await compared(prepared, () => [plain()]);
		expect(diff.changes.map(({ kind }) => kind)).toEqual(['alter_foreign_key']);
		const message =
			'Cannot change foreign key manual_fk on fk_child: it uses PERIOD, which dbsp cannot render';
		expect(() => up(diff)).toThrow(message);
		expect(() => down(diff)).toThrow(message);
	});

	it.each([
		['before', 'a_fk'],
		['after', 'z_fk'],
	])(
		'compares the ordinary key when its name sorts %s that of the temporal one',
		async (_label, name) => {
			const prepared = await handWritten([
				{ name: 'manual_fk', clause: TEMPORAL },
			]);
			await sql(
				prepared,
				`ALTER TABLE ${child(prepared)} ADD CONSTRAINT ${name} FOREIGN KEY (room, held) REFERENCES "${prepared.schema}".fk_room (id, held) ON DELETE CASCADE`,
			);
			const diff = await compared(prepared, () => [plain()]);
			expect(diff.changes.map(({ kind, details }) => [kind, details])).toEqual([
				[
					'alter_foreign_key',
					'Alter FK (room, held) — ON DELETE CASCADE → ON DELETE NO ACTION',
				],
				['undeclared_temporal_foreign_key', details('manual_fk')],
			]);
			expect(up(diff)).toEqual([
				`ALTER TABLE ${child(prepared)} DROP CONSTRAINT "${name}", ADD CONSTRAINT "${name}" FOREIGN KEY ("room", "held") REFERENCES "${prepared.schema}"."fk_room" ("id", "held");`,
			]);
		},
	);

	it('throws, naming the key, for the snapshot and its migration to an empty schema', async () => {
		const prepared = await handWritten([
			{ name: 'manual\nf\u202ek', clause: TEMPORAL },
		]);
		const target = fixtures.schemaName();
		await createSchema(target);
		const adapter = createPgAdapter(prepared.pool);
		const live = await adapter.introspect({ schema: prepared.schema });
		expect(live.warnings).toContain(
			'Foreign key "manual\\nf\\u202ek" on table "fk_child" is temporal (PERIOD), which a schema cannot declare and generateDDL does not recreate',
		);
		const desired = createPgPhysicalModel({
			mode: 'physical',
			schema: target,
			model: live,
		});
		expect(() => generateDDL(desired)).toThrow(
			'generateDDL cannot recreate a temporal foreign key (PERIOD): "manual\\nf\\u202ek" on table "fk_child"',
		);
		const diff = await comparePgDatabaseSchema(adapter, desired);
		expect(() => up(diff)).toThrow(
			'Cannot render foreign key manual\\nf\\u202ek on fk_child: it uses PERIOD, which dbsp cannot render',
		);
	});

	it('leaves the key out of the counts of a managed run and warns in verify', async () => {
		const prepared = await fixtures.prepared('');
		const tables = (extra: TableIR['columns'] = []): readonly TableIR[] => {
			const base = childTable([]);
			return [
				parentTable,
				{
					...base,
					columns: [
						...base.columns,
						{ name: 'room', type: 'int4range', nullable: true },
						{ name: 'held', type: 'daterange', nullable: true },
						...extra,
					],
				},
			];
		};
		await declare(prepared, tables());
		migrate(prepared);
		const rooms = fixtures.schemaName();
		await createSchema(rooms);
		await sql(
			prepared,
			`CREATE TABLE "${rooms}".fk_room (id int4range, held daterange, PRIMARY KEY (id, held WITHOUT OVERLAPS));
			 ALTER TABLE ${child(prepared)} ADD CONSTRAINT "manual\nfk" FOREIGN KEY (room, PERIOD held) REFERENCES "${rooms}".fk_room (id, PERIOD held)`,
		);
		const verified = verify(prepared);
		expect(verified.status, verified.output).toBe(0);
		expect(json(verified).issues).toEqual([
			{
				severity: 'warning',
				type: 'fk_temporal_undeclared',
				table: 'fk_child',
				message: details('manual\nfk'),
			},
		]);
		const text = verify(prepared, false);
		expect(text.status, text.output).toBe(0);
		expect(text.stdout).toContain(
			`1 warning(s):\n   ${details('manual\\nfk')}`,
		);
		await expect(
			migratePg(
				prepared.pool,
				{
					physical: createPgPhysicalModel({
						mode: 'logical',
						schema: prepared.schema,
						model: modelOf(tables()),
					}),
				},
				{ mode: 'check' },
			),
		).resolves.toEqual({ kind: 'no-drift' });
		await declare(
			prepared,
			tables([{ name: 'note', type: 'integer', nullable: true }]),
		);
		const applied = apply(prepared, ['--dry-run']);
		expect(applied.status, applied.output).toBe(0);
		expect(applied.stdout).toContain('ADD COLUMN \\"note\\"');
		expect(applied.stdout).not.toContain('manual');
	});
});

describe('dbsp apply on a removed or changed foreign key', {
	concurrent: false,
}, () => {
	const guardian = { ...parentTable, name: 'fk_guardian' };
	const composite = (columns: string[], references: string[]) => ({
		columns,
		references: { table: 'fk_pair', columns: references },
	});
	const pair: TableIR = {
		name: 'fk_pair',
		columns: [
			{ name: 'a', type: 'integer', nullable: false },
			{ name: 'b', type: 'integer', nullable: false },
		],
		primaryKey: ['a', 'b'],
		foreignKeys: [],
		indexes: [],
	};

	/** Every dbsp row of the schema and of the database-wide ledger, to show that a refusal records nothing. */
	async function ledger(prepared: Prepared) {
		const { rows: tables } = await prepared.pool.query<{ name: string }>(
			`SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_catalog.pg_tables
			  WHERE schemaname IN ($1, 'dbsp_meta') AND tablename LIKE 'dbsp%' ORDER BY 1`,
			[prepared.schema],
		);
		expect(tables).not.toEqual([]);
		return Promise.all(
			tables.map(async ({ name }) => ({
				name,
				rows: (
					await prepared.pool.query(
						`SELECT t::text AS row FROM ${name} t ORDER BY 1`,
					)
				).rows,
			})),
		);
	}

	it.each([
		['a removed foreign key', toParent('parent_id'), [], 'remove', 'manual_fk'],
		[
			'a changed action',
			toParent('parent_id'),
			[toParent('parent_id', { onDelete: 'CASCADE' })],
			'replace',
			DECLARED,
		],
		[
			'a changed referenced table',
			toParent('parent_id'),
			[
				toParent('parent_id', {
					references: { table: 'fk_guardian', columns: ['id'] },
				}),
			],
			'remove',
			'manual_fk',
		],
		[
			'column pairs in another order',
			composite(['parent_id', 'other_id'], ['a', 'b']),
			[composite(['other_id', 'parent_id'], ['b', 'a'])],
			'remove',
			'manual_fk',
		],
	])(
		'refuses to remove or replace a foreign key through apply: %s',
		async (_label, initial, declared, verb, name) => {
			const prepared = await fixtures.prepared('');
			await declare(prepared, [
				parentTable,
				guardian,
				pair,
				childTable([initial]),
			]);
			migrate(prepared);
			const [created] = await foreignKeys(prepared);
			if (created?.name !== name)
				await sql(
					prepared,
					`ALTER TABLE ${child(prepared)} RENAME CONSTRAINT ${created?.name} TO ${name}`,
				);
			const before = {
				foreignKeys: await foreignKeys(prepared),
				definitions: await definitions(prepared),
				ledger: await ledger(prepared),
			};
			expect(before.foreignKeys.map((key) => key.name)).toEqual([name]);
			const target = childTable(declared);
			await declare(prepared, [
				parentTable,
				guardian,
				pair,
				{
					...target,
					columns: [
						...target.columns,
						{ name: 'note', type: 'integer', nullable: true },
					],
				},
			]);
			const refused = apply(prepared);
			expect(refused.status, refused.output).toBe(29);
			expect(json(refused).error).toBe(
				`generator planning refuses to ${verb} foreign key "${name}" on table "fk_child": dbsp apply cannot do it; run a reviewed manual migration for it, then plan again`,
			);
			expect({
				foreignKeys: await foreignKeys(prepared),
				definitions: await definitions(prepared),
				ledger: await ledger(prepared),
			}).toEqual(before);
			expect(
				(
					await prepared.pool.query(
						`SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = $1::regclass AND attname = 'note'`,
						[child(prepared)],
					)
				).rows,
			).toEqual([]);
		},
	);

	it.each([...COMPOSITE_FOREIGN_KEY_CASES, ...SINGLE_COLUMN_FOREIGN_KEY_CASES])(
		'copies $title through generateDDL of a snapshot (#319)',
		async (key) => {
			const pool = await getTestPool();
			const source = fixtures.schemaName();
			const target = fixtures.schemaName();
			await createSchema(source);
			await createSchema(target);
			await createForeignKeySource(pool, source, key);
			const snapshot = await createPgAdapter(pool).introspect({
				schema: source,
			});
			const statements = generateDDL(
				createPgPhysicalModel({
					mode: 'logical',
					model: snapshot,
					schema: target,
				}),
			);
			for (const statement of statements) await pool.query(statement);
			expect(await readForeignKeys(pool, target)).toEqual([
				{
					table: 'child',
					name: 'k',
					definition: key.definition,
					references: target,
				},
			]);
		},
	);
});
