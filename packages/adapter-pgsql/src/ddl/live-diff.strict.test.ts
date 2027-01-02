import { ModelIRImpl, resetLogger, setLogger } from '@dbsp/core';
import type { ColumnIR, EnumIR, ModelIR, TableIR } from '@dbsp/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	type EngineCanonicalExpression,
	markEngineCanonicalIndex,
} from '../expression-provenance.js';
import type { PgAdapter } from '../pgsql-adapter.js';
import { pgIndexInventory } from '../physical-model/automatic-indexes.js';
import { createPgPhysicalModel } from '../physical-model/index.js';
import type { PgTableIR } from '../row-security.js';
import { declaredSequenceNamesFromInventory } from '../sequence-name.js';
import type {
	CheckConstraintNewEnumValueError as CheckConstraintNewEnumValueErrorType,
	ComparePgDatabaseSchemaOptions,
} from './live-diff.js';
import { generateDownSQL, generateMigrationSQL } from './migration-sql.js';
import {
	ExpressionCanonicalizationUnavailableError,
	type SchemaDiff,
} from './schema-diff.js';

const mockCanonicalizeExpressionSurfaces = vi.fn();

vi.mock('../expression-canonicalizer.js', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../expression-canonicalizer.js')>();
	return {
		...actual,
		canonicalizeExpressionSurfaces: (...args: unknown[]) =>
			mockCanonicalizeExpressionSurfaces(...args),
	};
});

const {
	CheckConstraintNewEnumValueError,
	comparePgDatabaseSchema: comparePgsqlDatabaseSchemaForPhysicalModel,
	ExpressionKeyedIndexPredicateCanonicalizationUnsupportedError,
	IndexPredicateCanonicalizationError,
	NonConvergentSchemaDiffError,
	PartialIndexPredicateNewEnumValueError,
	RawIndexPredicateFallbackError,
} = await import('./live-diff.js');

function comparePgDatabaseSchema(
	adapter: Parameters<typeof comparePgsqlDatabaseSchemaForPhysicalModel>[0],
	desired: ModelIR,
	options: Partial<ComparePgDatabaseSchemaOptions> = {},
) {
	const { dbCasing, ...rest } = options;
	const physicalOptions = { schema: 'public', ...rest };
	if (dbCasing === undefined)
		return comparePgsqlDatabaseSchemaForPhysicalModel(
			adapter,
			desired,
			physicalOptions,
		);
	const physical = createPgPhysicalModel({
		mode: 'logical',
		model: desired,
		schema: physicalOptions.schema,
		dbCasing,
	});
	return comparePgsqlDatabaseSchemaForPhysicalModel(adapter, physical.model, {
		...physicalOptions,
		declaredSequenceNames: declaredSequenceNamesFromInventory(
			physical.inventory,
		),
	});
}
const {
	CheckConstraintNewEnumValueError: RootCheckConstraintNewEnumValueError,
	ColumnDefaultCanonicalizationError: RootColumnDefaultCanonicalizationError,
} = await import('../index.js');
const { ColumnDefaultCanonicalizationError } = await import(
	'../expression-canonicalizer.js'
);
const { PlannedSchemaStagingError } = await import(
	'../expression-canonicalizer.js'
);

function makeCol(name: string, overrides: Partial<ColumnIR> = {}): ColumnIR {
	return {
		name,
		type: 'number',
		nullable: false,
		...overrides,
	};
}

function makeTable(
	overrides: Partial<PgTableIR> & { name: string },
): PgTableIR {
	return {
		columns: [makeCol('id')],
		foreignKeys: [],
		indexes: [],
		...overrides,
	};
}

function makeModel(
	tables: readonly TableIR[],
	enums?: readonly EnumIR[],
): ModelIR {
	return new ModelIRImpl(
		new Map(tables.map((table) => [table.name, table])),
		new Map(),
		enums === undefined
			? undefined
			: new Map(enums.map((enumDef) => [enumDef.name, enumDef])),
	);
}

function checkExpressionDiff(
	table: string,
	constraint: string,
	databaseExpression: string,
	desiredExpression: string,
): SchemaDiff {
	return {
		changes: [
			{
				kind: 'drop_check_constraint',
				table,
				destructive: true,
				details: `Drop CHECK constraint "${constraint}" (expression changed)`,
				meta: {
					check: { name: constraint, expression: databaseExpression },
				},
			},
			{
				kind: 'add_check_constraint',
				table,
				destructive: false,
				details: `Add CHECK constraint "${constraint}" ${desiredExpression}`,
				meta: {
					check: { name: constraint, expression: desiredExpression },
				},
			},
		],
		hasDestructive: true,
		summary: {
			tables: { added: 0, dropped: 0 },
			columns: { added: 0, dropped: 0, altered: 0 },
			indexes: { added: 0, dropped: 0 },
			constraints: { added: 1, dropped: 1, altered: 0 },
		},
	};
}

function makeAdapter(
	dbModel: ModelIR,
	withScratchScope?: (
		fn: (scratch: PgAdapter) => Promise<unknown>,
	) => Promise<unknown>,
): PgAdapter {
	const adapter = {
		introspect: vi.fn(async () => dbModel),
		executeRaw: vi.fn(async () => []),
		withScratchScope: vi.fn(
			withScratchScope ?? (async (fn) => fn(adapter as unknown as PgAdapter)),
		),
	} as unknown as PgAdapter;
	return adapter;
}

function makeCheckFallbackModels(): {
	readonly desired: ModelIR;
	readonly dbModel: ModelIR;
} {
	const desired = makeModel([
		makeTable({
			name: 'users',
			checkConstraints: [{ name: 'users_age_check', expression: 'age > 0' }],
		}),
	]);
	const dbModel = makeModel([
		makeTable({
			name: 'users',
			checkConstraints: [
				{ name: 'users_age_check', expression: 'CHECK ((age > 0))' },
			],
		}),
	]);
	return { desired, dbModel };
}

function pgError(code: string, message: string): Error {
	return Object.assign(new Error(message), { code });
}

function tempTablePermissionDeniedError(): Error {
	return pgError(
		'42501',
		'permission denied to create temporary tables in database "dbsp_test"',
	);
}

async function expectNonStrictScratchFailureToThrow(
	error: Error,
): Promise<void> {
	const { desired, dbModel } = makeCheckFallbackModels();
	const adapter = makeAdapter(dbModel, async () => {
		throw error;
	});
	const onWarning = vi.fn();

	await expect(
		comparePgDatabaseSchema(adapter, desired, { onWarning }),
	).rejects.toBe(error);
	expect(mockCanonicalizeExpressionSurfaces).not.toHaveBeenCalled();
	expect(onWarning).not.toHaveBeenCalled();
}

describe('comparePgDatabaseSchema strict expression canonicalization', () => {
	beforeEach(() => {
		mockCanonicalizeExpressionSurfaces.mockReset();
	});

	it('exports ColumnDefaultCanonicalizationError from the package root', () => {
		expect(RootColumnDefaultCanonicalizationError).toBe(
			ColumnDefaultCanonicalizationError,
		);
	});

	it('names the column of a non-convergent default, escaped', () => {
		const error = new NonConvergentSchemaDiffError(
			{
				kind: 'column_default',
				table: 'users\nwarning',
				column: 'state\u001b[2J',
			},
			'desired-hash',
			'database-hash',
		);
		expect(error.message).toBe(
			'Non-convergent diff for the default of column "state\\u001b[2J" on table "users\\nwarning": the same expression drift was reported after applying the previous diff. Desired expression SHA-256: desired-hash. Database expression SHA-256: database-hash.',
		);
		expect(error.surface).toEqual({
			kind: 'column_default',
			table: 'users\nwarning',
			column: 'state\u001b[2J',
		});
	});

	it('names each declared predicate that PostgreSQL refused, with its own reason', () => {
		const error = new IndexPredicateCanonicalizationError([
			{
				side: 'desired',
				table: 'users',
				index: 'users_a',
				reason: new Error('function first(integer) does not exist'),
			},
			{ side: 'database', table: 'users', index: 'users_live' },
			{
				side: 'desired',
				table: 'jobs',
				index: 'jobs_b',
				reason: new Error('function second(integer) does not exist'),
			},
		]);
		expect(error.message).toMatch(
			/^PostgreSQL rejected 2 partial-index predicate\(s\); .* Rejected: the declared predicate of index "users_a" on table "users" \(function first\(integer\) does not exist\), the declared predicate of index "jobs_b" on table "jobs" \(function second\(integer\) does not exist\)\.$/u,
		);
	});

	it('names the strict surfaces, escaped', async () => {
		const desired = makeModel([makeTable({ name: 'jobs\nforged' })]);
		const dbModel = makeModel([
			makeTable({
				name: 'jobs\nforged',
				columns: [makeCol('state\u001b', { default: 'queued' })],
			}),
		]);
		mockCanonicalizeExpressionSurfaces.mockResolvedValue({
			desired,
			database: dbModel,
			defaultOutcomes: [
				{
					side: 'database',
					table: 'jobs\nforged',
					column: 'state\u001b',
					status: 'unavailable',
				},
			],
		});

		let caught: unknown;
		try {
			await comparePgDatabaseSchema(makeAdapter(dbModel), desired, {
				requireExpressionCanonicalization: true,
			});
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(ExpressionCanonicalizationUnavailableError);
		expect((caught as Error).message).toContain(
			'1 raw SQL expression surfaces',
		);
		expect((caught as Error).message).toMatch(
			/ Surfaces: database\.jobs\\nforged\.state\\u001b\.DEFAULT\.$/u,
		);
		expect(
			(caught as ExpressionCanonicalizationUnavailableError).surfaces,
		).toEqual(['database.jobs\nforged.state\u001b.DEFAULT']);
		expect((caught as Error).message).not.toContain('\n');
		expect((caught as Error).message).not.toContain('\u001b');
	});

	it('names the CHECK constraint and the enum values of a refusal, escaped', () => {
		const error = new CheckConstraintNewEnumValueError(
			'a"."trusted',
			'state, forged',
			[{ enumName: 'status', value: 'x" (enum "trusted")' }],
		);
		expect(error.message).toContain(
			'could not canonicalise CHECK constraint "state, forged" on table "a"".""trusted", and this migration also adds enum values: "x"" (enum ""trusted"")" of enum "status". ',
		);
		expect(error.table).toBe('a"."trusted');
		expect(error.constraint).toBe('state, forged');
		expect(error.addedEnumValues).toEqual([
			{ enumName: 'status', value: 'x" (enum "trusted")' },
		]);
	});

	it('propagates strict CHECK canonicalization failures from the live helper', async () => {
		const desired = makeModel([
			makeTable({
				name: 'users',
				checkConstraints: [{ name: 'users_age_check', expression: 'age > 0' }],
			}),
		]);
		const dbModel = makeModel([makeTable({ name: 'users' })]);
		mockCanonicalizeExpressionSurfaces.mockRejectedValue(
			new Error('users_age_check refused'),
		);
		const adapter = makeAdapter(dbModel);

		await expect(
			comparePgDatabaseSchema(adapter, desired, {
				requireExpressionCanonicalization: true,
			}),
		).rejects.toThrow('users_age_check refused');
		const call = mockCanonicalizeExpressionSurfaces.mock.calls[0];
		expect(call?.[0]).toBe(adapter);
		expect(call?.[1]).toMatchObject({ tables: desired.tables });
		expect(call?.[2]).toMatchObject({ tables: dbModel.tables });
		expect(call?.[3]).toEqual(
			expect.objectContaining({ requireCanonicalization: true }),
		);
	});

	it('accepts strict live diffs for canonicalized partial-index predicates', async () => {
		const desired = makeModel([
			makeTable({
				name: 'users',
				indexes: [
					{
						name: 'idx_users_active',
						columns: ['id'],
						where: 'id > 0',
					},
				],
			}),
		]);
		const dbModel = makeModel([makeTable({ name: 'users' })]);
		mockCanonicalizeExpressionSurfaces.mockResolvedValue({
			desired,
			database: dbModel,
			defaultOutcomes: [],
			indexPredicateOutcomes: [
				{
					side: 'desired',
					table: 'users',
					index: 'idx_users_active',
					status: 'canonicalised',
				},
			],
		});
		const adapter = makeAdapter(dbModel);

		await expect(
			comparePgDatabaseSchema(adapter, desired, {
				requireExpressionCanonicalization: true,
			}),
		).resolves.toBeDefined();
	});

	it('refuses an unavailable partial-index predicate in strict mode', async () => {
		const desired = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol('id'), makeCol('email', { type: 'string' })],
				indexes: [
					{
						name: 'idx_users_active_email',
						columns: [],
						expressions: ['lower(email)'],
						where: 'active',
					},
				],
			}),
		]);
		const dbModel = makeModel([makeTable({ name: 'users' })]);
		mockCanonicalizeExpressionSurfaces.mockResolvedValue({
			desired,
			database: dbModel,
			defaultOutcomes: [],
			indexPredicateOutcomes: [
				{
					side: 'desired',
					table: 'users',
					index: 'idx_users_active_email',
					status: 'unavailable',
					comparison: 'raw',
					reason: new Error('permission denied to create temporary tables'),
				},
			],
		});

		await expect(
			comparePgDatabaseSchema(makeAdapter(dbModel), desired, {
				requireExpressionCanonicalization: true,
			}),
		).rejects.toMatchObject({
			surfaces: ['desired.users.INDEX(idx_users_active_email).WHERE'],
		});
	});

	it.each(['unavailable', 'rejected', 'changed'] as const)(
		'keeps the affected lookup diagnostic while withholding destructive SQL for a %s predicate',
		async (status) => {
			const parents = makeTable({ name: 'parents', primaryKey: 'id' });
			const children = makeTable({
				name: 'children',
				columns: [makeCol('parent_id')],
			});
			const name = 'idx_children_parent_id';
			const predicate = '(parent_id > 0)';
			const prior = Object.assign(
				makeModel([
					parents,
					{
						...children,
						indexes: [{ name, columns: ['parent_id'], where: predicate }],
					},
				]),
				{
					[pgIndexInventory]: {
						schema: 'public',
						names: new Set(['parents', 'children', name]),
						partitionLookupKeys: new Set(),
						indexes: new Map([
							[
								name,
								{
									name,
									table: 'children',
									schema: 'public',
									oid: '12345',
									tableOid: '12344',
									definition:
										'CREATE INDEX idx_children_parent_id ON public.children USING btree (parent_id) WHERE (parent_id > 0)',
									predicate,
									keyColumn: 'parent_id',
									tablespace: 'pg_default',
									dependencyColumns: ['parent_id'],
									automatic: false,
									restorable: true,
								},
							],
						]),
					},
				},
			);
			const desired = makeModel([
				parents,
				{
					...children,
					foreignKeys: [
						{
							columns: ['parent_id'],
							references: { table: 'parents', columns: ['id'] },
						},
					],
				},
			]);
			const readBack =
				status === 'changed'
					? makeModel([
							parents,
							{
								...children,
								indexes: [
									markEngineCanonicalIndex({
										name,
										columns: ['parent_id'],
										where: '(parent_id > 1)' as EngineCanonicalExpression,
									}),
								],
							},
						])
					: prior;
			mockCanonicalizeExpressionSurfaces.mockResolvedValue({
				desired,
				database: readBack,
				defaultOutcomes: [],
				indexPredicateOutcomes: [
					{
						side: 'database',
						table: 'children',
						index: name,
						status: status === 'changed' ? 'canonicalised' : status,
						comparison: 'raw',
						reason: new Error('injected predicate canonicalization failure'),
					},
				],
			});
			const diff = await comparePgDatabaseSchema(makeAdapter(prior), desired);
			expect(diff.changes).toContainEqual(
				expect.objectContaining({
					kind: 'drop_index',
					destructive: true,
					meta: expect.objectContaining({
						index: expect.objectContaining({ name }),
					}),
				}),
			);
			expect(
				generateMigrationSQL(diff, { includeDestructive: false }),
			).toContain(
				'CREATE INDEX "idx_children_parent_id_fk" ON "public"."children" ("parent_id");',
			);
			expect(() => generateMigrationSQL(diff)).toThrow(
				`Cannot remove index ${name}`,
			);
			expect(() => generateDownSQL(diff)).toThrow(
				`Cannot remove index ${name}`,
			);
			if (status === 'changed') return;
			await expect(
				comparePgDatabaseSchema(makeAdapter(prior), desired, {
					requireExpressionCanonicalization: true,
				}),
			).rejects.toBeInstanceOf(
				status === 'unavailable'
					? ExpressionCanonicalizationUnavailableError
					: IndexPredicateCanonicalizationError,
			);
		},
	);

	it('refuses a rejected partial-index predicate before emitting a migration', async () => {
		const desired = makeModel([
			makeTable({
				name: 'users',
				indexes: [
					{
						name: 'idx_users_missing',
						columns: ['id'],
						where: 'missing = 1',
					},
				],
			}),
		]);
		const dbModel = makeModel([makeTable({ name: 'users' })]);
		mockCanonicalizeExpressionSurfaces.mockResolvedValue({
			desired,
			database: dbModel,
			defaultOutcomes: [],
			indexPredicateOutcomes: [
				{
					side: 'desired',
					table: 'users',
					index: 'idx_users_missing',
					status: 'rejected',
					comparison: 'raw',
					reason: new Error('column missing does not exist'),
				},
			],
		});

		await expect(
			comparePgDatabaseSchema(makeAdapter(dbModel), desired),
		).rejects.toBeInstanceOf(IndexPredicateCanonicalizationError);
	});

	it('reports same-migration enum additions as candidates for a rejected predicate', async () => {
		const desired = makeModel(
			[
				makeTable({
					name: 'users',
					indexes: [
						{
							name: 'idx_users_missing',
							columns: ['id'],
							where: 'missing = 1',
						},
					],
				}),
			],
			[{ name: 'status', values: ['active', 'pending'] }],
		);
		const dbModel = makeModel(
			[makeTable({ name: 'users' })],
			[{ name: 'status', values: ['active'] }],
		);
		mockCanonicalizeExpressionSurfaces.mockResolvedValue({
			desired,
			database: dbModel,
			defaultOutcomes: [],
			indexPredicateOutcomes: [
				{
					side: 'desired',
					table: 'users',
					index: 'idx_users_missing',
					status: 'rejected',
					comparison: 'raw',
					reason: new Error('column missing does not exist'),
				},
			],
		});

		let caught: unknown;
		try {
			await comparePgDatabaseSchema(makeAdapter(dbModel), desired);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(IndexPredicateCanonicalizationError);
		expect(caught).toMatchObject({
			addedEnumValues: [{ enumName: 'status', value: 'pending' }],
		});
		expect((caught as Error).message).toMatch(
			/ Rejected: the declared predicate of index "idx_users_missing" on table "users" \(column missing does not exist\)\. This migration also adds enum values: "pending" of enum "status"\.$/u,
		);
	});

	it.each([
		['desired', 'absent table', 'new_table', 'state'],
		['desired', 'absent column', 'users', 'new_state'],
		['database', 'database-only default', 'users', 'old_state'],
		['database', 'catalog default disappeared', 'users', 'state'],
	] as const)(
		'refuses strict defaults that are unavailable on the correct side: %s',
		async (side, _case, table, column) => {
			const desired = makeModel([makeTable({ name: 'users' })]);
			const dbModel = makeModel([makeTable({ name: 'users' })]);
			mockCanonicalizeExpressionSurfaces.mockResolvedValue({
				desired,
				database: dbModel,
				defaultOutcomes: [{ side, table, column, status: 'unavailable' }],
			});
			await expect(
				comparePgDatabaseSchema(makeAdapter(dbModel), desired, {
					requireExpressionCanonicalization: true,
				}),
			).rejects.toMatchObject({
				surfaces: [`${side}.${table}.${column}.DEFAULT`],
			});
		},
	);

	it('refuses strict raw comparison for a column default when live canonicalization is disabled', async () => {
		const desired = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol('id'), makeCol('state', { default: 'pending' })],
			}),
		]);
		const dbModel = makeModel([
			makeTable({
				name: 'users',
				columns: [
					makeCol('id'),
					makeCol('state', { default: { sql: "'pending'::tenant_1.status" } }),
				],
			}),
		]);

		await expect(
			comparePgDatabaseSchema(makeAdapter(dbModel), desired, {
				canonicalizeExpressions: false,
				requireExpressionCanonicalization: true,
			}),
		).rejects.toMatchObject({
			name: ExpressionCanonicalizationUnavailableError.name,
			message: expect.stringMatching(
				/ Surfaces: schema\.users\.state\.DEFAULT, database\.users\.state\.DEFAULT\.$/u,
			),
		});
	});

	it('refuses strict live diffs when database-only defaults or CHECKs stay raw', async () => {
		const desired = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol('id'), makeCol('state')],
			}),
		]);
		const dbModel = makeModel([
			makeTable({
				name: 'users',
				columns: [
					makeCol('id'),
					makeCol('state', { default: { sql: "'pending'::status" } }),
				],
				checkConstraints: [
					{
						name: 'users_state_check',
						expression: "CHECK ((state <> 'blocked'))",
					},
				],
			}),
		]);
		mockCanonicalizeExpressionSurfaces.mockResolvedValue({
			desired,
			database: dbModel,
			defaultOutcomes: [
				{
					side: 'database',
					table: 'users',
					column: 'state',
					status: 'unavailable',
				},
			],
		});

		await expect(
			comparePgDatabaseSchema(makeAdapter(dbModel), desired, {
				requireExpressionCanonicalization: true,
			}),
		).rejects.toThrow(ExpressionCanonicalizationUnavailableError);

		// The CHECK alone is enough.
		const checkOnly = makeModel([
			{
				...dbModel.tables.get('users')!,
				columns: [makeCol('id'), makeCol('state')],
			},
		]);
		mockCanonicalizeExpressionSurfaces.mockResolvedValue({
			desired,
			database: checkOnly,
			defaultOutcomes: [],
		});
		await expect(
			comparePgDatabaseSchema(makeAdapter(checkOnly), desired, {
				requireExpressionCanonicalization: true,
			}),
		).rejects.toThrow('Surfaces: database.users.CHECK(users_state_check).');
	});

	it('falls back with a warning when the scratch scope reports temp-table permission denial before returning', async () => {
		const { desired, dbModel } = makeCheckFallbackModels();
		const tempError = tempTablePermissionDeniedError();
		const adapter = makeAdapter(dbModel, async () => {
			throw tempError;
		});
		const onWarning = vi.fn();
		const logged = vi.fn();
		setLogger({ warn: logged });

		const diff = await comparePgDatabaseSchema(adapter, desired, {
			onWarning,
		}).finally(resetLogger);

		expect(mockCanonicalizeExpressionSurfaces).not.toHaveBeenCalled();
		expect(onWarning).toHaveBeenCalledWith(
			expect.stringContaining(
				'Could not canonicalize CHECK constraint "users_age_check" on table "users"',
			),
		);
		expect(logged).not.toHaveBeenCalled();
		expect(diff.changes.map((change) => change.kind)).toEqual([
			'drop_check_constraint',
			'add_check_constraint',
		]);
	});

	it('sends a fallback warning to the core logger without a callback', async () => {
		const { desired, dbModel } = makeCheckFallbackModels();
		const adapter = makeAdapter(dbModel, async () => {
			throw tempTablePermissionDeniedError();
		});
		const warning = vi.fn();
		setLogger({ warn: warning });
		try {
			await comparePgDatabaseSchema(adapter, desired);
		} finally {
			resetLogger();
		}

		expect(warning.mock.calls).toEqual([
			[
				'Warning: Could not canonicalize CHECK constraint "users_age_check" on table "users" with PostgreSQL; falling back to best-effort raw string comparison. Reason: permission denied to create temporary tables in database "dbsp_test"',
			],
		]);
	});

	it('falls back per column when the scratch scope is unavailable for a default', async () => {
		const desired = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol('id'), makeCol('state', { default: 'pending' })],
			}),
		]);
		const dbModel = makeModel([
			makeTable({
				name: 'users',
				columns: [
					makeCol('id'),
					makeCol('state', { default: { sql: "'pending'::tenant_1.status" } }),
				],
			}),
		]);
		const onWarning = vi.fn();
		const adapter = makeAdapter(dbModel, async () => {
			throw tempTablePermissionDeniedError();
		});

		const diff = await comparePgDatabaseSchema(adapter, desired, {
			onWarning,
		});

		expect(diff.changes.map((change) => change.kind)).toEqual([
			'alter_column_default',
		]);
		expect(onWarning).toHaveBeenCalledWith(
			'Could not canonicalize the default of column "state" on table "users" with PostgreSQL; falling back to verbatim raw comparison. Reason: permission denied to create temporary tables in database "dbsp_test"',
		);
	});

	it('tracks database-only defaults through global scratch fallback for the convergence guard', async () => {
		const desired = makeModel([
			makeTable({
				name: 'users',
				columns: [makeCol('id'), makeCol('state')],
			}),
		]);
		const dbModel = makeModel([
			makeTable({
				name: 'users',
				columns: [
					makeCol('id'),
					makeCol('state', { default: { sql: "'db-only'::text" } }),
				],
			}),
		]);
		const adapter = makeAdapter(dbModel, async () => {
			throw tempTablePermissionDeniedError();
		});

		await expect(
			comparePgDatabaseSchema(adapter, desired, {
				previouslyAppliedDiff: {
					changes: [
						{
							kind: 'alter_column_default',
							table: 'users',
							column: 'state',
							destructive: false,
							details: 'Drop database-only default',
							meta: {
								default: undefined,
								oldDefault: { sql: "'db-only'::text" },
							},
						},
					],
					hasDestructive: false,
					summary: {
						tables: { added: 0, dropped: 0 },
						columns: { added: 0, dropped: 0, altered: 1 },
						indexes: { added: 0, dropped: 0 },
						constraints: { added: 0, dropped: 0, altered: 0 },
					},
				},
				onWarning: vi.fn(),
			}),
		).rejects.toMatchObject({
			name: NonConvergentSchemaDiffError.name,
			message: expect.stringContaining(
				'Non-convergent diff for the default of column "state" on table "users": ',
			),
		});
		expect(mockCanonicalizeExpressionSurfaces).not.toHaveBeenCalled();
	});

	it('describes strict live unavailable defaults without mislabeling the caller as compile-only', async () => {
		const desired = makeModel([makeTable({ name: 'users' })]);
		const dbModel = makeModel([makeTable({ name: 'users' })]);
		mockCanonicalizeExpressionSurfaces.mockResolvedValue({
			desired,
			database: dbModel,
			defaultOutcomes: [
				{
					side: 'database',
					table: 'users',
					column: 'state',
					status: 'unavailable',
				},
			],
		});

		await expect(
			comparePgDatabaseSchema(makeAdapter(dbModel), desired, {
				requireExpressionCanonicalization: true,
			}),
		).rejects.toThrow(
			/CHECK constraints or column defaults.*under a live diff, this error means PostgreSQL could not canonicalise/su,
		);
	});

	it('propagates a cleanup failure aggregate even when it also contains temp-table denial in non-strict mode', async () => {
		const tempError = tempTablePermissionDeniedError();
		const cleanupError = pgError(
			'25P02',
			'current transaction is aborted, commands ignored until end of transaction block',
		);
		const wrapperError = new AggregateError(
			[tempError, cleanupError],
			'PostgreSQL transaction cleanup failed: savepoint cleanup failed after the transaction body failed',
		);
		Object.defineProperties(wrapperError, {
			cause: { value: tempError, configurable: true },
			cleanupError: { value: cleanupError, configurable: true },
		});

		await expectNonStrictScratchFailureToThrow(wrapperError);
	});

	it('propagates pure in_failed_sql_transaction instead of falling back in non-strict mode', async () => {
		await expectNonStrictScratchFailureToThrow(
			pgError(
				'25P02',
				'current transaction is aborted, commands ignored until end of transaction block',
			),
		);
	});

	it.each([
		{
			code: '25P01',
			message: 'no active SQL transaction',
		},
		{
			code: '3B001',
			message: 'savepoint "dbsp_savepoint" does not exist',
		},
	])(
		'propagates pure SQLSTATE $code instead of falling back in non-strict mode',
		async ({ code, message }) => {
			await expectNonStrictScratchFailureToThrow(pgError(code, message));
		},
	);

	it('propagates read_only_sql_transaction instead of falling back in non-strict mode', async () => {
		await expectNonStrictScratchFailureToThrow(
			pgError(
				'25006',
				'cannot execute CREATE TABLE in a read-only transaction',
			),
		);
	});

	it('propagates scratch temp-table permission denial in strict mode', async () => {
		const desired = makeModel([
			makeTable({
				name: 'users',
				checkConstraints: [{ name: 'users_age_check', expression: 'age > 0' }],
			}),
		]);
		const dbModel = makeModel([makeTable({ name: 'users' })]);
		const tempError = tempTablePermissionDeniedError();
		const adapter = makeAdapter(dbModel, async () => {
			throw tempError;
		});

		await expect(
			comparePgDatabaseSchema(adapter, desired, {
				requireExpressionCanonicalization: true,
			}),
		).rejects.toBe(tempError);
		expect(mockCanonicalizeExpressionSurfaces).not.toHaveBeenCalled();
	});

	it('threads strict mode to compareSchemata when live canonicalization is disabled', async () => {
		const desired = makeModel([
			makeTable({
				name: 'users',
				checkConstraints: [{ name: 'users_age_check', expression: 'age > 0' }],
			}),
		]);
		const dbModel = makeModel([makeTable({ name: 'users' })]);
		const adapter = makeAdapter(dbModel);

		await expect(
			comparePgDatabaseSchema(adapter, desired, {
				canonicalizeExpressions: false,
				requireExpressionCanonicalization: true,
			}),
		).rejects.toThrow(ExpressionCanonicalizationUnavailableError);
		expect(mockCanonicalizeExpressionSurfaces).not.toHaveBeenCalled();
	});

	it('refuses a CHECK fallback that references an enum value added by the same diff', async () => {
		const desired = makeModel(
			[
				makeTable({
					name: 'jobs',
					columns: [
						makeCol('id'),
						makeCol('status', {
							type: 'string',
							originalDbType: 'status',
						}),
					],
					checkConstraints: [
						{ name: 'jobs_status_check', expression: "status = 'pending'" },
					],
				}),
			],
			[{ name: 'status', values: ['active', 'pending', 'on "hold"'] }],
		);
		const dbModel = makeModel(
			[
				makeTable({
					name: 'jobs',
					columns: [
						makeCol('id'),
						makeCol('status', {
							type: 'string',
							originalDbType: 'status',
						}),
					],
				}),
			],
			[{ name: 'status', values: ['active'] }],
		);
		mockCanonicalizeExpressionSurfaces.mockImplementation(
			async (_adapter, desiredModel, databaseModel, options) => {
				options?.onWarning?.({
					table: 'jobs',
					kind: 'check_constraint',
					name: 'jobs_status_check',
					constraint: 'jobs_status_check',
					message:
						'Could not canonicalize CHECK constraint "jobs_status_check" on table "jobs" with PostgreSQL; falling back to best-effort raw string comparison. Reason: unsafe use of new value "pending" of enum type status',
					cause: new Error(
						'unsafe use of new value "pending" of enum type status',
					),
				});
				return { desired: desiredModel, database: databaseModel };
			},
		);
		const adapter = makeAdapter(dbModel);

		let caught: unknown;
		try {
			await comparePgDatabaseSchema(adapter, desired, {
				onWarning: vi.fn(),
			});
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(CheckConstraintNewEnumValueError);
		expect(caught).toBeInstanceOf(RootCheckConstraintNewEnumValueError);
		expect((caught as Error).message).toContain(
			'could not canonicalise CHECK constraint "jobs_status_check" on table "jobs", and this migration also adds enum values: "pending" of enum "status", "on ""hold""" of enum "status". ',
		);
		expect((caught as Error).message).toContain(
			'Apply the enum change on its own first',
		);
		expect((caught as CheckConstraintNewEnumValueErrorType).table).toBe('jobs');
		expect(
			(caught as CheckConstraintNewEnumValueErrorType).addedEnumValues,
		).toEqual([
			{ enumName: 'status', value: 'pending' },
			{ enumName: 'status', value: 'on "hold"' },
		]);
	});

	it('does not infer an enum-transition refusal from a raw default fallback', async () => {
		const desired = makeModel(
			[
				makeTable({
					name: 'jobs',
					columns: [
						makeCol('id'),
						makeCol('status', {
							default: 'pending',
							originalDbType: 'status',
						}),
					],
				}),
			],
			[{ name: 'status', values: ['active', 'pending'] }],
		);
		const database = makeModel(
			[
				makeTable({
					name: 'jobs',
					columns: [
						makeCol('id'),
						makeCol('status', {
							default: { sql: "'active'::status" },
							originalDbType: 'status',
						}),
					],
				}),
			],
			[{ name: 'status', values: ['active'] }],
		);
		mockCanonicalizeExpressionSurfaces.mockResolvedValue({
			desired,
			database,
			defaultOutcomes: [
				{
					side: 'desired',
					table: 'jobs',
					column: 'status',
					status: 'rejected',
				},
			],
		});
		await expect(
			comparePgDatabaseSchema(makeAdapter(database), desired, {
				onWarning: vi.fn(),
			}),
		).resolves.toMatchObject({
			changes: expect.arrayContaining([
				expect.objectContaining({ kind: 'alter_column_default' }),
			]),
		});
	});

	it('refuses raw unnamed predicates with enum additions under database casing without an index join', async () => {
		const desired = makeModel(
			[
				makeTable({
					name: 'jobQueue',
					columns: [
						makeCol('id'),
						makeCol('status', {
							type: 'string',
							originalDbType: 'status',
						}),
					],
					indexes: [
						{
							columns: ['id'],
							where: "status = 'pending'",
						},
					],
				}),
			],
			[{ name: 'status', values: ['active', 'pending'] }],
		);
		const dbModel = makeModel(
			[
				makeTable({
					name: 'job_queue',
					columns: [
						makeCol('id'),
						makeCol('status', {
							type: 'string',
							originalDbType: 'status',
						}),
					],
					indexes: [
						{
							name: 'idx_job_queue_id',
							columns: ['id'],
							where: "status = 'active'",
						},
					],
				}),
			],
			[{ name: 'status', values: ['active'] }],
		);
		const adapter = makeAdapter(dbModel, async () => {
			throw tempTablePermissionDeniedError();
		});

		await expect(
			comparePgDatabaseSchema(adapter, desired, {
				dbCasing: 'snake_case',
				onWarning: vi.fn(),
			}),
		).rejects.toMatchObject({
			name: PartialIndexPredicateNewEnumValueError.name,
			message: expect.stringContaining(
				'also adds enum values: "pending" of enum "status". ',
			),
			addedEnumValues: [{ enumName: 'status', value: 'pending' }],
		});
		expect(mockCanonicalizeExpressionSurfaces).not.toHaveBeenCalled();
	});

	it('allows an unrelated enum addition when a raw partial-index fallback emits no predicate DDL', async () => {
		const desired = makeModel(
			[
				makeTable({
					name: 'jobQueue',
					columns: [
						makeCol('id'),
						makeCol('status', {
							type: 'string',
							originalDbType: 'status',
						}),
					],
					indexes: [
						{
							name: 'idx_job_queue_id',
							columns: ['id'],
							where: "status = 'active'",
						},
					],
				}),
			],
			[{ name: 'status', values: ['active', 'pending'] }],
		);
		const dbModel = makeModel(
			[
				makeTable({
					name: 'job_queue',
					columns: [
						makeCol('id'),
						makeCol('status', {
							type: 'string',
							originalDbType: 'status',
						}),
					],
					indexes: [
						{
							name: 'idx_job_queue_id',
							columns: ['id'],
							where: "status = 'active'",
						},
					],
				}),
			],
			[{ name: 'status', values: ['active'] }],
		);
		const adapter = makeAdapter(dbModel, async () => {
			throw tempTablePermissionDeniedError();
		});

		await expect(
			comparePgDatabaseSchema(adapter, desired, {
				dbCasing: 'snake_case',
				onWarning: vi.fn(),
			}),
		).resolves.toMatchObject({
			changes: [expect.objectContaining({ kind: 'alter_enum_add_value' })],
		});
	});

	it('returns the change of a PERIOD foreign key when a raw partial-index fallback inspects the diff', async () => {
		const tables = (where: string, onUpdate?: 'CASCADE') => [
			makeTable({ name: 'parent' }),
			makeTable({
				name: 'child',
				columns: [makeCol('id'), makeCol('parent_id')],
				foreignKeys: [
					{
						columns: ['parent_id'],
						references: { table: 'parent', columns: ['id'] },
						...(onUpdate === undefined ? {} : { onUpdate }),
					},
				],
				indexes: [
					{ name: 'child_parent_id_index', columns: ['parent_id'] },
					{ name: 'child_id_index', columns: ['id'], where },
				],
			}),
		];
		const live = Object.assign(makeModel(tables('(id > 0)')), {
			foreignKeyFacts: [
				{
					table: 'child',
					name: 'fk_child_parent_id',
					columns: ['parent_id'],
					references: { table: 'parent', columns: ['id'] },
					notValid: false,
					notEnforced: false,
					period: true,
					deferrable: false,
					initiallyDeferred: false,
					matchFull: false,
					deleteColumnList: false,
				},
			],
		});
		const adapter = makeAdapter(live, async () => {
			throw tempTablePermissionDeniedError();
		});

		const { changes } = await comparePgDatabaseSchema(
			adapter,
			makeModel(tables('(id > 0)', 'CASCADE')),
			{ onWarning: vi.fn() },
		);
		expect(changes.map(({ kind }) => kind)).toEqual(['alter_foreign_key']);
	});

	it('allows an ordinary replacement with an omitted predicate through both raw-predicate guards', async () => {
		const desired = makeModel(
			[
				makeTable({
					name: 'jobs',
					columns: [
						makeCol('id'),
						makeCol('status', {
							type: 'string',
							originalDbType: 'status',
						}),
					],
					indexes: [
						{
							name: 'idx_jobs_status',
							columns: ['id', 'status'],
						},
					],
				}),
			],
			[{ name: 'status', values: ['active', 'pending'] }],
		);
		const dbModel = makeModel(
			[
				makeTable({
					name: 'jobs',
					columns: [
						makeCol('id'),
						makeCol('status', {
							type: 'string',
							originalDbType: 'status',
						}),
					],
					indexes: [{ name: 'idx_jobs_status', columns: ['id'] }],
				}),
			],
			[{ name: 'status', values: ['active'] }],
		);
		mockCanonicalizeExpressionSurfaces.mockResolvedValue({
			desired,
			database: dbModel,
			defaultOutcomes: [],
			indexPredicateOutcomes: [
				{
					side: 'desired',
					table: 'jobs',
					index: 'idx_jobs_status',
					status: 'unavailable',
				},
			],
		});

		await expect(
			comparePgDatabaseSchema(makeAdapter(dbModel), desired),
		).resolves.toMatchObject({
			changes: expect.arrayContaining([
				expect.objectContaining({ kind: 'alter_enum_add_value' }),
				expect.objectContaining({ kind: 'drop_index' }),
				expect.objectContaining({ kind: 'create_index' }),
			]),
		});
	});

	it('throws on repeated CHECK drift when canonicalization falls back to raw comparison', async () => {
		const desiredExpression = "CHECK ((status = 'skipped'))";
		const databaseExpression = "CHECK ((status = 'skipped'::text))";
		const desired = makeModel([
			makeTable({
				name: 'jobs',
				checkConstraints: [
					{ name: 'jobs_status_check', expression: desiredExpression },
				],
			}),
		]);
		const dbModel = makeModel([
			makeTable({
				name: 'jobs',
				checkConstraints: [
					{ name: 'jobs_status_check', expression: databaseExpression },
				],
			}),
		]);
		mockCanonicalizeExpressionSurfaces.mockImplementation(
			async (_adapter, desiredModel, databaseModel, options) => {
				options?.onWarning?.({
					table: 'jobs',
					kind: 'check_constraint',
					name: 'jobs_status_check',
					constraint: 'jobs_status_check',
					message:
						'Could not canonicalize CHECK constraint "jobs_status_check" on table "jobs" with PostgreSQL; falling back to best-effort raw string comparison. Reason: scratch DDL failed',
					cause: new Error('scratch DDL failed'),
				});
				return { desired: desiredModel, database: databaseModel };
			},
		);
		const adapter = makeAdapter(dbModel);

		await expect(
			comparePgDatabaseSchema(adapter, desired, {
				previouslyAppliedDiff: checkExpressionDiff(
					'jobs',
					'jobs_status_check',
					databaseExpression,
					desiredExpression,
				),
				onWarning: vi.fn(),
			}),
		).rejects.toMatchObject({
			name: NonConvergentSchemaDiffError.name,
			message: expect.stringContaining(
				'Non-convergent diff for CHECK constraint "jobs_status_check" on table "jobs": ',
			),
		});
	});

	it('refuses raw unnamed predicates with index replacements under database casing without pair matching', async () => {
		const desiredPredicate = "status = 'pending'";
		const databasePredicate = "(status)::text = 'pending'::text";
		const desired = makeModel([
			makeTable({
				name: 'jobQueue',
				indexes: [
					{
						columns: ['id'],
						where: desiredPredicate,
					},
				],
			}),
		]);
		const dbModel = makeModel([
			makeTable({
				name: 'job_queue',
				indexes: [
					{
						name: 'idx_job_queue_id',
						columns: ['id'],
						where: databasePredicate,
					},
				],
			}),
		]);
		const adapter = makeAdapter(dbModel, async () => {
			throw tempTablePermissionDeniedError();
		});

		await expect(
			comparePgDatabaseSchema(adapter, desired, {
				dbCasing: 'snake_case',
				onWarning: vi.fn(),
			}),
		).rejects.toBeInstanceOf(RawIndexPredicateFallbackError);
		await expect(
			comparePgDatabaseSchema(adapter, desired, {
				dbCasing: 'snake_case',
				onWarning: vi.fn(),
			}),
		).rejects.toThrow('Grant TEMP');
		await expect(
			comparePgDatabaseSchema(adapter, desired, {
				dbCasing: 'snake_case',
				onWarning: vi.fn(),
			}),
		).rejects.toThrow(
			'permission denied to create temporary tables in database "dbsp_test"',
		);
	});

	it('names CREATE SEQUENCE and the schema CREATE permission when staging blocks a partial-index migration', async () => {
		const desired = makeModel([
			makeTable({
				name: 'jobs',
				indexes: [
					{
						name: 'jobs_pending_idx',
						columns: ['id'],
						where: "status = 'pending'",
					},
				],
			}),
		]);
		const dbModel = makeModel([makeTable({ name: 'jobs' })]);
		const cause = new PlannedSchemaStagingError(
			'CREATE SEQUENCE',
			pgError('42501', 'permission denied for schema "tenant"'),
		);
		mockCanonicalizeExpressionSurfaces.mockResolvedValue({
			desired,
			database: dbModel,
			defaultOutcomes: [],
			indexPredicateOutcomes: [
				{
					side: 'desired',
					table: 'jobs',
					index: 'jobs_pending_idx',
					status: 'unavailable',
					comparison: 'raw',
					reason: cause,
					unavailableCause: 'infrastructure',
				},
			],
		});

		await expect(
			comparePgDatabaseSchema(makeAdapter(dbModel), desired, {
				onWarning: vi.fn(),
			}),
		).rejects.toThrow(
			'CREATE SEQUENCE requires CREATE on the target schema, not TEMP',
		);
		await expect(
			comparePgDatabaseSchema(makeAdapter(dbModel), desired, {
				onWarning: vi.fn(),
			}),
		).rejects.toThrow('permission denied for schema "tenant"');
	});

	it('refuses an ordinary-to-partial same-name index replacement during raw fallback', async () => {
		const desired = makeModel([
			makeTable({
				name: 'jobQueue',
				indexes: [
					{
						name: 'idx_jobs_state',
						columns: ['id'],
						where: "status = 'pending'",
					},
				],
			}),
		]);
		const dbModel = makeModel([
			makeTable({
				name: 'job_queue',
				indexes: [{ name: 'idx_jobs_state', columns: ['id'] }],
			}),
		]);
		const adapter = makeAdapter(dbModel, async () => {
			throw tempTablePermissionDeniedError();
		});

		await expect(
			comparePgDatabaseSchema(adapter, desired, {
				dbCasing: 'snake_case',
				onWarning: vi.fn(),
			}),
		).rejects.toBeInstanceOf(RawIndexPredicateFallbackError);
	});

	it('refuses a drop-only partial index during raw fallback because DOWN recreates it', async () => {
		const desired = makeModel([makeTable({ name: 'jobQueue' })]);
		const dbModel = makeModel([
			makeTable({
				name: 'job_queue',
				indexes: [
					{
						name: 'idx_job_queue_pending',
						columns: ['id'],
						where: "status = 'pending'",
					},
				],
			}),
		]);
		const adapter = makeAdapter(dbModel, async () => {
			throw tempTablePermissionDeniedError();
		});

		await expect(
			comparePgDatabaseSchema(adapter, desired, {
				dbCasing: 'snake_case',
				onWarning: vi.fn(),
			}),
		).rejects.toBeInstanceOf(RawIndexPredicateFallbackError);
	});

	describe('beside a change that needs a data migration', () => {
		const byId = { partition: { strategy: 'RANGE', columns: ['id'] } } as const;
		const pending = {
			name: 'jobs_pending',
			columns: ['id'],
			where: "status = 'pending'",
		};
		const compare = (
			desired: Parameters<typeof makeModel>,
			live: Parameters<typeof makeModel>,
		) =>
			comparePgDatabaseSchema(
				makeAdapter(makeModel(...live), async () => {
					throw tempTablePermissionDeniedError();
				}),
				makeModel(...desired),
				{ dbCasing: 'snake_case', onWarning: vi.fn() },
			);

		it('returns the diff when neither direction creates a partial index', async () => {
			const jobs = { name: 'jobs', indexes: [pending] };
			const diff = await compare(
				[[makeTable(jobs)]],
				[[makeTable({ ...jobs, ...byId })]],
			);
			expect(diff.changes.map(({ kind }) => kind)).toEqual([
				'partition_change',
			]);
		});

		it('returns a policy whose roles the schema does not declare', async () => {
			const jobs = { name: 'jobs', indexes: [pending] };
			const diff = await compare(
				[[makeTable({ ...jobs, rowSecurity: { policies: [{ name: 'p' }] } })]],
				[
					[
						makeTable({
							...jobs,
							rowSecurity: { policies: [{ name: 'p', roles: ['app'] }] },
						}),
					],
				],
			);
			expect(diff.changes.map(({ kind }) => kind)).toEqual([
				'policy_roles_undeclared',
			]);
		});

		it('refuses a raw partial index that only DOWN creates', async () => {
			await expect(
				compare(
					[[makeTable({ name: 'jobs' })]],
					[[makeTable({ name: 'jobs', indexes: [pending], ...byId })]],
				),
			).rejects.toBeInstanceOf(RawIndexPredicateFallbackError);
		});

		it('refuses a raw partial index that uses a value the diff adds', async () => {
			const jobs = (where: string) =>
				makeTable({
					name: 'jobs',
					columns: [
						makeCol('id'),
						makeCol('status', { type: 'string', originalDbType: 'status' }),
					],
					indexes: [{ ...pending, where }],
				});
			await expect(
				compare(
					[
						[jobs("status = 'pending'")],
						[
							{ name: 'status', values: ['active', 'pending'] },
							{ name: 'shade', values: ['red'] },
						],
					],
					[
						[jobs("status = 'active'")],
						[
							{ name: 'status', values: ['active'] },
							{ name: 'shade', values: ['red', 'blue'] },
						],
					],
				),
			).rejects.toMatchObject({
				name: PartialIndexPredicateNewEnumValueError.name,
				addedEnumValues: [{ enumName: 'status', value: 'pending' }],
			});
		});
	});

	it('allows a raw expression-keyed partial index when canonicalization is opted out', async () => {
		const desired = makeModel([
			makeTable({
				name: 'auditLog',
				columns: [makeCol('id'), makeCol('email', { type: 'string' })],
				indexes: [
					{
						columns: [],
						expressions: ['lower(email)'],
						where: 'active',
					},
				],
			}),
		]);
		const dbModel = makeModel([makeTable({ name: 'audit_log' })]);

		await expect(
			comparePgDatabaseSchema(makeAdapter(dbModel), desired, {
				dbCasing: 'snake_case',
				canonicalizeExpressions: false,
			}),
		).resolves.toMatchObject({
			changes: expect.arrayContaining([
				expect.objectContaining({ kind: 'create_index' }),
			]),
		});
		expect(mockCanonicalizeExpressionSurfaces).not.toHaveBeenCalled();
	});

	it('refuses a desired-only expression-keyed partial index during raw fallback', async () => {
		const desired = makeModel([
			makeTable({
				name: 'auditLog',
				columns: [makeCol('id'), makeCol('email', { type: 'string' })],
				indexes: [
					{
						columns: [],
						expressions: ['lower(email)'],
						where: "status = 'pending'",
					},
				],
			}),
		]);
		const dbModel = makeModel([makeTable({ name: 'audit_log' })]);
		const adapter = makeAdapter(dbModel, async () => {
			throw tempTablePermissionDeniedError();
		});
		await expect(
			comparePgDatabaseSchema(adapter, desired, {
				dbCasing: 'snake_case',
				onWarning: vi.fn(),
			}),
		).rejects.toMatchObject({
			name: ExpressionKeyedIndexPredicateCanonicalizationUnsupportedError.name,
			message:
				'Partial-index predicates on indexes with expression keys cannot be canonicalized: the declared predicate of index "idx_audit_log_" on table "audit_log". Use a column-keyed partial index instead.',
		});
	});

	it('refuses raw unnamed predicates when index changes are on different normalized tables', async () => {
		const desired = makeModel([
			makeTable({ name: 'jobQueue' }),
			makeTable({
				name: 'auditLog',
				indexes: [
					{
						columns: ['id'],
						where: "status = 'pending'",
					},
				],
			}),
		]);
		const dbModel = makeModel([
			makeTable({
				name: 'job_queue',
				indexes: [
					{
						name: 'idx_job_queue_id',
						columns: ['id'],
						where: "(status)::text = 'pending'::text",
					},
				],
			}),
			makeTable({ name: 'audit_log' }),
		]);
		const adapter = makeAdapter(dbModel, async () => {
			throw tempTablePermissionDeniedError();
		});

		await expect(
			comparePgDatabaseSchema(adapter, desired, {
				dbCasing: 'snake_case',
				onWarning: vi.fn(),
			}),
		).rejects.toThrow(RawIndexPredicateFallbackError);
	});
});
