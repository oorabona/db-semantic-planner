import {
	escapeDiagnosticText,
	type PgMigrateRefusal,
	PgMigrateRefusalError,
	type PgMigrateResult,
	PgSchemaBindingError,
} from '@dbsp/adapter-pgsql';
import { ModelIRImpl } from '@dbsp/core';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	exitCodeForMigrateOutcome,
	formatMigrateHuman,
	formatMigrateJson,
	MIGRATE_OUTCOME_CONTRACT,
	type MigrateDeps,
	type MigrateResult,
	migrateCommand,
	runMigrate,
} from './migrate.js';

const model = new ModelIRImpl(new Map(), new Map(), new Map());
const loaded = { definition: {}, model, tableNames: [] };
const db = 'postgres://operator:top-secret@localhost:5432/example';

function dependencies(overrides: Partial<MigrateDeps> = {}) {
	const pool = new pg.Pool();
	const end = vi.spyOn(pool, 'end').mockResolvedValue(undefined);
	return {
		pool,
		end,
		loadSchema: vi.fn().mockResolvedValue(loaded),
		createDbConnection: vi.fn().mockResolvedValue({ pool }),
		migrate: vi.fn(),
		...overrides,
	};
}

async function migrate(
	result: PgMigrateResult,
	overrides: Partial<MigrateDeps> = {},
	options: Record<string, unknown> = {},
) {
	const deps = dependencies({
		migrate: vi.fn().mockResolvedValue(result),
		...overrides,
	});
	const value = await runMigrate('schema.ts', { db, ...options }, deps);
	return { deps, value };
}

afterEach(() => vi.restoreAllMocks());

describe('dbsp migrate outcomes', () => {
	it.each([
		['no-drift', { kind: 'no-drift', applied: [] }, 0],
		[
			'no-drift',
			{
				kind: 'no-drift',
				applied: [],
				ledgerMaintenance: {
					rerecordedIndexes: [{ table: 'accounts', index: 'idx_accounts_a' }],
					unprovedIndexes: [
						{
							table: 'accounts',
							index: 'idx_accounts_b',
							reason: 'its definition differs from its declaration',
						},
					],
				},
			},
			0,
		],
		['applied', { kind: 'applied', applied: ['create-table'] }, 0],
		[
			'partially-applied',
			{
				kind: 'partially-applied',
				completedStepKeys: ['step:one'],
				notStartedStepKeys: ['step:two'],
				detail: 'step failed',
			},
			11,
		],
		[
			'transport-ambiguous',
			{ kind: 'transport-ambiguous', detail: 'lost reply' },
			65,
		],
	] as const)(
		'%s maps every converge result to its contract',
		async (outcome, result, exitCode) => {
			const { value } = await migrate(result);
			expect(value.outcome).toBe(outcome);
			expect(value.exitCode).toBe(exitCode);
			expect(formatMigrateJson(value, db)).toMatchObject({
				outcome,
				exitCode,
				schema: 'public',
			});
			if ('ledgerMaintenance' in result) {
				expect(formatMigrateJson(value, db)).toMatchObject({
					ledgerMaintenance: result.ledgerMaintenance,
				});
				expect(formatMigrateHuman(value, db).split('\n')).toEqual([
					'no-drift: public',
					're-recorded index idx_accounts_a on accounts',
					'not re-recorded index idx_accounts_b on accounts: its definition differs from its declaration',
				]);
			}
		},
	);

	it.each([
		['invalid-options', 70],
		['unsupported-change', 74],
		['unmanaged-object', 75],
		['unmanaged-parent', 76],
		['concurrent-drift', 77],
		['ledger-absent', 71],
		['incompatible-ledger', 72],
		['unsupported-server', 73],
		['busy', 21],
		['recovery-required', 64],
		['database-read-only', 34],
		['execution-refused', 78],
		['adoption-refused', 62],
	] as const satisfies readonly (readonly [PgMigrateRefusal, number])[])(
		'%s refusal maps exhaustively',
		async (refusal, exitCode) => {
			const error = new PgMigrateRefusalError(
				refusal,
				[{ kind: 'create_index', table: 'accounts', details: 'unsafe' }],
				'database detail',
				['run:one'],
				['execution:one'],
				['run:busy'],
			);
			const { value } = await migrate(
				{ kind: 'no-drift', applied: [] },
				{ migrate: vi.fn().mockRejectedValue(error) },
			);
			expect(value.outcome).toBe(refusal);
			expect(value.exitCode).toBe(exitCode);
			expect(value.changes).toHaveLength(1);
			expect(value.runIds).toEqual(['run:one']);
		},
	);

	it('exits 75 for an index removal converge cannot prove it manages, keeping the raw index name', async () => {
		const index = 'idx_accounts\nlegacy';
		const error = new PgMigrateRefusalError(
			'unmanaged-object',
			[
				{
					kind: 'drop_index',
					table: 'accounts',
					index,
					details: 'Drop index idx_accounts\\nlegacy',
				},
			],
			'converge refuses drop_index idx_accounts\\nlegacy on accounts: dbsp does not manage it',
		);
		const { value } = await migrate(
			{ kind: 'no-drift', applied: [] },
			{ migrate: vi.fn().mockRejectedValue(error) },
		);
		expect(value.outcome).toBe('unmanaged-object');
		expect(value.exitCode).toBe(75);
		expect(value.changes).toEqual([expect.objectContaining({ index })]);
	});

	it('maps a non-refusal throw to migrate-failed and escapes its human text', async () => {
		const { value } = await migrate(
			{ kind: 'no-drift', applied: [] },
			{ migrate: vi.fn().mockRejectedValue(new Error('bad\nreply')) },
		);
		expect(value).toMatchObject({ outcome: 'migrate-failed', exitCode: 29 });
		expect(formatMigrateHuman(value, db)).toContain('bad\\nreply');
	});

	it('stops after schema loading fails', async () => {
		const deps = dependencies({
			loadSchema: vi.fn().mockRejectedValue(new Error('broken schema')),
		});
		const value = await runMigrate('schema.ts', { db }, deps);
		expect(value).toMatchObject({ outcome: 'load-failed', exitCode: 27 });
		expect(deps.createDbConnection).not.toHaveBeenCalled();
		expect(deps.migrate).not.toHaveBeenCalled();
	});

	it('refuses a physical-name collision before creating a database connection', async () => {
		const collidingModel = new ModelIRImpl(
			new Map([
				[
					'widgets',
					{
						name: 'widgets',
						columns: [
							{
								name: 'email',
								type: 'string',
								nullable: false,
								unique: true,
							},
						],
						foreignKeys: [],
						indexes: [{ name: 'widgets_email_key', columns: ['email'] }],
					},
				],
			]),
			new Map(),
			new Map(),
		);
		const deps = dependencies({
			loadSchema: vi
				.fn()
				.mockResolvedValue({ ...loaded, model: collidingModel }),
		});
		const value = await runMigrate('schema.ts', { db }, deps);
		expect(value).toMatchObject({ outcome: 'migrate-failed', exitCode: 29 });
		expect(value.error).toContain('PostgreSQL physical name collision');
		expect(deps.createDbConnection).not.toHaveBeenCalled();
		expect(deps.migrate).not.toHaveBeenCalled();
	});

	it.each(['missing', ':index', 'table:'])(
		'rejects malformed external index %s before loading',
		async (externalIndex) => {
			const deps = dependencies();
			const value = await runMigrate(
				'schema.ts',
				{ db, externalIndex: [externalIndex] },
				deps,
			);
			expect(value).toMatchObject({ outcome: 'invalid-options', exitCode: 70 });
			expect(deps.loadSchema).not.toHaveBeenCalled();
			expect(deps.createDbConnection).not.toHaveBeenCalled();
		},
	);

	it('splits external indexes at their first colon and passes schema and casing', async () => {
		const deps = dependencies({
			loadSchema: vi
				.fn()
				.mockResolvedValue({ ...loaded, dbCasing: 'snake_case' }),
			migrate: vi.fn().mockResolvedValue({ kind: 'no-drift', applied: [] }),
		});
		await runMigrate(
			'schema.ts',
			{ db, schema: 'tenant', externalIndex: ['a:b:c'] },
			deps,
		);
		expect(deps.migrate).toHaveBeenCalledWith(deps.pool, {
			physical: expect.objectContaining({ schema: 'tenant' }),
			externalIndexes: [{ table: 'a', name: 'b:c' }],
		});
	});

	it('omits absent casing and external index keys', async () => {
		const { deps } = await migrate({ kind: 'no-drift', applied: [] });
		expect(deps.migrate).toHaveBeenCalledWith(deps.pool, {
			physical: expect.objectContaining({ schema: 'public' }),
		});
	});

	it('ends the pool once after successful, refused, and thrown convergence', async () => {
		const success = await migrate({
			kind: 'applied',
			applied: ['create-table'],
		});
		expect(success.deps.end).toHaveBeenCalledTimes(1);
		const refusal = await migrate(
			{ kind: 'no-drift', applied: [] },
			{
				migrate: vi
					.fn()
					.mockRejectedValue(new PgMigrateRefusalError('busy', [])),
			},
		);
		expect(refusal.deps.end).toHaveBeenCalledTimes(1);
		const failed = await migrate(
			{ kind: 'no-drift', applied: [] },
			{ migrate: vi.fn().mockRejectedValue(new Error('database rejected')) },
		);
		expect(failed.deps.end).toHaveBeenCalledTimes(1);
	});

	it('turns successful cleanup failure into cleanup-failed but retains refusal', async () => {
		const pool = new pg.Pool();
		const end = vi
			.spyOn(pool, 'end')
			.mockRejectedValue(new Error('close failed'));
		const deps = dependencies({
			createDbConnection: vi.fn().mockResolvedValue({ pool }),
			migrate: vi
				.fn()
				.mockResolvedValue({ kind: 'applied', applied: ['create-table'] }),
		});
		const value = await runMigrate('schema.ts', { db }, deps);
		expect(value).toMatchObject({
			outcome: 'cleanup-failed',
			exitCode: 79,
			cleanupError: 'close failed',
		});
		expect(value.result).toEqual({
			kind: 'applied',
			applied: ['create-table'],
		});
		const refused = await runMigrate(
			'schema.ts',
			{ db },
			{
				...deps,
				migrate: vi
					.fn()
					.mockRejectedValue(new PgMigrateRefusalError('busy', [])),
			},
		);
		expect(refused).toMatchObject({
			outcome: 'busy',
			exitCode: 21,
			cleanupError: 'close failed',
		});
	});

	it('prints completed and not-started partial application keys as escaped text', async () => {
		const { value } = await migrate({
			kind: 'partially-applied',
			completedStepKeys: ['step:one\ntwo', 'step:three'],
			notStartedStepKeys: ['step:four', 'step:five'],
			detail: 'step failed',
		});
		expect(formatMigrateHuman(value, db)).toContain(
			'completed: step:one\\ntwo, step:three\nnot started: step:four, step:five\nstep failed',
		);

		const { value: empty } = await migrate({
			kind: 'partially-applied',
			completedStepKeys: [],
			notStartedStepKeys: [],
			detail: 'step failed',
		});
		expect(formatMigrateHuman(empty, db)).toContain(
			'completed: none\nnot started: none',
		);
	});

	it('prints cleanup convergence details before the cleanup error', async () => {
		const pool = new pg.Pool();
		vi.spyOn(pool, 'end').mockRejectedValue(new Error('close failed'));
		const deps = dependencies({
			createDbConnection: vi.fn().mockResolvedValue({ pool }),
			migrate: vi
				.fn()
				.mockResolvedValue({ kind: 'applied', applied: ['create\ntable'] }),
		});
		const value = await runMigrate('schema.ts', { db }, deps);
		expect(formatMigrateHuman(value, db)).toContain(
			'convergence: applied\ncreate\\ntable\nConnection cleanup failed: close failed',
		);
	});

	it('prints a reconcile placeholder and labeled escaped recovery run ids', async () => {
		const runIds = ['run-1', 'run;$(x) y', 'run\nid'];
		const { value } = await migrate(
			{ kind: 'no-drift', applied: [] },
			{
				migrate: vi
					.fn()
					.mockRejectedValue(
						new PgMigrateRefusalError(
							'recovery-required',
							[],
							'detail\nnext',
							runIds,
						),
					),
			},
		);
		const text = formatMigrateHuman(value, db);
		const reconcileLines = text
			.split('\n')
			.filter((line) => line.startsWith('dbsp reconcile'));
		expect(reconcileLines).toEqual(['dbsp reconcile --db <database> <run-id>']);
		for (const runId of runIds) {
			expect(reconcileLines[0]).not.toContain(runId);
			expect(text.split('\n')).toContain(
				`run id: ${escapeDiagnosticText(runId)}`,
			);
		}
		expect(text).toContain('detail\\nnext');
	});

	it('defers execution-id ownership guidance to the adapter detail', async () => {
		const executionId = 'execution:one';
		const executionIds = [executionId];
		const detail =
			'converge found live ledger reservations; journal attribution for execution execution:one could not be read (SQLSTATE 42501); the journal owner must resolve it';
		const { value } = await migrate(
			{ kind: 'no-drift', applied: [] },
			{
				migrate: vi
					.fn()
					.mockRejectedValue(
						new PgMigrateRefusalError(
							'recovery-required',
							[],
							detail,
							undefined,
							executionIds,
						),
					),
			},
		);
		const lines = formatMigrateHuman(value, db).split('\n');
		expect(lines.some((line) => line.startsWith('dbsp reconcile'))).toBe(false);
		expect(lines).toEqual([
			'recovery-required: public',
			detail,
			`execution id: ${escapeDiagnosticText(executionId)}`,
			'no dbsp command resolves a claim by execution id; the owner named in the detail above must resolve these claims',
		]);
		expect(lines.join('\n')).toContain('journal owner must resolve it');
		expect(lines.join('\n')).not.toContain('ledger owner');
	});

	it('prints busy-only recovery guidance without a reconcile command', async () => {
		const busyRunIds = ['run:busy\nnext', 'run:still-busy'];
		const { value } = await migrate(
			{ kind: 'no-drift', applied: [] },
			{
				migrate: vi
					.fn()
					.mockRejectedValue(
						new PgMigrateRefusalError(
							'recovery-required',
							[],
							undefined,
							undefined,
							undefined,
							busyRunIds,
						),
					),
			},
		);
		const lines = formatMigrateHuman(value, db).split('\n');
		expect(lines.some((line) => line.startsWith('dbsp reconcile'))).toBe(false);
		for (const busyRunId of busyRunIds)
			expect(lines).toContain(
				`busy run id: ${escapeDiagnosticText(busyRunId)}`,
			);
		expect(lines).toContain('these runs are still executing; retry later');
	});

	it('orders all recovery guidance by actionable identifier type', async () => {
		const runIds = ['run:one'];
		const executionIds = ['execution:one'];
		const busyRunIds = ['run:busy'];
		const { value } = await migrate(
			{ kind: 'no-drift', applied: [] },
			{
				migrate: vi
					.fn()
					.mockRejectedValue(
						new PgMigrateRefusalError(
							'recovery-required',
							[],
							undefined,
							runIds,
							executionIds,
							busyRunIds,
						),
					),
			},
		);
		expect(formatMigrateHuman(value, db).split('\n')).toEqual([
			'recovery-required: public',
			'dbsp reconcile --db <database> <run-id>',
			'run id: run:one',
			'busy run id: run:busy',
			'these runs are still executing; retry later',
			'execution id: execution:one',
			'no dbsp command resolves a claim by execution id; the owner named in the detail above must resolve these claims',
		]);
	});

	it.each([
		[
			'applied',
			(entries: readonly string[]): MigrateResult => ({
				outcome: 'applied',
				exitCode: 0,
				schema: 'public',
				schemaFile: 'schema.ts',
				applied: entries,
			}),
			'entry:',
		],
		[
			'changes',
			(entries: readonly string[]): MigrateResult => ({
				outcome: 'unsupported-change',
				exitCode: 74,
				schema: 'public',
				schemaFile: 'schema.ts',
				changes: entries.map((details) => ({ kind: 'create_index', details })),
			}),
			'{"kind":"create_index","details":"entry:',
		],
		[
			'runIds',
			(entries: readonly string[]): MigrateResult => ({
				outcome: 'recovery-required',
				exitCode: 64,
				schema: 'public',
				schemaFile: 'schema.ts',
				runIds: entries,
			}),
			'run id: entry:',
		],
		[
			'busyRunIds',
			(entries: readonly string[]): MigrateResult => ({
				outcome: 'recovery-required',
				exitCode: 64,
				schema: 'public',
				schemaFile: 'schema.ts',
				busyRunIds: entries,
			}),
			'busy run id: entry:',
		],
		[
			'executionIds',
			(entries: readonly string[]): MigrateResult => ({
				outcome: 'recovery-required',
				exitCode: 64,
				schema: 'public',
				schemaFile: 'schema.ts',
				executionIds: entries,
			}),
			'execution id: entry:',
		],
		[
			'result.applied',
			(entries: readonly string[]): MigrateResult => ({
				outcome: 'cleanup-failed',
				exitCode: 79,
				schema: 'public',
				schemaFile: 'schema.ts',
				result: { kind: 'applied', applied: entries },
			}),
			'entry:',
		],
	] as const)(
		'renders 200,000 %s entries without expanding a push call',
		(source, createResult, entryPrefix) => {
			const entries = Array.from(
				{ length: 200_000 },
				(_, index) => `entry:${index}`,
			);
			const renderedEntries = formatMigrateHuman(createResult(entries), db)
				.split('\n')
				.filter((line) => line.startsWith(entryPrefix));
			expect(renderedEntries, `${source} entries`).toHaveLength(entries.length);
		},
	);

	it('documents external index operands and syntax errors in help', () => {
		const write = vi
			.spyOn(process.stdout, 'write')
			.mockImplementation(() => true);
		migrateCommand.outputHelp();
		const help = write.mock.calls.map(([text]) => String(text)).join('');
		const singleLineHelp = help.replace(/\s+/g, ' ');
		expect(singleLineHelp).toContain(
			'drops NOT NULL on eligible managed columns',
		);
		expect(singleLineHelp).toContain(
			'SQLite checks by default and writes with --apply.',
		);
		expect(singleLineHelp).toContain(
			'SQLite outcomes: no-drift (0), applied (0), would-apply (2), failed (1).',
		);
		expect(singleLineHelp).toContain(
			'applied (0): admitted changes, adoptions, or index operations applied',
		);
		expect(help).toContain('--external-index <model-table:index>');
		expect(help).toMatch(/the table\s+is the model name/);
		expect(help).toContain(
			'Command-line syntax errors (an unknown option, a missing --db or schema file) exit 1 with { status, error } under --format json, as for every dbsp command.',
		);
		expect(help).toContain(
			'invalid-options (70): an --external-index or --format value is malformed, or migratePg refused its arguments',
		);
	});

	it('collects external index operands in order', () => {
		migrateCommand.parseOptions([
			'--external-index',
			'users:users_email_idx',
			'--external-index',
			'orders:orders_number_idx',
			'--external-index',
			'audit:audit_event_idx',
		]);
		expect(migrateCommand.opts().externalIndex).toEqual([
			'users:users_email_idx',
			'orders:orders_number_idx',
			'audit:audit_event_idx',
		]);
	});

	it('redacts both URL and authority password from all renderer diagnostic fields', async () => {
		const { value } = await migrate(
			{ kind: 'no-drift', applied: [] },
			{ migrate: vi.fn().mockRejectedValue(new Error(`${db} top-secret`)) },
		);
		for (const rendered of [
			JSON.stringify(formatMigrateJson(value, db)),
			formatMigrateHuman(value, db),
		]) {
			expect(rendered).not.toContain(db);
			expect(rendered).not.toContain('top-secret');
			expect(rendered).toContain('<redacted>');
		}
	});

	it('redacts the refusal of another schema, and keeps its lines', async () => {
		const boundTo = {
			schema: 'hr',
			uses: [
				{ table: 'top-secret', default: 'n', objects: ['function hr.f()'] },
			],
		};
		const { value } = await migrate(
			{ kind: 'no-drift', applied: [] },
			{
				migrate: vi
					.fn()
					.mockRejectedValue(
						new PgSchemaBindingError(boundTo, boundTo.uses, 'hr2'),
					),
			},
		);
		const rendered = formatMigrateHuman(value, db);
		expect(rendered).not.toContain('top-secret');
		expect(rendered.split('\n')).toContain(
			'- default of column "n" of table "<redacted>": function hr.f()',
		);
	});

	it.each(['blue"bird', 'blue\\bird'])(
		'redacts the password %s in the names of a refusal',
		async (password) => {
			const url = `postgres://user:${encodeURIComponent(password)}@host/db`;
			const boundTo = {
				schema: 'hr',
				uses: [
					{
						table: password,
						default: 'n',
						objects: [`function hr."${password.replaceAll('"', '""')}"()`],
					},
				],
			};
			const value = await runMigrate(
				'schema.ts',
				{ db: url },
				dependencies({
					createDbConnection: vi
						.fn()
						.mockResolvedValue({ pool: new pg.Pool() }),
					migrate: vi
						.fn()
						.mockRejectedValue(
							new PgSchemaBindingError(boundTo, boundTo.uses, 'hr2'),
						),
				}),
			);
			for (const rendered of [
				formatMigrateHuman(value, url),
				formatMigrateJson(value, url).error ?? '',
			]) {
				expect(rendered).not.toMatch(/blue|bird/);
				expect(rendered).toContain('of table "<redacted>"');
			}
		},
	);

	it('redacts decoded and raw password query values from diagnostics only', async () => {
		const queryDb =
			'postgres://user@host/db?password=query%20secret&password=second';
		const pool = new pg.Pool();
		vi.spyOn(pool, 'end').mockRejectedValue(
			new Error('query secret query%20secret second'),
		);
		const cleanup = await runMigrate(
			'schema.ts',
			{ db: queryDb },
			dependencies({
				createDbConnection: vi.fn().mockResolvedValue({ pool }),
				migrate: vi.fn().mockResolvedValue({
					kind: 'transport-ambiguous',
					detail: 'query secret query%20secret second',
				}),
			}),
		);
		const failed = await migrate(
			{ kind: 'no-drift', applied: [] },
			{
				migrate: vi
					.fn()
					.mockRejectedValue(new Error('query secret query%20secret second')),
			},
			{ db: queryDb },
		);
		for (const value of [cleanup, failed.value])
			for (const rendered of [
				JSON.stringify(formatMigrateJson(value, queryDb)),
				formatMigrateHuman(value, queryDb),
			]) {
				expect(rendered).not.toContain('query secret');
				expect(rendered).not.toContain('query%20secret');
				expect(rendered).not.toContain('second');
				expect(rendered).toContain('<redacted>');
			}
	});

	it('leaves changes untouched when a password matches a table name', async () => {
		const passwordDb = 'postgres://user@host/db?password=accounts';
		const { value } = await migrate(
			{ kind: 'no-drift', applied: [] },
			{
				migrate: vi
					.fn()
					.mockRejectedValue(
						new PgMigrateRefusalError('unsupported-change', [
							{ kind: 'create_index', table: 'accounts', details: 'unsafe' },
						]),
					),
			},
			{ db: passwordDb },
		);
		expect(formatMigrateJson(value, passwordDb).changes).toEqual([
			{ kind: 'create_index', table: 'accounts', details: 'unsafe' },
		]);
		expect(formatMigrateHuman(value, passwordDb)).toContain(
			'"table":"accounts"',
		);
	});

	it('prints ledger preflight placeholders and labeled escaped values but no URL', async () => {
		const schemaFile = 'schema file; $(x).ts';
		const withPath: MigrateResult = {
			outcome: 'ledger-absent',
			exitCode: exitCodeForMigrateOutcome('ledger-absent'),
			schema: 'tenant\nschema',
			schemaFile,
		};
		const text = formatMigrateHuman(withPath, db);
		expect(text).toContain(
			'dbsp preflight --reinitialize --db <database> --schema-file <schema-file> --scope <schema> --out <adoption-file>',
		);
		expect(text).toContain('schema file: schema file; $(x).ts');
		expect(text).toContain('schema: tenant\\nschema');
		expect(text).toContain('ledger-absent: tenant\\nschema');
		expect(text.split(schemaFile)).toHaveLength(2);
		expect(text).not.toContain('--schema-file schema file; $(x).ts');
		expect(text).not.toContain('--scope tenant\\nschema');
		expect(text).not.toContain(db);
	});

	it('keeps JSON as one parseable document and preserves newline detail', async () => {
		const { value } = await migrate({
			kind: 'transport-ambiguous',
			detail: 'line one\nline two',
		});
		const document = formatMigrateJson(value, db);
		expect(JSON.parse(JSON.stringify(document))).toMatchObject({
			outcome: 'transport-ambiguous',
			exitCode: 65,
			detail: 'line one\nline two',
		});
	});

	it('refuses an invalid format before loading', async () => {
		const deps = dependencies();
		const value = await runMigrate('schema.ts', { db, format: 'yaml' }, deps);
		expect(value).toMatchObject({ outcome: 'invalid-options', exitCode: 70 });
		expect(deps.loadSchema).not.toHaveBeenCalled();
	});

	it.each(['check', 'apply'] as const)(
		'refuses PostgreSQL --%s before loading or connecting',
		async (mode) => {
			const deps = dependencies();
			const result = await runMigrate('schema.ts', { db, [mode]: true }, deps);
			expect(result).toMatchObject({
				outcome: 'invalid-options',
				exitCode: 70,
				error: '--check and --apply are only supported for SQLite.',
			});
			expect(deps.loadSchema).not.toHaveBeenCalled();
			expect(deps.createDbConnection).not.toHaveBeenCalled();
		},
	);

	it('defines every outcome once and reserves exit zero for success', () => {
		expect(MIGRATE_OUTCOME_CONTRACT).toContainEqual([
			'database-read-only',
			34,
			'target cannot accept managed writes',
		]);
		expect(
			new Set(MIGRATE_OUTCOME_CONTRACT.map(([outcome]) => outcome)).size,
		).toBe(MIGRATE_OUTCOME_CONTRACT.length);
		expect(
			MIGRATE_OUTCOME_CONTRACT.filter(([, exitCode]) => exitCode === 0).map(
				([outcome]) => outcome,
			),
		).toEqual(['no-drift', 'applied']);
	});
});

describe('dbsp migrate ledger maintenance', () => {
	const maintenance = {
		rerecordedIndexes: [{ table: 'accounts', index: 'idx_a\nb' }],
		unprovedIndexes: [
			{
				table: 'accounts',
				index: 'idx_c',
				reason: 'its definition differs\nfrom its declaration',
			},
		],
	};
	const lines = [
		're-recorded index idx_a\\nb on accounts',
		'not re-recorded index idx_c on accounts: its definition differs\\nfrom its declaration',
	];

	it('describes the no-drift outcome as a plan result beside the maintenance lists', () => {
		expect(
			MIGRATE_OUTCOME_CONTRACT.find(([outcome]) => outcome === 'no-drift'),
		).toEqual([
			'no-drift',
			0,
			'no schema change to apply; see ledgerMaintenance',
		]);
	});

	it('prints both lists after the applied lines, escaped, and keeps them in JSON', async () => {
		const { value } = await migrate({
			kind: 'applied',
			applied: ['add_column'],
			ledgerMaintenance: maintenance,
		});
		expect(value.exitCode).toBe(0);
		expect(formatMigrateHuman(value, db).split('\n')).toEqual([
			'applied: public',
			'add_column',
			...lines,
		]);
		expect(formatMigrateJson(value, db)).toMatchObject({
			ledgerMaintenance: maintenance,
		});
	});

	it('prints the lists after the partial keys and after the cleanup convergence line', async () => {
		const { value } = await migrate({
			kind: 'partially-applied',
			completedStepKeys: ['converge:0'],
			notStartedStepKeys: ['converge:1'],
			detail: 'step failed',
			ledgerMaintenance: maintenance,
		});
		expect(formatMigrateHuman(value, db).split('\n')).toEqual([
			'partially-applied: public',
			'completed: converge:0',
			'not started: converge:1',
			...lines,
			'step failed',
		]);
		expect(formatMigrateJson(value, db)).toMatchObject({
			ledgerMaintenance: maintenance,
		});

		const pool = new pg.Pool();
		vi.spyOn(pool, 'end').mockRejectedValue(new Error('close failed'));
		const cleanup = await runMigrate(
			'schema.ts',
			{ db },
			dependencies({
				createDbConnection: vi.fn().mockResolvedValue({ pool }),
				migrate: vi.fn().mockResolvedValue({
					kind: 'no-drift',
					applied: [],
					ledgerMaintenance: maintenance,
				}),
			}),
		);
		expect(cleanup.outcome).toBe('cleanup-failed');
		expect(formatMigrateHuman(cleanup, db).split('\n')).toEqual([
			'cleanup-failed: public',
			'convergence: no-drift',
			...lines,
			'Connection cleanup failed: close failed',
		]);
		expect(formatMigrateJson(cleanup, db)).toMatchObject({
			result: { ledgerMaintenance: maintenance },
		});
	});

	it('masks the connection URL and password in a reason, at top level and nested', async () => {
		const leaking = {
			rerecordedIndexes: [],
			unprovedIndexes: [
				{
					table: 'accounts',
					index: 'idx_c',
					reason: `reached ${db} with top-secret`,
				},
			],
		};
		const { value } = await migrate({
			kind: 'no-drift',
			applied: [],
			ledgerMaintenance: leaking,
		});
		const masked = 'reached <redacted> with <redacted>';
		expect(formatMigrateHuman(value, db)).toContain(
			`not re-recorded index idx_c on accounts: ${masked}`,
		);
		expect(formatMigrateHuman(value, db)).not.toContain('top-secret');
		expect(formatMigrateJson(value, db)).toMatchObject({
			ledgerMaintenance: { unprovedIndexes: [{ reason: masked }] },
		});

		const pool = new pg.Pool();
		vi.spyOn(pool, 'end').mockRejectedValue(new Error('close failed'));
		const cleanup = await runMigrate(
			'schema.ts',
			{ db },
			dependencies({
				createDbConnection: vi.fn().mockResolvedValue({ pool }),
				migrate: vi.fn().mockResolvedValue({
					kind: 'no-drift',
					applied: [],
					ledgerMaintenance: leaking,
				}),
			}),
		);
		expect(JSON.stringify(formatMigrateJson(cleanup, db))).not.toContain(
			'top-secret',
		);
		expect(formatMigrateJson(cleanup, db)).toMatchObject({
			result: { ledgerMaintenance: { unprovedIndexes: [{ reason: masked }] } },
		});
		expect(formatMigrateHuman(cleanup, db)).not.toContain('top-secret');
	});
});
