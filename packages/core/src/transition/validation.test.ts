import type { NormalizedManagedStep } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import { validateNormalizedManagedStepManifest } from './validation.js';

const root = {
	scope: 'schema' as const,
	engine: 'postgresql',
	database: 'app',
	schema: 'public',
	kind: 'table' as const,
	name: 'orders',
};

function step(
	overrides: Partial<NormalizedManagedStep> = {},
): NormalizedManagedStep {
	return {
		stepKey: 'step:orders',
		order: 0,
		segmentId: 'segment:orders',
		dependencyOrder: [],
		closure: {
			root,
			members: [
				{
					plannedClaimKey: 'step:orders:member',
					address: {
						...root,
						kind: 'column',
						name: 'account_id',
						parent: {
							engine: root.engine,
							database: root.database,
							schema: root.schema,
							kind: root.kind,
							name: root.name,
						},
					},
				},
			],
		},
		claimKind: 'retire-intent',
		plannedClaimKeys: ['step:orders:root'],
		statementBundle: { statements: [] },
		classification: 'removal',
		requiresVacancy: false,
		expectedDeclaration: {
			value: { nested: { stable: true } },
			digest: 'declaration',
		},
		expectedCatalogueIdentity: {
			engine: 'postgresql',
			format: 1,
			value: { oid: '42' },
		},
		selection: { kind: 'optional-action', selector: 'table:orders' },
		replayPolicy: 'fresh-live-only',
		...overrides,
	};
}

function addressedStep(
	overrides: Partial<NormalizedManagedStep> = {},
): NormalizedManagedStep {
	const { closure: _closure, ...base } = step();
	return { ...base, address: root, ...overrides } as NormalizedManagedStep;
}

describe('validated managed-step manifests', () => {
	it('S04: clones and deep-freezes every authority-bearing node', () => {
		const source = step();
		const result = validateNormalizedManagedStepManifest([source]);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const validated = result.manifest.steps[0]!;
		expect(validated).not.toBe(source);
		expect(Object.isFrozen(validated.closure)).toBe(true);
		expect(Object.isFrozen(validated.closure?.root)).toBe(true);
		expect(Object.isFrozen(validated.closure?.members)).toBe(true);
		expect(Object.isFrozen(validated.closure?.members[0]?.address)).toBe(true);
		expect(Object.isFrozen(validated.closure?.members[0]?.address.parent)).toBe(
			true,
		);
		expect(Object.isFrozen(validated.expectedDeclaration?.value)).toBe(true);
		expect(Object.isFrozen(validated.expectedCatalogueIdentity?.value)).toBe(
			true,
		);
		expect(Object.isFrozen(validated.selection)).toBe(true);
		expect(() => {
			(validated.closure!.members[0]!.address as { name: string }).name =
				'attacker';
		}).toThrow(TypeError);
		expect(validated.closure?.members[0]?.address.name).toBe('account_id');
		expect(() => {
			(source.closure!.members[0]!.address as { name: string }).name =
				'source-change';
		}).not.toThrow();
		expect(validated.closure?.members[0]?.address.name).toBe('account_id');
	});

	it('S04 deep-freezes parsed adoption lifecycle shape and root address', () => {
		const result = validateNormalizedManagedStepManifest([
			addressedStep({
				claimKind: 'adopt-intent',
				classification: 'non-destructive',
				statementBundle: { statements: [] },
				replayPolicy: 'recorded',
				selection: { kind: 'adoption', selector: 'table:orders' },
				lifecycle: {
					kind: 'adoption',
					shape: { name: 'orders', nested: { column: 'id' } } as never,
				},
			}),
		]);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const validated = result.manifest.steps[0]!;
		expect(Object.isFrozen(validated.address)).toBe(true);
		expect(Object.isFrozen(validated.lifecycle)).toBe(true);
		expect(
			Object.isFrozen(
				(validated.lifecycle as unknown as { shape: object }).shape,
			),
		).toBe(true);
		expect(() => {
			(
				validated.lifecycle as unknown as {
					shape: { nested: { column: string } };
				}
			).shape.nested.column = 'attacker';
		}).toThrow(TypeError);
	});

	it.each([
		[
			'adoption',
			addressedStep({
				claimKind: 'intent',
				classification: 'non-destructive',
				replayPolicy: 'recorded',
				lifecycle: { kind: 'adoption', shape: { name: 'orders' } as never },
				selection: { kind: 'adoption', selector: 'table:orders' },
			}),
		],
		[
			'readdress',
			addressedStep({
				claimKind: 'intent',
				classification: 'paired-readdress',
				replayPolicy: 'recorded',
				lifecycle: {
					kind: 'readdress',
					declaration: {
						from: { name: 'orders' },
						to: { name: 'orders_next' },
					},
				},
				selection: { kind: 'readdress', selector: 'table:orders' },
			}),
		],
		[
			'replacement',
			step({
				selection: { kind: 'replacement', selector: 'table:orders' },
				claimKind: 'intent',
			}),
		],
		['removal', step({ claimKind: 'intent' })],
	] as const)('refuses invalid %s lifecycle coupling', (kind, invalid) => {
		const result = validateNormalizedManagedStepManifest([invalid]);
		expect(result).toMatchObject({ ok: false });
		if (!result.ok) expect(result.detail).toContain(kind);
	});

	it('accepts only the coupled sequence adoption lifecycle', () => {
		const sequenceAddress = {
			...root,
			kind: 'sequence' as const,
			name: 'union_group_seq',
		};
		const accepted = addressedStep({
			address: sequenceAddress,
			claimKind: 'adopt-intent',
			classification: 'non-destructive',
			statementBundle: { statements: [] },
			requiresVacancy: false,
			replayPolicy: 'recorded',
			selection: { kind: 'adoption', selector: 'sequence:union_group_seq' },
			lifecycle: {
				kind: 'sequence-adoption',
				shape: { name: 'union_group_seq' },
			},
		});
		expect(validateNormalizedManagedStepManifest([accepted]).ok).toBe(true);
		const schemaBound = addressedStep({
			...accepted,
			lifecycle: {
				kind: 'sequence-adoption',
				shape: { name: 'union_group_seq', schema: 'public' },
			},
		});
		expect(validateNormalizedManagedStepManifest([schemaBound]).ok).toBe(true);

		const rejected = addressedStep({
			...accepted,
			selection: { kind: 'adoption', selector: 'table:union_group_seq' },
		});
		expect(validateNormalizedManagedStepManifest([rejected])).toMatchObject({
			ok: false,
		});
		const schemaMismatch = addressedStep({
			...accepted,
			lifecycle: {
				kind: 'sequence-adoption',
				shape: { name: 'union_group_seq', schema: 'tenant' },
			},
		});
		expect(
			validateNormalizedManagedStepManifest([schemaMismatch]),
		).toMatchObject({ ok: false });
	});

	it('refuses incomplete and address-mismatched adoption-selected material', () => {
		const missingLifecycle = addressedStep({
			claimKind: 'adopt-intent',
			classification: 'non-destructive',
			statementBundle: { statements: [] },
			requiresVacancy: false,
			replayPolicy: 'recorded',
			selection: { kind: 'adoption', selector: 'table:orders' },
		});
		expect(
			validateNormalizedManagedStepManifest([missingLifecycle]),
		).toMatchObject({ ok: false });
		const adoptionSelectionWithoutLifecycle = addressedStep({
			claimKind: 'intent',
			classification: 'non-destructive',
			statementBundle: { statements: [] },
			requiresVacancy: false,
			replayPolicy: 'recorded',
			selection: { kind: 'adoption', selector: 'table:orders' },
		});
		expect(
			validateNormalizedManagedStepManifest([
				adoptionSelectionWithoutLifecycle,
			]),
		).toMatchObject({ ok: false });

		const lifecycleLessAdoptIntent = addressedStep({
			claimKind: 'adopt-intent',
			classification: 'non-destructive',
			statementBundle: { statements: [{ ordinal: 0, sql: 'SELECT 1' }] },
			requiresVacancy: false,
			replayPolicy: 'recorded',
		});
		expect(Reflect.deleteProperty(lifecycleLessAdoptIntent, 'selection')).toBe(
			true,
		);
		expect(
			validateNormalizedManagedStepManifest([lifecycleLessAdoptIntent]),
		).toMatchObject({ ok: true });

		const sequenceAddress = { ...root, kind: 'sequence' as const };
		const tableLifecycleOnSequence = addressedStep({
			address: sequenceAddress,
			claimKind: 'adopt-intent',
			classification: 'non-destructive',
			statementBundle: { statements: [] },
			requiresVacancy: false,
			replayPolicy: 'recorded',
			selection: { kind: 'adoption', selector: 'sequence:orders' },
			lifecycle: {
				kind: 'adoption',
				shape: { name: 'orders' } as never,
			},
		});
		expect(
			validateNormalizedManagedStepManifest([tableLifecycleOnSequence]),
		).toMatchObject({ ok: false });

		const shapeWithDifferentName = addressedStep({
			address: sequenceAddress,
			claimKind: 'adopt-intent',
			classification: 'non-destructive',
			statementBundle: { statements: [] },
			requiresVacancy: false,
			replayPolicy: 'recorded',
			selection: { kind: 'adoption', selector: 'sequence:orders' },
			lifecycle: {
				kind: 'sequence-adoption',
				shape: { name: 'other_orders' },
			},
		});
		expect(
			validateNormalizedManagedStepManifest([shapeWithDifferentName]),
		).toMatchObject({ ok: false });
	});

	it('P01: validates dependency order through the first-pass key map', () => {
		const first = step({
			stepKey: 'first',
			order: 0,
			plannedClaimKeys: ['first:root'],
		});
		const second = step({
			stepKey: 'second',
			order: 1,
			plannedClaimKeys: ['second:root'],
			dependencyOrder: ['first'],
		});
		expect(validateNormalizedManagedStepManifest([first, second]).ok).toBe(
			true,
		);
		expect(
			validateNormalizedManagedStepManifest([
				first,
				{ ...second, dependencyOrder: ['missing'] },
			]),
		).toMatchObject({
			ok: false,
			detail: expect.stringContaining('missing dependency'),
		});
	});

	it('keeps a well-formed creation digest and refuses a malformed one (#1998)', () => {
		const creationDigest = { format: 1, digest: 'a'.repeat(64) };
		const accepted = validateNormalizedManagedStepManifest([
			addressedStep({ creationDigest }),
		]);
		expect(accepted.ok).toBe(true);
		if (!accepted.ok) return;
		expect(accepted.manifest.steps[0]?.creationDigest).toEqual(creationDigest);
		// A step stored before creation digests decodes without the key, so the
		// digest of a plan stored then is unchanged.
		const earlier = validateNormalizedManagedStepManifest([addressedStep({})]);
		expect(earlier.ok).toBe(true);
		if (!earlier.ok) return;
		expect(Object.keys(earlier.manifest.steps[0] ?? {})).not.toContain(
			'creationDigest',
		);
		for (const malformed of [
			{ format: 0, digest: 'a'.repeat(64) },
			{ format: 1.5, digest: 'a'.repeat(64) },
			{ format: '1', digest: 'a'.repeat(64) },
			{ format: 1, digest: 'A'.repeat(64) },
			{ format: 1, digest: 'a'.repeat(63) },
			{ format: 1, digest: 'a'.repeat(65) },
			{ format: 1, digest: `g${'a'.repeat(63)}` },
			{ format: 1, digest: 'a'.repeat(64), extra: true },
			'a'.repeat(64),
		])
			expect(
				validateNormalizedManagedStepManifest([
					addressedStep({
						creationDigest: malformed as never,
					}),
				]),
			).toEqual({
				ok: false,
				detail: 'managed step step:orders has invalid creation digest',
			});
	});
});
