/**
 * EXISTS-correctness integration tests — fix/core-correctness-130
 *
 * These tests prove that the EXISTS-related fixes return the CORRECT ROWS, not
 * just the correct SQL shape.  Each case seeds a mix of rows that SHOULD match
 * and rows that SHOULD NOT, so a buggy compilation (broadened predicate, wrong FK
 * correlation, dropped quantifier, incorrect polarity) produces a DIFFERENT set
 * from the expected one.
 *
 * Schema overview (see testkit/exists-correctness.{ddl,model,seed}.ts):
 *   users(id, name, active)
 *   posts(id, title, author_id → users [declared FK], published)
 *   comments(id, post_id → posts, user_id → users, body, flagged)
 *
 * NOTE: this suite CANNOT be run in the sandbox environment — it requires a
 * running PostgreSQL container.  CI runs it via `pnpm test:e2e` using the
 * Testcontainers global setup in tests/e2e/globalSetup.ts.
 *
 * DEFECTS covered by these integration tests:
 *   DEFECT 1 — single-hop FK metadata dropped: wrong FK column used in EXISTS corr.
 *   DEFECT 2 — mode:every vacuous-true / NOT EXISTS crash with undefined where
 *   DEFECT 3 — multi-aggregate scalar subquery not rejected
 *   IN-polarity — IN-to-EXISTS rewrite picked wrong form (exists vs notExists)
 *   Nested EXISTS — inner correlations not receiving enrichment (wrong rows)
 *   Cross-source guard — notExists/every leaking into root includes
 *   Multi-hop quantifier scoping — none/every applied to wrong path segment
 */

import { createPgAdapter } from '@dbsp/adapter-pgsql';
import {
	aggOrderBy,
	and,
	batchValues,
	caseWhen,
	cast,
	count,
	createHookManager,
	createOrm,
	eq,
	every,
	exists,
	existsSubquery,
	exprRef,
	fn,
	gt,
	inArray,
	inSubquery,
	isNotNull,
	lag,
	like,
	literal,
	ModelIRImpl,
	not,
	notExists,
	op,
	or,
	outerRef,
	param,
	ref,
	relationColumn,
	rowNumber,
	schema,
	some,
	star,
	subquery,
} from '@dbsp/core';
import type { WhereIntent } from '@dbsp/types';
import type { QueryConfig } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
	closeTestDb,
	createExistsCorrectnessSchema,
	dropExistsCorrectnessSchema,
	existsCorrectnessModel,
	getTestAdapter,
	getTestPool,
	seedExistsCorrectnessData,
	sql,
} from './testkit/index.js';

const SCHEMA = 'exists_correctness_e2e';

// ---------------------------------------------------------------------------
// Suite lifecycle — single schema shared across all cases for speed
// ---------------------------------------------------------------------------

beforeAll(async () => {
	await dropExistsCorrectnessSchema(SCHEMA);
	await createExistsCorrectnessSchema(SCHEMA);
	await seedExistsCorrectnessData(SCHEMA);
});

afterAll(async () => {
	await dropExistsCorrectnessSchema(SCHEMA);
	await closeTestDb();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Sort an array of name strings for stable comparison. */
function sortedNames(rows: Array<{ name: string }>): string[] {
	return rows.map((r) => r.name).sort();
}

// ---------------------------------------------------------------------------
// Case 1 — Basic positive EXISTS: users with ≥1 published post
// ---------------------------------------------------------------------------
describe('Case 1: EXISTS posts{published=true} returns only users with a published post', () => {
	it('returns Alice, Bob, Carol — not Dave or Eve (no posts)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });

		const rows = (await orm
			.withSchema(SCHEMA)
			.select('users')
			.where(exists('posts', { where: eq('published', true) }))
			.columns(['id', 'name'])
			.execute()) as Array<{ id: number; name: string }>;

		// Discriminating rows:
		//   Dave and Eve have NO posts → must be excluded.
		//   If FK correlation drops, the subquery may mis-join and include/exclude wrongly.
		expect(sortedNames(rows)).toEqual(['Alice', 'Bob', 'Carol']);
	});
});

// ---------------------------------------------------------------------------
// Case 2 — NOT EXISTS: users with NO unpublished post
// ---------------------------------------------------------------------------
describe('Case 2: notExists posts{published=false} returns users with NO draft posts', () => {
	it('returns Bob, Dave, Eve — excludes Alice and Carol (who have drafts)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });

		const rows = (await orm
			.withSchema(SCHEMA)
			.select('users')
			.where(notExists('posts', { where: eq('published', false) }))
			.columns(['id', 'name'])
			.execute()) as Array<{ id: number; name: string }>;

		// Alice has p2 (published=false) → must be excluded.
		// Carol has p6 (published=false) → must be excluded.
		// Bob has only published posts → included.
		// Dave/Eve have NO posts → NOT EXISTS is vacuously true → included.
		// Bug: if FK is wrong, Alice/Carol might survive the NOT EXISTS check.
		expect(sortedNames(rows)).toEqual(['Bob', 'Dave', 'Eve']);
	});
});

// ---------------------------------------------------------------------------
// Case 3 — IN subquery and NOT-IN subquery
// ---------------------------------------------------------------------------
describe('Case 3: inSubquery and not(inSubquery) produce correct complementary sets', () => {
	it('inSubquery returns users who authored a published post', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });

		const rows = (await orm
			.withSchema(SCHEMA)
			.select('users')
			.where(
				inSubquery(
					'id',
					subquery('posts').select('authorId').where(eq('published', true)),
				),
			)
			.columns(['id', 'name'])
			.execute()) as Array<{ id: number; name: string }>;

		// Alice (p1), Bob (p3,p4), Carol (p5) authored published posts.
		// Dave, Eve have no posts → excluded.
		// Bug: if IN-to-EXISTS rewrite picks wrong polarity, includes Dave/Eve or excludes Alice.
		expect(sortedNames(rows)).toEqual(['Alice', 'Bob', 'Carol']);
	});

	it('not(inSubquery) returns users who did NOT author any published post', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });

		const rows = (await orm
			.withSchema(SCHEMA)
			.select('users')
			.where(
				not(
					inSubquery(
						'id',
						subquery('posts').select('authorId').where(eq('published', true)),
					),
				),
			)
			.columns(['id', 'name'])
			.execute()) as Array<{ id: number; name: string }>;

		// Dave and Eve have no published posts → they are NOT IN the author set.
		// Bug: if polarity of the NOT inversion is wrong, returns Alice/Bob/Carol instead.
		expect(sortedNames(rows)).toEqual(['Dave', 'Eve']);
	});
});

describe('negated IN keeps the comparison when the outer key can be NULL (#1562, #1578)', () => {
	const define = (nullable: boolean, options?: Parameters<typeof schema>[2]) =>
		schema(
			{
				owners: { id: { type: 'integer', unique: true, nullable } },
				pets: {
					id: { type: 'integer', primaryKey: true },
					ownerId: ref('owners', { as: 'owner', inverse: 'pets' }),
				},
			},
			undefined,
			options,
		);
	const members = subquery('pets').select('ownerId');

	beforeAll(async () => {
		await (await getTestPool()).query(`
			CREATE TABLE ${SCHEMA}.owners (id integer UNIQUE);
			CREATE TABLE ${SCHEMA}.pets (id integer PRIMARY KEY, owner_id integer NOT NULL REFERENCES ${SCHEMA}.owners(id));
			INSERT INTO ${SCHEMA}.owners VALUES (NULL), (1), (2);
			INSERT INTO ${SCHEMA}.pets VALUES (10, 1);
		`);
	});

	it.each([
		{ key: 'no primary key', options: { defaultPkColumnName: null } },
		{ key: 'an inferred primary key', options: undefined },
	])('excludes a NULL key of a table with $key', async ({ options }) => {
		const orm = createOrm({
			schema: define(true, options),
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const read = () => orm.select('owners').columns(['id']).orderBy('id');
		for (const negative of [
			read().where(not(inSubquery('id', members))),
			read().where({ ...inSubquery('id', members), not: true }),
		]) {
			expect(negative.dump()).toMatchObject({
				sql: 'SELECT owners.id FROM exists_correctness_e2e.owners WHERE NOT (owners.id = ANY (SELECT pets_subq_0.owner_id FROM exists_correctness_e2e.pets AS pets_subq_0)) ORDER BY owners.id ASC',
				params: [],
			});
			await expect(negative.all()).resolves.toEqual([{ id: 2 }]);
		}
		const positive = read().where(inSubquery('id', members));
		expect(positive.dump()).toMatchObject({
			sql: 'SELECT owners.id FROM exists_correctness_e2e.owners WHERE EXISTS (SELECT 1 FROM exists_correctness_e2e.pets AS pets_exists_0 WHERE owners.id = pets_exists_0.owner_id) ORDER BY owners.id ASC',
			params: [],
		});
		await expect(positive.all()).resolves.toEqual([{ id: 1 }]);
	});

	it('excludes a NULL value of a batch named like a table with a non-null key', async () => {
		const orm = createOrm({
			schema: define(false),
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const read = () =>
			orm.from(
				batchValues([[null, 1, 2]], ['id'], ['integer'], { alias: 'owners' }),
			);
		await expect(
			read()
				.where(not(inSubquery('id', members)))
				.all(),
		).resolves.toEqual([{ id: 2 }]);
		await expect(
			read()
				.where({ ...inSubquery('id', members), not: true })
				.all(),
		).resolves.toEqual([{ id: 2 }]);
	});

	it('keeps a NULL key only when the members are empty, and excludes it under AND and OR', async () => {
		const orm = createOrm({
			schema: define(true),
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const read = () => orm.select('owners').columns(['id']).orderBy('id');
		const none = subquery('pets').select('ownerId').where(eq('id', 0));
		await expect(
			read()
				.where(not(inSubquery('id', none)))
				.all(),
		).resolves.toEqual([{ id: 1 }, { id: 2 }, { id: null }]);
		const one = subquery('pets').select('ownerId').where(eq('id', 10));
		await expect(
			read()
				.where(not(inSubquery('id', one)))
				.all(),
		).resolves.toEqual([{ id: 2 }]);

		const both = read().where(not(and(inSubquery('id', members), eq('id', 1))));
		expect(both.dump()).toMatchObject({
			sql: 'SELECT owners.id FROM exists_correctness_e2e.owners WHERE NOT (owners.id = ANY (SELECT pets_subq_0.owner_id FROM exists_correctness_e2e.pets AS pets_subq_0) AND owners.id = $1) ORDER BY owners.id ASC',
			params: [1],
		});
		await expect(both.all()).resolves.toEqual([{ id: 2 }]);

		// IS NOT NULL is false for the NULL key, so only NOT IN can exclude it.
		const either = read().where(
			not(or(inSubquery('id', members), isNotNull('id'))),
		);
		expect(either.dump()).toMatchObject({
			sql: 'SELECT owners.id FROM exists_correctness_e2e.owners WHERE NOT (owners.id = ANY (SELECT pets_subq_0.owner_id FROM exists_correctness_e2e.pets AS pets_subq_0) OR owners.id IS NOT NULL) ORDER BY owners.id ASC',
			params: [],
		});
		await expect(either.all()).resolves.toEqual([]);
	});

	it('checks the declared column of a key with a custom inferred name', async () => {
		await (await getTestPool()).query(`
			CREATE TABLE ${SCHEMA}.shelves (id integer NOT NULL, shelf_key integer UNIQUE);
			CREATE TABLE ${SCHEMA}.books (id integer NOT NULL, shelf_id integer NOT NULL REFERENCES ${SCHEMA}.shelves(shelf_key));
			INSERT INTO ${SCHEMA}.shelves VALUES (7, NULL), (8, 1), (9, 2);
			INSERT INTO ${SCHEMA}.books VALUES (1, 1);
		`);
		const orm = createOrm({
			schema: schema(
				{
					shelves: {
						id: 'integer',
						shelf_key: { type: 'integer', unique: true, nullable: true },
					},
					books: {
						id: 'integer',
						shelfId: ref('shelves', {
							references: ['shelf_key'],
							as: 'shelf',
							inverse: 'books',
						}),
					},
				},
				undefined,
				{ defaultPkColumnName: 'shelf_key' },
			),
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const read = (where: Parameters<typeof not>[0]) =>
			orm.select('shelves').columns(['id']).where(where).orderBy('id');
		const listed = inSubquery('shelf_key', subquery('books').select('shelfId'));
		// The positive read shows that the key is the one the rewrite recognises.
		expect(read(listed).dump().sql).toBe(
			'SELECT shelves.id FROM exists_correctness_e2e.shelves WHERE EXISTS (SELECT 1 FROM exists_correctness_e2e.books AS books_exists_0 WHERE shelves.shelf_key = books_exists_0.shelf_id) ORDER BY shelves.id ASC',
		);
		await expect(read(listed).all()).resolves.toEqual([{ id: 8 }]);
		await expect(read(not(listed)).all()).resolves.toEqual([{ id: 9 }]);
	});

	it('keeps the comparison for a non-null key read through a LEFT JOIN', async () => {
		await (await getTestPool()).query(`
			CREATE TABLE ${SCHEMA}.departments (id integer PRIMARY KEY, parent_id integer REFERENCES ${SCHEMA}.departments(id));
			CREATE TABLE ${SCHEMA}.budgets (id integer PRIMARY KEY, department_id integer NOT NULL REFERENCES ${SCHEMA}.departments(id));
			INSERT INTO ${SCHEMA}.departments VALUES (1, NULL), (2, 1), (3, 2);
			INSERT INTO ${SCHEMA}.budgets VALUES (1, 1);
		`);
		const id = { type: 'integer', primaryKey: true } as const;
		const orm = createOrm({
			schema: schema({
				departments: {
					id,
					parentId: ref('departments', {
						nullable: true,
						roles: { parent: 'parent', children: 'children' },
					}),
				},
				budgets: {
					id,
					departmentId: ref('departments', {
						as: 'department',
						inverse: 'budgets',
					}),
				},
			}),
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const query = orm
			.select('departments')
			.columns(['id'])
			.join('parent', { type: 'left' })
			.where(
				not(
					inSubquery('parent.id', subquery('budgets').select('departmentId')),
				),
			)
			.orderBy('id');
		expect(query.dump()).toMatchObject({
			sql: 'SELECT departments.id FROM exists_correctness_e2e.departments LEFT JOIN exists_correctness_e2e.departments AS parent ON departments.parent_id = parent.id WHERE NOT (parent.id = ANY (SELECT budgets_subq_1.department_id FROM exists_correctness_e2e.budgets AS budgets_subq_1)) ORDER BY departments.id ASC',
			params: [],
		});
		// Department 1 has no parent: its joined key is NULL.
		await expect(query.all()).resolves.toEqual([{ id: 3 }]);
	});
});

describe('IN rewrite requires a direct, ordered relation key pair (#1484, #1516)', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const model = schema({
		targets: { id, externalId: { type: 'integer', unique: true } },
		scores: {
			id,
			targetId: ref('targets', {
				references: ['externalId'],
				as: 'target',
				inverse: 'scores',
			}),
		},
		aligned_scores: {
			id,
			targetId: ref('targets', { as: 'target', inverse: 'alignedScores' }),
		},
		compound_scores: {
			id,
			targetId: 'integer',
			targetExternalId: { type: 'integer', nullable: true },
		},
	});
	const selfReference = schema({
		nodes: {
			id,
			externalId: { type: 'integer', unique: true },
			parentId: ref('nodes', {
				roles: { parent: 'parent', children: 'children' },
			}),
		},
	}).model;

	beforeAll(async () => {
		await (await getTestPool()).query(`
			CREATE TABLE ${SCHEMA}.targets (id integer PRIMARY KEY, external_id integer UNIQUE NOT NULL, UNIQUE (id, external_id));
			CREATE TABLE ${SCHEMA}.scores (id integer PRIMARY KEY, target_id integer NOT NULL REFERENCES ${SCHEMA}.targets(external_id));
			CREATE TABLE ${SCHEMA}.aligned_scores (id integer PRIMARY KEY, target_id integer NOT NULL REFERENCES ${SCHEMA}.targets(id));
			CREATE TABLE ${SCHEMA}.compound_scores (
				id integer PRIMARY KEY, target_id integer NOT NULL, target_external_id integer,
				FOREIGN KEY (target_id, target_external_id) REFERENCES ${SCHEMA}.targets(id, external_id)
			);
			CREATE TABLE ${SCHEMA}.nodes (id integer PRIMARY KEY, external_id integer UNIQUE NOT NULL, parent_id integer NOT NULL REFERENCES ${SCHEMA}.nodes(id));
			INSERT INTO ${SCHEMA}.targets VALUES (1, 2), (2, 3);
			INSERT INTO ${SCHEMA}.scores VALUES (1, 2);
			INSERT INTO ${SCHEMA}.aligned_scores VALUES (1, 2);
			INSERT INTO ${SCHEMA}.compound_scores VALUES (1, 2, NULL);
			INSERT INTO ${SCHEMA}.nodes VALUES (1, 1, 1), (2, 2, 1);
		`);
	});

	it.each([
		{
			polarity: 'positive',
			negated: undefined,
			expected: [{ id: 2 }],
			sql: 'SELECT targets.id FROM exists_correctness_e2e.targets WHERE targets.id = ANY (SELECT scores_subq_0.target_id FROM exists_correctness_e2e.scores AS scores_subq_0) ORDER BY targets.id ASC',
		},
		{
			polarity: 'negative wrapper',
			negated: 'wrapper',
			expected: [{ id: 1 }],
			sql: 'SELECT targets.id FROM exists_correctness_e2e.targets WHERE NOT (targets.id = ANY (SELECT scores_subq_0.target_id FROM exists_correctness_e2e.scores AS scores_subq_0)) ORDER BY targets.id ASC',
		},
		{
			polarity: 'negative predicate',
			negated: 'predicate',
			expected: [{ id: 1 }],
			sql: 'SELECT targets.id FROM exists_correctness_e2e.targets WHERE NOT (targets.id = ANY (SELECT scores_subq_0.target_id FROM exists_correctness_e2e.scores AS scores_subq_0)) ORDER BY targets.id ASC',
		},
	])(
		'retains the $polarity comparison with the authored left key',
		async ({ negated, expected, sql }) => {
			const orm = createOrm({
				schema: model,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const filter = inSubquery('id', subquery('scores').select('targetId'));
			const where =
				negated === 'wrapper'
					? not(filter)
					: negated === 'predicate'
						? { ...filter, not: true }
						: filter;
			const query = orm
				.select('targets')
				.columns(['id'])
				.where(where)
				.orderBy('id');
			await expect(query.all()).resolves.toEqual(expected);
			expect(query.dump()).toMatchObject({ sql, params: [] });
		},
	);

	it.each(['explicit key', 'primary-key fallback'] as const)(
		'keeps the aligned rewrite with the %s',
		async (key) => {
			const relations = new Map(model.model.relations);
			if (key === 'primary-key fallback') {
				const path = 'targets.alignedScores';
				const relation = relations.get(path);
				if (!relation) throw new Error('Expected the aligned relation');
				relations.set(path, { ...relation, sourceKey: undefined });
			}
			const orm = createOrm({
				model: new ModelIRImpl(new Map(model.model.tables), relations),
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const selected = subquery('aligned_scores').select('targetId');
			const positive = orm
				.select('targets')
				.columns(['id'])
				.where(inSubquery('id', selected))
				.orderBy('id');
			const negative = orm
				.select('targets')
				.columns(['id'])
				.where(not(inSubquery('id', selected)))
				.orderBy('id');
			expect(positive.dump()).toMatchObject({
				sql: 'SELECT targets.id FROM exists_correctness_e2e.targets WHERE EXISTS (SELECT 1 FROM exists_correctness_e2e.aligned_scores AS aligned_scores_exists_0 WHERE targets.id = aligned_scores_exists_0.target_id) ORDER BY targets.id ASC',
				params: [],
			});
			expect(negative.dump()).toMatchObject({
				sql: 'SELECT targets.id FROM exists_correctness_e2e.targets WHERE NOT (EXISTS (SELECT 1 FROM exists_correctness_e2e.aligned_scores AS aligned_scores_exists_0 WHERE targets.id = aligned_scores_exists_0.target_id)) ORDER BY targets.id ASC',
				params: [],
			});
			await expect(positive.all()).resolves.toEqual([{ id: 2 }]);
			await expect(negative.all()).resolves.toEqual([{ id: 1 }]);

			const explicitlyNonPrimary = orm
				.select('targets')
				.columns(['id'])
				.where(inSubquery('externalId', subquery('scores').select('targetId')))
				.orderBy('id');
			expect(explicitlyNonPrimary.dump()).toMatchObject({
				sql: 'SELECT targets.id FROM exists_correctness_e2e.targets WHERE targets.external_id = ANY (SELECT scores_subq_0.target_id FROM exists_correctness_e2e.scores AS scores_subq_0) ORDER BY targets.id ASC',
				params: [],
			});
			await expect(explicitlyNonPrimary.all()).resolves.toEqual([{ id: 1 }]);
		},
	);

	it('keeps a single-column IN when the relation uses a compound key', async () => {
		const relations = new Map(model.model.relations);
		const aligned = relations.get('targets.alignedScores');
		if (!aligned) throw new Error('Expected the aligned relation');
		relations.set('targets.compoundScores', {
			...aligned,
			name: 'compoundScores',
			target: 'compound_scores',
			sourceKey: ['id', 'externalId'],
			foreignKey: ['targetId', 'targetExternalId'],
		});
		const orm = createOrm({
			model: new ModelIRImpl(new Map(model.model.tables), relations),
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const read = () => orm.select('targets').columns(['id']).orderBy('id');
		const filter = inSubquery(
			'id',
			subquery('compound_scores').select('targetId'),
		);
		const positive = read().where(filter);
		const negative = read().where({ ...filter, not: true });
		expect(positive.dump()).toMatchObject({
			sql: 'SELECT targets.id FROM exists_correctness_e2e.targets WHERE targets.id = ANY (SELECT compound_scores_subq_0.target_id FROM exists_correctness_e2e.compound_scores AS compound_scores_subq_0) ORDER BY targets.id ASC',
			params: [],
		});
		expect(negative.dump()).toMatchObject({
			sql: 'SELECT targets.id FROM exists_correctness_e2e.targets WHERE NOT (targets.id = ANY (SELECT compound_scores_subq_0.target_id FROM exists_correctness_e2e.compound_scores AS compound_scores_subq_0)) ORDER BY targets.id ASC',
			params: [],
		});
		await expect(positive.all()).resolves.toEqual([{ id: 2 }]);
		await expect(negative.all()).resolves.toEqual([{ id: 1 }]);
	});

	it('keeps both predicates when a candidate ancestor would reverse the key pair', async () => {
		const children = selfReference.getRelation('nodes.children');
		const ancestors = selfReference.getRelation('nodes.ancestors');
		if (!children || !ancestors)
			throw new Error('Expected self-reference relations');
		const childrenByExternal = {
			...children,
			name: 'childrenByExternal',
			sourceKey: ['externalId'],
		};
		const adapter = await getTestAdapter();
		for (const relations of [
			new Map([['nodes.ancestors', ancestors]]),
			new Map([
				['nodes.childrenByExternal', childrenByExternal],
				['nodes.ancestors', ancestors],
			]),
		]) {
			const model = new ModelIRImpl(new Map(selfReference.tables), relations);
			const orm = createOrm({ model, adapter }).withSchema(SCHEMA);
			const read = () => orm.select('nodes').columns(['id']).orderBy('id');
			const filter = inSubquery('id', subquery('nodes').select('parentId'));
			const positive = read().where(filter);
			const negative = read().where({ ...filter, not: true });
			await expect(positive.all()).resolves.toEqual([{ id: 1 }]);
			await expect(negative.all()).resolves.toEqual([{ id: 2 }]);
			expect(positive.dump()).toMatchObject({
				sql: 'SELECT nodes.id FROM exists_correctness_e2e.nodes WHERE nodes.id = ANY (SELECT nodes_subq_0.parent_id FROM exists_correctness_e2e.nodes AS nodes_subq_0) ORDER BY nodes.id ASC',
				params: [],
			});
			expect(negative.dump()).toMatchObject({
				sql: 'SELECT nodes.id FROM exists_correctness_e2e.nodes WHERE NOT (nodes.id = ANY (SELECT nodes_subq_0.parent_id FROM exists_correctness_e2e.nodes AS nodes_subq_0)) ORDER BY nodes.id ASC',
				params: [],
			});
		}
	});

	it('keeps the written IN when only a recursive descendant relation matches', async () => {
		const descendants = selfReference.getRelation('nodes.descendants');
		if (!descendants) throw new Error('Expected the descendants relation');
		const orm = createOrm({
			model: new ModelIRImpl(
				new Map(selfReference.tables),
				new Map([['nodes.descendants', descendants]]),
			),
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const query = orm
			.select('nodes')
			.columns(['id'])
			.where(inSubquery('id', subquery('nodes').select('parentId')))
			.orderBy('id');
		expect(query.dump()).toMatchObject({
			sql: 'SELECT nodes.id FROM exists_correctness_e2e.nodes WHERE nodes.id = ANY (SELECT nodes_subq_0.parent_id FROM exists_correctness_e2e.nodes AS nodes_subq_0) ORDER BY nodes.id ASC',
			params: [],
		});
		await expect(query.all()).resolves.toEqual([{ id: 1 }]);
	});

	it('keeps the written IN when its operands reverse a direct relation', async () => {
		const children = selfReference.getRelation('nodes.children');
		if (!children) throw new Error('Expected the children relation');
		const orm = createOrm({
			model: new ModelIRImpl(
				new Map(selfReference.tables),
				new Map([['nodes.children', children]]),
			),
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const query = orm
			.select('nodes')
			.columns(['id'])
			.where(
				and(
					eq('id', 2),
					inSubquery(
						'parentId',
						subquery('nodes').select('id').where(eq('id', 1)),
					),
				),
			)
			.orderBy('id');
		expect(query.dump()).toMatchObject({
			sql: 'SELECT nodes.id FROM exists_correctness_e2e.nodes WHERE nodes.id = $1 AND nodes.parent_id = ANY (SELECT nodes_subq_0.id FROM exists_correctness_e2e.nodes AS nodes_subq_0 WHERE nodes_subq_0.id = $2) ORDER BY nodes.id ASC',
			params: [2, 1],
		});
		await expect(query.all()).resolves.toEqual([{ id: 2 }]);
	});
});

// ---------------------------------------------------------------------------
// Case 4 — Nested EXISTS: users with a post that has a flagged comment
// ---------------------------------------------------------------------------
describe('Case 4: nested exists — users → posts → comments{flagged=true}', () => {
	it('returns only users reachable via post → flagged-comment chain', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });

		const rows = (await orm
			.withSchema(SCHEMA)
			.select('users')
			.where(
				exists('posts', {
					where: exists('comments', { where: eq('flagged', true) }),
				}),
			)
			.columns(['id', 'name'])
			.execute()) as Array<{ id: number; name: string }>;

		// Discrimination map:
		//   p1 (Alice's) → c2 (Bob, flagged=T) → Alice INCLUDED
		//   p5 (Carol's) → c4 (Dave, flagged=T) → Carol INCLUDED
		//   p3/p4 (Bob's) → only c3 (Alice, flagged=F) → Bob EXCLUDED
		//   Dave/Eve: no posts → EXCLUDED
		//
		// Key discriminator for inner-correlation correctness:
		//   c4 belongs to p5 (post_id=5) but was written by Dave (user_id=4).
		//   If the inner exists uses user_id instead of post_id to correlate
		//   comments back to posts, it would match user=Dave and include Dave.
		//   The correct result excludes Dave (he has no posts with flagged comments).
		expect(sortedNames(rows)).toEqual(['Alice', 'Carol']);
	});
});

// ---------------------------------------------------------------------------
// Case 5 — NOT(AND(EXISTS, eq)): active users WITH posts are excluded
// ---------------------------------------------------------------------------
describe('Case 5: not(and(exists posts, eq active=true)) excludes active users with posts', () => {
	it('returns Carol, Dave, Eve', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });

		const rows = (await orm
			.withSchema(SCHEMA)
			.select('users')
			.where(not(and(exists('posts'), eq('active', true))))
			.columns(['id', 'name'])
			.execute()) as Array<{ id: number; name: string }>;

		// NOT(EXISTS(posts) AND active=T):
		//   Alice: active=T and has posts → condition true → NOT → EXCLUDED
		//   Bob:   active=T and has posts → condition true → NOT → EXCLUDED
		//   Carol: active=F and has posts → AND is false (active=F) → NOT(false) → INCLUDED
		//   Dave:  active=T and no posts  → AND is false (no posts) → NOT(false) → INCLUDED
		//   Eve:   active=F and no posts  → AND is false → NOT(false) → INCLUDED
		// Bug: if NOT wraps only one side of the AND, Alice or Bob might survive.
		expect(sortedNames(rows)).toEqual(['Carol', 'Dave', 'Eve']);
	});
});

// ---------------------------------------------------------------------------
// Case 6 — OR position: active=true OR exists posts{published=true}
// ---------------------------------------------------------------------------
describe('Case 6: or(eq active=true, exists posts{published=true}) union semantics', () => {
	it('returns Alice, Bob, Carol, Dave — excludes Eve only', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });

		const rows = (await orm
			.withSchema(SCHEMA)
			.select('users')
			.where(
				or(
					eq('active', true),
					exists('posts', { where: eq('published', true) }),
				),
			)
			.columns(['id', 'name'])
			.execute()) as Array<{ id: number; name: string }>;

		// Alice: active=T → INCLUDED (regardless of posts)
		// Bob:   active=T → INCLUDED
		// Carol: active=F, but has p5(published=T) → INCLUDED via EXISTS
		// Dave:  active=T, no posts → INCLUDED via active
		// Eve:   active=F, no posts → BOTH sides false → EXCLUDED
		// Bug: if EXISTS absorbs the OR and drops the active branch, Dave is excluded.
		//      If OR is compiled as AND, Carol is excluded.
		expect(sortedNames(rows)).toEqual(['Alice', 'Bob', 'Carol', 'Dave']);
	});
});

// ---------------------------------------------------------------------------
// Case 7 — Multi-hop relationFilter ['posts','comments'] with flagged predicate
// ---------------------------------------------------------------------------
describe('Case 7: multi-hop relationFilter posts → comments{flagged=true}', () => {
	it('returns Alice and Carol — not Bob (only unflagged comments on his posts)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });

		// Multi-hop: select users where the chain users→posts→comments contains
		// a comments row with flagged=true.
		// This exercises the multi-hop relationFilter path in the planner/compiler.
		const rows = (await orm
			.withSchema(SCHEMA)
			.select('users')
			.where(
				exists('posts', {
					where: exists('comments', { where: eq('flagged', true) }),
				}),
			)
			.columns(['id', 'name'])
			.execute()) as Array<{ id: number; name: string }>;

		// Same expected set as Case 4 (which uses the same WHERE expression):
		// Alice (via p1 → c2 flagged) and Carol (via p5 → c4 flagged).
		// Bob's posts have only c3 (not flagged).  Dave/Eve: no posts.
		//
		// Discrimination vs Case 9: Case 9 uses the DIRECT comments relation
		// (user_id FK), which returns Bob and Dave — a completely different set.
		// Having both cases in the suite proves the two correlation paths are
		// independently correct and not aliased into each other.
		expect(sortedNames(rows)).toEqual(['Alice', 'Carol']);
	});
});

// ---------------------------------------------------------------------------
// Case 8 — include + exists: decoupled — include returns ALL posts
//
// DESIGN NOTE: the exists() filter controls WHICH root rows are selected.
// The include() is independent: it correlates on the FK only and returns ALL
// related rows for each matched root row (standard ORM semantics).
//
//   Alice: p1 (published=T), p2 (published=F) → 2 included posts
//   Bob:   p3 (published=T), p4 (published=T) → 2 included posts
//   Carol: p5 (published=T), p6 (published=F) → 2 included posts
// ---------------------------------------------------------------------------
describe('Case 8: include posts after exists posts{published=true} — include returns ALL posts (decoupled)', () => {
	it('matching users have ALL their posts included (exists filter does NOT propagate to include)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });

		const rows = (await orm
			.withSchema(SCHEMA)
			.select('users')
			.where(exists('posts', { where: eq('published', true) }))
			.include('posts')
			.columns(['id', 'name'])
			.execute()) as Array<{
			id: number;
			name: string;
			posts: Array<{ id: number; published: boolean }>;
		}>;

		// Users with ≥1 published post: Alice (has p1+p2), Bob (has p3+p4), Carol (has p5+p6).
		expect(sortedNames(rows)).toEqual(['Alice', 'Bob', 'Carol']);

		const alice = rows.find((r) => r.name === 'Alice');
		expect(alice).toBeDefined();
		// Alice has p1(published=T) and p2(published=F).
		// The include returns BOTH posts — the exists filter does not restrict the include.
		expect(alice!.posts).toHaveLength(2);

		const bob = rows.find((r) => r.name === 'Bob');
		expect(bob).toBeDefined();
		// Bob has p3 and p4, both published=T → both included.
		expect(bob!.posts).toHaveLength(2);

		const carol = rows.find((r) => r.name === 'Carol');
		expect(carol).toBeDefined();
		// Carol has p5(published=T) and p6(published=F) — include returns both.
		expect(carol!.posts).toHaveLength(2);
	});
});

// ---------------------------------------------------------------------------
// Case 9 — Cross-source same-name: users.comments (direct FK) vs posts.comments
// ---------------------------------------------------------------------------
describe('Case 9: exists comments via direct user_id FK — different set from Case 4', () => {
	it('returns Bob and Dave — users who directly wrote a flagged comment', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });

		// The 'comments' relation on users is via user_id (direct; commenter role).
		// This is DIFFERENT from the posts→comments relation (post_id).
		// The relation name exposed in the model is 'comments' (inverse of userId ref).
		const rows = (await orm
			.withSchema(SCHEMA)
			.select('users')
			.where(exists('comments', { where: eq('flagged', true) }))
			.columns(['id', 'name'])
			.execute()) as Array<{ id: number; name: string }>;

		// c2: user_id=Bob(2), flagged=T  → Bob INCLUDED
		// c4: user_id=Dave(4), flagged=T → Dave INCLUDED
		// c1: user_id=Alice(1), flagged=F → Alice NOT included by this filter
		// c3: user_id=Alice(1), flagged=F → Alice NOT included
		// c5: user_id=Eve(5),   flagged=F → Eve NOT included
		// Carol: no direct comments at all → excluded
		//
		// Contrast with Case 4 (Alice, Carol) — the two cases return DISJOINT sets
		// which proves the FK routing is correct:
		//   Case 4 correlates via posts.author_id → users.id → posts.post_id → comments.post_id
		//   Case 9 correlates via comments.user_id → users.id  (single hop)
		expect(sortedNames(rows)).toEqual(['Bob', 'Dave']);
	});

	it('Case 9 vs Case 4 sets are disjoint — confirms FK path discrimination', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });

		const [directRows, nestedRows] = await Promise.all([
			orm
				.withSchema(SCHEMA)
				.select('users')
				.where(exists('comments', { where: eq('flagged', true) }))
				.columns(['id', 'name'])
				.execute() as Promise<Array<{ id: number; name: string }>>,
			orm
				.withSchema(SCHEMA)
				.select('users')
				.where(
					exists('posts', {
						where: exists('comments', { where: eq('flagged', true) }),
					}),
				)
				.columns(['id', 'name'])
				.execute() as Promise<Array<{ id: number; name: string }>>,
		]);

		const directNames = new Set(directRows.map((r) => r.name));
		const nestedNames = new Set(nestedRows.map((r) => r.name));

		// If any name appears in both sets, at least one FK path is mis-routed.
		const intersection = [...directNames].filter((n) => nestedNames.has(n));
		expect(intersection).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Case 10 — every-quantifier correctness (PR #130 fix verification)
//
// Seed recap:
//   Alice (u1): p1(published=T), p2(published=F) — MIXED → NOT every-published
//   Bob   (u2): p3(published=T), p4(published=T) — ALL published → every-published
//   Carol (u3): p5(published=T), p6(published=F) — MIXED → NOT every-published
//   Dave  (u4): NO posts → vacuously TRUE → every-published
//   Eve   (u5): NO posts → vacuously TRUE → every-published
//
// Expected for every(posts, p → eq(p.published, true)):
//   INCLUDED: Bob (all published), Dave (vacuous), Eve (vacuous)
//   EXCLUDED: Alice (has p2 draft), Carol (has p6 draft)
//
// Discrimination power:
//   — A plain EXISTS would include Alice/Carol/Bob but exclude Dave/Eve (wrong).
//   — A bare NOT EXISTS without inner WHERE would include only Dave/Eve (wrong "no posts").
//   — The correct NOT EXISTS(posts WHERE NOT published=T) includes Bob/Dave/Eve exactly.
// ---------------------------------------------------------------------------
describe('Case 10: every-quantifier — users whose every post is published', () => {
	it('returns Bob, Dave, Eve — excludes Alice and Carol who have unpublished posts', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });

		// Build the every-quantifier intent directly (the typed every() helper requires
		// a RelationRef from the schema DSL which is not easily composable in e2e tests;
		// the raw intent is the same wire format the NQL compiler and planner emit).
		const everyIntent = {
			kind: 'relationFilter' as const,
			relation: 'posts',
			where: eq('published', true),
			mode: 'every' as const,
		};

		const rows = (await orm
			.withSchema(SCHEMA)
			.select('users')
			.where(everyIntent as any)
			.columns(['id', 'name'])
			.execute()) as Array<{ id: number; name: string }>;

		// INCLUDED: Bob (p3+p4 both published), Dave (no posts → vacuous), Eve (same)
		// EXCLUDED: Alice (p2 unpublished), Carol (p6 unpublished)
		expect(sortedNames(rows)).toEqual(['Bob', 'Dave', 'Eve']);

		// Sanity-check against the "bugs this fix prevents" polarity:
		// — If compiled as plain EXISTS: Alice/Carol would appear (wrong inclusion)
		expect(sortedNames(rows)).not.toContain('Alice');
		expect(sortedNames(rows)).not.toContain('Carol');
		// — If compiled as bare NOT EXISTS (vacuous-true bug): Dave/Eve would be absent
		expect(sortedNames(rows)).toContain('Dave');
		expect(sortedNames(rows)).toContain('Eve');
	});

	it('every with vacuous condition (no where) returns ALL users — vacuous truth', async () => {
		// every(relation, TRUE) = NOT EXISTS(path WHERE NOT TRUE) = TRUE for all rows
		// All 5 users should be returned.
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });

		const everyVacuous = {
			kind: 'relationFilter' as const,
			relation: 'posts',
			// no where clause — every(TRUE) = vacuously true for all rows
			mode: 'every' as const,
		};

		const rows = (await orm
			.withSchema(SCHEMA)
			.select('users')
			.where(everyVacuous as any)
			.columns(['id', 'name'])
			.execute()) as Array<{ id: number; name: string }>;

		// Vacuous every is TRUE for everyone — all 5 users returned
		expect(sortedNames(rows)).toEqual(['Alice', 'Bob', 'Carol', 'Dave', 'Eve']);
	});
});

// ---------------------------------------------------------------------------
// Case 11 — DEFECT 1 regression: inSubquery + include must NOT leak optimizer
// EXISTS predicate into the include subquery.
//
// Seed recap for this case:
//   Alice: p1(published=T), p2(published=F)   — 2 posts total
//   Bob:   p3(published=T), p4(published=T)   — 2 posts total
//   Carol: p5(published=T), p6(published=F)   — 2 posts total
//
// Query: inSubquery('id', posts.select('authorId').where(published=T)).include('posts')
//   Matched users (have ≥1 published post): Alice, Bob, Carol.
//   Their include must return ALL their posts, not just the published ones.
//   Bug: the optimizer rewrites inSubquery → EXISTS; if that optimizer-generated
//   EXISTS drives propagateExistsConditions, the include wrongly inherits
//   published=true and returns only p1, p3+p4, p5 (missing p2 and p6).
// ---------------------------------------------------------------------------
describe('Case 11: inSubquery + include — optimizer EXISTS must NOT filter the include', () => {
	it('Alice has ALL 2 posts included (not just published) after inSubquery match', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });

		const rows = (await orm
			.withSchema(SCHEMA)
			.select('users')
			.where(
				inSubquery(
					'id',
					subquery('posts').select('authorId').where(eq('published', true)),
				),
			)
			.include('posts')
			.columns(['id', 'name'])
			.execute()) as Array<{
			id: number;
			name: string;
			posts: Array<{ id: number; published: boolean }>;
		}>;

		// Only users who authored ≥1 published post are in the result set
		expect(sortedNames(rows)).toEqual(['Alice', 'Bob', 'Carol']);

		const alice = rows.find((r) => r.name === 'Alice');
		expect(alice).toBeDefined();
		// Alice has p1(published=T) AND p2(published=F).
		// The include must return BOTH — the inSubquery predicate must NOT filter
		// the include to only published posts (that would be the bug).
		expect(alice!.posts).toHaveLength(2);

		const carol = rows.find((r) => r.name === 'Carol');
		expect(carol).toBeDefined();
		// Carol has p5(published=T) and p6(published=F) — include must return both.
		expect(carol!.posts).toHaveLength(2);

		const bob = rows.find((r) => r.name === 'Bob');
		expect(bob).toBeDefined();
		// Bob has p3 and p4, both published=T — include returns 2 (unchanged either way,
		// but confirms Bob's posts are all included).
		expect(bob!.posts).toHaveLength(2);
	});

	it('Case 11 vs Case 8 consistency: both exists and inSubquery return all posts (decoupled)', async () => {
		// After decoupling, both exists(published=T) + include and
		// inSubquery(published=T) + include return ALL posts for matched users.
		// The two must produce EQUAL include counts for Alice (both = 2).
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });

		const [existsRows, inSubqueryRows] = (await Promise.all([
			orm
				.withSchema(SCHEMA)
				.select('users')
				.where(exists('posts', { where: eq('published', true) }))
				.include('posts')
				.columns(['id', 'name'])
				.execute(),
			orm
				.withSchema(SCHEMA)
				.select('users')
				.where(
					inSubquery(
						'id',
						subquery('posts').select('authorId').where(eq('published', true)),
					),
				)
				.include('posts')
				.columns(['id', 'name'])
				.execute(),
		])) as unknown as [
			Array<{ name: string; posts: Array<{ published: boolean }> }>,
			Array<{ name: string; posts: Array<{ published: boolean }> }>,
		];

		const aliceExists = existsRows.find((r) => r.name === 'Alice');
		const aliceInSub = inSubqueryRows.find((r) => r.name === 'Alice');

		// Both must return ALL of Alice's posts (p1 and p2) — decoupled from the filter.
		expect(aliceExists!.posts).toHaveLength(2);
		expect(aliceInSub!.posts).toHaveLength(2);
	});
});

// ---------------------------------------------------------------------------
// Mutation WHERE through the root resolver (#891): real rows touched
// ---------------------------------------------------------------------------
describe('mutation WHERE with a quantifier or a dotted relation path touches exactly the matching rows (#891)', () => {
	// Own schema: these cases mutate rows, and posts cascade so a user can be deleted.
	const MUTATION_SCHEMA = 'exists_correctness_mutation_e2e';

	beforeAll(async () => {
		const pool = await getTestPool();
		const s = sql.ref(MUTATION_SCHEMA);
		await dropExistsCorrectnessSchema(MUTATION_SCHEMA);
		await sql`CREATE SCHEMA ${s}`.execute(pool);
		await sql`
      CREATE TABLE ${s}.users (
        id     INTEGER PRIMARY KEY,
        name   TEXT    NOT NULL,
        active BOOLEAN NOT NULL DEFAULT true
      )
    `.execute(pool);
		await sql`
      CREATE TABLE ${s}.posts (
        id        INTEGER PRIMARY KEY,
        title     TEXT    NOT NULL,
        author_id INTEGER NOT NULL REFERENCES ${s}.users(id) ON DELETE CASCADE,
        published BOOLEAN NOT NULL DEFAULT false
      )
    `.execute(pool);
		await sql`
      INSERT INTO ${s}.users (id, name) VALUES
        (1, 'Alice'), (2, 'Bob'), (3, 'Carol'), (4, 'Dave')
    `.execute(pool);
		await sql`
      INSERT INTO ${s}.posts (id, title, author_id) VALUES
        (1, 'x', 1), (2, 'y', 1), (3, 'x', 3), (4, 'y', 2)
    `.execute(pool);
	});

	afterAll(async () => {
		await dropExistsCorrectnessSchema(MUTATION_SCHEMA);
	});

	it('UPDATE with some() updates the users having a matching post, then DELETE with a dotted path deletes those users', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });
		const scoped = orm.withSchema(MUTATION_SCHEMA);
		// A model-built ORM carries no relation types on orm.tables.
		const usersPosts = orm.tables.users?.posts as unknown as Parameters<
			typeof some
		>[0];

		const updated = await scoped
			.update('users')
			.set({ active: false })
			.where(some(usersPosts, () => eq('title', 'x')))
			.affectedRows();
		expect(updated).toBe(2);
		const inactive = (await scoped
			.select('users')
			.where(eq('active', false))
			.columns(['name'])
			.execute()) as Array<{ name: string }>;
		expect(sortedNames(inactive)).toEqual(['Alice', 'Carol']);

		const client = await (await getTestPool()).connect();
		const query = vi.spyOn(client, 'query');
		try {
			const deleteUsers = createOrm({
				model: existsCorrectnessModel,
				adapter: createPgAdapter(client, {
					borrowedClient: true,
					dbCasing: 'snake_case',
				}),
			})
				.withSchema(MUTATION_SCHEMA)
				.delete('users');
			const deleted = await deleteUsers
				.where(eq('posts.title', 'y'))
				.affectedRows();
			expect(deleted).toBe(2);
			const statements = query.mock.calls
				.map(
					([command, parameters]: readonly [
						string | QueryConfig,
						...unknown[],
					]) =>
						typeof command === 'string'
							? { text: command, values: parameters }
							: { text: command.text, values: command.values },
				)
				.filter(
					({ text }) =>
						!/^(?:SAVEPOINT|ROLLBACK TO SAVEPOINT|RELEASE SAVEPOINT) /.test(
							text,
						),
				);
			expect(statements).toStrictEqual([
				{
					text: expect.stringMatching(
						/^DELETE FROM exists_correctness_mutation_e2e\.users WHERE /,
					),
					values: ['y'],
				},
			]);
			expect.soft('cascade' in deleteUsers, 'delete()').toBe(false);
		} finally {
			query.mockRestore();
			client.release();
		}
		const remaining = (await scoped
			.select('users')
			.columns(['name'])
			.execute()) as Array<{ name: string }>;
		expect(sortedNames(remaining)).toEqual(['Carol', 'Dave']);
		const { rows: remainingPosts } = await sql`
			SELECT id FROM ${sql.ref(MUTATION_SCHEMA)}.posts ORDER BY id
		`.execute(await getTestPool());
		expect(remainingPosts).toStrictEqual([{ id: 3 }]);

		expect
			.soft('cascade' in scoped.deleteAll('users'), 'deleteAll()')
			.toBe(false);
		expect
			.soft(
				'cascade' in scoped.removeFrom(scoped.tables.users!),
				'removeFrom()',
			)
			.toBe(false);
	});
});

it('reads the joined table, not the CTE of its name, from a table holding both spellings (#1328)', async () => {
	const client = await (await getTestPool()).connect();
	try {
		await client.query(`
			CREATE TEMP TABLE staff (id integer PRIMARY KEY, office_id integer);
			CREATE TEMP TABLE offices (
				id integer PRIMARY KEY,
				desk_count integer,
				"deskCount" integer
			);
			INSERT INTO staff VALUES (1, 1), (2, 2);
			INSERT INTO offices VALUES (1, 8, 0), (2, 0, 8);
		`);
		const id = { type: 'integer', primaryKey: true } as const;
		const orm = createOrm({
			schema: schema({
				staff: { id, officeId: ref('offices', { as: 'office' }) },
				offices: { id, deskCount: 'integer' },
			}),
			adapter: createPgAdapter(client, {
				borrowedClient: true,
				dbCasing: 'snake_case',
			}),
		});
		const under = (name: string) =>
			orm
				.withCte(name)
				.fromUnnest(
					{ id: [1], deskCount: [5] },
					{ id: 'int4', deskCount: 'int4' },
				);
		await expect(
			under('walk')
				.query((db) =>
					db
						.select('staff')
						.columns(['id'])
						.join('offices', {
							as: 'walk',
							on: eq('staff.officeId', exprRef('walk.id')),
						})
						.where(eq('walk.deskCount', 8)),
				)
				.all(),
		).resolves.toEqual([{ id: 1 }]);
		await expect(
			under('office')
				.query((db) =>
					db
						.select('staff')
						.columns(['id'])
						.include('office', {
							join: 'left',
							where: op('=', exprRef('office.deskCount'), param(8)).eq(true),
						}),
				)
				.all(),
		).resolves.toEqual([{ id: 1, office: { id: 1, deskCount: 8 } }]);
	} finally {
		client.release(true);
	}
});

it('aggregates the join that the alias names, and refuses the name of a table joined twice (#1924)', async () => {
	const client = await (await getTestPool()).connect();
	try {
		await client.query(`
			CREATE TEMP TABLE symbols (id integer PRIMARY KEY, weight integer);
			CREATE TEMP TABLE calls (
				id integer PRIMARY KEY,
				caller_id integer,
				callee_id integer
			);
			INSERT INTO symbols VALUES (1, 10), (2, 200), (3, 3000);
			INSERT INTO calls VALUES (1, 1, 2), (2, 1, 3);
		`);
		const id = { type: 'integer', primaryKey: true } as const;
		const orm = createOrm({
			schema: schema({
				symbols: { id, weight: 'integer' },
				calls: {
					id,
					callerId: ref('symbols', { as: 'caller', inverse: 'made' }),
					calleeId: ref('symbols', { as: 'callee', inverse: 'received' }),
				},
			}),
			adapter: createPgAdapter(client, {
				borrowedClient: true,
				dbCasing: 'snake_case',
			}),
		});
		const sum = (field: 'caller.weight' | 'callee.weight' | 'symbols.weight') =>
			orm.select('calls').join('caller').join('callee').sum(field, 's').all();
		const totals = [];
		for (const field of ['caller.weight', 'callee.weight'] as const)
			totals.push(await sum(field));
		expect(totals).toEqual([[{ s: 20n }], [{ s: 3200n }]]);
		await expect((async () => sum('symbols.weight'))()).rejects.toThrow(
			new Error("Qualifier 'symbols' is ambiguous between 'callee', 'caller'."),
		);
	} finally {
		client.release(true);
	}
});

it('reads in every position the table joined under the name of a CTE, and the CTE by its own name (#770, #1532)', async () => {
	const client = await (await getTestPool()).connect();
	try {
		await client.query(`
			CREATE TEMP TABLE users (id integer PRIMARY KEY, root_value integer);
			CREATE TEMP TABLE accounts (id integer PRIMARY KEY, score_value integer);
			CREATE TEMP TABLE others (id integer PRIMARY KEY, score_value integer);
			INSERT INTO users VALUES (1, 7), (2, 50), (3, 0);
			INSERT INTO accounts VALUES (1, 7), (2, 9), (3, 7);
			INSERT INTO others VALUES (1, 7), (2, 50);
		`);
		const id = { type: 'integer', primaryKey: true } as const;
		const orm = createOrm({
			schema: schema({
				users: { id, rootValue: 'integer' },
				accounts: { id, scoreValue: 'integer' },
				others: { id, scoreValue: 'integer' },
			}),
			adapter: createPgAdapter(client, {
				borrowedClient: true,
				dbCasing: 'snake_case',
			}),
		});
		// The table holds 7, 9, 7 for the users 1, 2, 3; the CTE 99, 50, 60.
		const rows = async (
			table: 'accounts' | 'walk',
			alias: string,
			build: (q: any) => any,
		): Promise<{ id: number; x: unknown }[]> =>
			orm
				.withCte('walk')
				.fromUnnest(
					{ id: [1, 2, 3], scoreValue: [99, 50, 60] },
					{ id: 'int4', scoreValue: 'int4' },
				)
				.query((db) =>
					build(
						db.select('users').join(table as 'accounts', {
							as: alias,
							on: eq('users.id', exprRef(`${alias}.id`)),
						}),
					),
				)
				.all();
		const name = 'walk.scoreValue';
		const value = exprRef(name);
		const body = () =>
			subquery('others').where(eq('scoreValue', outerRef(name)));
		type Build = (q: any, field?: string) => any;
		const x =
			(expression: unknown): Build =>
			(q) =>
				q.columns(['id', expression]).orderBy('id');
		const kept =
			(condition: unknown): Build =>
			(q) =>
				q.columns(['id']).where(condition).orderBy('id');
		const count = () => fn('count', exprRef('users.id'));
		const two = inArray('id', [1, 2]);
		type Read = 'x' | 'id' | 'length';
		const POSITIONS: [string, Read, Build, unknown, unknown][] = [
			['projection', 'x', x(value.as('x')), [7, 9, 7], [99, 50, 60]],
			[
				'operator',
				'x',
				x(op('+', value, param(1)).as('x')),
				[8, 10, 8],
				[100, 51, 61],
			],
			[
				'function argument',
				'x',
				x(fn('abs', value).as('x')),
				[7, 9, 7],
				[99, 50, 60],
			],
			[
				'cast',
				'x',
				x(cast(value, 'text').as('x')),
				['7', '9', '7'],
				['99', '50', '60'],
			],
			[
				'CASE result',
				'x',
				x(caseWhen(eq('users.id', 1), value).else(literal(0)).as('x')),
				[7, 0, 0],
				[99, 0, 0],
			],
			[
				'CASE ELSE',
				'x',
				x(caseWhen(eq('users.id', 1), literal(0)).else(value).as('x')),
				[0, 9, 7],
				[0, 50, 60],
			],
			[
				'window argument',
				'x',
				x(lag(name).orderBy('id').as('x')),
				[null, 7, 9],
				[null, 99, 50],
			],
			[
				'window ORDER BY',
				'x',
				(q) => x(rowNumber().orderBy(name).as('x'))(q.where(two)),
				[1n, 2n],
				[2n, 1n],
			],
			[
				'window PARTITION BY',
				'x',
				x(rowNumber().partitionBy(name).orderBy('id').as('x')),
				[1n, 1n, 2n],
				[1n, 1n, 1n],
			],
			[
				'aggregate ORDER BY',
				'x',
				(q) =>
					q
						.where(two)
						.columns([
							fn('array_agg', exprRef('users.id'), aggOrderBy(name)).as('x'),
						]),
				[[1, 2]],
				[[2, 1]],
			],
			['aggregate builder', 'x', (q) => q.max(name, 'x'), [9], [99]],
			[
				'ORDER BY expression',
				'id',
				(q) => q.columns(['id']).where(two).orderBy(value),
				[1, 2],
				[2, 1],
			],
			[
				'ORDER BY field',
				'id',
				(q, field = name) => q.columns(['id']).where(two).orderBy(field),
				[1, 2],
				[2, 1],
			],
			[
				'GROUP BY',
				'length',
				(q, field = name) => q.columns([count().as('x')]).groupBy([field]),
				2,
				3,
			],
			[
				'DISTINCT ON',
				'length',
				(q, field = name) => q.columns(['id']).distinctOn(field),
				2,
				3,
			],
			[
				'CASE condition',
				'x',
				x(caseWhen(eq(name, 7), literal(1)).else(literal(0)).as('x')),
				[1, 0, 1],
				[0, 0, 0],
			],
			[
				'aggregate FILTER',
				'x',
				(q) => q.columns([count().filter(gt(name, 50)).as('x')]),
				[0n],
				[2n],
			],
			[
				'HAVING',
				'length',
				(q) =>
					q
						.columns([count().as('x')])
						.having(op('>', fn('max', value), param(50)).eq(true)),
				0,
				1,
			],
			['WHERE field', 'id', kept(eq(name, 7)), [1, 3], []],
			['WHERE operand', 'id', kept(eq('users.rootValue', value)), [1], [2]],
			[
				'WHERE expression',
				'id',
				kept(op('=', value, param(50)).eq(true)),
				[],
				[2],
			],
			[
				'ON',
				'id',
				(q) =>
					q.columns(['id']).join('others', {
						as: 'z',
						on: and(eq('z.id', exprRef('users.id')), eq('z.scoreValue', value)),
					}),
				[1],
				[2],
			],
			[
				'outer reference of a scalar body',
				'x',
				x(body().select('id').asExpr('x')),
				[1, null, 1],
				[null, 2, null],
			],
			[
				'outer reference of an EXISTS body',
				'id',
				kept(existsSubquery(body())),
				[1, 3],
				[2],
			],
			[
				'outer reference of an IN body',
				'id',
				kept(inSubquery('id', body().select('id'))),
				[1],
				[2],
			],
		];
		// These take the name of a relation too: a CTE is read there by its alias.
		const BY_ALIAS = ['ORDER BY field', 'GROUP BY', 'DISTINCT ON'];
		for (const [position, key, build, ofTable, ofCte] of POSITIONS)
			for (const [table, alias, expected] of [
				['accounts', 'walk', ofTable],
				['walk', 'w', ofCte],
			] as const) {
				const byAlias = table === 'walk' && BY_ALIAS.includes(position);
				if (byAlias)
					await expect(
						(async () => rows(table, alias, build))(),
						position,
					).rejects.toThrow(
						new Error(
							"Qualifier 'walk' is not visible in this query. The query reads 'users', 'w'. A table or a CTE joined under an alias is read by that alias.",
						),
					);
				const result = await rows(table, alias, (q) =>
					byAlias ? build(q, 'w.scoreValue') : build(q),
				);
				expect(
					key === 'length' ? result.length : result.map((row) => row[key]),
					`${position}, ${table} joined as ${alias}`,
				).toEqual(expected);
			}
	} finally {
		client.release(true);
	}
});

it('reads the range that a name finds, by its table, its CTE or its relation path (#770, #1439)', async () => {
	const client = await (await getTestPool()).connect();
	try {
		await client.query(`
			CREATE TEMP TABLE employees (
				id integer PRIMARY KEY,
				points integer,
				manager_id integer,
				buddy_id integer,
				mentor_id integer
			);
			INSERT INTO employees VALUES
				(1, 10, 3, 4, NULL),
				(2, 20, 4, 3, NULL),
				(3, 30, NULL, NULL, 5),
				(4, 40, NULL, NULL, 6),
				(5, 1, NULL, NULL, NULL),
				(6, 2, NULL, NULL, NULL);
		`);
		const id = { type: 'integer', primaryKey: true } as const;
		const self = <const N extends string>(name: N) =>
			ref('employees', {
				roles: {
					parent: name,
					children: `${name}Of` as const,
					ancestors: `${name}Up` as const,
					descendants: `${name}Down` as const,
				},
			});
		const orm = createOrm({
			schema: schema({
				employees: {
					id,
					points: 'integer',
					managerId: self('manager'),
					buddyId: self('buddy'),
					mentorId: self('mentor'),
				},
			}),
			adapter: createPgAdapter(client, {
				borrowedClient: true,
				dbCasing: 'snake_case',
			}),
		});
		// The CTE holds other points than the table, under the name of the CTE.
		await expect(
			orm
				.withCte('bonus')
				.fromUnnest(
					{ id: [1, 2], pointValue: [7, 5] },
					{ id: 'int4', pointValue: 'int4' },
				)
				.query((db) =>
					db
						.select('employees')
						.join('bonus', {
							as: 'b',
							on: eq('employees.id', exprRef('b.id')),
						})
						.columns(['id', exprRef('bonus.pointValue').as('bonus')])
						.orderBy(exprRef('bonus.pointValue')),
				)
				.all(),
		).resolves.toEqual([
			{ id: 2, bonus: 5 },
			{ id: 1, bonus: 7 },
		]);
		const none = {
			join: 'left',
			select: { type: 'fields', fields: ['id'] },
		} as const;
		const ids = async (path: `${string}.${string}`) =>
			(
				(await orm
					.select('employees')
					.columns(['id'])
					.where(inArray('id', [1, 2]))
					.include('manager', none)
					.include('manager.mentor', none)
					.include('buddy', none)
					.include('buddy.mentor', none)
					.orderBy(path)
					.all()) as { id: number }[]
			).map((row) => row.id);
		// The manager of 1 has the mentor 5, whose points are 1; its buddy, 6.
		await expect(ids('manager.mentor.points')).resolves.toEqual([1, 2]);
		await expect(ids('buddy.mentor.points')).resolves.toEqual([2, 1]);
	} finally {
		client.release(true);
	}
});

it('reads in a scalar body the query whose FROM has the name, however deep and whatever joins the table in between (#770)', async () => {
	const client = await (await getTestPool()).connect();
	try {
		// Post 1 is by 1, reviewed by 3; post 2 is by 3, reviewed by 2.
		await client.query(`
			CREATE TEMP TABLE people (id integer PRIMARY KEY, score integer, boss_id integer);
			INSERT INTO people VALUES (1, 10, 2), (2, 20, NULL), (3, 0, 1);
			CREATE TEMP TABLE flags (id integer PRIMARY KEY);
			INSERT INTO flags VALUES (1);
			CREATE TEMP TABLE notes (
				id integer PRIMARY KEY,
				author_id integer,
				reviewer_id integer,
				editor_id integer
			);
			INSERT INTO notes VALUES (1, 1, 3, 2), (2, 3, 2, 1);
		`);
		const id = { type: 'integer', primaryKey: true } as const;
		const orm = createOrm({
			schema: schema({
				people: {
					id,
					score: 'integer',
					bossId: ref('people', {
						roles: { parent: 'boss', children: 'team' },
						nullable: true,
					}),
				},
				flags: { id },
				notes: {
					id,
					authorId: ref('people', { as: 'author', inverse: 'writings' }),
					reviewerId: ref('people', { as: 'reviewer', inverse: 'reviews' }),
					editorId: ref('people', { as: 'editor', inverse: 'edits' }),
				},
			}),
			adapter: createPgAdapter(client, {
				borrowedClient: true,
				dbCasing: 'snake_case',
			}),
		});
		for (const score of [exprRef('people.score'), orm.tables.people.score]) {
			const body = () =>
				subquery('flags')
					.select(score as any)
					.where(eq('id', 1));
			const scored = gt(body().asExpr('v'), 0);
			const ids = async (where: any) =>
				(
					(await orm
						.select('people')
						.columns(['id'])
						.where(where)
						.orderBy('id')
						.all()) as { id: number }[]
				).map((row) => row.id);
			const inner = { join: 'inner' } as const;
			// One level: 1 and 2 have points, 3 has none.
			await expect(ids(scored)).resolves.toEqual([1, 2]);
			// Two levels: of the authors 1 and 3, only 1 has points itself.
			await expect(ids(exists('writings', { where: scored }))).resolves.toEqual(
				[1],
			);
			// The level in between joins the table: 3 has none, its reviewer has.
			await expect(
				ids(
					exists('writings', { include: { reviewer: inner }, where: scored }),
				),
			).resolves.toEqual([1]);
			await expect(
				ids(
					exists('writings', {
						include: { reviewer: inner, editor: inner },
						where: scored,
					}),
				),
			).resolves.toEqual([1]);
			// Three levels, the nearest being the reviewer again.
			await expect(
				ids(
					exists('writings', {
						where: exists('reviewer', { where: scored }),
					}),
				),
			).resolves.toEqual([1]);
			// A self relation: 3 has none, its boss 1 has.
			await expect(ids(exists('boss', { where: scored }))).resolves.toEqual([
				1,
			]);
			// Two scalar bodies: the inner one reads the outer row, not person 2.
			await expect(
				orm
					.select('people')
					.columns([
						'id',
						orm
							.select('people')
							.columns([
								op('+', exprRef('people.score'), body().asExpr('w')).as('v'),
							])
							.where(eq('id', 2))
							.asExpr('total'),
					])
					.orderBy('id')
					.all(),
			).resolves.toEqual([
				{ id: 1, total: 30 },
				{ id: 2, total: 40 },
				{ id: 3, total: 20 },
			]);
		}
	} finally {
		client.release(true);
	}
});

it('reads the rows of the batch or the CTE a FROM names, beside a table of that name (#1259, #1417, #1576, #1577)', async () => {
	const client = await (await getTestPool()).connect();
	try {
		await client.query(`
			CREATE TEMP TABLE staff (id integer PRIMARY KEY, parent_id integer, score integer);
			CREATE TEMP TABLE batch (id integer PRIMARY KEY, camel_value integer);
			CREATE TEMP TABLE articles (id integer PRIMARY KEY);
			CREATE TEMP TABLE article_topics (topic_id integer PRIMARY KEY, article_id integer);
			CREATE TEMP TABLE offices (id integer PRIMARY KEY, open boolean);
			INSERT INTO staff VALUES (5, NULL, 50), (6, 5, 60);
			INSERT INTO batch VALUES (5, 60);
			INSERT INTO articles VALUES (4);
			INSERT INTO article_topics VALUES (98, 4), (99, 4);
			INSERT INTO offices VALUES (5, true), (6, false);
		`);
		const id = { type: 'integer', primaryKey: true } as const;
		const orm = createOrm({
			schema: schema(
				{
					staff: {
						id,
						parentId: ref('staff', {
							nullable: true,
							roles: { parent: 'parent', children: 'children' },
						}),
						score: 'integer',
					},
					batch: { id, camelValue: 'integer' },
					articles: { id },
					articleTopics: {
						topicId: id,
						articleId: ref('articles', { as: 'article', inverse: 'topics' }),
					},
					offices: { id, open: 'boolean' },
				},
				undefined,
				{ defaultFilters: { offices: eq('open', true) } },
			),
			adapter: createPgAdapter(client, {
				borrowedClient: true,
				dbCasing: 'snake_case',
			}),
		});
		const ids = () => batchValues([[6]], ['id'], ['integer']);
		await expect(
			orm
				.from(ids())
				.join('staff', { as: 's', on: eq('batch.id', exprRef('s.id')) })
				.all(),
		).resolves.toEqual([{ id: 6 }]);
		await expect(
			orm
				.withCte('walk')
				.fromUnnest({ id: [6, 7] }, { id: 'int4' })
				.query(
					orm.from(ids()).join('walk' as never, {
						as: 'w',
						on: eq('batch.id', exprRef('w.id')),
					}) as never,
				)
				.all(),
		).resolves.toEqual([{ id: 6 }]);
		await expect(
			orm
				.from(ids())
				.join(batchValues([[6, 7]], ['id'], ['integer'], { alias: 'b' }), {
					on: eq('batch.id', exprRef('b.id')),
				})
				.all(),
		).resolves.toEqual([{ id: 6 }]);
		// Only the row whose parent is stored joins one.
		await expect(
			orm
				.from(
					batchValues(
						[
							[6, 5],
							[5, 77],
						],
						['id', 'parentId'],
						['integer', 'integer'],
						{ alias: 'staff' },
					),
				)
				.join('parent' as never)
				.all(),
		).resolves.toEqual([{ id: 6, parentId: 5 }]);

		// The CTE and the table `batch` both give 60 for row 5; the joined batch gives
		// 50. The second schema declares no table of that name.
		const alone = createOrm({
			schema: schema({
				staff: {
					id,
					parentId: ref('staff', {
						nullable: true,
						roles: { parent: 'parent', children: 'children' },
					}),
					score: 'integer',
				},
			}),
			adapter: createPgAdapter(client, {
				borrowedClient: true,
				dbCasing: 'snake_case',
			}),
		}) as unknown as typeof orm;
		const scored = () =>
			subquery('staff')
				.select('id')
				.where(eq('score', outerRef('batch.camelValue')));
		for (const declared of [orm, alone]) {
			const read = (row: number, build: (q: any) => any) =>
				declared
					.withCte('batch')
					.fromUnnest(
						{ id: [row], camelValue: [60] },
						{ id: 'int4', camelValue: 'int4' },
					)
					.query((db) =>
						build(
							db
								.select('staff')
								.join(
									batchValues(
										[[row], [50]],
										['id', 'camelValue'],
										['int4', 'int4'],
										{ alias: 'batch' },
									),
									{ on: eq('staff.id', exprRef('batch.id')) },
								),
						),
					)
					.all();
			await expect(
				read(5, (q) => q.columns(['id', scored().asExpr('scored')])),
			).resolves.toEqual([{ id: 5, scored: 5 }]);
			await expect(
				read(5, (q) => q.columns(['id']).where(eq('staff.id', scored()))),
			).resolves.toEqual([{ id: 5 }]);
			// The parent of 6 is 5.
			await expect(
				read(6, (q) =>
					q
						.columns(['id'])
						.where(exists('parent', { where: eq('id', scored()) })),
				),
			).resolves.toEqual([{ id: 6 }]);
		}

		// The where of an include reads a CTE written with SELECT *, then a batch.
		await expect(
			orm
				.withCte('star')
				.as((db) => db.select('staff'))
				.query((db) =>
					db
						.select('staff')
						.columns(['id'])
						.join('star' as never, {
							as: 'star',
							on: eq('staff.id', exprRef('star.id')),
						})
						.include('parent', { join: 'left', where: eq('star.score', 60) }),
				)
				.all(),
		).resolves.toEqual([
			{ id: 6, parent: { id: 5, parentId: null, score: 50 } },
		]);
		await expect(
			orm
				.select('staff')
				.columns(['id'])
				.join(
					batchValues(
						[
							[5, 6],
							[1, 9],
						],
						['id', 'otherValue'],
						['int4', 'int4'],
						{ alias: 'batch' },
					),
					{ on: eq('staff.id', exprRef('batch.id')) },
				)
				.include('parent', {
					join: 'left',
					where: eq('batch.otherValue', 9),
				})
				.all(),
		).resolves.toEqual([
			{ id: 6, parent: { id: 5, parentId: null, score: 50 } },
		]);

		// An array takes the type of the range that a name reads, not of the CTE
		// that has its name: the filter returns its row, and the NULL arrives.
		await client.query(`
			CREATE DOMAIN pg_temp.tag_list AS text[];
			CREATE TEMP TABLE lists (id integer PRIMARY KEY, tags integer[]);
			CREATE TEMP TABLE pairs (id integer PRIMARY KEY, words text[]);
			INSERT INTO lists VALUES (5, '{1,2}');
			INSERT INTO pairs VALUES (5, '{a}');
		`);
		const arrays = createOrm({
			schema: schema({
				staff: { id },
				lists: { id, tags: { type: 'integer', dbType: 'integer[]' } },
				pairs: { id, words: { type: 'text', dbType: 'text[]' } },
			}),
			adapter: createPgAdapter(client, {
				borrowedClient: true,
				dbCasing: 'snake_case',
			}),
		});
		// The CTE called `batch` gives its own type to `tags`, by a cast too.
		for (const tags of ['tags', cast(exprRef('tags'), 'integer[]').as('tags')])
			for (const alias of ['batch', 'values_alias'])
				await expect(
					arrays
						.withCte('batch')
						.as(arrays.select('lists').columns(['id', tags as 'tags']))
						.withCte('picked')
						.as(
							arrays
								.select('staff')
								.join(
									batchValues(
										[[5], ['{blue,NULL}']],
										['id', 'tags'],
										['integer', 'tag_list'],
										{ alias },
									),
									{ on: eq('staff.id', exprRef(`${alias}.id`)) },
								)
								.columns(['id', exprRef(`${alias}.tags`).as('tags')]),
						)
						.query((db) =>
							db
								.select('picked')
								.columns(['id'])
								.where(eq('tags', param(['blue', null]))),
						)
						.all(),
					alias,
				).resolves.toEqual([{ id: 5 }]);
		const branches = <const C extends `${string}.${string}`>(column: C) =>
			[
				caseWhen(eq('staff.id', 5), param([1, null]))
					.else(exprRef(column))
					.as('first'),
				caseWhen(eq('staff.id', 6), exprRef(column))
					.else(param([1, null]))
					.as('last'),
			] as const;
		await expect(
			arrays
				.withCte('l')
				.as(arrays.select('pairs').columns(['id', exprRef('words').as('tags')]))
				.query((db) =>
					db
						.select('staff')
						.join('lists', { as: 'l', on: eq('staff.id', exprRef('l.id')) })
						.columns(['id', ...branches('l.tags')]),
				)
				.all(),
		).resolves.toEqual([{ id: 5, first: [1, null], last: [1, null] }]);
		await expect(
			arrays
				.withCte('e')
				.as(
					arrays
						.select('lists')
						.columns(['id', exprRef('tags').as('category.tags')]),
				)
				.query((db) =>
					db
						.select('staff')
						.join('e', { on: eq('staff.id', exprRef('e.id')) })
						.columns(['id', ...branches('e.category.tags')]),
				)
				.all(),
		).resolves.toEqual([{ id: 5, first: [1, null], last: [1, null] }]);

		// `lateral` returns one row per child, `json_agg` one list per parent.
		const topic = { topicId: 77, articleId: 4 };
		for (const [strategy, topics] of [
			['json_agg', [topic]],
			['lateral', topic],
		] as const)
			await expect(
				orm
					.withCte('articleTopics')
					.fromUnnest(
						{ topicId: [77], articleId: [4] },
						{ topicId: 'int4', articleId: 'int4' },
					)
					.query((db) =>
						db
							.select('articles')
							.include('topics')
							.withPlanOptions({ defaultIncludeStrategy: strategy }),
					)
					.all(),
				strategy,
			).resolves.toEqual([{ id: 4, topics }]);

		// The default filter of `offices` follows the table, whatever its alias.
		const open = (cte: string, table: string, as: string) =>
			orm
				.withCte(cte)
				.fromUnnest({ id: [5, 6] }, { id: 'int4' })
				.query((db) =>
					db
						.select('staff')
						.columns(['id'])
						.join(table as 'offices', {
							as,
							on: eq('staff.id', exprRef(`${as}.id`)),
						})
						.orderBy('id'),
				)
				.all();
		await expect(open('walk', 'offices', 'walk')).resolves.toEqual([{ id: 5 }]);
		await expect(open('offices', 'offices', 'o')).resolves.toEqual([
			{ id: 5 },
			{ id: 6 },
		]);
	} finally {
		client.release(true);
	}
});

it('keeps delete construction inert and reports a restrictive foreign key', async () => {
	const client = await (await getTestPool()).connect();
	const stages: unknown[] = [];
	let received: unknown;
	try {
		await client.query(`
			CREATE TEMP TABLE delete_parent (id INTEGER PRIMARY KEY);
			CREATE TEMP TABLE delete_child (
				id INTEGER PRIMARY KEY,
				parent_id INTEGER NOT NULL REFERENCES delete_parent(id)
			);
			INSERT INTO delete_parent VALUES (1);
			INSERT INTO delete_child VALUES (11, 1);
		`);
		const orm = createOrm({
			schema: schema({ delete_parent: { id: 'integer' } }),
			adapter: createPgAdapter(client, { borrowedClient: true }),
			hooks: createHookManager().onError((ctx) => {
				stages.push([ctx.phase, ctx.sql]);
				received = ctx.error;
				return undefined;
			}),
		});
		const query = vi.spyOn(client, 'query');
		const constructors = [
			['delete()', () => orm.delete('delete_parent')],
			['deleteAll()', () => orm.deleteAll('delete_parent')],
			['removeFrom()', () => orm.removeFrom(orm.tables.delete_parent)],
		] as const;
		for (const [entry, construct] of constructors) {
			query.mockClear();
			construct();
			await client.query('SELECT 1');
			expect(query.mock.calls, entry).toStrictEqual([['SELECT 1']]);
		}

		query.mockClear();
		const deletion = orm
			.delete('delete_parent')
			.where(eq('id', 1))
			.affectedRows();
		const refusal = await deletion.catch((error: unknown) => error);
		expect(refusal).toMatchObject({ code: '23503' });
		expect(stages).toEqual([
			['execute', 'DELETE FROM delete_parent WHERE delete_parent.id = $1'],
		]);
		expect(received).toBe(refusal);
		const deletes = query.mock.calls.flatMap(
			([command]: readonly [string | QueryConfig, ...unknown[]], index) => {
				const text = typeof command === 'string' ? command : command.text;
				return text.startsWith('DELETE FROM delete_parent WHERE ')
					? [query.mock.results[index]?.value]
					: [];
			},
		);
		expect(deletes).toHaveLength(1);
		await expect(deletes[0]).rejects.toMatchObject({ code: '23503' });
		const parents = await client.query('SELECT id FROM delete_parent');
		const children = await client.query('SELECT id FROM delete_child');
		expect(parents.rows).toStrictEqual([{ id: 1 }]);
		expect(children.rows).toStrictEqual([{ id: 11 }]);
	} finally {
		client.release(true);
	}
});

// ---------------------------------------------------------------------------
// #891 slice 3 — a dotted relation path in an aggregate FILTER, real rows
// ---------------------------------------------------------------------------
it('reads in a condition the row of the include that a path names (#1439, #1813)', async () => {
	const client = await (await getTestPool()).connect();
	try {
		await client.query(`
			CREATE TEMP TABLE department (id integer PRIMARY KEY, name text, lead_id integer);
			INSERT INTO department VALUES (1, 'north', 1), (2, 'south', 2);
			CREATE TEMP TABLE employees (
				id integer PRIMARY KEY,
				points integer,
				department_id integer,
				manager_id integer,
				buddy_id integer,
				mentor_id integer
			);
			INSERT INTO employees VALUES
				(1, 10, 2, 3, 4, NULL),
				(2, 20, 1, 4, 3, NULL),
				(7, 70, 1, 8, NULL, 8),
				(3, 30, NULL, NULL, NULL, 5),
				(4, 40, NULL, NULL, NULL, 6),
				(8, 80, NULL, NULL, NULL, NULL),
				(5, 5, NULL, NULL, NULL, NULL),
				(6, 2, NULL, NULL, NULL, NULL);
		`);
		const id = { type: 'integer', primaryKey: true } as const;
		const self = <const N extends string>(name: N) =>
			ref('employees', {
				nullable: true,
				roles: {
					parent: name,
					children: `${name}Of` as const,
					ancestors: `${name}Up` as const,
					descendants: `${name}Down` as const,
				},
			});
		const orm = createOrm({
			schema: schema({
				department: {
					id,
					name: 'string',
					leadId: ref('employees', { as: 'lead', inverse: 'leads' }),
				},
				employees: {
					id,
					points: 'integer',
					departmentId: ref('department', {
						as: 'department',
						inverse: 'members',
						nullable: true,
					}),
					managerId: self('manager'),
					buddyId: self('buddy'),
					mentorId: self('mentor'),
				},
			}),
			adapter: createPgAdapter(client, {
				borrowedClient: true,
				dbCasing: 'snake_case',
			}),
		});
		const none = {
			join: 'left',
			select: { type: 'fields', fields: [] },
		} as const;
		const employees = () => orm.select('employees');
		type Employees = ReturnType<typeof employees>;
		const through = (branch: 'manager' | 'buddy') => (q: Employees) =>
			q.include(branch, none).include(`${branch}.mentor`, none) as Employees;
		const manager = () => through('manager')(employees());
		const both = () => through('buddy')(manager());
		const swapped = () => through('manager')(through('buddy')(employees()));
		const ids = async (q: { all(): Promise<unknown> }) =>
			((await q.all()) as { id: number }[]).map((row) => row.id).sort();

		// Employee 1 has a manager whose mentor has 5 points and a buddy whose
		// mentor has 2; employee 2 the reverse; the manager of 7 has no mentor.
		for (const query of [both, swapped])
			for (const [path, expected] of [
				['manager.mentor.points', [1]],
				['buddy.mentor.points', [2]],
			] as const)
				for (const where of [
					eq(path, 5),
					eq(exprRef(path), 5),
					op(
						'=',
						caseWhen(eq(path, 5), literal(1)).else(literal(0)),
						literal(1),
					),
				])
					await expect(
						ids(
							query()
								.columns(['id'])
								.include('department', { ...none, where }),
						),
					).resolves.toEqual(expected);

		const test = async (q: Employees, condition: WhereIntent) =>
			(
				(await q
					.columns([
						'id',
						caseWhen(condition, literal(1)).else(literal(0)).as('x'),
					])
					.where(inArray('id', [1, 2, 7]))
					.orderBy('employees.id')
					.all()) as unknown as { x: number }[]
			).map((row) => row.x);
		for (const [condition, expected] of [
			[(r: string) => eq(exprRef(r), 5), [1, 0, 0]],
			[(r: string) => eq(exprRef(r), null), [0, 0, 1]],
			[(r: string) => not(eq(exprRef(r), 5)), [0, 1, 0]],
			[(r: string) => not(not(eq(exprRef(r), 5))), [1, 0, 0]],
		] as const) {
			await expect(
				test(manager(), condition('mentor.points')),
			).resolves.toEqual(expected);
			await expect(
				test(both(), condition('manager.mentor.points')),
			).resolves.toEqual(expected);
			await expect(
				test(swapped(), condition('manager.mentor.points')),
			).resolves.toEqual(expected);
		}
		await expect(
			test(both(), eq(exprRef('buddy.mentor.points'), 5)),
		).resolves.toEqual([0, 1, 0]);
		// As a string, the path asks whether a mentor with 5 points exists: for 7
		// none does, and not() is then true.
		await expect(
			test(both(), not(eq('manager.mentor.points', 5))),
		).resolves.toEqual([0, 1, 1]);

		// In a body, the path reads the same branch in both orders.
		for (const query of [both, swapped])
			for (const [path, expected] of [
				['manager.mentor.points', [1]],
				['buddy.mentor.points', [2]],
			] as const)
				await expect(
					ids(
						query()
							.columns(['id'])
							.where(
								and(
									inArray('id', [1, 2, 7]),
									existsSubquery(
										subquery('employees').where(
											and(eq('id', 5), eq('points', outerRef(path))),
										),
									),
								),
							),
					),
				).resolves.toEqual(expected);
		// The bare name reads the mentor of the row itself, in both orders.
		const withOwn = [
			() => manager().include('mentor', none) as Employees,
			() =>
				through('manager')(employees().include('mentor', none) as Employees),
			// So it does when the row joins its mentor under another alias.
			() =>
				through('manager')(
					employees().join('mentor', { as: 'm', type: 'left' }) as any,
				),
		];
		for (const query of withOwn) {
			await expect(test(query(), eq('mentor.points', 80))).resolves.toEqual([
				0, 0, 1,
			]);
			await expect(
				ids(
					query()
						.columns(['id'])
						.where(
							existsSubquery(
								subquery('employees').where(
									and(eq('id', 8), eq('id', outerRef('mentor.id'))),
								),
							),
						),
				),
			).resolves.toEqual([7]);
		}

		// relationColumn() and a whole row name an include as the others do. The
		// operator gives the points of the row, or the number when it has none.
		await client.query(`
			CREATE FUNCTION points_or(employees, integer) RETURNS integer
				LANGUAGE sql AS 'SELECT coalesce($1.points, $2)';
			CREATE OPERATOR @@@ (LEFTARG = employees, RIGHTARG = integer, FUNCTION = points_or);
		`);
		// A column that a path names is in the row of that include.
		type Points = {
			readonly x?: number;
			readonly y?: number;
			readonly z?: number;
			readonly manager?: Points | null;
			readonly buddy?: Points | null;
			readonly mentor?: Points | null;
		};
		/** The path and the value of every `x` in the row, null included. */
		const pointsIn = (row: Points, path = ''): [string, number | null][] => [
			...('x' in row
				? [[`${path}x`, row.x ?? null] as [string, number | null]]
				: []),
			...(['manager', 'buddy', 'mentor'] as const).flatMap((key) => {
				const joined = row[key];
				return joined ? pointsIn(joined, `${path}${key}.`) : [];
			}),
		];
		const read = async (q: Employees, name: string, at = `${name}.x`) =>
			(
				(await q
					.columns([
						'id',
						relationColumn(name, 'points', 'x'),
						op('@@@', exprRef(`${name}.*`), literal(-1)).as('y'),
						subquery('department')
							.select(op('@@@', exprRef(`${name}.*`), literal(-1)))
							.where(eq('id', 1))
							.asExpr('z'),
					])
					.where(inArray('id', [1, 2, 7]))
					.orderBy('employees.id')
					.all()) as Points[]
			).map((row) => {
				const found = pointsIn(row);
				// The value is in one place, the object of the include it reads.
				// An include that joins no row is null and has no field.
				expect(found.map(([path]) => path)).toEqual(
					found.length > 0 || at === 'x' ? [at] : [],
				);
				return [found[0]?.[1] ?? null, row.y, row.z];
			});
		const ofManager = [
			[5, 5, 5],
			[2, 2, 2],
			[null, -1, -1],
		];
		// The short name of a nested include puts its column in the root's row.
		await expect(read(manager(), 'mentor', 'x')).resolves.toEqual(ofManager);
		for (const query of [both, swapped]) {
			await expect(read(query(), 'manager.mentor')).resolves.toEqual(ofManager);
			await expect(read(query(), 'buddy.mentor')).resolves.toEqual([
				[2, 2, 2],
				[5, 5, 5],
				[null, -1, -1],
			]);
		}
		for (const [index, query] of withOwn.entries())
			await expect(
				read(query(), 'mentor', index === 2 ? 'x' : 'mentor.x'),
			).resolves.toEqual([
				[null, -1, -1],
				[null, -1, -1],
				[80, 80, 80],
			]);

		// In a predicate, a name reads the include of the predicate, not the one of
		// the outer query. Only 1 has 3 as its manager and a lead with 20 points.
		for (const where of [
			gt(
				subquery('employees')
					.select(exprRef('lead.points'))
					.where(eq('id', 5))
					.asExpr('v') as any,
				15,
			),
			gt(
				subquery('employees')
					.select(op('@@@', exprRef('lead.*'), literal(-1)))
					.where(eq('id', 5))
					.asExpr('v') as any,
				15,
			),
			existsSubquery(
				subquery('employees').where(
					and(eq('id', 2), eq('points', outerRef('lead.points'))),
				),
			),
		])
			await expect(
				ids(
					employees()
						.include('department', none)
						.include('department.lead', none)
						.columns(['id'])
						.where(
							exists('managerOf', {
								include: {
									department: { join: 'inner' },
									lead: { join: 'inner' },
								},
								where,
							}),
						),
				),
			).resolves.toEqual([3]);

		// It still does when the outer query joins another table under the name of
		// the table that the predicate includes. Only 1 is in the south, led by 2.
		await client.query(`
			CREATE FUNCTION points_or(department, integer) RETURNS integer
				LANGUAGE sql AS 'SELECT coalesce($1.lead_id, $2)';
			CREATE OPERATOR @@@ (LEFTARG = department, RIGHTARG = integer, FUNCTION = points_or);
		`);
		for (const [read, above] of [
			[op('@@@', exprRef('department.*'), literal(-1)), 1],
			[exprRef('department.lead.points'), 15],
		] as const)
			await expect(
				ids(
					orm
						.select('employees')
						.join('employees', {
							as: 'department',
							on: eq('employees.id', exprRef('department.id')),
						})
						.columns(['id'])
						.where(
							exists('managerOf', {
								include: {
									department: { join: 'inner' },
									lead: { join: 'inner' },
								},
								where: gt(
									subquery('employees')
										.select(read)
										.where(eq('id', 5))
										.asExpr('v') as any,
									above,
								),
							}),
						) as any,
				),
			).resolves.toEqual([3]);

		// The bare name sorts by the only branch, or by the mentor of the row itself.
		const pages = async (query: () => Employees, rows: number[]) => {
			const sorted = () =>
				query()
					.columns(['id'])
					.where(inArray('id', rows))
					.orderBy('mentor.points');
			const first = await sorted().cursorPaginate({ limit: 1 });
			const second = await sorted().cursorPaginate({
				cursor: first.nextCursor as string,
				limit: 1,
			});
			return [first, second].map(({ data }) =>
				data.map((row) => (row as { id: number }).id),
			);
		};
		await expect(pages(manager, [1, 2])).resolves.toEqual([[2], [1]]);
		await expect(
			pages(() => through('buddy')(employees()), [1, 2]),
		).resolves.toEqual([[1], [2]]);
		for (const query of withOwn)
			await expect(pages(query, [3, 4])).resolves.toEqual([[4], [3]]);
		await expect(pages(both, [1, 2])).rejects.toThrow(
			new Error(
				"Qualifier 'mentor' is joined by several includes. Write the path of one: 'buddy.mentor', 'manager.mentor'.",
			),
		);

		// The keys of a cursor sort by the branch that the path names.
		for (const query of [both, swapped])
			for (const [path, expected] of [
				['manager.mentor.points', [2, 1]],
				['buddy.mentor.points', [1, 2]],
			] as const) {
				const sorted = () =>
					query()
						.columns(['id'])
						.where(inArray('id', [1, 2]))
						.orderBy(path);
				const first = await sorted().cursorPaginate({ limit: 1 });
				expect(first.nextCursor).toEqual(expect.any(String));
				const second = await sorted().cursorPaginate({
					cursor: first.nextCursor,
					limit: 1,
				});
				expect(
					[first, second].map(({ data }) =>
						data.map((row) => (row as { id: number }).id),
					),
				).toEqual(expected.map((id) => [id]));
			}

		// The lead of north works in south, the lead of south in north.
		const leads = (where: WhereIntent) =>
			ids(
				orm
					.select('department')
					.columns(['id'])
					.include('lead', {
						...none,
						include: [{ relation: 'department', ...none, where }],
					}),
			);
		await expect(
			leads(eq(orm.tables.employees.department.name, 'south')),
		).resolves.toEqual([1]);
		// The string names the root, which has that name.
		await expect(leads(eq('department.name', 'south'))).resolves.toEqual([2]);

		// The rows of the CTE answer, not those of the table of its name.
		await expect(
			ids(
				orm
					.withCte('department')
					.fromUnnest(
						{ id: [1, 2], rank: [7, 9] },
						{ id: 'int4', rank: 'int4' },
					)
					.query(
						employees()
							.columns(['id'])
							.include('department', { ...none, where: eq('rank', 9) }),
					),
			),
		).resolves.toEqual([1]);
		// In an IN body too: only the department 1 has its id among the ranks.
		await expect(
			ids(
				orm
					.withCte('department')
					.fromUnnest(
						{ id: [1, 2], rank: [7, 1] },
						{ id: 'int4', rank: 'int4' },
					)
					.query(
						employees()
							.columns(['id'])
							.include('department', {
								...none,
								where: inSubquery(
									'id',
									subquery('department').select('rank' as never),
								),
							}),
					),
			),
		).resolves.toEqual([2, 7]);
	} finally {
		client.release(true);
	}
});

describe('aggregate FILTER with a dotted relation path counts on real rows (#891 slice 3)', () => {
	it("counts the users having a post titled like '%draft' (Alice and Carol)", async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });

		const rows = (await orm
			.withSchema(SCHEMA)
			.select('users')
			.columns([
				fn('count', star()).filter(like('posts.title', '%draft')).as('n'),
			])
			.execute()) as Array<{ n: number | string }>;

		// posts 'Alice draft' and 'Carol draft' belong to users 1 and 3; the root has no WHERE.
		expect(rows.map((r) => Number(r.n))).toEqual([2]);
	});
});

// ---------------------------------------------------------------------------
// #1014 — a typed ref inside a body is read from its origin, on real rows
// ---------------------------------------------------------------------------
describe('a typed ref inside a body reads its origin range on real rows (#1014)', () => {
	it('AC15 chain-every: every(users.posts, () => users.posts.published) keeps Case 10 users', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });
		// A model-only ORM types its TableRefs loosely; the relation is declared in the model.
		const users = orm.tables.users as unknown as {
			posts: Parameters<typeof every>[0] & {
				published: Parameters<typeof eq>[0];
			};
		};
		const rows = (await orm
			.withSchema(SCHEMA)
			.select('users')
			.where(every(users.posts, () => eq(users.posts.published, true)))
			.columns(['id', 'name'])
			.execute()) as Array<{ id: number; name: string }>;
		// The path binds the quantifier's own post: every post published (Case 10).
		expect(sortedNames(rows)).toEqual(['Bob', 'Dave', 'Eve']);
	});

	it('AC15 outer-traversal: a users path inside exists(comments) reads the outer user', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: existsCorrectnessModel, adapter });
		// A model-only ORM types its TableRefs loosely; the relation is declared in the model.
		const users = orm.tables.users as unknown as {
			posts: Parameters<typeof every>[0] & {
				published: Parameters<typeof eq>[0];
			};
		};
		const rows = (await orm
			.withSchema(SCHEMA)
			.select('users')
			.where(exists('comments', { where: eq(users.posts.published, true) }))
			.columns(['id', 'name'])
			.execute()) as Array<{ id: number; name: string }>;
		// Commenters (Case 9 seed: Alice, Bob, Dave, Eve) with a published post (Case 1: Alice, Bob, Carol).
		expect(sortedNames(rows)).toEqual(['Alice', 'Bob']);
	});
});

// ---------------------------------------------------------------------------
// #1990 — a relation path on the left moves only the left side
// ---------------------------------------------------------------------------
it('the right side beside a relation path reads the row the condition is written on (#1990)', async () => {
	const client = await (await getTestPool()).connect();
	try {
		await client.query('BEGIN');
		await client.query(`
			CREATE SCHEMA condition_row_e2e;
			SET LOCAL search_path TO condition_row_e2e;
			CREATE TABLE departments (id integer PRIMARY KEY, name text NOT NULL);
			CREATE TABLE employees (
				id integer PRIMARY KEY, name text NOT NULL,
				department_id integer NOT NULL REFERENCES departments(id),
				manager_id integer REFERENCES employees(id)
			);
			CREATE TABLE badges (id integer PRIMARY KEY, name text NOT NULL, employee_id integer NOT NULL REFERENCES employees(id));
			INSERT INTO departments VALUES (1, 'ada'), (2, 'south');
			INSERT INTO employees VALUES (1, 'ada', 1, NULL), (2, 'bob', 1, 1), (3, 'south', 1, 2), (4, 'bob', 2, 2), (5, 'ada', 2, 2);
			INSERT INTO badges VALUES (10, 'ada', 2), (11, 'bob', 2), (12, 'x', 1), (13, 'south', 3), (14, 'zed', 4);
		`);
		const id = { type: 'integer', primaryKey: true } as const;
		const orm = createOrm({
			schema: schema({
				departments: { id, name: 'text' },
				employees: {
					id,
					name: 'text',
					department_id: ref('departments', {
						as: 'department',
						inverse: { name: 'staff', many: true },
					}),
					manager_id: ref('employees', {
						nullable: true,
						roles: {
							parent: 'manager',
							children: 'reports',
							ancestors: 'allManagers',
							descendants: 'allReports',
						},
					}),
				},
				badges: {
					id,
					name: 'text',
					employee_id: ref('employees', { as: 'owner', inverse: 'badges' }),
				},
			}),
			adapter: createPgAdapter(client, { borrowedClient: true }),
		});
		const { departments, employees } = orm.tables;
		const ids = async (query: { all(): Promise<unknown> }) =>
			((await query.all()) as { id: number }[]).map((row) => row.id).sort();
		const found = (
			table: 'departments' | 'employees' | 'badges',
			where: WhereIntent,
		) => ids(orm.select(table).columns(['id']).where(where));

		// The department has the name of the employee.
		const named = eq('department.name', ref('name'));
		const forms = [named, eq('department.name', exprRef('name'))];
		for (const form of forms)
			expect(await found('employees', form)).toEqual([1]);
		// A manager, at any level, has the name of the employee.
		expect(
			await found('employees', eq('allManagers.name', ref('name'))),
		).toEqual([4, 5]);

		// In a body, the row is the badge, and outerRef() the employee.
		expect(
			await found(
				'employees',
				exists('badges', { where: eq('owner.name', ref('name')) }),
			),
		).toEqual([2, 3]);
		expect(
			await found(
				'employees',
				exists('badges', {
					where: eq('owner.department.name', outerRef('name')),
				}),
			),
		).toEqual([1]);
		// The same where the body is reached through the other end of a relation.
		expect(
			await found(
				'badges',
				exists('owner', {
					where: eq('manager.department.name', outerRef('name')),
				}),
			),
		).toEqual([10]);
		// The relations of a filter are not queries: outerRef() is the badge.
		expect(
			await found('badges', {
				kind: 'relationFilter',
				relation: ['owner', 'department'],
				mode: 'some',
				where: eq('name', outerRef('name')),
			}),
		).toEqual([10]);

		// A typed left side from a row around the body leaves the right one there.
		expect(
			await found(
				'employees',
				exists('badges', { where: eq(employees.department.name, ref('name')) }),
			),
		).toEqual([2]);
		expect(
			await found(
				'departments',
				some(departments.staff, (e) =>
					exists('badges', { where: eq(e.name, ref('name')) }),
				),
			),
		).toEqual([1]);

		// The badges of the employee, not those of the department's number.
		expect(
			await found(
				'employees',
				inSubquery(
					'department.name',
					subquery('badges')
						.select('name')
						.where(eq('employee_id', outerRef('id'))),
				),
			),
		).toEqual([2]);

		// In an ON, ref() is the first table and outerRef() the joined one.
		const joined = (on: WhereIntent) =>
			ids(
				orm
					.select('badges')
					.columns(['id'])
					.join('departments', { as: 'd', on }),
			);
		for (const right of [ref('name'), exprRef('name')])
			expect(await joined(eq('owner.name', right))).toEqual([11, 11, 13, 13]);
		expect(await joined(eq('owner.name', outerRef('name')))).toEqual([12, 13]);
		// The same with a list of values: the employee, or the joined value.
		const listed = (on: WhereIntent) =>
			ids(
				orm
					.select('employees')
					.columns(['id'])
					.join(
						batchValues([['ada', 'bob']], ['name'], ['text'], { alias: 'v' }),
						{ on },
					),
			);
		for (const form of forms) expect(await listed(form)).toEqual([1, 1]);
		expect(await listed(eq('department.name', outerRef('name')))).toEqual([
			1, 2, 3,
		]);
		// A joined row is named beside a path as beside a column.
		expect(
			await ids(
				orm
					.select('employees')
					.columns(['id'])
					.join('manager')
					.where(eq('department.name', exprRef('manager.name'))),
			),
		).toEqual([2]);

		expect(
			await orm
				.select('employees')
				.columns(['name'])
				.groupBy(['department_id', 'name'])
				.having(named)
				.all(),
		).toEqual([{ name: 'ada' }]);
		// The department has the number of its employees: the count is the group's.
		expect(
			await orm
				.select('employees')
				.columns(['department_id'])
				.groupBy(['department_id'])
				.count('id', 'total')
				.having(eq('department.id', exprRef('total')))
				.all(),
		).toMatchObject([{ department_id: 2 }]);

		// Writes change the same rows, the guard of an upsert included.
		const names = async () =>
			(
				await client.query('SELECT id, name FROM employees ORDER BY id')
			).rows.map((row) => `${row.id} ${row.name}`);
		// A filter() on a column of the group keeps the count there: one ada in each.
		expect(
			await orm
				.select('employees')
				.columns([
					'department_id',
					count().filter(eq('name', 'ada')).as('total'),
				])
				.groupBy(['department_id'])
				.having(eq('department.id', exprRef('total')))
				.all(),
		).toMatchObject([{ department_id: 1 }]);
		await client.query('SAVEPOINT seeded');
		// PostgreSQL takes a count(*) for one of the EXISTS.
		await expect(
			orm
				.select('employees')
				.columns(['department_id'])
				.groupBy(['department_id'])
				.count('*', 'total')
				.having(eq('department.id', exprRef('total')))
				.all(),
		).rejects.toThrow('aggregate functions are not allowed in WHERE');
		await client.query('ROLLBACK TO seeded');
		for (const form of forms) {
			await orm.update('employees').set({ name: 'hit' }).where(form).execute();
			expect(await names()).toEqual([
				'1 hit',
				'2 bob',
				'3 south',
				'4 bob',
				'5 ada',
			]);
			await client.query('ROLLBACK TO seeded');
			await orm
				.upsert('employees')
				.values([
					{ id: 1, name: 'new', department_id: 1 },
					{ id: 2, name: 'new', department_id: 1 },
				])
				.onConflict(['id'])
				.doUpdate({ name: 'hit' }, form)
				.execute();
			expect(await names()).toEqual([
				'1 hit',
				'2 bob',
				'3 south',
				'4 bob',
				'5 ada',
			]);
			await client.query('ROLLBACK TO seeded');
		}
		for (const right of [ref('name'), exprRef('name')]) {
			await orm.delete('badges').where(eq('owner.name', right)).execute();
			expect(await found('badges', isNotNull('id'))).toEqual([10, 12, 14]);
			await client.query('ROLLBACK TO seeded');
		}
	} finally {
		await client.query('ROLLBACK').catch(() => undefined);
		client.release(true);
	}
});
