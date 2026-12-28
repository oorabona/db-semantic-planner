import { describe, expect, it } from 'vitest';
import type { ModelIR, RelationIR } from '../model-ir.js';
import {
	extractRecursiveField,
	findSelfRefRelation,
} from './hierarchy-helpers.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRelation(
	overrides: Partial<RelationIR> &
		Pick<RelationIR, 'name' | 'source' | 'target' | 'type'>,
): RelationIR {
	return {
		cardinality: 'many',
		optionality: 'optional',
		includeStrategy: 'auto',
		joinDefault: 'auto',
		foreignKey: 'parent_id',
		...overrides,
	};
}

function makeMockModel(relations: readonly RelationIR[]): ModelIR {
	return {
		tables: new Map(),
		relations: new Map(),
		getTable: () => undefined,
		getRelation: () => undefined,
		getRelationsFrom: (_table: string) => relations,
		getRelationsTo: () => [],
		isAmbiguous: () => ({ ambiguous: false, options: [] }),
	};
}

// ---------------------------------------------------------------------------
// extractRecursiveField
// ---------------------------------------------------------------------------

describe('extractRecursiveField', () => {
	it('returns empty array for null input', () => {
		expect(extractRecursiveField(null, 'manager')).toEqual([]);
	});

	it('returns empty array for undefined input', () => {
		expect(extractRecursiveField(undefined, 'children')).toEqual([]);
	});

	it('returns the field value when present', () => {
		const row = { id: 1, manager: [{ id: 2 }, { id: 3 }] };
		expect(extractRecursiveField(row, 'manager')).toEqual([
			{ id: 2 },
			{ id: 3 },
		]);
	});

	it('returns empty array when field is absent (nullish coalescing)', () => {
		const row = { id: 1, name: 'root' };
		expect(extractRecursiveField(row, 'children')).toEqual([]);
	});

	it('returns empty array when field value is null', () => {
		const row = { id: 1, manager: null };
		expect(
			extractRecursiveField(row as Record<string, unknown>, 'manager'),
		).toEqual([]);
	});

	it('returns empty array when field value is undefined', () => {
		const row = { id: 1, manager: undefined };
		expect(extractRecursiveField(row, 'manager')).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// findSelfRefRelation
// ---------------------------------------------------------------------------

describe('findSelfRefRelation', () => {
	it('returns null when getRelationsFrom returns empty array', () => {
		const model = makeMockModel([]);
		expect(
			findSelfRefRelation(model, 'categories', 'ancestors', 'parent_id'),
		).toBeNull();
	});

	it('returns null when all relations are non-self-referential', () => {
		const model = makeMockModel([
			makeRelation({
				name: 'author',
				source: 'posts',
				target: 'users',
				type: 'belongsTo',
			}),
			makeRelation({
				name: 'comments',
				source: 'posts',
				target: 'comments',
				type: 'hasMany',
			}),
		]);
		expect(
			findSelfRefRelation(model, 'posts', 'ancestors', 'parent_id'),
		).toBeNull();
	});

	it('returns belongsTo self-ref relation for ancestors direction', () => {
		const model = makeMockModel([
			makeRelation({
				name: 'parent',
				source: 'categories',
				target: 'categories',
				type: 'belongsTo',
			}),
		]);
		expect(
			findSelfRefRelation(model, 'categories', 'ancestors', 'parent_id'),
		).toEqual({
			relation: { name: 'parent', type: 'belongsTo' },
		});
	});

	it('returns hasOne self-ref relation for ancestors direction', () => {
		const model = makeMockModel([
			makeRelation({
				name: 'manager',
				source: 'employees',
				target: 'employees',
				type: 'hasOne',
			}),
		]);
		expect(
			findSelfRefRelation(model, 'employees', 'ancestors', 'parent_id'),
		).toEqual({
			relation: { name: 'manager', type: 'hasOne' },
		});
	});

	it('returns hasMany self-ref relation for descendants direction', () => {
		const model = makeMockModel([
			makeRelation({
				name: 'children',
				source: 'categories',
				target: 'categories',
				type: 'hasMany',
			}),
		]);
		expect(
			findSelfRefRelation(model, 'categories', 'descendants', 'parent_id'),
		).toEqual({
			relation: { name: 'children', type: 'hasMany' },
		});
	});

	it('ignores hasMany self-ref when looking for ancestors', () => {
		const model = makeMockModel([
			makeRelation({
				name: 'children',
				source: 'categories',
				target: 'categories',
				type: 'hasMany',
			}),
		]);
		expect(
			findSelfRefRelation(model, 'categories', 'ancestors', 'parent_id'),
		).toBeNull();
	});

	it('ignores belongsTo self-ref when looking for descendants', () => {
		const model = makeMockModel([
			makeRelation({
				name: 'parent',
				source: 'categories',
				target: 'categories',
				type: 'belongsTo',
			}),
		]);
		expect(
			findSelfRefRelation(model, 'categories', 'descendants', 'parent_id'),
		).toBeNull();
	});

	it('selects the self-ref relation whose foreign key is parentId', () => {
		const model = makeMockModel([
			makeRelation({
				name: 'nonSelf',
				source: 'categories',
				target: 'tags',
				type: 'hasMany',
			}),
			makeRelation({
				name: 'parent',
				source: 'categories',
				target: 'categories',
				type: 'belongsTo',
			}),
			makeRelation({
				name: 'supervisor',
				source: 'categories',
				target: 'categories',
				type: 'hasOne',
				foreignKey: 'supervisor_id',
			}),
		]);
		expect(
			findSelfRefRelation(model, 'categories', 'ancestors', 'supervisor_id'),
		).toEqual({ relation: { name: 'supervisor', type: 'hasOne' } });
		expect(
			findSelfRefRelation(model, 'categories', 'ancestors', 'parentId'),
		).toEqual({
			refusal:
				"parentId is not a parent column of table 'categories' for ancestor traversal; write one of 'parent_id', 'supervisor_id'",
		});
		expect(
			findSelfRefRelation(model, 'categories', 'ancestors', undefined),
		).toEqual({
			refusal:
				"parentId is required; write one of 'parent_id', 'supervisor_id'",
		});
	});

	it('keeps the first relation declared on the same column', () => {
		const model = makeMockModel([
			makeRelation({
				name: 'children',
				source: 'categories',
				target: 'categories',
				type: 'hasMany',
			}),
			makeRelation({
				name: 'descendants',
				source: 'categories',
				target: 'categories',
				type: 'hasMany',
			}),
		]);
		expect(
			findSelfRefRelation(model, 'categories', 'descendants', 'parent_id'),
		).toEqual({ relation: { name: 'children', type: 'hasMany' } });
	});

	it('matches a single-column key stored as an array and never offers a composite one', () => {
		const model = makeMockModel([
			makeRelation({
				name: 'scopedParent',
				source: 'nodes',
				target: 'nodes',
				type: 'belongsTo',
				foreignKey: ['tenant_id', 'local_parent_id'],
			}),
			makeRelation({
				name: 'parent',
				source: 'nodes',
				target: 'nodes',
				type: 'belongsTo',
				foreignKey: ['parent_id'],
			}),
		]);
		expect(
			findSelfRefRelation(model, 'nodes', 'ancestors', 'parent_id'),
		).toEqual({
			relation: { name: 'parent', type: 'belongsTo' },
		});
		expect(
			findSelfRefRelation(
				model,
				'nodes',
				'ancestors',
				'tenant_id, local_parent_id',
			),
		).toEqual({
			refusal:
				"parentId is not a parent column of table 'nodes' for ancestor traversal; write 'parent_id'",
		});
	});

	it('refuses a column with two foreign keys that reference different columns', () => {
		const model = makeMockModel([
			makeRelation({
				name: 'byId',
				source: 'employees',
				target: 'employees',
				type: 'belongsTo',
				foreignKey: 'manager_id',
				targetKey: ['id'],
			}),
			makeRelation({
				name: 'byCode',
				source: 'employees',
				target: 'employees',
				type: 'belongsTo',
				foreignKey: 'manager_id',
				targetKey: ['code'],
			}),
		]);
		expect(
			findSelfRefRelation(model, 'employees', 'ancestors', 'manager_id'),
		).toEqual({
			refusal:
				"column 'manager_id' of table 'employees' has several foreign keys to the table; include one of these relations by its name: 'byId', 'byCode'",
		});
	});

	it('takes the first of two relations that join the same columns', () => {
		const model = makeMockModel(
			['first', 'second'].map((name) =>
				makeRelation({
					name,
					source: 'employees',
					target: 'employees',
					type: 'belongsTo',
					foreignKey: 'manager_id',
					targetKey: ['id'],
				}),
			),
		);
		expect(
			findSelfRefRelation(model, 'employees', 'ancestors', 'manager_id'),
		).toEqual({ relation: { name: 'first', type: 'belongsTo' } });
	});

	it('offers only columns with a relation in the direction asked', () => {
		const model = makeMockModel([
			makeRelation({
				name: 'buddy',
				source: 'employees',
				target: 'employees',
				type: 'belongsTo',
				foreignKey: 'buddy_id',
			}),
			makeRelation({
				name: 'buddyOf',
				source: 'employees',
				target: 'employees',
				type: 'hasOne',
				foreignKey: 'buddy_id',
			}),
			makeRelation({
				name: 'reports',
				source: 'employees',
				target: 'employees',
				type: 'hasMany',
				foreignKey: 'manager_id',
			}),
		]);
		expect(
			findSelfRefRelation(model, 'employees', 'descendants', 'buddy_id'),
		).toEqual({
			refusal:
				"parentId is not a parent column of table 'employees' for descendant traversal; write 'manager_id'",
		});
	});

	it('returns null for self-ref belongsToMany (no matching direction)', () => {
		const model = makeMockModel([
			makeRelation({
				name: 'related',
				source: 'items',
				target: 'items',
				type: 'belongsToMany',
			}),
		]);
		expect(
			findSelfRefRelation(model, 'items', 'ancestors', 'parent_id'),
		).toBeNull();
		expect(
			findSelfRefRelation(model, 'items', 'descendants', 'parent_id'),
		).toBeNull();
	});
});
