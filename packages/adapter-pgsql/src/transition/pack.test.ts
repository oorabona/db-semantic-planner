import { createStagedTransitionOrchestrator, schema } from '@dbsp/core';
import { createPackRegistry } from '@dbsp/core/internal';
import type { ModelIR, TransitionLessor } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import { createPgPhysicalModel } from '../physical-model/index.js';
import { type PgRowSecurity, withRowSecurity } from '../row-security.js';
import { createPgTransitionPack } from './pack.js';

describe('createPgTransitionPack', () => {
	it('keeps distinct physical current identifiers that snake_case previously folded', () => {
		const normalize =
			createPgTransitionPack().comparatorNameNormalizer
				?.normalizeCurrentIdentifier;

		expect(normalize).toBeDefined();
		expect(['a_b', 'a_B'].map((identifier) => normalize?.(identifier))).toEqual(
			['a_b', 'a_B'],
		);
	});

	describe('with the public orchestrator of core', () => {
		const source = schema({
			employees: { id: 'integer', tenant_id: 'text' },
		});
		const model = (rowSecurity?: PgRowSecurity, sent: ModelIR = source.model) =>
			createPgPhysicalModel({
				mode: 'logical',
				schema: 'app',
				model:
					rowSecurity === undefined
						? sent
						: withRowSecurity(source, { employees: rowSecurity }).model,
			}).model;
		const run = async (desired: ModelIR, current: ModelIR) =>
			createStagedTransitionOrchestrator(
				createPackRegistry([createPgTransitionPack()]),
				{ persist: async () => undefined },
			).applyStagedTransition({
				desired,
				loadCurrent: async () => current,
				readContext: async () => ({
					engine: 'postgresql',
					engineVersion: '18',
					databaseId: 'app',
					capabilities: [],
					privileges: [],
					sessionConfiguration: {},
					extensions: {},
				}),
				target: {} as TransitionLessor,
				policy: { accepts: [] },
			});
		const live = {
			policies: [{ name: 'own', using: "(tenant_id = 'a'::text)" }],
		};

		it.each([
			[
				'another predicate',
				{ policies: [{ name: 'own', using: 'true' }] },
				live,
			],
			['a policy that the table does not have', live, { policies: [] }],
			['a policy that the schema does not have', { policies: [] }, live],
			['row-level security that is off', { policies: [] }, undefined],
			[
				'row-level security that is on',
				{ policies: [], enabled: false },
				{ policies: [] },
			],
		] as const)('blocks on %s', async (_case, declared, current) => {
			const { assessment } = await run(model(declared), model(current));
			expect(assessment.decision).toBe('blocked');
			expect(assessment.reasons.map(({ code }) => code)).toEqual([
				'unsupported-transition',
			]);
		});

		it.each([
			['the same policies', live, live],
			['no entry', undefined, live],
			[
				'an entry that is off and empty',
				{ policies: [], enabled: false },
				undefined,
			],
		] as const)(
			'finds no difference with %s',
			async (_case, declared, current) => {
				const { assessment } = await run(model(declared), model(current));
				expect(assessment).toMatchObject({
					decision: 'applicable',
					reasons: [{ claim: 'dbsp.transition.claim.no-drift' }],
				});
			},
		);

		it('refuses a model with an old field, declared or read', async () => {
			const table = source.model.getTable('employees')!;
			const tables = new Map([
				['employees', { ...table, policies: [] } as typeof table],
			]);
			const old: ModelIR = {
				...source.model,
				tables,
				getTable: (name) => tables.get(name),
				getRelation: () => undefined,
				getRelationsFrom: () => [],
				getRelationsTo: () => [],
				isAmbiguous: () => ({ ambiguous: false, options: [] }),
			};
			for (const [declared, live] of [
				[old, model()],
				[source.model, old],
			] as const)
				await expect(run(declared, live)).rejects.toThrow(
					'Table "employees" has the field policies, which dbsp no longer reads. Declare its row-level security with withRowSecurity() of @dbsp/adapter-pgsql',
				);
		});
	});
});
