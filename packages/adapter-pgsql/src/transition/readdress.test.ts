import { describe, expect, it, vi } from 'vitest';
import { decodeGeneratedPostconditionPayload } from '../ddl/generated-postcondition-verifier.js';
import { generatedPostconditionDigest } from '../ddl/managed-step-manifest.js';
import {
	classifyPgReaddressRecovery,
	classifyPgReaddressSupport,
	executePgPersistedTableReaddress,
	isPgReaddressSelfOccupancy,
	rekeyDeclaration,
	renderPgTableReaddressStatements,
	selectPgReaddressClosureRoot,
} from './readdress.js';

const source = {
	scope: 'schema' as const,
	engine: 'postgresql',
	database: 'app',
	schema: 'source_schema',
	kind: 'table' as const,
	name: 'source_table',
};

describe('re-address declaration re-keying', () => {
	it('records a paired, decodable v3 declaration for the re-address target', () => {
		const value = {
			postconditionVersion: 3 as const,
			targetBinding: {
				bindingVersion: 1 as const,
				bindingKind: 'managed-step-address' as const,
			},
			declaration: {
				canonicalFormVersion: 1 as const,
				kind: 'table' as const,
				columns: [],
			},
		};
		const declaration = {
			value,
			digest: generatedPostconditionDigest(value),
		};
		const recorded = rekeyDeclaration(declaration, {
			...source,
			name: 'target_table',
		});

		expect(recorded).toMatchObject({
			value,
			digest: declaration.digest,
			payloadKind: 'generated-declaration',
		});
		expect(
			decodeGeneratedPostconditionPayload(
				recorded,
				'readdress:table:target_table',
			),
		).toEqual(value);
	});

	it('refuses a v3 declaration whose digest is not paired with its value', () => {
		const value = {
			postconditionVersion: 3 as const,
			targetBinding: {
				bindingVersion: 1 as const,
				bindingKind: 'managed-step-address' as const,
			},
			declaration: {
				canonicalFormVersion: 1 as const,
				kind: 'absent' as const,
			},
		};
		expect(() =>
			rekeyDeclaration(
				{ value, digest: 'legacy-postcondition-digest' },
				{ ...source, name: 'target_table' },
			),
		).toThrow('digest is not paired');
	});

	it.each([
		['v1', { postconditionVersion: 1 }],
		['v2', { postconditionVersion: 2, kind: 'table', columns: [] }],
		['unknown version', { postconditionVersion: 77 }],
		['malformed v3 root', { postconditionVersion: 3 }],
	] as const)(
		'refuses a %s generated root instead of re-keying it',
		(_label, value) => {
			expect(() =>
				rekeyDeclaration(
					{ value, digest: 'legacy-postcondition-digest' },
					{ ...source, name: 'target_table' },
				),
			).toThrow('REPLAN_REQUIRED');
		},
	);

	it('adds the target name to a legacy declaration as before', () => {
		expect(
			rekeyDeclaration(
				{ value: { kind: 'table', columns: ['id'] }, digest: 'legacy' },
				{ ...source, name: 'target_table' },
			),
		).toMatchObject({
			value: { kind: 'table', columns: ['id'], name: 'target_table' },
			payloadKind: 'generated-declaration',
		});
	});

	it('changes only the name of an adoption record, keeping its shape, under its canonical digest', () => {
		const shape = {
			name: 'source_table',
			columns: [{ name: 'id', type: 'integer' }],
		};
		expect(
			rekeyDeclaration(
				{
					value: { kind: 'table', name: 'source_table', shape },
					digest: 'adopted',
				},
				{ ...source, name: 'target_table' },
			),
		).toEqual({
			value: { kind: 'table', name: 'target_table', shape },
			digest:
				'a1792735018221e7c2cf48a141d54d79c7ef6844919d2676e2a932d40c3df6b2',
			payloadKind: 'generated-declaration',
		});
	});
});

describe('re-address pair recovery', () => {
	it('refuses only a complete readable source closure', () => {
		expect(
			classifyPgReaddressRecovery({
				unreadable: false,
				completeSourceClosure: true,
			}),
		).toEqual({ kind: 'refused-pair' });
	});

	it('leaves the pair open when any member cannot be read', () => {
		expect(
			classifyPgReaddressRecovery({
				unreadable: true,
				completeSourceClosure: true,
			}),
		).toEqual({ kind: 'pending-pair' });
	});

	it.each([
		'target-present',
		'both',
		'neither',
		'identity-mismatch',
		'split-closure',
	])('marks every other readable shape indeterminate: %s', () => {
		expect(
			classifyPgReaddressRecovery({
				unreadable: false,
				completeSourceClosure: false,
			}),
		).toEqual({ kind: 'indeterminate-pair' });
	});
});

describe('re-address declaration bounds', () => {
	it('renders the exact paired move material carried by a readdress intent', () => {
		expect(
			renderPgTableReaddressStatements(source, {
				...source,
				schema: 'target_schema',
				name: 'target_table',
			}),
		).toEqual([
			'ALTER TABLE "source_schema"."source_table" SET SCHEMA "target_schema"',
			'ALTER TABLE "target_schema"."source_table" RENAME TO "target_table"',
		]);
	});

	it('refuses a cross-database declaration before claims', () => {
		expect(
			classifyPgReaddressSupport({
				database: 'one',
				targetSchema: 'public',
				executionId: 'run',
				declaration: {
					from: { database: 'one', name: 'users' },
					to: { database: 'two', name: 'accounts' },
				},
			}),
		).toEqual({ outcome: 'readdress-unsupported', detail: 'cross-database' });
	});

	it('names a non-table unsupported kind', () => {
		expect(
			classifyPgReaddressSupport({
				database: 'one',
				targetSchema: 'public',
				executionId: 'run',
				declaration: {
					from: { kind: 'index', name: 'users_idx' },
					to: { kind: 'index', name: 'accounts_idx' },
				},
			}),
		).toEqual({
			outcome: 'readdress-unsupported',
			detail: 'unsupported-kind index',
		});
	});

	it('OBL-LIFE4 refuses an escaping dependent through the persisted readdress facade before admission', async () => {
		const query = vi.fn(async (sql: string, params?: readonly unknown[]) => {
			if (sql.includes('pg_catalog.pg_class') && !sql.includes('WITH root'))
				return { rows: params?.[1] === 'source_table' ? [{ oid: '42' }] : [] };
			if (sql.includes('dependent.contype'))
				return { rows: [{ exists: true }] };
			throw new Error(`unexpected SQL: ${sql}`);
		});
		await expect(
			executePgPersistedTableReaddress({
				executor: { query },
				run: {} as never,
				manifest: {} as never,
				recomputedPlanDigest: 'plan',
				approval: { approvals: [] },
				executionId: 'dbsp.generator.execution.attempt-1',
				step: {
					stepKey: 'move-orders',
					address: source,
					claimKind: 'readdress-intent',
					classification: 'paired-readdress',
					requiresVacancy: false,
					plannedClaimKeys: ['move-orders/root'],
					statementBundle: { statements: [] },
					lifecycle: {
						kind: 'readdress',
						declaration: {
							from: { schema: source.schema, name: source.name },
							to: { schema: source.schema, name: 'target_table' },
						},
					},
				} as never,
				database: source.database,
				targetSchema: source.schema,
			}),
		).resolves.toEqual({
			outcome: 'readdress-refused',
			detail:
				'source source_table has an escaping dependent outside the paired closure',
		});
	});
});

describe('re-address closure occupancy', () => {
	it.each(['sequence', 'index', 'constraint'] as const)(
		'allows a same-identity physical %s at its re-keyed target address',
		(kind) => {
			const sourceMember = {
				kind,
				catalogueIdentity: {
					engine: 'postgresql',
					format: 1,
					value: { oid: '42' },
				},
			};
			expect(
				isPgReaddressSelfOccupancy(sourceMember, {
					...sourceMember,
				}),
			).toBe(true);
		},
	);

	it('keeps a different target identity occupied', () => {
		expect(
			isPgReaddressSelfOccupancy(
				{
					catalogueIdentity: {
						engine: 'postgresql',
						format: 1,
						value: { oid: '42' },
					},
				},
				{
					catalogueIdentity: {
						engine: 'postgresql',
						format: 1,
						value: { oid: '43' },
					},
				},
			),
		).toBe(false);
	});
});

describe('OBL-REC6 re-address closure root', () => {
	it('selects the declared table root when a child sorts before it', () => {
		const column = {
			...source,
			kind: 'column' as const,
			name: 'id',
			parent: source,
		};
		const members = [{ source: column }, { source }];
		expect(selectPgReaddressClosureRoot(members, source)).toEqual({ source });
	});

	it('refuses selection when the declared root is absent', () => {
		const column = {
			...source,
			kind: 'column' as const,
			name: 'id',
			parent: source,
		};
		expect(
			selectPgReaddressClosureRoot([{ source: column }], source),
		).toBeUndefined();
	});
});
