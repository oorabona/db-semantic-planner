/**
 * A managed live foreign key's catalogue state (NOT VALID, NOT ENFORCED, its
 * name, a reference naming the schema) driven through `dbsp verify`,
 * `dbsp apply` and the GUI's live comparison.
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
	generateMigrationSQL,
	migratePgInternal,
} from '@dbsp/adapter-pgsql/internal';
import { ModelIRImpl } from '@dbsp/core';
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

/** `dbsp verify` JSON without the image's undeclared extensions, which every run reports. */
function verified(result: { stdout: string; output: string }) {
	const parsed = json(result);
	return {
		...parsed,
		issues: parsed.issues.filter(
			(issue: { type: string }) => issue.type !== 'missing_extension',
		),
	};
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
	const match = /(?:then run|rename it with) (ALTER TABLE .*)$/u.exec(detail);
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
		expect(verified(verifiedResult)).toMatchObject({ valid: true, issues: [] });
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
		expect(verified(verifiedResult)).toMatchObject({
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

	it('refuses an alter of a renamed NOT VALID foreign key whose declared name a CHECK holds', async () => {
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
		const details = `foreign key renamed_fk on fk_child: it is named renamed_fk, not ${DECLARED}; rename it with ALTER TABLE ${child(prepared)} RENAME CONSTRAINT "renamed_fk" TO ${quoteIdent(DECLARED)}`;

		const gui = await guiDiff(prepared);
		expect(gui.changes.filter((change) => change.table === 'fk_child')).toEqual(
			[
				expect.objectContaining({
					kind: 'foreign_key_name_mismatch',
					details,
				}),
				expect.objectContaining({ kind: 'drop_check_constraint' }),
			],
		);
		expect(gui.upSQL).toEqual([]);

		const applied = apply(prepared);
		expect(applied.status, applied.output).toBe(29);
		expect(json(applied)).toEqual({
			outcome: 'apply-failed',
			error: `generator planning refuses ${details}`,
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
			`Named foreign key replacement is not supported on fk_child: "${DECLARED}"`,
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
				/replacement.*fk_child.*fk_fk_child_parent_id/i,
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

	it('keeps the name mismatch diagnostic ahead of a named FK replacement', async () => {
		const prepared = await recordedNotValid();
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} RENAME CONSTRAINT ${quoteIdent(DECLARED)} TO actual_fk`,
		);
		await writeFile(
			prepared.schemaFile,
			`
import { ref, schema } from '@dbsp/core';
export default schema({
  fk_parent: { id: { type: 'integer', primaryKey: true } },
  fk_child: {
    id: { type: 'integer', primaryKey: true },
    parent_id: ref('fk_parent', { name: '${DECLARED}', nullable: true, onDelete: 'CASCADE' }),
    other_id: { type: 'integer', nullable: true },
  },
});
`,
		);
		const result = verify(prepared);
		expect(result.status, result.output).toBe(1);
		expect(json(result)).toMatchObject({
			valid: false,
			issues: expect.arrayContaining([
				{
					severity: 'error',
					type: 'fk_name_mismatch',
					table: 'fk_child',
					message: expect.stringContaining(
						`RENAME CONSTRAINT "actual_fk" TO "${DECLARED}"`,
					),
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

	it('reports a renamed NOT VALID foreign key and validates it after the rename it prints', async () => {
		const prepared = await recordedNotValid();
		const live = 'renamed "fk\\';
		await sql(
			prepared,
			`ALTER TABLE ${child(prepared)} RENAME CONSTRAINT ${quoteIdent(DECLARED)} TO ${quoteIdent(live)}`,
		);
		const [before] = await foreignKeys(prepared);
		await declare(prepared, [parentTable, childTable([toParent('parent_id')])]);
		const details = `foreign key ${live} on fk_child: it is named ${live}, not ${DECLARED}; rename it with ALTER TABLE ${child(prepared)} RENAME CONSTRAINT ${quoteIdent(live)} TO ${quoteIdent(DECLARED)}`;

		const verifiedResult = verify(prepared);
		expect(verifiedResult.status, verifiedResult.output).toBe(1);
		expect(verified(verifiedResult)).toMatchObject({
			valid: false,
			issues: [
				{
					severity: 'error',
					type: 'fk_name_mismatch',
					table: 'fk_child',
					message: details,
				},
			],
		});
		const text = verify(prepared, false);
		expect(text.status, text.output).toBe(1);
		// Text output escapes the backslash; the JSON message above is exact.
		const escaped = 'renamed "fk\\\\';
		expect(text.stdout).toContain(
			`foreign key ${escaped} on fk_child: it is named ${escaped}, not ${DECLARED}; rename it with ALTER TABLE ${child(prepared)} RENAME CONSTRAINT "renamed ""fk\\\\" TO ${quoteIdent(DECLARED)}`,
		);
		expect(text.stdout).not.toContain(details);

		const refused = apply(prepared);
		expect(refused.status, refused.output).toBe(29);
		const error = json(refused).error as string;
		expect(error).toBe(`generator planning refuses ${details}`);

		await sql(prepared, repairOf(error));
		const applied = apply(prepared);
		expect(applied.status, applied.output).toBe(0);
		expect(json(applied)).toMatchObject({ outcome: 'completed' });
		expect(await foreignKeys(prepared)).toEqual([
			{ name: DECLARED, oid: before?.oid, validated: true, enforced: true },
		]);
		const again = apply(prepared);
		expect(json(again)).toMatchObject(NO_DRIFT);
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
		await sql(prepared, repairOf(json(refused).error as string));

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
			const result = verified(verifiedResult);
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
			expect(verified(verifiedResult)).toMatchObject({ valid: true });
			await expect(
				migratePgInternal(prepared.pool, modelOf(declared), {
					schema: prepared.schema,
					mode: 'check',
				}),
			).resolves.toEqual({ kind: 'no-drift' });
		});
	});
});
