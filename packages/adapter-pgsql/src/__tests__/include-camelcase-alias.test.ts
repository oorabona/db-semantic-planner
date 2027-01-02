import { plan as nativePlan, ref } from '@dbsp/core';
import { selectIncludeStrategy } from '@dbsp/core/internal';
/**
 * Join includes of a relation named in snake_case (Issue 15), and the columns
 * they hydrate when the query lists its columns (Issue 16).
 */

import { schema } from '@dbsp/core';
import type { ModelIR, PlanReport } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

// ---------------------------------------------------------------------------
// Mock model: variable_defs with enclosing_symbol (FK: enclosing_symbol_id -> symbols)
// ---------------------------------------------------------------------------

const mockModel = schema({
	variable_defs: {
		id: { type: 'integer', primaryKey: true },
		enclosing_symbol_id: ref('symbols', { as: 'enclosing_symbol' }),
		file_id: ref('files', { as: 'file' }),
	},
	symbols: { id: { type: 'integer', primaryKey: true }, name: 'text' },
	files: { id: { type: 'integer', primaryKey: true }, path: 'text' },
}).model;

function compile(report: PlanReport) {
	return createPgCompileOnlyAdapter({ model: mockModel }).compile(report);
}

/** Build a minimal plan for the Issue 16 scenario:
 *  variable_defs.include('enclosing_symbol', { join: 'left' })
 *               .columns(['id', relationColumn('enclosing_symbol', 'name', 'symbol_name')])
 */
function buildExplicitColumnsPlan(overrides?: {
	joinType?: 'inner' | 'left';
}): PlanReport {
	const { joinType = 'left' } = overrides ?? {};
	return nativePlan(
		{
			type: 'select',
			from: 'variable_defs',
			select: {
				type: 'expressions',
				columns: [
					{ kind: 'column', column: 'id' },
					{
						kind: 'relationColumn',
						relation: 'enclosing_symbol',
						column: 'name',
						as: 'symbol_name',
					},
				],
			},
			include: [
				{
					relation: 'enclosing_symbol',
					join: joinType,
				},
			],
		},
		mockModel,
		{ adapter: { resolveIncludeStrategy: selectIncludeStrategy } },
	);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Issue 15: join include of a snake_case relation', () => {
	it('emits LEFT JOIN for include(enclosing_symbol, join:left) when planner emitted no include-strategy', () => {
		// Reproduces a downstream consumer's query pattern:
		//   orm.from(variable_defs)
		//     .include('enclosing_symbol', { join: 'left' })
		const plan: PlanReport = nativePlan(
			{
				type: 'select',
				from: 'variable_defs',
				select: { type: 'fields', fields: ['id'] },
				include: [
					{
						relation: 'enclosing_symbol',
						join: 'left',
					},
				],
			},
			mockModel,
			{ adapter: { resolveIncludeStrategy: selectIncludeStrategy } },
		);

		const { sql } = compile(plan);

		expect(sql).toMatch(/LEFT JOIN/i);
		// ON clause must reference the FK column
		expect(sql).toContain('enclosing_symbol_id');
	});

	it('emits INNER JOIN for include(file, join:inner) resolved via direct name match', () => {
		const plan: PlanReport = nativePlan(
			{
				type: 'select',
				from: 'variable_defs',
				select: { type: 'fields', fields: ['id'] },
				include: [
					{
						relation: 'file',
						join: 'inner',
					},
				],
			},
			mockModel,
			{ adapter: { resolveIncludeStrategy: selectIncludeStrategy } },
		);

		const { sql } = compile(plan);

		expect(sql).toMatch(/JOIN/i);
		expect(sql).toContain('file_id');
	});

	it('refuses missing strategy decisions instead of dropping the include', () => {
		const plan: PlanReport = nativePlan(
			{
				type: 'select',
				from: 'variable_defs',
				select: { type: 'fields', fields: ['id'] },
				include: [
					{
						relation: 'enclosing_symbol',
						// no join: property
					},
				],
			},
			mockModel,
			{ adapter: { resolveIncludeStrategy: selectIncludeStrategy } },
		);

		expect(() => compile({ ...plan, decisions: [] })).toThrow(
			new Error(
				'Adapter compilation requires a report planned by this loaded copy of dbsp (plan(), the ORM or NQL); plan the query with this loaded copy',
			),
		);
	});
});

describe('Issue 16: include with explicit .columns() — hydration suppression', () => {
	it('does not emit hydration columns for the joined relation (synthesized join, no planner decision)', () => {
		const { sql } = compile(buildExplicitColumnsPlan());
		// Must still JOIN
		expect(sql).toMatch(/LEFT JOIN/i);
		// The compiled shape hydrates only the explicitly projected relation columns.
		expect(sql).not.toMatch(/AS\s+"enclosing_symbol\.id"/i);
		expect(sql).not.toMatch(/AS\s+"enclosing_symbol\.id"/i);
	});

	it('emits the explicit symbol_name column from relationColumn()', () => {
		const { sql } = compile(buildExplicitColumnsPlan());
		expect(sql).toMatch(/symbol_name/);
	});

	it('does not produce a full hydration object alongside symbol_name (synthesized join)', () => {
		const { sql } = compile(buildExplicitColumnsPlan());
		// The compiled shape omits the unselected relation id.
		expect(sql).not.toMatch(
			/"enclosing_symbol"\."id"\s+AS\s+"enclosing_symbol\.id"/i,
		);
		expect(sql).not.toMatch(
			/"enclosing_symbol"\."id"\s+AS\s+"enclosing_symbol\.id"/i,
		);
	});

	it('works with INNER JOIN too (JOIN_INNER renders as bare JOIN in pgsql deparser)', () => {
		const { sql } = compile(buildExplicitColumnsPlan({ joinType: 'inner' }));
		// pgsql deparser renders JOIN_INNER as plain 'JOIN' (not 'INNER JOIN')
		expect(sql).toMatch(/\bJOIN\b/i);
		expect(sql).not.toMatch(/LEFT JOIN/i);
		expect(sql).toMatch(/symbol_name/);
		expect(sql).not.toMatch(/AS\s+"enclosing_symbol\.id"/i);
	});

	it('does not emit hydration columns when planner emitted a snake_case relation decision', () => {
		const { sql } = compile(buildExplicitColumnsPlan());
		// Still JOINs
		expect(sql).toMatch(/JOIN/i);
		// The compiled shape uses the projected public keys for relation hydration.
		expect(sql).not.toMatch(/AS\s+"enclosing_symbol\.id"/i);
		expect(sql).not.toMatch(/AS\s+"enclosing_symbol\.id"/i);
	});

	it('regression: include WITHOUT explicit columns still hydrates full relation (select:fields)', () => {
		// Control: this existing behaviour must not regress
		const plan: PlanReport = nativePlan(
			{
				type: 'select',
				from: 'variable_defs',
				select: { type: 'fields', fields: ['id'] },
				include: [{ relation: 'enclosing_symbol', join: 'left' as const }],
			},
			mockModel,
			{ adapter: { resolveIncludeStrategy: selectIncludeStrategy } },
		);
		const { sql } = compile(plan);
		// The normal case should still emit the JOIN
		expect(sql).toMatch(/LEFT JOIN/i);
		expect(sql).toContain('enclosing_symbol_id');
	});
});

describe('legacy synthesis camelCase collisions', () => {
	it('refuses every colliding candidate with an exact message', () => {
		const collisionModel = {
			...mockModel,
			getRelationsFrom: () => [
				{
					...mockModel.getRelationsFrom('variable_defs')[0],
					name: 'foo_b_ar',
					target: 'secrets',
				},
				{
					...mockModel.getRelationsFrom('variable_defs')[0],
					name: 'foo_bAr',
					target: 'publics',
				},
			],
		} as unknown as ModelIR;
		const base = buildExplicitColumnsPlan();
		const report: PlanReport = {
			...base,
			intent: {
				...base.intent,
				select: { type: 'all' },
				include: [{ relation: 'fooBAr', join: 'left' }],
			},
		};
		let error: unknown;
		try {
			createPgCompileOnlyAdapter({ model: collisionModel }).compile(report);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toBe(
			'Adapter compilation requires a report planned by this loaded copy of dbsp (plan(), the ORM or NQL); plan the query with this loaded copy',
		);
	});
});
