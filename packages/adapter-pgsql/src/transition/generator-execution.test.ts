import {
	canonicalJsonDigest,
	outcomeClaimId,
	type ValidatedManagedStepManifest,
	validateNormalizedManagedStepManifest,
} from '@dbsp/core/internal';
import type {
	LedgerAddress,
	ManagedStepCreationDigest,
	NormalizedManagedStep,
} from '@dbsp/types';
import type { PoolClient } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pgCreationRecord } from '../ddl/creation-digest.js';
import {
	type GeneratedIdentityObservation,
	type GeneratedStructuralObservation,
	readGeneratedPostcondition,
} from '../ddl/generated-postcondition-reader.js';
import {
	type GeneratedPostconditionSession,
	withGeneratedPostconditionSession,
} from '../ddl/generated-postcondition-verifier.js';
import {
	generatedPostconditionDigest,
	generatedPostconditionForChange,
	pgDeclaredSequenceAdoptionDeclaration,
} from '../ddl/managed-step-manifest.js';
import { executeGeneratorPlan } from './generator-execution.js';
import { readPgOutcomeSessionCompromise } from './outcome-protocol.js';

const executePgAdmittedOperation = vi.hoisted(() => vi.fn());
const preflightPgDeclaredAdoption = vi.hoisted(() => vi.fn());
const executePgDeclaredAdoption = vi.hoisted(() => vi.fn());
const executePgPersistedTableReaddress = vi.hoisted(() => vi.fn());
const readGeneratedPostconditionMock = vi.hoisted(() => vi.fn());
const readGeneratedPostconditionReadBackMock = vi.hoisted(() => vi.fn());
const replayReads = vi.hoisted(() => ({
	catalogue: undefined as undefined | ((...args: unknown[]) => unknown),
	chain: undefined as undefined | ((...args: unknown[]) => unknown),
	projection: undefined as undefined | ((...args: unknown[]) => unknown),
	pinned: undefined as undefined | ((...args: unknown[]) => unknown),
	divergent: new WeakSet<object>(),
}));
const generatedPostconditionReaderDelegates = vi.hoisted(() => ({
	reader:
		undefined as unknown as typeof import('../ddl/generated-postcondition-reader.js').readGeneratedPostcondition,
	readerReadBack:
		undefined as unknown as typeof import('../ddl/generated-postcondition-reader.js').readGeneratedPostconditionReadBack,
}));

vi.mock('../ddl/generated-postcondition-reader.js', async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import('../ddl/generated-postcondition-reader.js')
		>();
	generatedPostconditionReaderDelegates.reader =
		actual.readGeneratedPostcondition;
	generatedPostconditionReaderDelegates.readerReadBack =
		actual.readGeneratedPostconditionReadBack;
	return {
		...actual,
		readGeneratedPostcondition: (...args: unknown[]) =>
			readGeneratedPostconditionMock(...args),
		readGeneratedPostconditionReadBack: (...args: unknown[]) =>
			readGeneratedPostconditionReadBackMock(...args),
	};
});

// The canned query scripts below answer the proof's own reads; restoring the
// session settings around scratch DDL is proved on a real server.
vi.mock('./catalogue-identity.js', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('./catalogue-identity.js')>();
	return {
		...actual,
		readPgCatalogueIdentity: (...args: unknown[]) =>
			replayReads.catalogue
				? replayReads.catalogue(...args)
				: (actual.readPgCatalogueIdentity as (...a: unknown[]) => unknown)(
						...args,
					),
	};
});

vi.mock('./chain-reader.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./chain-reader.js')>();
	return {
		...actual,
		readPgLedgerAddressChain: (...args: unknown[]) =>
			replayReads.chain
				? replayReads.chain(...args)
				: (actual.readPgLedgerAddressChain as (...a: unknown[]) => unknown)(
						...args,
					),
	};
});

vi.mock('@dbsp/core/internal', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@dbsp/core/internal')>();
	return {
		...actual,
		projectLedgerChain: (...args: unknown[]) =>
			replayReads.projection
				? replayReads.projection(...args)
				: (actual.projectLedgerChain as (...a: unknown[]) => unknown)(...args),
	};
});

vi.mock(
	'../ddl/generated-postcondition-verifier.js',
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import('../ddl/generated-postcondition-verifier.js')
			>();
		return {
			...actual,
			isStructuralMismatchFailure: (error: unknown) =>
				(typeof error === 'object' &&
					error !== null &&
					replayReads.divergent.has(error)) ||
				actual.isStructuralMismatchFailure(error),
			withPinnedGeneratedPostconditionSession: (...args: unknown[]) =>
				replayReads.pinned
					? replayReads.pinned(...args)
					: (
							actual.withPinnedGeneratedPostconditionSession as (
								...a: unknown[]
							) => unknown
						)(...args),
		};
	},
);

vi.mock('./generated-ddl-settings.js', () => ({
	readPgGeneratedDdlSettings: async () => ({}),
	applyPgGeneratedDdlSettings: async () => undefined,
}));

vi.mock('./adoption.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./adoption.js')>();
	return {
		...actual,
		preflightPgDeclaredAdoption: (...args: unknown[]) =>
			preflightPgDeclaredAdoption(...args),
		executePgDeclaredAdoption: (...args: unknown[]) =>
			executePgDeclaredAdoption(...args),
	};
});

vi.mock('./outcome-protocol.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./outcome-protocol.js')>();
	return {
		...actual,
		executePgAdmittedOperation: (...args: unknown[]) =>
			executePgAdmittedOperation(...args),
	};
});

vi.mock('./readdress.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./readdress.js')>();
	return {
		...actual,
		executePgPersistedTableReaddress: (...args: unknown[]) =>
			executePgPersistedTableReaddress(...args),
	};
});

beforeEach(() => {
	replayReads.catalogue = undefined;
	replayReads.chain = undefined;
	replayReads.projection = undefined;
	replayReads.pinned = undefined;
	readGeneratedPostconditionMock.mockReset();
	readGeneratedPostconditionReadBackMock.mockReset();
	readGeneratedPostconditionMock.mockImplementation(
		generatedPostconditionReaderDelegates.reader,
	);
	readGeneratedPostconditionReadBackMock.mockImplementation(
		generatedPostconditionReaderDelegates.readerReadBack,
	);
});

const generatedIdentityObservation = {
	value: { kind: 'identity-observed' },
	digest: 'identity-observation',
	payloadKind: 'generated-identity-observation',
} satisfies GeneratedIdentityObservation;
// @ts-expect-error Generated identity evidence cannot occupy a structural slot.
const identityInStructuralSlot: GeneratedStructuralObservation =
	generatedIdentityObservation;
void identityInStructuralSlot;

async function readTestGeneratedPostcondition(
	executor: Pick<GeneratedPostconditionSession, 'query'>,
	step: NormalizedManagedStep,
	address: Parameters<typeof readGeneratedPostcondition>[2],
) {
	const declaration = step.expectedDeclaration;
	const material =
		declaration?.value &&
		typeof declaration.value === 'object' &&
		!Array.isArray(declaration.value) &&
		typeof (declaration.value as { postconditionVersion?: unknown })
			.postconditionVersion === 'number'
			? {
					...step,
					expectedDeclaration: {
						...declaration,
						digest: generatedPostconditionDigest(
							declaration.value as { postconditionVersion: number },
						),
					},
				}
			: step;
	return withGeneratedPostconditionSession(
		{
			connect: async () => ({
				query: async (sql: string, params?: readonly unknown[]) => {
					if (sql.startsWith('LOCK TABLE ONLY')) return { rows: [] };
					const result = await executor.query(sql, params);
					if (!sql.includes('pg_catalog.current_database()')) return result;
					return {
						rows: result.rows.map((row) => ({
							database_name: 'app',
							relation_oid: '101',
							...(sql.includes('type_item.oid')
								? { relation_kind: 'e', object_oid: '102' }
								: sql.includes('pg_catalog.pg_extension extension')
									? { relation_kind: 'x', object_oid: '102' }
									: sql.includes(
												'relation.oid::text AS relation_oid, relation.oid::text AS object_oid',
											)
										? { relation_kind: 'S', object_oid: '102' }
										: sql.includes('index_relation.oid')
											? {
													relation_kind: 'i',
													parent_relation_kind: 'r',
													table_name: 'accounts',
												}
											: sql.includes('constraint_item.oid')
												? { relation_kind: 'r', constraint_name: params?.[2] }
												: { relation_kind: 'r' }),
							...(sql.includes('attribute.attnum')
								? { attribute_number: 1 }
								: {}),
							...(sql.includes('index_relation.oid') ||
							sql.includes('constraint_item.oid')
								? { object_oid: '102' }
								: {}),
							...row,
						})),
					};
				},
				release: () => undefined,
			}),
		},
		(session) => readGeneratedPostcondition(session, material, address),
	);
}

const dataDestructiveStep: NormalizedManagedStep = {
	stepKey: 'generator:0',
	order: 0,
	segmentId: 'generator-segment-0',
	dependencyOrder: [],
	address: {
		scope: 'schema',
		engine: 'postgresql',
		database: 'app',
		schema: 'tenant',
		kind: 'table',
		name: 'accounts',
	},
	claimKind: 'intent',
	plannedClaimKeys: ['generator:0:root'],
	statementBundle: {
		statements: [
			{
				ordinal: 0,
				sql: 'ALTER TABLE tenant.accounts ALTER COLUMN id TYPE bigint',
			},
		],
	},
	classification: 'data-destructive',
	requiresVacancy: false,
	replayPolicy: 'recorded',
};

function declaredAdoptionStep(
	stepKey: string,
	order: number,
): NormalizedManagedStep {
	return {
		...dataDestructiveStep,
		stepKey,
		order,
		segmentId: `generator-segment-${order}`,
		claimKind: 'adopt-intent',
		plannedClaimKeys: [`${stepKey}:root`],
		statementBundle: { statements: [] },
		classification: 'non-destructive',
		selection: { kind: 'adoption', selector: 'table:accounts' },
		lifecycle: {
			kind: 'adoption',
			shape: { name: 'accounts', columns: [], foreignKeys: [], indexes: [] },
		},
		expectedDeclaration: { value: { kind: 'table' }, digest: 'declared' },
		expectedCatalogueIdentity: {
			engine: 'postgresql',
			format: 1,
			value: { oid: '1' },
		},
	};
}

function declaredSequenceAdoptionStep(
	stepKey: string,
	order: number,
): NormalizedManagedStep {
	return {
		...dataDestructiveStep,
		stepKey,
		order,
		segmentId: `generator-segment-${order}`,
		address: {
			scope: 'schema',
			engine: 'postgresql',
			database: 'app',
			schema: 'tenant',
			kind: 'sequence',
			name: 'union_group_seq',
		},
		claimKind: 'adopt-intent',
		plannedClaimKeys: [`${stepKey}:root`],
		statementBundle: { statements: [] },
		classification: 'non-destructive',
		requiresVacancy: false,
		selection: { kind: 'adoption', selector: 'sequence:union_group_seq' },
		lifecycle: {
			kind: 'sequence-adoption',
			shape: { name: 'union_group_seq' },
		},
		expectedDeclaration: pgDeclaredSequenceAdoptionDeclaration({
			name: 'union_group_seq',
		}),
		expectedCatalogueIdentity: {
			engine: 'postgresql',
			format: 1,
			value: { oid: '1' },
		},
	};
}

/** Every generated fixture uses the address-free v3 declaration contract. */
function v3<const Declaration extends Record<string, unknown>>(
	declaration: Declaration,
) {
	return {
		postconditionVersion: 3 as const,
		targetBinding: {
			bindingVersion: 1 as const,
			bindingKind: 'managed-step-address' as const,
		},
		declaration: { canonicalFormVersion: 1 as const, ...declaration },
	};
}

function indexProjectionRow(overrides: Record<string, unknown> = {}) {
	return {
		schema_name: 'tenant',
		table_name: 'accounts',
		index_name: 'accounts_id_idx',
		method_name: 'btree',
		is_unique: false,
		is_valid: true,
		is_ready: true,
		is_live: true,
		nulls_not_distinct: false,
		is_primary: false,
		is_exclusion: false,
		is_immediate: true,
		is_constraint_owned: false,
		key_count: 1,
		key_columns: ['id'],
		key_definitions: ['id'],
		include_columns: [],
		opclasses: ['int4_ops'],
		key_options: ['0'],
		reloptions: [],
		predicate_expression: null,
		...overrides,
	};
}

function columnProjectionRow(overrides: Record<string, unknown> = {}) {
	return {
		relation_kind: 'r',
		column_name: 'id',
		column_type: 'integer',
		column_type_schema: 'pg_catalog',
		is_not_null: true,
		column_default: null,
		collation_name: null,
		identity_kind: '',
		...overrides,
	};
}

function indexReadbackExecutor(input: {
	readonly live?: Record<string, unknown>;
	readonly staged?: Record<string, unknown>;
}) {
	return {
		query: vi.fn(async (sql: string) => {
			if (sql.startsWith('LOCK TABLE ONLY')) return { rows: [] };
			if (sql.includes('FROM pg_catalog.pg_class index_relation'))
				return {
					rows: [
						{
							database_name: 'app',
							relation_kind: 'i',
							parent_relation_kind: 'r',
							relation_oid: '101',
							object_oid: '102',
							table_name: 'accounts',
						},
					],
				};
			if (sql.includes('::pg_catalog.regclass'))
				return { rows: [indexProjectionRow(input.staged)] };
			if (sql.includes('index_meta.indisunique'))
				return { rows: [indexProjectionRow(input.live)] };
			return { rows: [] };
		}),
	};
}

describe('generator execution fixture shim', () => {
	it('names an undecodable generated declaration rather than a missing structural postcondition', async () => {
		await expect(
			readTestGeneratedPostcondition(
				{ query: vi.fn() },
				dataDestructiveStep,
				dataDestructiveStep.address!,
			),
		).rejects.toThrow(
			'generated table step generator:0 has no decodable generated declaration',
		);
	});

	it('dispatches an absence declaration through the destructive absence read-back', async () => {
		const step = {
			...dataDestructiveStep,
			expectedDeclaration: {
				value: v3({ kind: 'absent' }),
				digest: 'absence-postcondition',
			},
		} as NormalizedManagedStep;
		const query = vi.fn(async () => ({ rows: [] }));
		await expect(
			readTestGeneratedPostcondition({ query }, step, step.address!),
		).resolves.toMatchObject({ value: { kind: 'absent' } });
		expect(query).toHaveBeenCalled();
	});

	it('refuses a deferred declaration/address kind mismatch before catalogue observation', async () => {
		const query = vi.fn(async (_sql: string) => ({ rows: [{ oid: '401' }] }));
		const address = {
			scope: 'schema' as const,
			engine: 'postgresql',
			database: 'app',
			schema: 'tenant',
			kind: 'sequence' as const,
			name: 'accounts_id_seq',
		};
		const step = {
			...dataDestructiveStep,
			address,
			expectedDeclaration: {
				value: v3({ kind: 'enum', labels: ['active'] }),
				digest: 'v3-postcondition',
			},
		} as unknown as NormalizedManagedStep;
		await expect(
			readTestGeneratedPostcondition({ query }, step, address),
		).rejects.toThrow('generated postcondition binding');
		expect(
			query.mock.calls.some(([sql]) =>
				String(sql).includes('pg_catalog.current_database()'),
			),
		).toBe(false);
	});

	it('normalizes deferred observation payloads before their persisted JSON round trip', async () => {
		const address = {
			scope: 'database' as const,
			engine: 'postgresql',
			database: 'app',
			kind: 'extension' as const,
			name: 'pgcrypto',
		};
		const step = {
			...dataDestructiveStep,
			address,
			expectedDeclaration: {
				value: v3({ kind: 'extension', version: '1.0' }),
				digest: 'v3-postcondition',
			},
		} as unknown as NormalizedManagedStep;
		const observed = await readTestGeneratedPostcondition(
			{ query: vi.fn(async () => ({ rows: [{ oid: '401' }] })) },
			step,
			address,
		);
		expect(observed.value).toEqual(JSON.parse(JSON.stringify(observed.value)));
		expect(
			Object.hasOwn((observed.value as { address: object }).address, 'schema'),
		).toBe(false);
	});

	it.each([
		[
			'non-CHECK constraint',
			v3({
				kind: 'constraint',
				constraint: {
					type: 'p',
					columns: ['id'],
					deferrable: false,
					initiallyDeferred: false,
					enforced: true,
				},
			}),
			{
				...dataDestructiveStep.address,
				kind: 'constraint',
				name: 'accounts_pkey',
				parent: dataDestructiveStep.address,
			},
			undefined,
			undefined,
		],
		[
			'enum',
			v3({ kind: 'enum', labels: ['active'] }),
			{
				...dataDestructiveStep.address,
				kind: 'enum',
				name: 'status',
				parent: undefined,
			},
			undefined,
			undefined,
		],
		[
			'sequence',
			v3({ kind: 'sequence', startValue: '1', incrementBy: '1' }),
			{
				...dataDestructiveStep.address,
				kind: 'sequence',
				name: 'accounts_id_seq',
				parent: undefined,
			},
			undefined,
			undefined,
		],
		[
			'extension',
			v3({ kind: 'extension', version: '1.0' }),
			{
				scope: 'database',
				engine: 'postgresql',
				database: 'app',
				kind: 'extension',
				name: 'pgcrypto',
			},
			undefined,
			undefined,
		],
	] as const)(
		'records an identity-only observation for every deferred v3 %s kind',
		async (_label, value, address, _verify, _result) => {
			const step = {
				...dataDestructiveStep,
				address,
				expectedDeclaration: { value, digest: 'v3-postcondition' },
			} as unknown as NormalizedManagedStep;
			await readTestGeneratedPostcondition(
				{ query: vi.fn(async () => ({ rows: [{ oid: '401' }] })) },
				step,
				address as LedgerAddress,
			);
			const observed = await readTestGeneratedPostcondition(
				{ query: vi.fn(async () => ({ rows: [{ oid: '401' }] })) },
				step,
				address as LedgerAddress,
			);
			expect(observed.value).toMatchObject({
				kind: 'identity-observed',
				observedKind: address.kind,
				structuralSemantics: 'unverified',
			});
		},
	);

	it('binds adoption and re-address claims to the recorded attempt namespace', async () => {
		const attempts: string[] = [];
		preflightPgDeclaredAdoption.mockResolvedValue({ outcome: 'ready' });
		executePgDeclaredAdoption.mockResolvedValue({ outcome: 'completed' });
		executePgPersistedTableReaddress.mockResolvedValue({
			outcome: 'completed',
			pairId: 'pair',
		});
		const lifecycleStep = (kind: 'adoption' | 'readdress') =>
			({
				...dataDestructiveStep,
				stepKey: kind,
				order: kind === 'adoption' ? 0 : 1,
				segmentId:
					kind === 'adoption' ? 'generator-segment-0' : 'generator-segment-1',
				plannedClaimKeys: [`${kind}:root`],
				claimKind: kind === 'adoption' ? 'adopt-intent' : 'readdress-intent',
				classification:
					kind === 'adoption' ? 'non-destructive' : 'paired-readdress',
				statementBundle: { statements: [] },
				selection: { kind, selector: 'table:accounts' },
				lifecycle:
					kind === 'adoption'
						? { kind, shape: {} }
						: {
								kind,
								declaration: {
									from: { name: 'accounts' },
									to: { name: 'accounts_next' },
								},
							},
				...(kind === 'adoption'
					? {
							expectedDeclaration: {
								value: { kind: 'table' },
								digest: 'declared',
							},
							expectedCatalogueIdentity: {
								engine: 'postgresql',
								format: 1,
								value: { oid: '1' },
							},
						}
					: {}),
			}) as unknown as NormalizedManagedStep;
		await expect(
			executeGeneratorPlan({
				pool: {
					query: vi.fn().mockResolvedValue({ rows: [{ database_id: 'app' }] }),
					connect: vi.fn(),
				} as never,
				run: {} as never,
				plan: {
					steps: [lifecycleStep('adoption'), lifecycleStep('readdress')],
				},
				planDigest: 'reviewed-plan',
				schema: 'tenant',
				runId: 'reviewed-run',
				recordAttempt: async (executionId) => {
					attempts.push(executionId);
				},
			}),
		).resolves.toEqual({ outcome: 'completed' });
		const executionId = attempts[0];
		expect(executionId).toMatch(/^dbsp\.generator\.execution\./);
		expect(executePgDeclaredAdoption).toHaveBeenCalledWith(
			expect.objectContaining({ executionId }),
		);
		expect(executePgPersistedTableReaddress).toHaveBeenCalledWith(
			expect.objectContaining({ executionId }),
		);
	});

	it('uses a pinned client as the admitted operation executor', async () => {
		executePgAdmittedOperation.mockResolvedValue({
			kind: 'executed-single-outcome',
		});
		const executor = {
			query: vi.fn().mockResolvedValue({ rows: [{ database_id: 'app' }] }),
			connect: vi.fn(),
			release: vi.fn(),
		};
		const step: NormalizedManagedStep = {
			...dataDestructiveStep,
			classification: 'non-destructive',
			statementBundle: {
				statements: [
					{ ordinal: 0, sql: 'CREATE TABLE tenant.accounts (id integer)' },
				],
			},
		};

		await expect(
			executeGeneratorPlan({
				pool: executor as unknown as PoolClient,
				run: {} as never,
				plan: { steps: [step] },
				planDigest: 'reviewed-plan',
				schema: 'tenant',
				runId: 'reviewed-run',
				recordAttempt: async () => undefined,
			}),
		).resolves.toEqual({ outcome: 'completed' });

		expect(executePgAdmittedOperation).toHaveBeenCalledWith(
			executor,
			expect.any(Object),
		);
		expect(executor.connect).not.toHaveBeenCalled();
	});

	it('refuses adoption on a pinned client executor', async () => {
		const executor = {
			query: vi.fn().mockResolvedValue({ rows: [{ database_id: 'app' }] }),
			release: vi.fn(),
		};
		const step = {
			...dataDestructiveStep,
			stepKey: 'adoption:0',
			claimKind: 'adopt-intent',
			classification: 'non-destructive',
			statementBundle: { statements: [] },
			selection: { kind: 'adoption', selector: 'table:accounts' },
			lifecycle: { kind: 'adoption', shape: {} },
			expectedDeclaration: { value: { kind: 'table' }, digest: 'declared' },
			expectedCatalogueIdentity: {
				engine: 'postgresql',
				format: 1,
				value: { oid: '1' },
			},
		} as unknown as NormalizedManagedStep;

		await expect(
			executeGeneratorPlan({
				pool: executor as unknown as PoolClient,
				run: {} as never,
				plan: { steps: [step] },
				planDigest: 'reviewed-plan',
				schema: 'tenant',
				runId: 'reviewed-run',
				recordAttempt: async () => undefined,
			}),
		).resolves.toEqual({
			outcome: 'execution-failed',
			detail:
				'adoption step adoption:0 requires a pool executor for live shape introspection',
		});
	});

	it('does not complete a sequence adoption as an empty statement step', async () => {
		preflightPgDeclaredAdoption.mockClear();
		executePgDeclaredAdoption.mockClear();
		const executor = {
			query: vi.fn().mockResolvedValue({ rows: [{ database_id: 'app' }] }),
			connect: vi.fn(),
		};
		await expect(
			executeGeneratorPlan({
				pool: executor as never,
				run: {} as never,
				plan: {
					steps: [declaredSequenceAdoptionStep('sequence-adoption:0', 0)],
				},
				planDigest: 'reviewed-plan',
				schema: 'tenant',
				runId: 'reviewed-run',
				recordAttempt: async () => undefined,
			}),
		).resolves.toEqual({
			outcome: 'execution-failed',
			detail:
				'sequence adoption step sequence-adoption:0 requires a declared shape verifier',
		});
		expect(preflightPgDeclaredAdoption).not.toHaveBeenCalled();
		expect(executePgDeclaredAdoption).not.toHaveBeenCalled();
	});

	it('refuses a non-canonical sequence declaration before preflight', async () => {
		preflightPgDeclaredAdoption.mockClear();
		const executor = {
			query: vi.fn().mockResolvedValue({ rows: [{ database_id: 'app' }] }),
			connect: vi.fn(),
		};
		const step = {
			...declaredSequenceAdoptionStep('sequence-adoption:0', 0),
			expectedDeclaration: { value: { kind: 'sequence' }, digest: 'declared' },
		};

		await expect(
			executeGeneratorPlan({
				pool: executor as never,
				run: {} as never,
				plan: { steps: [step] },
				planDigest: 'reviewed-plan',
				schema: 'tenant',
				runId: 'reviewed-run',
				recordAttempt: async () => undefined,
				verifyDeclaredAdoptionShape: async () => true,
			}),
		).resolves.toEqual({
			outcome: 'adoption-refused',
			detail:
				'sequence adoption step sequence-adoption:0 has a non-canonical declared sequence',
			refusal: {
				address: expect.objectContaining({ name: 'union_group_seq' }),
			},
		});
		expect(preflightPgDeclaredAdoption).not.toHaveBeenCalled();
	});

	it('refuses an undispatched adopt-intent before completing an empty step', async () => {
		const validated = validateNormalizedManagedStepManifest([
			dataDestructiveStep,
		]);
		if (!validated.ok) throw new Error(validated.detail);
		const malformedManifest: ValidatedManagedStepManifest = Object.assign(
			Object.create(null),
			{
				steps: [
					{
						...dataDestructiveStep,
						claimKind: 'adopt-intent' as const,
						classification: 'non-destructive' as const,
						statementBundle: { statements: [] },
						requiresVacancy: false,
						replayPolicy: 'recorded' as const,
					},
				],
			},
		);

		await expect(
			executeGeneratorPlan({
				pool: {
					query: vi.fn().mockResolvedValue({ rows: [{ database_id: 'app' }] }),
					connect: vi.fn(),
				} as never,
				run: {} as never,
				manifest: malformedManifest,
				planDigest: 'reviewed-plan',
				schema: 'tenant',
				runId: 'reviewed-run',
				recordAttempt: async () => undefined,
			}),
		).resolves.toEqual({
			outcome: 'execution-failed',
			detail: 'adoption step generator:0 was not dispatched as an adoption',
		});
	});

	it('refuses sequence adoption when its claim-time shape check changes', async () => {
		preflightPgDeclaredAdoption.mockImplementation(async (input) => {
			await input.shapeMatches(input.executor);
			return { outcome: 'ready' };
		});
		executePgDeclaredAdoption.mockImplementation(async (input) => ({
			outcome: (await input.shapeMatches(input.executor))
				? 'completed'
				: 'adoption-refused',
			detail: 'live shape mismatch',
		}));
		const executor = {
			query: vi.fn().mockResolvedValue({ rows: [{ database_id: 'app' }] }),
			connect: vi.fn(),
		};
		const verifier = vi.fn(async () => verifier.mock.calls.length === 1);
		await expect(
			executeGeneratorPlan({
				pool: executor as never,
				run: {} as never,
				plan: {
					steps: [declaredSequenceAdoptionStep('sequence-adoption:0', 0)],
				},
				planDigest: 'reviewed-plan',
				schema: 'tenant',
				runId: 'reviewed-run',
				recordAttempt: async () => undefined,
				verifyDeclaredAdoptionShape: verifier,
			}),
		).resolves.toEqual({
			outcome: 'adoption-refused',
			detail: 'live shape mismatch',
			refusal: {
				address: expect.objectContaining({ name: 'union_group_seq' }),
			},
		});
		expect(verifier).toHaveBeenCalledTimes(2);
	});

	it('uses the supplied verifier on the pinned executor before and during adoption', async () => {
		preflightPgDeclaredAdoption.mockImplementation(async (input) => {
			await input.shapeMatches(input.executor);
			return { outcome: 'ready' };
		});
		executePgDeclaredAdoption.mockImplementation(async (input) => {
			await input.shapeMatches(input.executor);
			return { outcome: 'completed' };
		});
		const executor = {
			query: vi.fn().mockResolvedValue({ rows: [{ database_id: 'app' }] }),
			release: vi.fn(),
		};
		const verifier = vi.fn(async () => true);
		await expect(
			executeGeneratorPlan({
				pool: executor,
				run: {} as never,
				plan: { steps: [declaredAdoptionStep('adoption:0', 0)] },
				planDigest: 'reviewed-plan',
				schema: 'tenant',
				runId: 'reviewed-run',
				recordAttempt: async () => undefined,
				verifyDeclaredAdoptionShape: verifier,
			}),
		).resolves.toEqual({ outcome: 'completed' });
		expect(verifier).toHaveBeenCalledTimes(2);
		expect(verifier).toHaveBeenNthCalledWith(
			1,
			executor,
			expect.objectContaining({ stepKey: 'adoption:0' }),
			{},
		);
		expect(verifier).toHaveBeenNthCalledWith(
			2,
			executor,
			expect.objectContaining({ stepKey: 'adoption:0' }),
		);
	});

	it('shares a catalogue read between adoption checks only before the first claim', async () => {
		preflightPgDeclaredAdoption.mockImplementation(async (input) => {
			await input.shapeMatches(input.executor);
			return { outcome: 'ready' };
		});
		executePgDeclaredAdoption.mockImplementation(async (input) => {
			await input.shapeMatches(input.executor);
			await input.shapeMatches(input.executor);
			return { outcome: 'completed' };
		});
		const executor = {
			query: vi.fn().mockResolvedValue({ rows: [{ database_id: 'app' }] }),
			release: vi.fn(),
		};
		const calls: { step: string; catalogRead: unknown }[] = [];
		const run = () =>
			executeGeneratorPlan({
				pool: executor,
				run: {} as never,
				plan: {
					steps: [
						declaredAdoptionStep('adoption:0', 0),
						declaredAdoptionStep('adoption:1', 1),
					],
				},
				planDigest: 'reviewed-plan',
				schema: 'tenant',
				runId: 'reviewed-run',
				recordAttempt: async () => undefined,
				verifyDeclaredAdoptionShape: async (_executor, step, catalogRead) => {
					calls.push({ step: step.stepKey, catalogRead });
					return true;
				},
			});
		await expect(run()).resolves.toEqual({ outcome: 'completed' });
		expect(calls.map(({ step }) => step)).toEqual([
			'adoption:0',
			'adoption:1',
			'adoption:0',
			'adoption:0',
			'adoption:1',
			'adoption:1',
		]);
		const shared = calls[0]?.catalogRead;
		expect(shared).toBeDefined();
		expect(calls[1]?.catalogRead).toBe(shared);
		expect(calls.slice(2).map(({ catalogRead }) => catalogRead)).toEqual([
			undefined,
			undefined,
			undefined,
			undefined,
		]);

		await expect(run()).resolves.toEqual({ outcome: 'completed' });
		expect(calls[6]?.catalogRead).toBeDefined();
		expect(calls[6]?.catalogRead).not.toBe(shared);
	});

	it('returns adoption-refused when the supplied locked verifier refuses', async () => {
		preflightPgDeclaredAdoption.mockImplementation(async (input) => {
			await input.shapeMatches(input.executor);
			return { outcome: 'ready' };
		});
		executePgDeclaredAdoption.mockImplementation(async (input) => ({
			outcome: (await input.shapeMatches(input.executor))
				? 'completed'
				: 'adoption-refused',
			detail: 'live shape mismatch',
		}));
		const executor = {
			query: vi.fn().mockResolvedValue({ rows: [{ database_id: 'app' }] }),
			release: vi.fn(),
		};
		const verifier = vi.fn(async () => verifier.mock.calls.length === 1);
		await expect(
			executeGeneratorPlan({
				pool: executor,
				run: {} as never,
				plan: { steps: [declaredAdoptionStep('adoption:0', 0)] },
				planDigest: 'reviewed-plan',
				schema: 'tenant',
				runId: 'reviewed-run',
				recordAttempt: async () => undefined,
				verifyDeclaredAdoptionShape: verifier,
			}),
		).resolves.toEqual({
			outcome: 'adoption-refused',
			detail: 'live shape mismatch',
			refusal: { address: expect.objectContaining({ name: 'accounts' }) },
		});
		expect(verifier).toHaveBeenCalledTimes(2);
	});

	it('returns adoption-refused when a later adoption refuses after completion', async () => {
		preflightPgDeclaredAdoption.mockResolvedValue({ outcome: 'ready' });
		executePgDeclaredAdoption
			.mockResolvedValueOnce({ outcome: 'completed' })
			.mockResolvedValueOnce({
				outcome: 'adoption-refused',
				detail: 'live shape mismatch',
			});
		const executor = {
			query: vi.fn().mockResolvedValue({ rows: [{ database_id: 'app' }] }),
			release: vi.fn(),
		};
		await expect(
			executeGeneratorPlan({
				pool: executor,
				run: {} as never,
				plan: {
					steps: [
						declaredAdoptionStep('adoption:0', 0),
						{
							...declaredAdoptionStep('adoption:1', 1),
							address: { ...dataDestructiveStep.address!, name: 'invoices' },
						},
					],
				},
				planDigest: 'reviewed-plan',
				schema: 'tenant',
				runId: 'reviewed-run',
				recordAttempt: async () => undefined,
				verifyDeclaredAdoptionShape: async () => true,
			}),
		).resolves.toEqual({
			outcome: 'adoption-refused',
			detail: 'live shape mismatch',
			refusal: { address: expect.objectContaining({ name: 'invoices' }) },
		});
	});

	it.each([
		[
			{
				...dataDestructiveStep,
				expectedDeclaration: {
					value: v3({ kind: 'column', column: { type: 'bigint' } }),
					digest: 'column-postcondition',
				},
				address: {
					...dataDestructiveStep.address,
					kind: 'column' as const,
					name: 'id',
					parent: dataDestructiveStep.address,
				},
			},
			[
				{
					relation_kind: 'r',
					column_name: 'id',
					column_type: 'integer',
					column_type_schema: 'pg_catalog',
					is_not_null: true,
					column_default: null,
					generated_sequence_default: false,
					collation_name: null,
					identity_kind: '',
				},
			],
		],
	] as const)(
		'refuses a present-but-unmutated generated %s rather than recording observed',
		async (step, rows) => {
			await expect(
				readTestGeneratedPostcondition(
					{ query: vi.fn().mockResolvedValue({ rows }) },
					step as unknown as NormalizedManagedStep,
					step.address! as never,
				),
			).rejects.toThrow('generated column id type postcondition differs');
		},
	);

	it.each([
		['string nullability', { is_not_null: 't' }],
		['unknown identity', { identity_kind: 'x' }],
	])(
		'refuses an incomplete generated column projection with %s',
		async (_label, override) => {
			const address = {
				...dataDestructiveStep.address,
				kind: 'column' as const,
				name: 'id',
				parent: dataDestructiveStep.address!,
			} as LedgerAddress;
			const step = {
				...dataDestructiveStep,
				address,
				expectedDeclaration: {
					value: v3({
						kind: 'column',
						column: {
							type: 'integer',
							nullable: false,
							default: {
								defaultKind: 'none',
								hasDefault: false,
								identity: null,
							},
						},
					}),
					digest: 'column-postcondition',
				},
			} as unknown as NormalizedManagedStep;
			await expect(
				readTestGeneratedPostcondition(
					{
						query: vi.fn().mockResolvedValue({
							rows: [
								{
									relation_kind: 'r',
									column_name: 'id',
									column_type: 'integer',
									column_type_schema: 'pg_catalog',
									is_not_null: true,
									column_default: null,
									collation_name: null,
									identity_kind: '',
									...override,
								},
							],
						}),
					},
					step,
					address,
				),
			).rejects.toThrow('generated column id has an incomplete projection');
		},
	);

	it.each([
		[
			'a view relation',
			columnProjectionRow({ relation_kind: 'v' }),
			'generated column id parent is not a table',
		],
		[
			'another projected column',
			columnProjectionRow({ column_name: 'other_id' }),
			'generated column id projection names another column',
		],
		['no projected column', undefined, 'generated column id is absent'],
	] as const)(
		'refuses generated column binding or proof for %s',
		async (_case, row, message) => {
			const address = {
				...dataDestructiveStep.address,
				kind: 'column' as const,
				name: 'id',
				parent: dataDestructiveStep.address!,
			} as LedgerAddress;
			const step = {
				...dataDestructiveStep,
				address,
				expectedDeclaration: {
					value: v3({
						kind: 'column',
						column: { type: 'integer', nullable: false },
					}),
					digest: 'column-postcondition',
				},
			} as unknown as NormalizedManagedStep;
			const query = vi.fn(async (sql: string) => ({
				rows: sql.startsWith('LOCK TABLE ONLY')
					? []
					: row === undefined
						? []
						: [
								sql.includes('relation.relkind AS relation_kind') ||
								row.relation_kind !== 'v'
									? row
									: Object.fromEntries(
											Object.entries(row).filter(
												([key]) => key !== 'relation_kind',
											),
										),
							],
			}));
			await expect(
				readTestGeneratedPostcondition(
					{ query },
					step,
					address as LedgerAddress,
				),
			).rejects.toThrow(
				row === undefined ||
					row.column_name !== 'id' ||
					row.relation_kind === 'v'
					? 'generated postcondition binding did not resolve'
					: message,
			);
			if (row?.relation_kind === 'v') {
				const bindingQuery = query.mock.calls.find(
					([sql]) =>
						typeof sql === 'string' &&
						sql.includes('relation.relkind AS relation_kind'),
				);
				expect(bindingQuery?.[0]).toContain(
					'relation.relkind AS relation_kind',
				);
			}
		},
	);

	it('canonicalizes PostgreSQL default collation for generated column read-back', async () => {
		const address = {
			...dataDestructiveStep.address,
			kind: 'column' as const,
			name: 'body',
			parent: dataDestructiveStep.address!,
		} as LedgerAddress;
		const step = {
			...dataDestructiveStep,
			address,
			expectedDeclaration: {
				value: v3({
					kind: 'column',
					column: { type: 'text', nullable: true, authoredCollation: null },
				}),
				digest: 'column-postcondition',
			},
		} as unknown as NormalizedManagedStep;
		await expect(
			readTestGeneratedPostcondition(
				{
					query: vi.fn().mockResolvedValue({
						rows: [
							{
								relation_kind: 'r',
								column_name: 'body',
								column_type: 'text',
								column_type_schema: 'pg_catalog',
								is_not_null: false,
								column_default: null,
								collation_name: 'default',
								identity_kind: '',
							},
						],
					}),
				},
				step,
				address,
			),
		).resolves.toMatchObject({ value: { collation: null } });
	});

	it('normalizes PostgreSQL primary-key attnotnull on CREATE TABLE read-back', async () => {
		const step: NormalizedManagedStep = {
			...dataDestructiveStep,
			expectedDeclaration: {
				value: v3({
					kind: 'table',
					columns: [
						{
							name: 'id',
							type: 'integer',
							nullable: false,
							default: {
								defaultKind: 'none',
								hasDefault: false,
								identity: null,
							},
						},
					],
				}),
				digest: 'table-postcondition',
			},
			statementBundle: {
				statements: [
					{
						ordinal: 0,
						sql: 'CREATE TABLE tenant.accounts ("id" INTEGER, CONSTRAINT "pk_accounts" PRIMARY KEY ("id"))',
					},
				],
			},
		};
		await expect(
			readTestGeneratedPostcondition(
				{
					query: vi.fn().mockResolvedValue({
						rows: [
							{
								relation_kind: 'r',
								column_name: 'id',
								column_position: 1,
								column_type: 'integer',
								column_type_schema: 'pg_catalog',
								is_not_null: true,
								column_default: null,
								collation_name: null,
								identity_kind: '',
							},
						],
					}),
				},
				step,
				step.address!,
			),
		).resolves.toMatchObject({
			value: {
				kind: 'table',
				columns: [expect.objectContaining({ name: 'id', nullable: false })],
			},
		});
	});

	it('records table and column collation and identity in observed payload digests', async () => {
		const baseAddress = dataDestructiveStep.address!;
		const tableStep: NormalizedManagedStep = {
			...dataDestructiveStep,
			expectedDeclaration: {
				value: v3({
					kind: 'table',
					columns: [{ name: 'id', type: 'integer', nullable: false }],
				}),
				digest: 'table-postcondition',
			},
		};
		const tableRead = (collation_name: string) =>
			readTestGeneratedPostcondition(
				{
					query: vi.fn().mockResolvedValue({
						rows: [
							{
								relation_kind: 'r',
								column_name: 'id',
								column_position: 1,
								column_type: 'integer',
								column_type_schema: 'pg_catalog',
								is_not_null: true,
								column_default: null,
								collation_name,
								identity_kind: 'a',
							},
						],
					}),
				},
				tableStep,
				tableStep.address!,
			);
		const columnStep: NormalizedManagedStep = {
			...dataDestructiveStep,
			expectedDeclaration: {
				value: v3({
					kind: 'column',
					column: { type: 'integer', nullable: false },
				}),
				digest: 'column-postcondition',
			},
			address: {
				...baseAddress,
				kind: 'column',
				name: 'id',
				parent: baseAddress,
			},
		};
		const columnRead = (collation_name: string) =>
			readTestGeneratedPostcondition(
				{
					query: vi.fn().mockResolvedValue({
						rows: [
							{
								relation_kind: 'r',
								column_name: 'id',
								column_type: 'integer',
								column_type_schema: 'pg_catalog',
								is_not_null: true,
								column_default: null,
								collation_name,
								identity_kind: 'a',
							},
						],
					}),
				},
				columnStep,
				columnStep.address!,
			);
		const firstTable = await tableRead('C');
		const secondTable = await tableRead('POSIX');
		expect(firstTable.value).toMatchObject({
			columns: [{ collation: 'C', identity: 'always' }],
		});
		expect(firstTable.digest).not.toBe(secondTable.digest);
		expect(firstTable.digest).toBe(canonicalJsonDigest(firstTable.value));
		const firstColumn = await columnRead('C');
		const secondColumn = await columnRead('POSIX');
		expect(firstColumn.value).toMatchObject({
			collation: 'C',
			identity: 'always',
		});
		expect(firstColumn.digest).not.toBe(secondColumn.digest);
		expect(firstColumn.digest).toBe(canonicalJsonDigest(firstColumn.value));
	});

	it('retains the structural index postcondition guard with live and scratch projections', async () => {
		const step = {
			...dataDestructiveStep,
			expectedDeclaration: {
				value: v3({
					kind: 'index',
					index: {
						method: 'btree',
						unique: false,
						valid: true,
						ready: true,
						live: true,
						columns: ['id'],
						nullsNotDistinct: false,
					},
				}),
				digest: 'index-postcondition',
			},
			address: {
				...dataDestructiveStep.address,
				kind: 'index' as const,
				name: 'accounts_id_idx',
				parent: dataDestructiveStep.address,
			},
		} as const;
		const { query } = indexReadbackExecutor({
			live: { key_columns: ['other_id'], key_definitions: ['other_id'] },
		});
		await expect(
			readTestGeneratedPostcondition(
				{ query },
				step as unknown as NormalizedManagedStep,
				step.address! as never,
			),
		).rejects.toThrow('generated index accounts_id_idx postcondition differs');
		expect(
			query.mock.calls.some(([sql]) => sql.includes('WHERE namespace.nspname')),
		).toBe(true);
		expect(
			query.mock.calls.some(([sql]) => sql.includes('WHERE relation.oid')),
		).toBe(true);
	});

	it('retains the structural CHECK postcondition guard with live and scratch projections', async () => {
		const step = {
			...dataDestructiveStep,
			expectedDeclaration: {
				value: v3({
					kind: 'check',
					check: {
						expression: { canonicalFormVersion: 1, sql: 'CHECK (id > 0)' },
						notValid: false,
					},
				}),
				digest: 'constraint-postcondition',
			},
			address: {
				...dataDestructiveStep.address,
				kind: 'constraint' as const,
				name: 'accounts_check',
				parent: dataDestructiveStep.address,
			},
		} as const;
		const query = vi.fn(async (sql: string) => {
			if (sql.includes('constraint_item.oid::text AS object_oid'))
				return {
					rows: [{ relation_kind: 'r', constraint_name: 'accounts_check' }],
				};
			if (sql.includes('constraint_item.conrelid = $1::pg_catalog.oid'))
				return {
					rows: [
						{
							constraint_type: 'c',
							expression: '(id < 0)',
							validated: true,
							no_inherit: false,
							enforced: true,
							is_local: true,
							inheritance_count: 0,
							parent_id: 0,
						},
					],
				};
			if (sql.includes('conrelid = $1::pg_catalog.regclass'))
				return {
					rows: [
						{
							constraint_type: 'c',
							expression: '(id > 0)',
							validated: true,
							no_inherit: false,
							enforced: true,
							is_local: true,
							inheritance_count: 0,
							parent_id: 0,
						},
					],
				};
			return { rows: [] };
		});
		await expect(
			readTestGeneratedPostcondition(
				{ query },
				step as unknown as NormalizedManagedStep,
				step.address as never,
			),
		).rejects.toThrow(
			'generated constraint accounts_check postcondition differs',
		);
		expect(
			query.mock.calls.some(([sql]) => sql.includes('namespace.nspname')),
		).toBe(true);
		expect(
			query.mock.calls.some(([sql]) => sql.includes('conrelid = $1')),
		).toBe(true);
	});

	it.each([
		['invalid', { is_valid: false }],
		['not ready', { is_ready: false }],
		['not live', { is_live: false }],
	] as const)(
		'refuses a present but unusable generated index when it is %s',
		async (_state, unavailable) => {
			const step = {
				...dataDestructiveStep,
				expectedDeclaration: {
					value: v3({
						kind: 'index',
						index: {
							method: 'btree',
							unique: false,
							valid: true,
							ready: true,
							live: true,
							columns: ['id'],
							nullsNotDistinct: false,
						},
					}),
					digest: 'index-postcondition',
				},
				address: {
					...dataDestructiveStep.address,
					kind: 'index' as const,
					name: 'accounts_id_idx',
					parent: dataDestructiveStep.address,
				},
			} as const;
			const { query } = indexReadbackExecutor({ live: unavailable });

			await expect(
				readTestGeneratedPostcondition(
					{ query },
					step as unknown as NormalizedManagedStep,
					step.address as never,
				),
			).rejects.toThrow(
				'generated index accounts_id_idx postcondition differs',
			);
			const projectionSql = query.mock.calls
				.map(([sql]) => sql)
				.find((sql) => sql.includes('index_meta.indisvalid'));
			expect(projectionSql).toContain('index_meta.indisvalid');
			expect(projectionSql).toContain('index_meta.indisready');
			expect(projectionSql).toContain('index_meta.indislive');
		},
	);

	it('records an observed generated index only when it is valid, ready, and live', async () => {
		const step = {
			...dataDestructiveStep,
			expectedDeclaration: {
				value: v3({
					kind: 'index',
					index: {
						method: 'btree',
						unique: false,
						valid: true,
						ready: true,
						live: true,
						columns: ['id'],
						nullsNotDistinct: false,
					},
				}),
				digest: 'index-postcondition',
			},
			address: {
				...dataDestructiveStep.address,
				kind: 'index' as const,
				name: 'accounts_id_idx',
				parent: dataDestructiveStep.address,
			},
		} as const;

		await expect(
			readTestGeneratedPostcondition(
				indexReadbackExecutor({}),
				step as unknown as NormalizedManagedStep,
				step.address as never,
			),
		).resolves.toMatchObject({
			value: {
				kind: 'index',
				projection: expect.objectContaining({ method: 'btree' }),
			},
		});
	});

	it('rejects a legacy rendered-definition manifest before it can record observed', async () => {
		const query = vi.fn();
		const step = {
			...dataDestructiveStep,
			expectedDeclaration: {
				value: {
					kind: 'index',
					definition: 'CREATE INDEX accounts_id_idx ON tenant.accounts (id)',
				},
				digest: 'legacy-rendered-definition',
			},
			address: {
				...dataDestructiveStep.address,
				kind: 'index' as const,
				name: 'accounts_id_idx',
				parent: dataDestructiveStep.address,
			},
		} as const;
		await expect(
			readTestGeneratedPostcondition(
				{ query },
				step as unknown as NormalizedManagedStep,
				step.address as never,
			),
		).rejects.toThrow('replan');
		expect(query).not.toHaveBeenCalled();
	});

	it('folds legacy generated reader payloads into REPLAN_REQUIRED before query', async () => {
		const query = vi.fn();
		const address = {
			...dataDestructiveStep.address,
			kind: 'enum' as const,
			name: 'order_state',
		};
		const step = {
			...dataDestructiveStep,
			stepKey: 'generator:legacy-enum',
			address,
			expectedDeclaration: {
				value: { postconditionVersion: 2, kind: 'enum', labels: [] },
				digest: 'legacy',
			},
		} as unknown as NormalizedManagedStep;
		await expect(
			readTestGeneratedPostcondition({ query }, step, address as LedgerAddress),
		).rejects.toMatchObject({
			code: 'REPLAN_REQUIRED',
			diagnostic: { versionSeen: 2, stepIdentity: 'generator:legacy-enum' },
		});
		expect(query).not.toHaveBeenCalled();
	});
	it('reads CREATE TABLE columns when a separately-rendered constraint follows it', async () => {
		const step: NormalizedManagedStep = {
			...dataDestructiveStep,
			expectedDeclaration: {
				value: v3({
					kind: 'table',
					columns: [
						{
							name: 'id',
							type: 'integer',
							nullable: false,
							default: {
								defaultKind: 'none',
								hasDefault: false,
								identity: null,
							},
						},
					],
				}),
				digest: 'table-postcondition',
			},
			statementBundle: {
				statements: [
					{
						ordinal: 0,
						sql: 'CREATE TABLE tenant.accounts ("id" INTEGER NOT NULL)',
					},
					{
						ordinal: 1,
						sql: 'ALTER TABLE tenant.accounts ADD CONSTRAINT "pk_accounts" PRIMARY KEY ("id")',
					},
				],
			},
		};
		await expect(
			readTestGeneratedPostcondition(
				{
					query: vi.fn().mockResolvedValue({
						rows: [
							{
								relation_kind: 'r',
								column_name: 'id',
								column_position: 1,
								column_type: 'integer',
								column_type_schema: 'pg_catalog',
								is_not_null: true,
								column_default: null,
								collation_name: null,
								identity_kind: '',
							},
						],
					}),
				},
				step,
				step.address!,
			),
		).resolves.toMatchObject({ value: { kind: 'table' } });
	});

	it('validates plan fixtures before destructive admission and passes the branded manifest', async () => {
		executePgAdmittedOperation.mockResolvedValue({
			kind: 'executed-destructive-outcome',
		});
		const plan = { steps: [dataDestructiveStep] };
		const pool = {
			query: vi.fn().mockResolvedValue({ rows: [{ database_id: 'app' }] }),
		};

		await expect(
			executeGeneratorPlan({
				pool: pool as never,
				run: {} as never,
				plan,
				planDigest: 'reviewed-plan',
				schema: 'tenant',
				accepts: ['destructive-plan-accepted:reviewed-plan'],
				runId: 'reviewed-run',
				recordAttempt: async () => undefined,
			}),
		).resolves.toEqual({ outcome: 'completed' });

		expect(executePgAdmittedOperation).toHaveBeenCalledTimes(1);
		const admission = executePgAdmittedOperation.mock.calls[0]?.[1] as {
			readonly manifest: ValidatedManagedStepManifest;
			readonly operation: { readonly kind: string };
		};
		const manifest: ValidatedManagedStepManifest = admission.manifest;
		expect(admission.operation.kind).toBe('destructive-outcome');
		expect(manifest.steps).toEqual(plan.steps);
		expect(manifest.steps).not.toBe(plan.steps);
		expect(Object.isFrozen(manifest)).toBe(true);
		expect(Object.isFrozen(manifest.steps)).toBe(true);
	});

	it('records proof-scoped identity and a real observation for an untyped column-type terminal', async () => {
		const address = {
			...dataDestructiveStep.address!,
			kind: 'column' as const,
			name: 'id',
			parent: dataDestructiveStep.address!,
		};
		const expectedDeclaration = generatedPostconditionForChange({
			change: {
				kind: 'alter_column_type',
				table: 'accounts',
				column: 'id',
				destructive: true,
				details: 'untyped column-type target',
			},
			schema: 'tenant',
		});
		if (!expectedDeclaration)
			throw new Error('missing partial column declaration');
		const step = {
			...dataDestructiveStep,
			address,
			expectedDeclaration,
		} as unknown as NormalizedManagedStep;
		const readBack = {
			catalogueIdentity: {
				engine: 'postgresql',
				format: 1,
				value: {
					parentOid: 'recording-sentinel-parent',
					name: 'recording-sentinel-column',
				},
			},
			observed: {
				value: {
					kind: 'recording-sentinel',
					reader: 'readGeneratedPostconditionReadBack-stub',
				},
				digest: 'recording-sentinel-observation',
				payloadKind: 'generated-structural-observation',
			},
		};
		readGeneratedPostconditionReadBackMock.mockResolvedValue(readBack);
		let observed: unknown;
		let recordedIdentity: unknown;
		executePgAdmittedOperation.mockImplementation(
			async (
				_executor,
				input: {
					operation: {
						readBackAndResolve: (executor: {
							query(): Promise<{
								readonly rows: readonly Record<string, unknown>[];
							}>;
						}) => Promise<{
							readonly members: readonly {
								readonly member: {
									readonly observed?: unknown;
									readonly catalogueIdentity?: unknown;
								};
							}[];
						}>;
					};
				},
			) => {
				const resolution = await input.operation.readBackAndResolve({
					query: async () => ({
						rows: [{ parent_oid: 'separate-read-Y' }],
					}),
				});
				observed = resolution.members[0]?.member.observed;
				recordedIdentity = resolution.members[0]?.member.catalogueIdentity;
				return { kind: 'executed-destructive-outcome' };
			},
		);

		await expect(
			executeGeneratorPlan({
				pool: {
					query: vi.fn().mockResolvedValue({ rows: [{ database_id: 'app' }] }),
				} as never,
				run: {} as never,
				plan: { steps: [step] },
				planDigest: 'reviewed-plan',
				schema: 'tenant',
				accepts: ['destructive-plan-accepted:reviewed-plan'],
				runId: 'reviewed-run',
				recordAttempt: async () => undefined,
			}),
		).resolves.toEqual({ outcome: 'completed' });
		expect(observed).toEqual(readBack.observed);
		expect(recordedIdentity).toEqual(readBack.catalogueIdentity);
	});

	it('preserves a post-executing open claim as recovery-required', async () => {
		executePgAdmittedOperation.mockResolvedValue({
			kind: 'outcome-recovery-required',
			claimId: 'open-claim',
			reason: 'sender disconnected after executing committed',
		});
		const step: NormalizedManagedStep = {
			...dataDestructiveStep,
			statementBundle: {
				statements: [
					{ ordinal: 0, sql: 'CREATE TABLE tenant.accounts (id integer)' },
				],
			},
			classification: 'non-destructive',
		};
		await expect(
			executeGeneratorPlan({
				pool: {
					query: vi.fn().mockResolvedValue({ rows: [{ database_id: 'app' }] }),
				} as never,
				run: {} as never,
				plan: { steps: [step] },
				planDigest: 'reviewed-plan',
				schema: 'tenant',
				runId: 'reviewed-run',
				recordAttempt: async () => undefined,
			}),
		).resolves.toEqual({
			outcome: 'recovery-required',
			claimId: 'open-claim',
			detail:
				'claim open-claim remains open and requires recovery: sender disconnected after executing committed',
		});
	});

	it('preserves a non-destructive transport ambiguity', async () => {
		executePgAdmittedOperation.mockResolvedValue({
			kind: 'outcome-transport-ambiguous',
			reason: 'commit acknowledgement lost',
		});
		const step: NormalizedManagedStep = {
			...dataDestructiveStep,
			statementBundle: {
				statements: [
					{ ordinal: 0, sql: 'CREATE TABLE tenant.accounts (id integer)' },
				],
			},
			classification: 'non-destructive',
		};
		await expect(
			executeGeneratorPlan({
				pool: {
					query: vi.fn().mockResolvedValue({ rows: [{ database_id: 'app' }] }),
				} as never,
				run: {} as never,
				plan: { steps: [step] },
				planDigest: 'reviewed-plan',
				schema: 'tenant',
				runId: 'reviewed-run',
				recordAttempt: async () => undefined,
			}),
		).resolves.toEqual({
			outcome: 'transport-ambiguous',
			detail: 'commit acknowledgement lost',
		});
	});

	it('maps a destructive transport recovery to the claim-bearing exit outcome', async () => {
		executePgAdmittedOperation.mockResolvedValue({
			kind: 'outcome-recovery-required',
			claimId: 'destructive-open-claim',
			reason: 'terminal COMMIT acknowledgement was lost',
		});
		await expect(
			executeGeneratorPlan({
				pool: {
					query: vi.fn().mockResolvedValue({ rows: [{ database_id: 'app' }] }),
				} as never,
				run: {} as never,
				plan: { steps: [dataDestructiveStep] },
				planDigest: 'reviewed-plan',
				schema: 'tenant',
				accepts: ['destructive-plan-accepted:reviewed-plan'],
				runId: 'reviewed-run',
				recordAttempt: async () => undefined,
			}),
		).resolves.toEqual({
			outcome: 'recovery-required',
			claimId: 'destructive-open-claim',
			detail:
				'claim destructive-open-claim remains open and requires recovery: terminal COMMIT acknowledgement was lost',
		});
	});

	it('preserves a destructive transport ambiguity', async () => {
		executePgAdmittedOperation.mockResolvedValue({
			kind: 'outcome-transport-ambiguous',
			reason: 'terminal commit acknowledgement lost',
		});
		await expect(
			executeGeneratorPlan({
				pool: {
					query: vi.fn().mockResolvedValue({ rows: [{ database_id: 'app' }] }),
				} as never,
				run: {} as never,
				plan: { steps: [dataDestructiveStep] },
				planDigest: 'reviewed-plan',
				schema: 'tenant',
				accepts: ['destructive-plan-accepted:reviewed-plan'],
				runId: 'reviewed-run',
				recordAttempt: async () => undefined,
			}),
		).resolves.toEqual({
			outcome: 'transport-ambiguous',
			detail: 'terminal commit acknowledgement lost',
		});
	});

	function atomicStep(stepKey: string, order: number): NormalizedManagedStep {
		return {
			...dataDestructiveStep,
			stepKey,
			order,
			plannedClaimKeys: [`${stepKey}:root`],
			classification: 'non-destructive',
			requiresVacancy: false,
			statementBundle: {
				statements: [
					{ ordinal: 0, sql: `CREATE TABLE tenant.${stepKey} (id integer)` },
				],
			},
		};
	}

	function atomicExecutor(
		onQuery?: (sql: string) => Promise<{
			readonly rows: readonly Record<string, unknown>[];
		}>,
	) {
		const query = vi.fn(
			onQuery ??
				(async (sql: string) =>
					sql.startsWith('SELECT current_database')
						? { rows: [{ database_id: 'app' }] }
						: { rows: [] }),
		);
		return { query, release: vi.fn() };
	}

	function atomicInput(
		executor: ReturnType<typeof atomicExecutor>,
		steps = [atomicStep('atomic:0', 0), atomicStep('atomic:1', 1)],
	) {
		return {
			pool: executor as never,
			run: {} as never,
			plan: { steps },
			planDigest: 'atomic-plan',
			schema: 'tenant',
			runId: 'atomic-run',
			recordAttempt: async () => undefined,
			atomicCreationGroup: steps.map((step) => step.stepKey),
		};
	}

	it('commits a three-member atomic creation group only after every member executes', async () => {
		const executor = atomicExecutor();
		const steps = [
			atomicStep('atomic:0', 0),
			atomicStep('atomic:1', 1),
			atomicStep('atomic:2', 2),
		];
		executePgAdmittedOperation.mockResolvedValue({
			kind: 'executed-outcome-claim',
		});

		await expect(
			executeGeneratorPlan(atomicInput(executor, steps)),
		).resolves.toEqual({
			outcome: 'completed',
		});
		expect(executor.query.mock.calls.map(([sql]) => sql)).toEqual([
			'SELECT current_database() AS database_id',
			'BEGIN',
			"SET LOCAL lock_timeout = '5000ms'",
			'COMMIT',
		]);
		expect(executePgAdmittedOperation).toHaveBeenCalledTimes(3);
		for (const [, input] of executePgAdmittedOperation.mock.calls)
			expect(input.operation.request.transactionOpen).toBe(true);
	});

	describe('a creation another plan already made (#556)', () => {
		const recorded = { format: 2, oid: 41 };
		const intentA = { format: 1, digest: 'a'.repeat(64) };

		function replayStep(
			stepKey: string,
			order: number,
			creationDigest: ManagedStepCreationDigest | null = intentA,
		): NormalizedManagedStep {
			const step = atomicStep(stepKey, order);
			return {
				...step,
				requiresVacancy: true,
				address: { ...dataDestructiveStep.address!, name: stepKey },
				...(creationDigest === null ? {} : { creationDigest }),
			};
		}

		/** {@link replayStep} at the address of an index of `accounts`. */
		function indexReplayStep(
			stepKey: string,
			creationDigest: ManagedStepCreationDigest | null,
		): NormalizedManagedStep {
			const step = replayStep(stepKey, 0, creationDigest);
			return {
				...step,
				address: {
					...dataDestructiveStep.address!,
					kind: 'index',
					name: stepKey,
					parent: dataDestructiveStep.address!,
				},
			};
		}

		/**
		 * The chain at the address: by default the creation another plan recorded
		 * with `intentA`, closed by the terminal `observed`. `recordedDigest: null`
		 * is a creation recorded without a digest; `terminal` replaces the closing
		 * event, as a later event of another claim would.
		 */
		function chainOf(
			recordedDigest: ManagedStepCreationDigest | null,
			terminal?: { readonly eventKind: string; readonly rootClaimId: string },
		) {
			const intent = {
				eventKind: 'intent',
				rootClaimId: 'claim:made',
				...(recordedDigest === null
					? {}
					: { declared: pgCreationRecord(recordedDigest) }),
			};
			const closing = {
				eventKind: 'observed',
				rootClaimId: 'claim:made',
				catalogueIdentity: recorded,
			};
			const last =
				terminal === undefined
					? closing
					: { ...terminal, catalogueIdentity: recorded };
			return {
				events:
					terminal === undefined ? [intent, closing] : [intent, closing, last],
				terminalMember: last,
			};
		}

		/** `made` is the step whose object another plan already created and recorded. */
		function madeBy(
			made: string | readonly string[],
			executor: ReturnType<typeof atomicExecutor>,
			chain: ReturnType<typeof chainOf> = chainOf(intentA),
		) {
			const sessions: unknown[] = [];
			const names = typeof made === 'string' ? [made] : made;
			replayReads.catalogue = async (_executor, address) =>
				names.includes((address as { name: string }).name)
					? { ...(address as object), catalogueIdentity: recorded }
					: undefined;
			replayReads.chain = async () => chain;
			replayReads.projection = () => ({
				kind: 'projected-ledger-chain',
				stableState: 'managed',
			});
			replayReads.pinned = async (session, work) => {
				sessions.push(session);
				return (work as (pinned: unknown) => Promise<unknown>)({
					pinnedOn: session,
				});
			};
			void executor;
			return sessions;
		}

		/** A pool distinct from the connection it lends. */
		function lendingPool() {
			const client = atomicExecutor();
			const pool = {
				query: vi.fn(async (sql: string) =>
					sql.startsWith('SELECT current_database')
						? { rows: [{ database_id: 'app' }] }
						: { rows: [] },
				),
				connect: vi.fn(async () => client),
			};
			return { client, pool };
		}

		/** Run inputs that keep the execution id the claims of the run are bound to. */
		function planInput(
			pool: ReturnType<typeof lendingPool>['pool'],
			steps: readonly NormalizedManagedStep[],
			atomic = false,
		) {
			const attempt: { executionId?: string } = {};
			return {
				attempt,
				input: {
					pool: pool as never,
					run: {} as never,
					plan: { steps },
					planDigest: 'replay-plan',
					schema: 'tenant',
					runId: 'replay-run',
					recordAttempt: async (executionId: string) => {
						attempt.executionId = executionId;
					},
					...(atomic
						? { atomicCreationGroup: steps.map((step) => step.stepKey) }
						: {}),
				},
			};
		}

		/** The refusal of `step`, at the address its proof was given. */
		function refusal(
			executionId: string | undefined,
			step: NormalizedManagedStep,
		): string {
			const proof = readGeneratedPostconditionMock.mock.calls.find(
				([, proved]) =>
					(proved as NormalizedManagedStep).stepKey === step.stepKey,
			);
			const address = proof?.[2] as LedgerAddress;
			const claim = outcomeClaimId(
				executionId as string,
				step.plannedClaimKeys[0] as string,
				address,
			);
			return `creation claim ${claim} refuses occupied live address ${address.name}`;
		}

		/** The proof of `failing` rejects with `error`; the proof of any other step matches. */
		function proofFails(failing: NormalizedManagedStep, error: Error) {
			readGeneratedPostconditionMock.mockImplementation(
				async (_session: unknown, step: NormalizedManagedStep) => {
					if (step.stepKey === failing.stepKey) throw error;
					return undefined;
				},
			);
		}

		function admitted() {
			return executePgAdmittedOperation.mock.calls.map(([, input]) => ({
				claim: input.operation.request.plan.plannedClaimKey,
				transactionOpen: input.operation.request.transactionOpen,
			}));
		}

		it('keeps a matching member and executes the next one', async () => {
			const { client, pool } = lendingPool();
			const sessions = madeBy('atomic:0', client);
			readGeneratedPostconditionMock.mockResolvedValue(undefined);
			executePgAdmittedOperation.mockResolvedValue({
				kind: 'executed-outcome-claim',
			});
			const steps = [replayStep('atomic:0', 0), replayStep('atomic:1', 1)];

			await expect(
				executeGeneratorPlan(planInput(pool, steps, true).input),
			).resolves.toEqual({ outcome: 'completed' });
			expect(admitted()).toEqual([
				{ claim: 'atomic:1:root', transactionOpen: true },
			]);
			expect(sessions).toEqual([client]);
			expect(readGeneratedPostconditionMock.mock.calls).toEqual([
				[{ pinnedOn: client }, steps[0], steps[0]?.address],
			]);
			expect(client.query.mock.calls.map(([sql]) => sql)).toContain('COMMIT');
		});

		it('refuses a member that differs and rolls back the member before it', async () => {
			const { client, pool } = lendingPool();
			madeBy('atomic:1', client);
			const steps = [replayStep('atomic:0', 0), replayStep('atomic:1', 1)];
			const mismatch = new Error('index definition differs');
			replayReads.divergent.add(mismatch);
			proofFails(steps[1] as NormalizedManagedStep, mismatch);
			executePgAdmittedOperation.mockResolvedValue({
				kind: 'executed-outcome-claim',
			});
			const { attempt, input } = planInput(pool, steps, true);

			const result = await executeGeneratorPlan(input);
			expect(result).toEqual({
				outcome: 'execution-failed',
				detail: refusal(attempt.executionId, steps[1] as NormalizedManagedStep),
			});
			expect(admitted()).toEqual([
				{ claim: 'atomic:0:root', transactionOpen: true },
			]);
			expect(readGeneratedPostconditionMock.mock.calls).toEqual([
				[{ pinnedOn: client }, steps[1], steps[1]?.address],
			]);
			const statements = client.query.mock.calls.map(([sql]) => sql);
			expect(statements).toContain('ROLLBACK');
			expect(statements).not.toContain('COMMIT');
		});

		it('reports a failed proof read as it is and rolls back the member before it', async () => {
			const { client, pool } = lendingPool();
			madeBy('atomic:1', client);
			const steps = [replayStep('atomic:0', 0), replayStep('atomic:1', 1)];
			proofFails(
				steps[1] as NormalizedManagedStep,
				new Error('canceling statement due to lock timeout'),
			);
			executePgAdmittedOperation.mockResolvedValue({
				kind: 'executed-outcome-claim',
			});

			await expect(
				executeGeneratorPlan(planInput(pool, steps, true).input),
			).resolves.toEqual({
				outcome: 'execution-failed',
				detail: 'canceling statement due to lock timeout',
			});
			expect(admitted()).toEqual([
				{ claim: 'atomic:0:root', transactionOpen: true },
			]);
			const statements = client.query.mock.calls.map(([sql]) => sql);
			expect(statements).not.toContain('COMMIT');
			const rollback = statements.indexOf('ROLLBACK');
			expect(rollback).toBeGreaterThan(-1);
			const [admission] = executePgAdmittedOperation.mock.invocationCallOrder;
			const [proof] = readGeneratedPostconditionMock.mock.invocationCallOrder;
			expect(admission).toBeLessThan(proof as number);
			expect(proof).toBeLessThan(
				client.query.mock.invocationCallOrder[rollback] as number,
			);
		});

		it('reports the matching step and refuses the divergent one without admitting either', async () => {
			const { client, pool } = lendingPool();
			const sessions = madeBy(['plan:0', 'plan:1'], client);
			const steps = [replayStep('plan:0', 0), replayStep('plan:1', 1)];
			const mismatch = new Error('index definition differs');
			replayReads.divergent.add(mismatch);
			proofFails(steps[1] as NormalizedManagedStep, mismatch);
			const { attempt, input } = planInput(pool, steps);

			const result = await executeGeneratorPlan(input);
			expect(result).toEqual({
				outcome: 'partially-applied',
				detail: refusal(attempt.executionId, steps[1] as NormalizedManagedStep),
				completedStepKeys: ['plan:0'],
				notStartedStepKeys: ['plan:1'],
			});
			expect(executePgAdmittedOperation).not.toHaveBeenCalled();
			expect(sessions).toEqual([client, client]);
			expect(readGeneratedPostconditionMock.mock.calls).toEqual([
				[{ pinnedOn: client }, steps[0], steps[0]?.address],
				[{ pinnedOn: client }, steps[1], steps[1]?.address],
			]);
		});

		it('keeps the matching step when the proof of the next one fails', async () => {
			const { client, pool } = lendingPool();
			madeBy(['plan:0', 'plan:1'], client);
			const steps = [replayStep('plan:0', 0), replayStep('plan:1', 1)];
			proofFails(
				steps[1] as NormalizedManagedStep,
				new Error('canceling statement due to lock timeout'),
			);

			await expect(
				executeGeneratorPlan(planInput(pool, steps).input),
			).resolves.toEqual({
				outcome: 'partially-applied',
				detail: 'canceling statement due to lock timeout',
				completedStepKeys: ['plan:0'],
				notStartedStepKeys: ['plan:1'],
			});
			expect(executePgAdmittedOperation).not.toHaveBeenCalled();
		});

		it('reports a failed proof read as it is outside an atomic group', async () => {
			const { client, pool } = lendingPool();
			madeBy('plan:0', client);
			readGeneratedPostconditionMock.mockRejectedValue(
				new Error('canceling statement due to lock timeout'),
			);

			await expect(
				executeGeneratorPlan(planInput(pool, [replayStep('plan:0', 0)]).input),
			).resolves.toEqual({
				outcome: 'execution-failed',
				detail: 'canceling statement due to lock timeout',
			});
			expect(executePgAdmittedOperation).not.toHaveBeenCalled();
		});

		/** The refusal of a step whose creation another declaration made. */
		function declarationRefusal(
			executionId: string | undefined,
			step: NormalizedManagedStep,
		): string {
			const address = step.address as LedgerAddress;
			const claim = outcomeClaimId(
				executionId as string,
				step.plannedClaimKeys[0] as string,
				address,
			);
			return `creation claim ${claim} refuses occupied live address ${address.name}: another declaration created it; this stored plan's declaration differs. Plan again: a new plan does nothing where the database already matches.`;
		}

		it('AC1/enum-labels: refuses a creation another declaration made, before its proof (#1998)', async () => {
			const { client, pool } = lendingPool();
			madeBy('enum:shade', client);
			readGeneratedPostconditionMock.mockResolvedValue(undefined);
			const step = {
				...replayStep('enum:shade', 0, {
					format: 1,
					digest: 'b'.repeat(64),
				}),
				address: {
					...dataDestructiveStep.address!,
					kind: 'enum' as const,
					name: 'enum:shade',
				},
			};
			const { attempt, input } = planInput(pool, [step]);

			const result = await executeGeneratorPlan(input);
			expect(result).toEqual({
				outcome: 'execution-failed',
				detail: declarationRefusal(attempt.executionId, step),
			});
			expect(readGeneratedPostconditionMock).not.toHaveBeenCalled();
			expect(executePgAdmittedOperation).not.toHaveBeenCalled();
		});

		it.each([
			[
				'AC4/plan-without-digest',
				chainOf(intentA),
				null,
				'plan-without-digest',
			],
			[
				'AC4/record-without-digest',
				chainOf(null),
				intentA,
				'record-without-digest',
			],
			['AC4/both-without-digest', chainOf(null), null, 'record-without-digest'],
			[
				'AC4/format-differs',
				chainOf(intentA),
				{ format: 2, digest: intentA.digest },
				'format-differs',
			],
			[
				'AC3/terminal claim with an extra payload key',
				(() => {
					const chain = chainOf(intentA);
					const [intent, ...rest] = chain.events;
					return {
						...chain,
						events: [
							{
								...intent!,
								declared: {
									value: {
										creationDigestFormat: intentA.format,
										creationDigest: intentA.digest,
										extra: true,
									},
									digest: 'payload-with-extra',
								},
							},
							...rest,
						],
					};
				})(),
				intentA,
				'record-without-digest',
			],
			[
				'AC4/record-without-digest with a malformed recorded digest',
				chainOf({ format: 1, digest: 'G'.repeat(64) }),
				intentA,
				'record-without-digest',
			],
			[
				'AC4/record-without-digest with a recorded format 0',
				chainOf({ format: 0, digest: 'a'.repeat(64) }),
				intentA,
				'record-without-digest',
			],
			[
				'AC4/record-without-digest with an uppercase recorded digest',
				chainOf({ format: 1, digest: 'A'.repeat(64) }),
				intentA,
				'record-without-digest',
			],
			[
				'AC4/record-without-digest with a short recorded digest',
				chainOf({ format: 1, digest: 'a'.repeat(63) }),
				intentA,
				'record-without-digest',
			],
			[
				'AC4/format-differs, a plan older than the record',
				chainOf({ format: 2, digest: 'b'.repeat(64) }),
				intentA,
				'format-differs',
			],
			[
				'AC4/format-differs with another digest',
				chainOf(intentA),
				{ format: 2, digest: 'b'.repeat(64) },
				'format-differs',
			],
		] as const)(
			'%s: skips the creation on its checks and names it (#1998)',
			async (_name, chain, digest, reason) => {
				const { client, pool } = lendingPool();
				madeBy('plan:0', client, chain);
				readGeneratedPostconditionMock.mockResolvedValue(undefined);
				const step = replayStep('plan:0', 0, digest);

				await expect(
					executeGeneratorPlan(planInput(pool, [step]).input),
				).resolves.toEqual({
					outcome: 'completed',
					unverified: [{ stepKey: 'plan:0', reason }],
				});
				expect(readGeneratedPostconditionMock).toHaveBeenCalledTimes(1);
				expect(executePgAdmittedOperation).not.toHaveBeenCalled();
			},
		);

		it('AC7/partially-applied: keeps the entry of a skipped creation when a later step is refused (#1998)', async () => {
			const { client, pool } = lendingPool();
			madeBy(['plan:0', 'plan:1'], client, chainOf(null));
			const steps = [
				replayStep('plan:0', 0, intentA),
				replayStep('plan:1', 1, intentA),
			];
			const mismatch = new Error('index definition differs');
			replayReads.divergent.add(mismatch);
			proofFails(steps[1] as NormalizedManagedStep, mismatch);
			const { attempt, input } = planInput(pool, steps);

			const result = await executeGeneratorPlan(input);
			expect(result).toEqual({
				outcome: 'partially-applied',
				detail: refusal(attempt.executionId, steps[1] as NormalizedManagedStep),
				completedStepKeys: ['plan:0'],
				notStartedStepKeys: ['plan:1'],
				unverified: [{ stepKey: 'plan:0', reason: 'record-without-digest' }],
			});
			expect(executePgAdmittedOperation).not.toHaveBeenCalled();
		});

		it('AC3/readopted: skips the creation on its checks and names it (#1998)', async () => {
			const { client, pool } = lendingPool();
			madeBy('plan:0', client);
			const step = indexReplayStep('plan:0', intentA);
			const address = step.address!;
			const member = (
				eventId: string,
				eventKind: string,
				rootClaimId: string,
				extra: object = {},
			) => ({
				eventId,
				eventKind,
				rootClaimId,
				address,
				controller: 'app',
				...extra,
			});
			const readBack = { value: {}, digest: 'read-back' };
			// A creation recorded with intentA, then a re-adoption of the index
			// from managed: the terminal claim is the adoption.
			const adopted = member('e4', 'adopt', 'e3', {
				predecessor: 'e3',
				catalogueIdentity: recorded,
				observed: readBack,
			});
			replayReads.chain = async () => ({
				address,
				events: [
					member('e1', 'intent', 'e1', {
						declared: pgCreationRecord(intentA),
					}),
					member('e2', 'observed', 'e1', {
						predecessor: 'e1',
						catalogueIdentity: recorded,
						observed: readBack,
					}),
					member('e3', 'adopt-intent', 'e3', { predecessor: 'e2' }),
					adopted,
				],
				terminalMember: adopted,
			});
			// The interpreter itself projects this chain.
			replayReads.projection = undefined;
			readGeneratedPostconditionMock.mockResolvedValue(undefined);

			await expect(
				executeGeneratorPlan(planInput(pool, [step]).input),
			).resolves.toEqual({
				outcome: 'completed',
				unverified: [{ stepKey: 'plan:0', reason: 'record-without-digest' }],
			});
			expect(readGeneratedPostconditionMock).toHaveBeenCalledTimes(1);
			expect(executePgAdmittedOperation).not.toHaveBeenCalled();
		});

		it("AC6/binding: records the stored step's digest on its creation claim, as stored (#1998)", async () => {
			const { client, pool } = lendingPool();
			madeBy([], client);
			executePgAdmittedOperation.mockResolvedValue({
				kind: 'executed-outcome',
			});
			const stored = { format: 1, digest: 'f'.repeat(64) };
			const step = {
				...replayStep('fresh:0', 0, stored),
				classification: 'non-destructive' as const,
			};

			await expect(
				executeGeneratorPlan(planInput(pool, [step]).input),
			).resolves.toEqual({ outcome: 'completed' });
			const admission = executePgAdmittedOperation.mock.calls[0]?.[1] as {
				readonly operation: {
					readonly request: { readonly plan: { readonly declared?: unknown } };
				};
			};
			expect(admission.operation.request.plan.declared).toEqual({
				value: { creationDigestFormat: 1, creationDigest: 'f'.repeat(64) },
				digest: expect.stringMatching(/^[0-9a-f]{64}$/),
			});
		});

		it('AC4/catalogue-still-refuses: a step without a digest is still refused by its catalogue check, without an entry (#1998)', async () => {
			const { client, pool } = lendingPool();
			madeBy('plan:0', client, chainOf(null));
			const step = indexReplayStep('plan:0', null);
			const mismatch = new Error('index definition differs');
			replayReads.divergent.add(mismatch);
			proofFails(step, mismatch);
			const { attempt, input } = planInput(pool, [step]);
			const result = await executeGeneratorPlan(input);
			expect(result).toEqual({
				outcome: 'execution-failed',
				detail: refusal(attempt.executionId, step),
			});
			expect(executePgAdmittedOperation).not.toHaveBeenCalled();
		});

		it('AC4/catalogue-still-refuses: a step with the recorded digest is still refused by its catalogue check (#1998)', async () => {
			const { client, pool } = lendingPool();
			madeBy('plan:0', client, chainOf(intentA));
			const step = indexReplayStep('plan:0', intentA);
			const mismatch = new Error('index definition differs');
			replayReads.divergent.add(mismatch);
			proofFails(step, mismatch);
			const { attempt, input } = planInput(pool, [step]);
			const result = await executeGeneratorPlan(input);
			expect(result).toEqual({
				outcome: 'execution-failed',
				detail: refusal(attempt.executionId, step),
			});
			expect(executePgAdmittedOperation).not.toHaveBeenCalled();
		});

		it('drops the entries of an atomic group that rolls back (#1998)', async () => {
			const { client, pool } = lendingPool();
			madeBy(['atomic:0', 'atomic:1'], client, chainOf(null));
			const steps = [replayStep('atomic:0', 0), replayStep('atomic:1', 1)];
			const mismatch = new Error('index definition differs');
			replayReads.divergent.add(mismatch);
			proofFails(steps[1] as NormalizedManagedStep, mismatch);
			const { attempt, input } = planInput(pool, steps, true);

			const result = await executeGeneratorPlan(input);
			expect(result).toEqual({
				outcome: 'execution-failed',
				detail: refusal(attempt.executionId, steps[1] as NormalizedManagedStep),
			});
		});

		it('keeps the entries of an atomic group that commits (#1998)', async () => {
			const { client, pool } = lendingPool();
			madeBy('atomic:0', client, chainOf(null));
			readGeneratedPostconditionMock.mockResolvedValue(undefined);
			executePgAdmittedOperation.mockResolvedValue({
				kind: 'executed-outcome-claim',
			});
			const steps = [replayStep('atomic:0', 0), replayStep('atomic:1', 1)];

			await expect(
				executeGeneratorPlan(planInput(pool, steps, true).input),
			).resolves.toEqual({
				outcome: 'completed',
				unverified: [{ stepKey: 'atomic:0', reason: 'record-without-digest' }],
			});
		});
	});

	it('rolls back every atomic member when a member refuses', async () => {
		const executor = atomicExecutor();
		executePgAdmittedOperation
			.mockResolvedValueOnce({ kind: 'executed-outcome-claim' })
			.mockResolvedValueOnce({ kind: 'outcome-refusal', reason: 'occupied' });
		await expect(executeGeneratorPlan(atomicInput(executor))).resolves.toEqual(
			expect.objectContaining({
				outcome: 'execution-failed',
				detail: 'occupied',
			}),
		);
		expect(executor.query.mock.calls.map(([sql]) => sql)).toContain('ROLLBACK');
		expect(executor.query.mock.calls.map(([sql]) => sql)).not.toContain(
			'COMMIT',
		);
	});

	it('rolls back every atomic member when a member throws', async () => {
		const executor = atomicExecutor();
		executePgAdmittedOperation.mockRejectedValue(new Error('member exploded'));
		await expect(executeGeneratorPlan(atomicInput(executor))).resolves.toEqual(
			expect.objectContaining({
				outcome: 'execution-failed',
				detail: 'member exploded',
			}),
		);
		expect(executor.query.mock.calls.map(([sql]) => sql)).toContain('ROLLBACK');
	});

	it('rolls back when setting the atomic group lock timeout fails', async () => {
		const executor = atomicExecutor(async (sql) => {
			if (sql.startsWith('SELECT current_database'))
				return { rows: [{ database_id: 'app' }] };
			if (sql.startsWith('SET LOCAL')) throw new Error('lock timeout failed');
			return { rows: [] };
		});
		await expect(executeGeneratorPlan(atomicInput(executor))).resolves.toEqual(
			expect.objectContaining({ outcome: 'execution-failed' }),
		);
		expect(executor.query.mock.calls.map(([sql]) => sql)).toEqual([
			'SELECT current_database() AS database_id',
			'BEGIN',
			"SET LOCAL lock_timeout = '5000ms'",
			'ROLLBACK',
		]);
	});

	it('marks the atomic session compromised when setup rollback is rejected', async () => {
		const rollbackError = Object.assign(new Error('rollback interrupted'), {
			code: '57014',
		});
		const executor = atomicExecutor(async (sql) => {
			if (sql.startsWith('SELECT current_database'))
				return { rows: [{ database_id: 'app' }] };
			if (sql.startsWith('SET LOCAL')) throw new Error('lock timeout failed');
			if (sql === 'ROLLBACK') throw rollbackError;
			return { rows: [] };
		});
		await expect(executeGeneratorPlan(atomicInput(executor))).resolves.toEqual(
			expect.objectContaining({ outcome: 'execution-failed' }),
		);
		expect(readPgOutcomeSessionCompromise(executor)).toBe(rollbackError);
		expect(executor.query.mock.calls.map(([sql]) => sql)).toEqual([
			'SELECT current_database() AS database_id',
			'BEGIN',
			"SET LOCAL lock_timeout = '5000ms'",
			'ROLLBACK',
		]);
	});

	it('marks an unacknowledged atomic group BEGIN without rolling back', async () => {
		const executor = atomicExecutor(async (sql) => {
			if (sql.startsWith('SELECT current_database'))
				return { rows: [{ database_id: 'app' }] };
			if (sql === 'BEGIN') throw new Error('BEGIN acknowledgement lost');
			return { rows: [] };
		});
		await expect(executeGeneratorPlan(atomicInput(executor))).resolves.toEqual(
			expect.objectContaining({
				outcome: 'execution-failed',
				detail: 'BEGIN acknowledgement lost',
			}),
		);
		expect(readPgOutcomeSessionCompromise(executor)).toBeInstanceOf(Error);
		expect(executor.query.mock.calls.map(([sql]) => sql)).toEqual([
			'SELECT current_database() AS database_id',
			'BEGIN',
		]);
	});

	it('marks an atomic session compromised when rollback is server-rejected', async () => {
		const executor = atomicExecutor(async (sql) => {
			if (sql.startsWith('SELECT current_database'))
				return { rows: [{ database_id: 'app' }] };
			if (sql === 'ROLLBACK')
				throw Object.assign(new Error('rollback rejected'), { code: 'XX000' });
			return { rows: [] };
		});
		executePgAdmittedOperation.mockResolvedValue({
			kind: 'outcome-refusal',
			reason: 'occupied',
		});
		await executeGeneratorPlan(atomicInput(executor));
		expect(readPgOutcomeSessionCompromise(executor)).toBeInstanceOf(Error);
	});

	it.each([
		['duplicate', ['atomic:0', 'atomic:0']],
		['unknown', ['atomic:0', 'missing']],
		['non-contiguous', ['atomic:0', 'atomic:2']],
	])('refuses a %s atomic group before it sends SQL', async (_name, keys) => {
		const executor = atomicExecutor();
		const steps = [
			atomicStep('atomic:0', 0),
			atomicStep('atomic:1', 1),
			atomicStep('atomic:2', 2),
		];
		await expect(
			executeGeneratorPlan({
				...atomicInput(executor, steps),
				atomicCreationGroup: keys,
			}),
		).resolves.toEqual(
			expect.objectContaining({ outcome: 'execution-failed' }),
		);
		expect(executor.query).not.toHaveBeenCalled();
	});

	it.each([undefined, '40003', '08006'])(
		'returns transport-ambiguous without rollback after atomic COMMIT %s',
		async (code) => {
			const commitError = new Error('acknowledgement unknown');
			if (code) Object.assign(commitError, { code });
			const executor = atomicExecutor(async (sql) => {
				if (sql.startsWith('SELECT current_database'))
					return { rows: [{ database_id: 'app' }] };
				if (sql === 'COMMIT') throw commitError;
				return { rows: [] };
			});
			executePgAdmittedOperation.mockResolvedValue({
				kind: 'executed-outcome-claim',
			});
			await expect(
				executeGeneratorPlan(atomicInput(executor)),
			).resolves.toEqual(
				expect.objectContaining({ outcome: 'transport-ambiguous' }),
			);
			expect(readPgOutcomeSessionCompromise(executor)).toBe(commitError);
			expect(executor.query.mock.calls.map(([sql]) => sql)).not.toContain(
				'ROLLBACK',
			);
		},
	);

	it('treats a server-rejected atomic COMMIT as a deterministic failed group', async () => {
		const executor = atomicExecutor(async (sql) => {
			if (sql.startsWith('SELECT current_database'))
				return { rows: [{ database_id: 'app' }] };
			if (sql === 'COMMIT')
				throw Object.assign(new Error('commit rejected'), { code: 'XX000' });
			return { rows: [] };
		});
		executePgAdmittedOperation.mockResolvedValue({
			kind: 'executed-outcome-claim',
		});
		await expect(executeGeneratorPlan(atomicInput(executor))).resolves.toEqual(
			expect.objectContaining({ outcome: 'execution-failed' }),
		);
		expect(executor.query.mock.calls.map(([sql]) => sql)).not.toContain(
			'ROLLBACK',
		);
	});

	it('reports only a pre-group completed step when the atomic group fails', async () => {
		const executor = atomicExecutor();
		const before = atomicStep('before:0', 0);
		const first = atomicStep('atomic:1', 1);
		const second = atomicStep('atomic:2', 2);
		executePgAdmittedOperation
			.mockResolvedValueOnce({ kind: 'executed-outcome-claim' })
			.mockResolvedValueOnce({ kind: 'outcome-refusal', reason: 'occupied' });
		await expect(
			executeGeneratorPlan({
				...atomicInput(executor, [before, first, second]),
				atomicCreationGroup: [first.stepKey, second.stepKey],
			}),
		).resolves.toEqual({
			outcome: 'partially-applied',
			detail: 'occupied',
			completedStepKeys: ['before:0'],
			notStartedStepKeys: ['atomic:1', 'atomic:2'],
		});
	});

	it.each([
		[
			'destructive',
			{
				...atomicStep('atomic:0', 0),
				classification: 'data-destructive' as const,
			},
		],
		[
			'adoption',
			{
				...atomicStep('atomic:0', 0),
				lifecycle: {
					kind: 'adoption' as const,
					shape: {
						name: 'atomic',
						columns: [],
						foreignKeys: [],
						indexes: [],
					},
				},
			},
		],
	] as const)(
		'refuses a %s member before opening an atomic group',
		async (_name, step) => {
			const executor = atomicExecutor();
			await expect(
				executeGeneratorPlan({
					...atomicInput(executor, [step]),
					atomicCreationGroup: [step.stepKey],
				}),
			).resolves.toEqual(
				expect.objectContaining({ outcome: 'execution-failed' }),
			);
			expect(executor.query).not.toHaveBeenCalled();
		},
	);

	it('refuses an adoption-refused member before recording or opening an atomic group', async () => {
		const executor = atomicExecutor();
		const recordAttempt = vi.fn(async () => undefined);
		const step: NormalizedManagedStep = {
			...atomicStep('atomic:0', 0),
			statementBundle: { statements: [] },
			lifecycle: { kind: 'adoption-refused' },
		};
		await expect(
			executeGeneratorPlan({
				...atomicInput(executor, [step]),
				recordAttempt,
			}),
		).resolves.toEqual(
			expect.objectContaining({ outcome: 'execution-failed' }),
		);
		expect(executor.query).not.toHaveBeenCalled();
		expect(recordAttempt).not.toHaveBeenCalled();
	});
});
