/**
 * Tests for nql`...` tagged template bind handling.
 *
 * Tracks: https://github.com/oorabona/db-semantic-planner/issues/113
 * Regression: https://github.com/oorabona/db-semantic-planner/issues/173
 */

import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
import type {
	CompiledNqlQuery,
	ModelIR,
	NqlBindingOutputSchema,
	RelationIR,
} from '@dbsp/types';
import { describe, expect, it, vi } from 'vitest';
import type { Adapter, CompiledQuery, Dump } from '../../adapter.js';
import type { IncludeIntent, QueryIntent } from '../../intent-ast.js';
import { createHookManager, getHookStore, type HookStore } from '../hooks.js';
import type { MutationDump } from '../mutation-builders.js';
import { createNqlTag, nqlRaw } from '../nql.js';
import { ref, schema } from '../schema.js';

function markExecutionAvailable(adapter: Adapter): void {
	Object.defineProperty(adapter, 'connectionAvailability', {
		value: { status: 'available' },
		configurable: true,
	});
}

function markSupportsTransactions(adapter: Adapter): void {
	Object.defineProperty(adapter, 'capabilities', {
		value: {
			...adapter.capabilities,
			supportsTransactions: true,
		},
		configurable: true,
	});
	markExecutionAvailable(adapter);
}

type TestExecute = (
	query: CompiledQuery<unknown>,
) => Promise<readonly unknown[]>;
type Execute = NonNullable<Adapter['execute']>;
type ExecuteWithMeta = NonNullable<Adapter['executeWithMeta']>;

function executeRows(execute: TestExecute): Execute {
	return vi.fn<Execute>(
		async <T>(query: CompiledQuery<T>) => [...(await execute(query))] as T[],
	) as unknown as Execute;
}

function executeWithMetaFromRows(execute: TestExecute): ExecuteWithMeta {
	const typedExecute = executeRows(execute);
	return async <T>(query: CompiledQuery<T>) => {
		const rows = await typedExecute<T>(query);
		return { rows, rowCount: rows.length };
	};
}

function expectQueryDump(dump: Dump | MutationDump): Dump & {
	readonly plan: NonNullable<Dump['plan']>;
} {
	if (!('plan' in dump) || dump.plan === undefined) {
		throw new Error('Expected a query dump, received a mutation dump');
	}
	return dump as Dump & { readonly plan: NonNullable<Dump['plan']> };
}

function createBindingTag(executeResult: readonly unknown[] = []) {
	const db = schema({
		users: {
			id: { type: 'integer', dbType: 'integer' },
			name: 'string',
			active: 'boolean',
		},
		posts: {
			id: { type: 'integer', dbType: 'integer' },
			title: 'string',
			published: 'boolean',
			userId: ref('users', { inverse: 'posts' }),
		},
		comments: {
			id: { type: 'integer', dbType: 'integer' },
			body: 'string',
			postId: ref('posts', { inverse: 'comments' }),
		},
	} as const);
	const adapter = createPgCompileOnlyAdapter() as unknown as Adapter;
	const compile = vi.spyOn(adapter, 'compile');
	const execute = vi.fn(async () => [...executeResult]);
	adapter.execute = executeRows(execute);
	adapter.executeWithMeta = executeWithMetaFromRows(execute);
	markExecutionAvailable(adapter);

	return {
		adapter,
		compile,
		nql: createNqlTag(db.definition, db.model, adapter),
	};
}

function createBlogBindingTag(executeResult: readonly unknown[] = []) {
	const db = schema({
		authors: {
			id: { type: 'integer', primaryKey: true, dbType: 'integer' },
			name: 'string',
			email: 'string',
			post_comments_json: 'string',
		},
		posts: {
			id: { type: 'integer', primaryKey: true, dbType: 'integer' },
			title: 'string',
			content: 'string',
			authorId: ref('authors'),
			published: 'boolean',
			createdAt: 'timestamp',
		},
		comments: {
			id: { type: 'integer', primaryKey: true, dbType: 'integer' },
			postId: ref('posts'),
			authorName: 'string',
			content: 'string',
			createdAt: 'timestamp',
		},
	} as const);
	const adapter = createPgCompileOnlyAdapter() as unknown as Adapter;
	const compile = vi.spyOn(adapter, 'compile');
	const execute = vi.fn(async () => [...executeResult]);
	adapter.execute = executeRows(execute);
	adapter.executeWithMeta = executeWithMetaFromRows(execute);
	markExecutionAvailable(adapter);

	return {
		adapter,
		compile,
		nql: createNqlTag(db.definition, db.model, adapter),
	};
}

function createM2mBindingTag(executeResult: readonly unknown[] = []) {
	const db = schema({
		posts: {
			id: { type: 'integer', primaryKey: true, dbType: 'integer' },
			title: 'string',
		},
		tags: {
			id: { type: 'integer', primaryKey: true, dbType: 'integer' },
			name: 'string',
			slug: 'string',
		},
		postTags: {
			postId: ref('posts'),
			tagId: ref('tags'),
		},
	} as const);
	const postsTagsRelation: RelationIR = {
		name: 'tags',
		type: 'belongsToMany',
		source: 'posts',
		target: 'tags',
		through: 'postTags',
		foreignKey: 'postId',
		otherKey: 'tagId',
		cardinality: 'many',
		optionality: 'optional',
		includeStrategy: 'auto',
		joinDefault: 'auto',
	};
	const tagsPostsRelation: RelationIR = {
		name: 'posts',
		type: 'belongsToMany',
		source: 'tags',
		target: 'posts',
		through: 'postTags',
		foreignKey: 'tagId',
		otherKey: 'postId',
		cardinality: 'many',
		optionality: 'optional',
		includeStrategy: 'auto',
		joinDefault: 'auto',
	};
	const relationMap = new Map(db.model.relations);
	relationMap.set('posts.tags', postsTagsRelation);
	relationMap.set('tags.posts', tagsPostsRelation);
	const model = {
		tables: db.model.tables,
		relations: relationMap,
		...(db.model.enums !== undefined && { enums: db.model.enums }),
		...(db.model.extensions !== undefined && {
			extensions: db.model.extensions,
		}),
		...(db.model.sequences !== undefined && {
			sequences: db.model.sequences,
		}),
		getTable: db.model.getTable.bind(db.model),
		getRelationsFrom(sourceTable: string) {
			const relations = db.model.getRelationsFrom(sourceTable);
			if (sourceTable === 'posts') return [...relations, postsTagsRelation];
			if (sourceTable === 'tags') return [...relations, tagsPostsRelation];
			return relations;
		},
		getRelation(qualifiedName: string) {
			if (qualifiedName === 'posts.tags') return postsTagsRelation;
			if (qualifiedName === 'tags.posts') return tagsPostsRelation;
			return db.model.getRelation(qualifiedName);
		},
		getRelationsTo: db.model.getRelationsTo.bind(db.model),
		isAmbiguous: db.model.isAmbiguous.bind(db.model),
	} satisfies ModelIR;
	const adapter = createPgCompileOnlyAdapter({
		model,
		dbCasing: 'snake_case',
	}) as unknown as Adapter;
	const compile = vi.spyOn(adapter, 'compile');
	const execute = vi.fn(async () => [...executeResult]);
	adapter.execute = executeRows(execute);
	adapter.executeWithMeta = executeWithMetaFromRows(execute);
	markExecutionAvailable(adapter);

	return {
		adapter,
		compile,
		model,
		nql: createNqlTag(db.definition, model, adapter),
	};
}

function createMutationBindingTag(
	execute: TestExecute,
	transaction?: Adapter['transaction'],
	hookStore?: HookStore,
	options: { readonly dbCasing?: Adapter['dbCasing'] } = {},
	inTransaction?: boolean,
) {
	const db = schema({
		users: {
			id: { type: 'integer', dbType: 'integer' },
			name: 'string',
			active: 'boolean',
		},
		posts: {
			id: { type: 'integer', dbType: 'integer' },
			title: 'string',
			authorId: { type: 'integer', dbType: 'integer' },
			profile: 'jsonb',
			embedding: { type: 'jsonb', dbType: 'vector' },
			embedding2: { type: 'jsonb', dbType: 'vector' },
		},
	} as const);
	const adapter = createPgCompileOnlyAdapter({
		model: db.model,
		...(options.dbCasing !== undefined && { dbCasing: options.dbCasing }),
	}) as unknown as Adapter;
	const compile = vi.spyOn(adapter, 'compile');
	adapter.execute = executeRows(execute);
	adapter.executeWithMeta = executeWithMetaFromRows(execute);
	adapter.transaction =
		transaction ??
		vi.fn(async (fn) => {
			return fn(adapter);
		});
	markSupportsTransactions(adapter);

	return {
		adapter,
		compile,
		nql: createNqlTag(
			db.definition,
			db.model,
			adapter,
			undefined,
			hookStore,
			undefined,
			inTransaction,
		),
	};
}

function expectCompiledNqlBundle(value: unknown): CompiledNqlQuery {
	expect(value).toMatchObject({
		query: expect.any(Object),
		bindings: expect.any(Map),
	});
	return value as CompiledNqlQuery;
}

function createBindingFinalBundle(include: IncludeIntent): CompiledNqlQuery {
	const bindingSource: QueryIntent = {
		type: 'select',
		from: 'users',
		select: { type: 'fields', fields: ['id'] },
	};
	const finalQuery: QueryIntent = {
		type: 'select',
		from: 'active_users',
		include: [include],
	};

	return {
		query: finalQuery,
		bindings: new Map([['active_users', bindingSource]]),
		bindingOutputSchemas: new Map<string, NqlBindingOutputSchema>([
			[
				'active_users',
				{
					columns: ['id'],
					relationFilters: {
						sourceTable: 'users',
						relations: [],
						scalarRelations: [
							{
								relation: 'posts',
								sourceTable: 'users',
								targetTable: 'posts',
								sourceColumn: ['id'],
								targetColumn: ['userId'],
								hops: [],
								cardinality: 'many',
								relationType: 'hasMany',
							},
						],
					},
				},
			],
		]),
	};
}

async function expectAuthorBindingProjectionMaterializes(
	dbCasing: Adapter['dbCasing'],
	projectedColumn: 'authorId' | 'author_id',
	expectedCteColumn: 'authorId',
) {
	const execute = vi
		.fn()
		.mockResolvedValueOnce([{ authorId: 17 }])
		.mockResolvedValueOnce([{ authorId: 17 }]);
	const { compile, nql } = createMutationBindingTag(
		execute,
		undefined,
		undefined,
		{
			dbCasing,
		},
	);

	const rows = await nql<{
		authorId: number;
	}>`update posts set title = ${'Touched'} where id = ${1} | select ${nqlRaw(projectedColumn)} | bind touched
posts | where authorId in (touched) | select authorId`.all();

	expect(rows).toEqual([{ authorId: 17 }]);
	expect(execute).toHaveBeenCalledTimes(2);
	const bundle = expectCompiledNqlBundle(compile.mock.calls[1]?.[0]);
	expect(bundle.bindingOutputSchemas?.get('touched')?.columns).toEqual([
		'authorId',
	]);
	expect(bundle.mutationBindings?.get('touched')?.returning).toEqual([
		'authorId',
	]);
	const finalSql = execute.mock.calls[1]?.[0].sql ?? '';
	expect(finalSql).toContain(
		`WITH touched("${expectedCteColumn}") AS (SELECT NULL::integer AS "${expectedCteColumn}" WHERE false UNION ALL VALUES (CAST($1 AS integer)))`,
	);
	expect(execute.mock.calls[1]?.[0].parameters).toEqual([17]);
}

class CustomVectorScalar {
	constructor(readonly values: readonly number[]) {}

	toPostgres(): string {
		return `[${this.values.join(',')}]`;
	}
}

describe('nql`...` bind handling', () => {
	it('compiles referenced query-final read-only bindings through the NQL bundle for WITH CTE emission', () => {
		const { compile, nql } = createBindingTag();

		const dump = expectQueryDump(
			nql<{ id: number }>`users
			| where active = ${true}
			| select id
			| bind active_users
	users | where id in (active_users) | select id`.dump(),
		);

		expect(compile).toHaveBeenCalledOnce();
		const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
		expect(bundle.bindings?.has('active_users')).toBe(true);
		expect(bundle.mutationBindings).toBeUndefined();
		expect(compile.mock.calls[0]?.[1]).toMatchObject({
			model: expect.any(Object),
		});
		expect(dump.sql).toMatch(/^WITH active_users AS \(/);
		expect(dump.params).toEqual([true]);
		expect(dump.plan.rootTable).toBe('users');
	});

	it('compiles binding-final read-only queries through the NQL bundle without planner decisions', () => {
		const { compile, nql } = createBindingTag();

		const dump = expectQueryDump(
			nql<{ id: number }>`users
			| where active = ${true}
			| select id
			| bind active_users
	active_users | select id`.dump(),
		);

		expect(compile).toHaveBeenCalledOnce();
		const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
		expect(bundle.bindings?.has('active_users')).toBe(true);
		expect(bundle.query?.from).toBe('active_users');
		expect(dump.sql).toMatch(/^WITH active_users AS \(/);
		expect(dump.sql).toContain('FROM active_users');
		expect(dump.params).toEqual([true]);
		expect(dump.plan.rootTable).toBe('active_users');
		expect(dump.plan.decisions).toEqual([]);
	});

	it('compiles unreferenced query-final read-only bindings through WITH CTEs (#173)', () => {
		const { compile, nql } = createBindingTag();

		const dump = expectQueryDump(
			nql<{ id: number }>`posts
			| where id >= ${3}
			| select id
			| bind recent_posts
	posts | where published = ${true} | select id`.dump(),
		);

		expect(compile).toHaveBeenCalledOnce();
		const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
		expect(bundle.bindings?.has('recent_posts')).toBe(true);
		expect(bundle.query?.from).toBe('posts');
		expect(dump.sql).toMatch(/^WITH recent_posts AS \(/);
		expect(dump.params).toEqual([3, true]);
		expect(dump.plan.rootTable).toBe('posts');
	});

	it('plans binding-final read-only queries without planner decisions', () => {
		const { nql } = createBindingTag();

		const plan = nql<{ id: number }>`users
			| where active = ${true}
			| select id
			| bind active_users
active_users | select id`.plan();

		expect(plan.rootTable).toBe('active_users');
		expect(plan.decisions).toEqual([]);
	});

	it('snapshots read binding references across an intervening mutation (#186)', async () => {
		const execute = vi
			.fn()
			.mockResolvedValueOnce([{ id: 1 }])
			.mockResolvedValueOnce([{ id: 2 }])
			.mockResolvedValueOnce([{ id: 1 }]);
		const { compile, nql } = createMutationBindingTag(execute);

		const rows = await nql<{ id: number }>`users
			| where active = ${true}
			| select id
			| bind active_users
insert into users set name = ${'Alice'}, active = ${true} | select id | bind created
users | where id in (active_users) | select id`.all();

		expect(rows).toEqual([{ id: 1 }]);
		expect(execute).toHaveBeenCalledTimes(3);
		const snapshotSql = execute.mock.calls[0]?.[0].sql ?? '';
		const mutationSql = execute.mock.calls[1]?.[0].sql ?? '';
		const finalSql = execute.mock.calls[2]?.[0].sql ?? '';
		expect(snapshotSql).toContain('FROM users');
		expect(snapshotSql).toContain('WHERE users.active = $1');
		expect(mutationSql).not.toContain('active_users');
		expect(finalSql).toContain(
			'WITH active_users(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL VALUES (CAST($1 AS integer)))',
		);
		expect(finalSql).not.toMatch(/\bactive_users\s+as\s+\(\s*SELECT/i);
		expect(execute.mock.calls[2]?.[0].parameters).toEqual([1]);
		expect(compile).toHaveBeenCalledTimes(3);
	});

	it('snapshots a transitive-source read binding across an intervening mutation (#213)', async () => {
		// #173: 'created' is upstream of 'ids' (itself referenced after the
		// mutation), so 'created' ALSO gets pulled into the snapshot set —
		// four statements, four capture/execute steps (created, ids, changed,
		// final), not three.
		const execute = vi
			.fn()
			.mockResolvedValueOnce([{ id: 1 }])
			.mockResolvedValueOnce([{ id: 1 }])
			.mockResolvedValueOnce([{ id: 1 }])
			.mockResolvedValueOnce([{ id: 1 }]);
		const { compile, nql } = createMutationBindingTag(execute);

		const rows = await nql<{ id: number }>`users | select id | bind created
created | select id | bind ids
update users set active = false where id = 1 | select id | bind changed
users | where id in (ids) | select id`.all();

		expect(rows).toEqual([{ id: 1 }]);
		expect(execute).toHaveBeenCalledTimes(4);
		const finalSql = execute.mock.calls[3]?.[0].sql ?? '';
		// Both 'created' (transitively pulled in) and 'ids' emit as typed
		// empty-anchor CTEs in the final SQL — read-bind CTEs always emit
		// (#173), and BOTH needed snapshotting here (#213 B2 transitive case).
		expect(finalSql).toContain(
			'created(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL VALUES (CAST($1 AS integer)))',
		);
		expect(finalSql).toContain(
			'ids(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL VALUES (CAST($2 AS integer)))',
		);
		expect(finalSql).not.toMatch(/\bids\s+as\s+\(\s*SELECT\s+"?id"?\s+FROM/i);
		expect(execute.mock.calls[3]?.[0].parameters).toEqual([1, 1]);
		expect(compile).toHaveBeenCalledTimes(4);
	});

	it('snapshots an aliased-column read binding referenced across an intervening mutation (#213)', async () => {
		const execute = vi
			.fn()
			.mockResolvedValueOnce([{ userId: 1 }])
			.mockResolvedValueOnce([{ id: 2 }])
			.mockResolvedValueOnce([{ userId: 1 }]);
		const { compile, nql } = createMutationBindingTag(execute);

		const rows = await nql<{ userId: number }>`users
			| where active = ${true}
			| select id as userId
			| bind ids
update users set active = false where id = 1 | select id | bind changed
users | where id in (ids | select userId) | select id as userId`.all();

		expect(rows).toEqual([{ userId: 1 }]);
		expect(execute).toHaveBeenCalledTimes(3);
		const finalSql = execute.mock.calls[2]?.[0].sql ?? '';
		expect(finalSql).toContain(
			'WITH ids("userId") AS (SELECT NULL::integer AS "userId" WHERE false UNION ALL VALUES (CAST($1 AS integer)))',
		);
		expect(finalSql).not.toMatch(
			/"ids"\s+as\s+\(\s*SELECT\s+"?userId"?\s+FROM/i,
		);
		expect(execute.mock.calls[2]?.[0].parameters).toEqual([1]);
		expect(compile).toHaveBeenCalledTimes(3);
	});

	it('snapshots a count(*) aggregate-column read binding across an intervening mutation (#213 B3)', async () => {
		const execute = vi
			.fn()
			.mockResolvedValueOnce([{ n: 3 }])
			.mockResolvedValueOnce([{ id: 2 }])
			.mockResolvedValueOnce([{ n: 3 }]);
		const { compile, nql } = createMutationBindingTag(execute);

		const rows = await nql<{
			n: number;
		}>`users | select count(*) as n | bind counts
update users set active = false where id = 1 | select id | bind changed
counts | select n`.all();

		expect(rows).toEqual([{ n: 3 }]);
		expect(execute).toHaveBeenCalledTimes(3);
		const finalSql = execute.mock.calls[2]?.[0].sql ?? '';
		expect(finalSql).toContain(
			'WITH counts(n) AS (SELECT NULL::bigint AS n WHERE false UNION ALL VALUES (CAST($1 AS bigint)))',
		);
		expect(execute.mock.calls[2]?.[0].parameters).toEqual([3]);
		expect(compile).toHaveBeenCalledTimes(3);
	});

	it('rejects a sum(...) aggregate-column read snapshot before SQL emission (#213 B3 scope fence)', async () => {
		const execute = vi.fn().mockResolvedValue([]);
		const { compile, nql } = createMutationBindingTag(execute);

		await expect(async () => {
			await nql`users | select sum(id) as total | bind sums
update users set active = false where id = 1 | select id | bind changed
users | where id in (sums) | select id`.all();
		}).rejects.toThrow(
			/unsupported snapshot shape \(#186\).*binding 'sums' has aliased\/computed\/aggregate columns/,
		);
		expect(compile).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();
	});

	it('materializes empty read binding snapshots as zero-row typed CTEs', async () => {
		const execute = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([{ id: 2 }])
			.mockResolvedValueOnce([]);
		const { nql } = createMutationBindingTag(execute);

		const rows = await nql<{ id: number }>`users
			| where id = ${-1}
			| select id
			| bind missing_users
insert into users set name = ${'Alice'} | select id | bind created
missing_users | select id`.all();

		expect(rows).toEqual([]);
		expect(execute).toHaveBeenCalledTimes(3);
		const finalSql = execute.mock.calls[2]?.[0].sql ?? '';
		expect(finalSql).toContain(
			'WITH missing_users(id) AS (SELECT NULL::integer AS id WHERE false)',
		);
		expect(finalSql).not.toContain('VALUES');
		expect(execute.mock.calls[2]?.[0].parameters).toEqual([]);
	});

	it('preserves read binding snapshot row order from the source ORDER BY', async () => {
		const execute = vi
			.fn()
			.mockResolvedValueOnce([{ id: 2 }, { id: 1 }])
			.mockResolvedValueOnce([{ id: 3 }])
			.mockResolvedValueOnce([{ id: 2 }, { id: 1 }]);
		const { nql } = createMutationBindingTag(execute);

		const rows = await nql<{ id: number }>`users
			| where active = ${true}
			| select id
			| order by id desc
			| bind ordered_users
insert into users set name = ${'Alice'} | select id | bind created
ordered_users | select id`.all();

		expect(rows).toEqual([{ id: 2 }, { id: 1 }]);
		const snapshotSql = execute.mock.calls[0]?.[0].sql ?? '';
		const finalSql = execute.mock.calls[2]?.[0].sql ?? '';
		expect(snapshotSql).toContain('ORDER BY');
		expect(snapshotSql).toContain('id DESC');
		expect(finalSql).toContain(
			'UNION ALL VALUES (CAST($1 AS integer)), (CAST($2 AS integer))',
		);
		expect(execute.mock.calls[2]?.[0].parameters).toEqual([2, 1]);
	});

	it('uses one read snapshot for references before and after a later mutation', async () => {
		const execute = vi
			.fn()
			.mockResolvedValueOnce([{ id: 5 }])
			.mockResolvedValueOnce([{ id: 5 }])
			.mockResolvedValueOnce([{ id: 6 }])
			.mockResolvedValueOnce([{ id: 5 }]);
		const { nql } = createMutationBindingTag(execute);

		const rows = await nql<{ id: number }>`users
			| where active = ${false}
			| select id
			| bind inactive_users
update users set active = ${true} where id in (inactive_users) | select id | bind touched
insert into users set name = ${'Bob'}, active = ${false} | select id | bind created
inactive_users | select id`.all();

		expect(rows).toEqual([{ id: 5 }]);
		expect(execute).toHaveBeenCalledTimes(4);
		const beforeMutationSql = execute.mock.calls[1]?.[0].sql ?? '';
		const laterMutationSql = execute.mock.calls[2]?.[0].sql ?? '';
		const finalSql = execute.mock.calls[3]?.[0].sql ?? '';
		expect(beforeMutationSql).toContain(
			'WITH inactive_users(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL VALUES (CAST($1 AS integer)))',
		);
		expect(beforeMutationSql).not.toMatch(
			/"inactive_users"\s+as\s+\(\s*SELECT/i,
		);
		expect(laterMutationSql).not.toContain('inactive_users');
		expect(finalSql).toContain(
			'WITH inactive_users(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL VALUES (CAST($1 AS integer)))',
		);
		expect(execute.mock.calls[1]?.[0].parameters).toEqual([5, true]);
		expect(execute.mock.calls[3]?.[0].parameters).toEqual([5]);
	});

	it('accepts logical read snapshot rows for a snake_case binding', async () => {
		const execute = vi
			.fn()
			.mockResolvedValueOnce([{ authorId: 7 }])
			.mockResolvedValueOnce([{ id: 1 }])
			.mockResolvedValueOnce([{ authorId: 7 }]);
		const { nql } = createMutationBindingTag(execute, undefined, undefined, {
			dbCasing: 'snake_case',
		});

		const rows = await nql<{ authorId: number }>`posts
			| where id = ${1}
			| select authorId
			| bind post_authors
update posts set title = ${'Touched'} where id = ${1} | select id | bind touched
posts | where authorId in (post_authors) | select authorId`.all();

		expect(rows).toEqual([{ authorId: 7 }]);
		expect(execute).toHaveBeenCalledTimes(3);
		const finalSql = execute.mock.calls[2]?.[0].sql ?? '';
		expect(finalSql).toContain(
			'WITH post_authors("authorId") AS (SELECT NULL::integer AS "authorId" WHERE false UNION ALL VALUES (CAST($1 AS integer)))',
		);
		expect(execute.mock.calls[2]?.[0].parameters).toEqual([7]);
	});

	describe('#213 binding output schema columnTypes', () => {
		it('types a direct physical column projection from the source table', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			nql`users | select id | bind b
b | select id`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			expect(bundle.bindingOutputSchemas?.get('b')?.columnTypes).toEqual({
				id: { kind: 'column', type: 'integer', originalDbType: 'integer' },
			});
		});

		it('types an aliased column via its lineage SOURCE column, never by output-name matching', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			// 'active' is aliased FROM 'name' (string) — users ALSO has a real
			// 'active' column (boolean). The alias's type must come from the
			// SOURCE ('name': string), never from output-name-matching the
			// table's own 'active' column (boolean).
			nql`users | select name as active | bind b
b | select active`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			expect(bundle.bindingOutputSchemas?.get('b')?.columnTypes).toEqual({
				active: { kind: 'column', type: 'string' },
			});
		});

		it('the completeness invariant: columnTypes keys exactly match the schema columns', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			nql`users | select id, name | bind b
b | select id, name`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			const outputSchema = bundle.bindingOutputSchemas?.get('b');
			expect(Object.keys(outputSchema?.columnTypes ?? {})).toEqual(
				outputSchema?.columns,
			);
		});

		it('marks a computed-expression column untypeable', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			nql`users | select id * 2 as doubled | bind b
b | select doubled`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			const outputSchema = bundle.bindingOutputSchemas?.get('b');
			expect(outputSchema?.columnTypes).toBeUndefined();
			expect(outputSchema?.columnTypesUnavailable).toEqual({
				column: 'doubled',
				reason: 'computed-expression',
			});
		});

		it('mixed typed + untypeable columns: the WHOLE schema loses columnTypes (never partial)', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			nql`users | select id, id * 2 as doubled | bind b
b | select id, doubled`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			const outputSchema = bundle.bindingOutputSchemas?.get('b');
			expect(outputSchema?.columnTypes).toBeUndefined();
			expect(outputSchema?.columnTypesUnavailable).toEqual({
				column: 'doubled',
				reason: 'computed-expression',
			});
		});

		it('refuses duplicate output column names before their result map collapses', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			expect(() =>
				nql`users | select id as x, name as x | bind b
b | select x`.dump(),
			).toThrow("Include payload '$' has conflicting public key 'x'");
			expect(compile).toHaveBeenCalledOnce();
		});

		it('marks relation-column projections as untypeable (relation-column)', () => {
			const { compile, nql } = createBindingTag();

			nql`posts | select id, user.name | flat | bind b
b | select id`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			const outputSchema = bundle.bindingOutputSchemas?.get('b');
			expect(outputSchema?.columnTypes).toBeUndefined();
			expect(outputSchema?.columnTypesUnavailable).toEqual({
				column: 'user.name',
				reason: 'relation-column',
			});
		});

		it('marks a mutation-RETURNING column with no schema type as untypeable (unresolvable-source)', async () => {
			// The schema has a real 'name' column on 'users', but its ColumnIR
			// carries no `type` (simulating introspection that could not resolve
			// a type) — getTableColumnType() must return undefined for it, so
			// buildMutationReturningColumnTypes() falls back to the default
			// 'unresolvable-source' reason (never a guessed type).
			//
			// `originalDbType` is deliberately kept ('text'): it lets the
			// ADAPTER's unrelated runtime-binding-CTE cast-type resolution
			// (resolveRuntimeBindingColumnType, keyed off originalDbType,
			// never `type`) succeed when 'm' is read downstream, isolating
			// this test to the nql-level columnTypes/columnTypesUnavailable
			// bookkeeping under test here.
			const db = schema({
				users: {
					id: { type: 'integer', dbType: 'integer' },
					name: 'string',
				},
			} as const);
			const usersTable = db.model.getTable('users');
			if (!usersTable) throw new Error('test schema missing users table');
			const typelessColumns = usersTable.columns.map((column) =>
				column.name === 'name'
					? ({
							...column,
							type: undefined,
							originalDbType: 'text',
						} as unknown as typeof column)
					: column,
			);
			const model = {
				tables: db.model.tables,
				relations: db.model.relations,
				...(db.model.enums !== undefined && { enums: db.model.enums }),
				...(db.model.extensions !== undefined && {
					extensions: db.model.extensions,
				}),
				...(db.model.sequences !== undefined && {
					sequences: db.model.sequences,
				}),
				getTable(name: string) {
					if (name !== 'users') return db.model.getTable(name);
					return { ...usersTable, columns: typelessColumns };
				},
				getRelation: db.model.getRelation.bind(db.model),
				getRelationsFrom: db.model.getRelationsFrom.bind(db.model),
				getRelationsTo: db.model.getRelationsTo.bind(db.model),
			} as ModelIR;
			const adapter = createPgCompileOnlyAdapter({
				model,
			}) as unknown as Adapter;
			const compile = vi.spyOn(adapter, 'compile');
			const execute = vi
				.fn()
				.mockResolvedValueOnce([{ name: 'Alice' }])
				.mockResolvedValueOnce([{ name: 'Alice' }]);
			adapter.execute = executeRows(execute);
			adapter.executeWithMeta = executeWithMetaFromRows(execute);
			adapter.transaction = vi.fn(async (fn) => fn(adapter));
			markSupportsTransactions(adapter);
			const nql = createNqlTag(db.definition, model, adapter);

			await nql`insert into users set name = ${'Alice'} | select name | bind m
m | select name`.all();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[1]?.[0]);
			const outputSchema = bundle.bindingOutputSchemas?.get('m');
			expect(outputSchema?.columnTypes).toBeUndefined();
			expect(outputSchema?.columnTypesUnavailable).toEqual({
				column: 'name',
				reason: 'unresolvable-source',
			});
		});

		it('types a count(*) aggregate column as {kind:"aggregate", fn:"count"} (#213 B3)', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			nql`users | select count(*) as n | bind b
b | select n`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			const outputSchema = bundle.bindingOutputSchemas?.get('b');
			expect(outputSchema?.columnTypes).toEqual({
				n: { kind: 'aggregate', fn: 'count' },
			});
			expect(outputSchema?.columnTypesUnavailable).toBeUndefined();
		});

		it('types a count(col) aggregate column the same as count(*) (#213 B3)', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			nql`users | select count(id) as n | bind b
b | select n`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			expect(bundle.bindingOutputSchemas?.get('b')?.columnTypes).toEqual({
				n: { kind: 'aggregate', fn: 'count' },
			});
		});

		it('types a grouped field alongside a count(*) aggregate column (#213 B3)', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			nql`posts | group by authorId | select authorId, count(*) as n | bind b
b | select authorId, n`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			expect(bundle.bindingOutputSchemas?.get('b')?.columnTypes).toEqual({
				authorId: {
					kind: 'column',
					type: 'integer',
					originalDbType: 'integer',
				},
				n: { kind: 'aggregate', fn: 'count' },
			});
		});

		it('marks a sum(...) aggregate column untypeable with reason unsupported-aggregate (#213 B3 scope fence)', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			nql`users | select sum(id) as total | bind b
b | select total`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			const outputSchema = bundle.bindingOutputSchemas?.get('b');
			expect(outputSchema?.columnTypes).toBeUndefined();
			expect(outputSchema?.columnTypesUnavailable).toEqual({
				column: 'total',
				reason: 'unsupported-aggregate',
			});
		});

		it('marks an avg(...) aggregate column untypeable with reason unsupported-aggregate (#213 B3 scope fence)', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			nql`users | select avg(id) as average | bind b
b | select average`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			const outputSchema = bundle.bindingOutputSchemas?.get('b');
			expect(outputSchema?.columnTypes).toBeUndefined();
			expect(outputSchema?.columnTypesUnavailable).toEqual({
				column: 'average',
				reason: 'unsupported-aggregate',
			});
		});

		it('deep-freezes the columnTypes record — top-level mutation throws in strict mode', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			nql`users | select id | bind b
b | select id`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			const columnTypes = bundle.bindingOutputSchemas?.get('b')?.columnTypes;
			expect(Object.isFrozen(columnTypes)).toBe(true);
			expect(() => {
				(columnTypes as unknown as Record<string, unknown>).extra = {};
			}).toThrow(TypeError);
		});

		it('deep-freezes the columnTypes record — per-column value mutation throws in strict mode', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			nql`users | select id | bind b
b | select id`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			const idInfo = bundle.bindingOutputSchemas?.get('b')?.columnTypes?.id as
				| Record<string, unknown>
				| undefined;
			expect(Object.isFrozen(idInfo)).toBe(true);
			expect(() => {
				if (idInfo) idInfo.type = 'text';
			}).toThrow(TypeError);
		});

		it('does not leak a __proto__-named output alias onto Object.prototype', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			nql`users | select id as __proto__ | bind b
b | select __proto__`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			const columnTypes = bundle.bindingOutputSchemas?.get('b')?.columnTypes;
			expect(columnTypes).toBeDefined();
			if (!columnTypes) throw new Error('Expected binding output column types');
			expect(Object.hasOwn(columnTypes, '__proto__')).toBe(true);
			// biome-ignore lint/suspicious/noProto: testing __proto__ prototype-pollution handling — asserts the value under an own __proto__ key, not Object.prototype
			expect((columnTypes as Record<string, unknown>).__proto__).toEqual({
				kind: 'column',
				type: 'integer',
				originalDbType: 'integer',
			});
			// A polluted plain-object accumulator would leak this shape here.
			expect(Object.prototype).not.toHaveProperty('kind');
		});
	});

	describe('#213 B2 transitive binding-chain column types', () => {
		it("types a mutation-RETURNING binding's plain fields via table walk", async () => {
			const execute = vi
				.fn()
				.mockResolvedValueOnce([{ id: 1, name: 'Alice' }])
				.mockResolvedValueOnce([{ name: 'Alice' }]);
			const { compile, nql } = createMutationBindingTag(execute);

			await nql<{
				name: string;
			}>`insert into users set name = ${'Alice'}, active = ${true} | select id, name | bind m
m | select name`.all();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[1]?.[0]);
			expect(bundle.bindingOutputSchemas?.get('m')?.columnTypes).toEqual({
				id: { kind: 'column', type: 'integer', originalDbType: 'integer' },
				name: { kind: 'column', type: 'string' },
			});
		});

		it('types all physical columns for a mutation RETURNING * binding', async () => {
			const execute = vi
				.fn()
				.mockResolvedValueOnce([{ id: 1, name: 'Alice', active: true }])
				.mockResolvedValueOnce([{ id: 1 }]);
			const { compile, nql } = createMutationBindingTag(execute);

			await nql<{
				id: number;
			}>`insert into users set name = ${'Alice'}, active = ${true} | select * | bind m
m | select id`.all();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[1]?.[0]);
			expect(bundle.bindingOutputSchemas?.get('m')?.columnTypes).toEqual({
				id: { kind: 'column', type: 'integer', originalDbType: 'integer' },
				name: { kind: 'column', type: 'string' },
				active: { kind: 'column', type: 'boolean' },
			});
		});

		it('types an aliased mutation-RETURNING column by its source column (#213 aliased-returning lift)', async () => {
			// `select name as who` → output 'who' typed by its SOURCE column `name`,
			// lifting the former conservative 'aliased-returning' reject (#217 §3.5).
			const execute = vi
				.fn()
				.mockResolvedValueOnce([{ who: 'Alice' }])
				.mockResolvedValueOnce([{ who: 'Alice' }]);
			const { compile, nql } = createMutationBindingTag(execute);

			await nql`insert into users set name = ${'Alice'} | select name as who | bind m
m | select who`.all();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[1]?.[0]);
			expect(bundle.bindingOutputSchemas?.get('m')?.columnTypes).toEqual({
				who: { kind: 'column', type: 'string' },
			});
		});

		it('types an aliased mutation-RETURNING column by its SOURCE, not the colliding alias name', async () => {
			// `select active as name`: the alias 'name' collides with the real text
			// column users.name, but the column MUST type by its SOURCE `active`
			// (boolean) — proving source-based lookup, never alias-based.
			const execute = vi
				.fn()
				.mockResolvedValueOnce([{ name: true }])
				.mockResolvedValueOnce([{ name: true }]);
			const { compile, nql } = createMutationBindingTag(execute);

			await nql`insert into users set name = ${'Alice'}, active = ${true} | select active as name | bind m
m | select name`.all();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[1]?.[0]);
			expect(bundle.bindingOutputSchemas?.get('m')?.columnTypes).toEqual({
				name: { kind: 'column', type: 'boolean' },
			});
		});

		it('snapshots a transitive read-bind sourced from an aliased mutation-RETURNING binding (#213 lift)', async () => {
			// #217 §3.5 lift: 'b' (transitive from aliased mutation-bind 'm') is now
			// typed by 'm's source column `name`, so its across-mutation snapshot is
			// accepted (was rejected at NQL-compile time as 'aliased-returning').
			const execute = vi.fn().mockResolvedValue([{ id: 1, who: 'Alice' }]);
			const { compile, nql } = createMutationBindingTag(execute);

			await nql<{
				who: string;
			}>`insert into users set name = ${'Alice'} | select name as who | bind m
m | select who | bind b
update users set active = false where id = 1 | select id | bind changed
b | select who`.all();

			// Both 'm' (aliased mutation-RETURNING) and 'b' (transitive) materialize
			// as typed VALUES-CTE snapshots, cast via the SOURCE column `name` (text):
			const finalCall = execute.mock.calls.at(-1)?.[0];
			expect(finalCall?.sql).toBe(
				'WITH m(who) AS (SELECT NULL::text AS who WHERE false UNION ALL VALUES (CAST($1 AS text))), ' +
					'b(who) AS (SELECT NULL::text AS who WHERE false UNION ALL VALUES (CAST($2 AS text))) ' +
					'SELECT b.who FROM b',
			);
			expect(finalCall?.parameters).toEqual(['Alice', 'Alice']);
			expect(compile).toHaveBeenCalled();
		});

		it('chains column types transitively from a read-bind into another read-bind', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			nql`users | select id, name | bind b1
b1 | select name | bind b2
users | select id`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			expect(bundle.bindingOutputSchemas?.get('b2')?.columnTypes).toEqual({
				name: { kind: 'column', type: 'string' },
			});
		});

		it('chains column types transitively from a mutation-RETURNING bind into a read-bind', async () => {
			const execute = vi
				.fn()
				.mockResolvedValueOnce([{ id: 1, name: 'Alice' }])
				.mockResolvedValueOnce([{ name: 'Alice' }]);
			const { compile, nql } = createMutationBindingTag(execute);

			await nql<{
				name: string;
			}>`insert into users set name = ${'Alice'}, active = ${true} | select id, name | bind m
m | select name | bind b
b | select name`.all();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[1]?.[0]);
			expect(bundle.bindingOutputSchemas?.get('b')?.columnTypes).toEqual({
				name: { kind: 'column', type: 'string' },
			});
		});

		it('chains column types through a 3-level transitive binding chain', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			nql`users | select id, name | bind b1
b1 | select name | bind b2
b2 | select name | bind b3
users | select id`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			expect(bundle.bindingOutputSchemas?.get('b3')?.columnTypes).toEqual({
				name: { kind: 'column', type: 'string' },
			});
		});

		it('transitively types all columns for a select * over a binding source', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			nql`users | select id, name | bind b1
b1 | select * | bind b2
users | select id`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			expect(bundle.bindingOutputSchemas?.get('b2')?.columnTypes).toEqual({
				id: { kind: 'column', type: 'integer', originalDbType: 'integer' },
				name: { kind: 'column', type: 'string' },
			});
		});

		it('re-maps an alias through a transitive binding chain to the SOURCE column type', () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			nql`users | select id, name | bind b1
b1 | select name as n | bind b2
users | select id`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			expect(bundle.bindingOutputSchemas?.get('b2')?.columnTypes).toEqual({
				n: { kind: 'column', type: 'string' },
			});
		});

		it("propagates the SOURCE binding's untypeable reason through a transitive chain", () => {
			const { compile, nql } = createMutationBindingTag(vi.fn());

			nql`users | select id, id * 2 as doubled | bind b1
b1 | select id | bind b2
users | select id`.dump();

			const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
			const outputSchema = bundle.bindingOutputSchemas?.get('b2');
			expect(outputSchema?.columnTypes).toBeUndefined();
			expect(outputSchema?.columnTypesUnavailable).toEqual({
				column: 'id',
				reason: 'computed-expression',
			});
		});
	});

	describe('#213 hostile originalDbType is rejected on both cast surfaces', () => {
		function createHostileTypeBindingTag(
			execute: Adapter['execute'],
			hostileColumn: 'id' | 'name',
		) {
			const db = schema({
				users: {
					id:
						hostileColumn === 'id'
							? { type: 'integer', dbType: 'integer); DROP TABLE users;--' }
							: { type: 'integer', dbType: 'integer' },
					name:
						hostileColumn === 'name'
							? { type: 'string', dbType: 'text); DROP TABLE users;--' }
							: 'string',
					active: 'boolean',
				},
			} as const);
			const adapter = createPgCompileOnlyAdapter({
				model: db.model,
			}) as unknown as Adapter;
			const compile = vi.spyOn(adapter, 'compile');
			adapter.execute = execute;
			adapter.executeWithMeta = executeWithMetaFromRows(execute);
			adapter.transaction = vi.fn(async (fn) => fn(adapter));
			markSupportsTransactions(adapter);
			return {
				adapter,
				compile,
				nql: createNqlTag(db.definition, db.model, adapter),
			};
		}

		it('rejects a hostile originalDbType on the read-bind snapshot anchor cast surface', async () => {
			// hostile type on 'name' (never compared in a WHERE clause) isolates
			// the anchor-cast surface from the pre-existing, unrelated
			// WHERE-comparison param-cast validation on 'id'.
			const { nql } = createHostileTypeBindingTag(
				vi
					.fn()
					.mockResolvedValueOnce([{ name: 'Alice' }])
					.mockResolvedValueOnce([{ id: 1 }]),
				'name',
			);

			await expect(async () => {
				await nql`users | select name | bind b
update users set active = false where id = 1 | select id | bind changed
b | select name`.all();
			}).rejects.toThrow(
				/cannot use PostgreSQL cast type for projected column 'name'/,
			);
		});

		it('rejects a hostile originalDbType on the mutation-binding VALUES cast surface', async () => {
			const { nql } = createHostileTypeBindingTag(
				vi.fn().mockResolvedValue([{ id: 1 }]),
				'id',
			);

			await expect(async () => {
				await nql`insert into users set name = ${'Alice'}, active = ${true} | select id | bind created
created | select id`.all();
			}).rejects.toThrow(
				/cannot use PostgreSQL cast type for projected column 'id'/,
			);
		});
	});

	it('compiles binding-final hasMany relation columns through a correlated json_agg subquery', () => {
		const { compile, nql } = createBindingTag();

		const dump = nql<{ title: string[] }>`users
			| where active = ${true}
			| select id
			| bind active_users
active_users | select posts.title`.dump();

		expect(compile).toHaveBeenCalledOnce();
		const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
		expect(bundle.query?.from).toBe('active_users');
		expect(dump.sql).toMatch(
			/\(SELECT COALESCE\(json_agg\(CAST\(ROW\('dbsp:0', to_json\(rc_\d+\.title\)\) AS text\) ORDER BY CAST\(rc_\d+\.title AS text\) NULLS LAST\), '\[\]'::json\) FROM posts AS rc_\d+ WHERE rc_\d+\."userId" = active_users\.id\) AS "posts\.title"/i,
		);
		expect(dump.sql).not.toMatch(/\bJOIN\s+"?posts"?/i);
	});

	it('compiles binding-final many-to-many relation columns through a junction join subquery', () => {
		const { compile, model, nql } = createM2mBindingTag();
		const postTagsRelation = model
			.getRelationsFrom('posts')
			.find(
				(relation) =>
					relation.type === 'belongsToMany' && relation.target === 'tags',
			);
		expect(postTagsRelation?.name).toBe('tags');

		const dump = nql<{ id: number; 'tags.name': string[] }>`posts
			| select id
			| bind projected_posts
projected_posts | select id, tags.name`.dump();

		expect(compile).toHaveBeenCalledOnce();
		const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
		expect(bundle.query?.from).toBe('projected_posts');
		expect(dump.sql).toMatch(/^WITH projected_posts AS \(/);
		expect(dump.sql).toMatch(
			/\(SELECT COALESCE\(json_agg\(CAST\(ROW\('dbsp:0', to_json\(rc_\d+\.name\)\) AS text\) ORDER BY CAST\(rc_\d+\.name AS text\) NULLS LAST\), '\[\]'::json\) FROM tags AS rc_\d+ JOIN post_tags AS rc_\d+ ON rc_\d+\.id = rc_\d+\.tag_id WHERE rc_\d+\.post_id = projected_posts\.id\) AS "tags\.name"/i,
		);
		expect(dump.sql).not.toMatch(/WHERE rc_\d+\.id = projected_posts\.id/i);
	});

	it('compiles binding-final belongsTo scalar relation columns through a correlated subquery', () => {
		const { compile, nql } = createBindingTag();

		const dump = nql<{ id: number; 'user.name': string }>`posts
			| select id, userId
			| bind projected_posts
projected_posts | select id, user.name`.dump();

		expect(compile).toHaveBeenCalledOnce();
		const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
		expect(bundle.query?.from).toBe('projected_posts');
		expect(dump.sql).toMatch(
			/\(SELECT rc_\d+\.name FROM users AS rc_\d+ WHERE rc_\d+\.id = projected_posts\."userId"\) AS "user\.name"/i,
		);
		expect(dump.sql).not.toContain('JOIN "users"');
	});

	it('compiles and hydrates binding-final hasMany includes through the json_agg include pipeline', async () => {
		const { compile, nql } = createBindingTag([
			{
				id: 1,
				name: 'Ada',
				posts_json: JSON.stringify([{ id: 10, title: 'First' }]),
			},
			{ id: 2, name: 'No Posts', posts_json: null },
		]);

		const query = nql<{
			id: number;
			name: string;
			posts: Array<{ id: number; title: string }>;
		}>`users
			| select id, name
			| bind active_users
active_users | select *, posts.*`;
		const dump = expectQueryDump(query.dump());
		const rows = await query.all();

		const decision = dump.plan.decisions.find(
			(planDecision) =>
				planDecision.type === 'include-strategy' &&
				planDecision.choice === 'json_agg',
		);
		expect(decision).toMatchObject({
			type: 'include-strategy',
			choice: 'json_agg',
			context: { intentPath: 'include[0]', nodeId: 'include[0]' },
		});
		expect(dump.plan.execution!.includes[0]).toMatchObject({
			strategy: 'json_agg',
			relationName: 'posts',
			intentPath: 'include[0]',
			sourceRange: { table: 'active_users' },
			targetRange: { table: 'posts' },
			relationType: 'hasMany',
			ordering: { fallback: ['id'] },
			publicKey: 'posts',
			path: { hops: [{ pairs: [{ fromColumn: 'id', toColumn: 'userId' }] }] },
		});
		expect(dump.sql).toMatch(/^WITH active_users AS \(/);
		expect(dump.sql).toContain('json_agg(jsonb_build_object(');
		expect(dump.sql).toContain('AS posts_json');
		expect(dump.sql).toMatch(/WHERE __t__\."userId" = active_users\.id/i);
		expect(rows).toEqual([
			{ id: 1, name: 'Ada', posts: [{ id: 10, title: 'First' }] },
			{ id: 2, name: 'No Posts', posts: [] },
		]);
		expect(rows[0]).not.toHaveProperty('posts_json');
		expect(compile).toHaveBeenCalledTimes(2);
		const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
		expect(bundle.plan?.decisions).toHaveLength(1);
	});

	it('compiles nested binding-final hasMany includes as flat chained json_agg decisions', async () => {
		const { compile, nql } = createBindingTag([
			{
				id: 1,
				name: 'Ada',
				posts_json: JSON.stringify([
					{
						id: 10,
						title: 'First',
						userId: 1,
						comments: [{ id: 100, body: 'Nice', postId: 10 }],
					},
				]),
			},
			{ id: 2, name: 'No Posts', posts_json: null },
		]);

		const query = nql<{
			id: number;
			name: string;
			posts: Array<{
				id: number;
				title: string;
				userId: number;
				comments: Array<{ id: number; body: string; postId: number }>;
			}>;
		}>`users
			| select id, name
			| bind active_users
active_users | select *, posts.comments.*`;
		const dump = expectQueryDump(query.dump());
		const rows = await query.all();
		const decisions = dump.plan.decisions.filter(
			(decision) => decision.type === 'include-strategy',
		);

		expect(decisions).toHaveLength(2);
		expect(decisions[0]).toMatchObject({
			choice: 'json_agg',
			context: { intentPath: 'include[0]', nodeId: 'include[0]' },
		});
		expect(dump.plan.execution!.includes[0]).toMatchObject({
			strategy: 'json_agg',
			relationName: 'posts',
			intentPath: 'include[0]',
			sourceRange: { table: 'active_users' },
			targetRange: { table: 'posts' },
			relationType: 'hasMany',
			ordering: { fallback: ['id'] },
			path: { hops: [{ pairs: [{ fromColumn: 'id', toColumn: 'userId' }] }] },
		});
		expect(decisions[1]).toMatchObject({
			choice: 'json_agg',
			context: {
				intentPath: 'include[0].include[0]',
				nodeId: 'include[0].include[0]',
			},
		});
		expect(dump.plan.execution!.includes[0]!.children[0]).toMatchObject({
			strategy: 'json_agg',
			relationName: 'comments',
			intentPath: 'include[0].include[0]',
			sourceRange: { table: 'posts' },
			targetRange: { table: 'comments' },
			relationType: 'hasMany',
			ordering: { fallback: ['id'] },
			path: { hops: [{ pairs: [{ fromColumn: 'id', toColumn: 'postId' }] }] },
		});
		expect(dump.sql).toContain('json_agg(jsonb_build_object(');
		expect(dump.sql).toContain('ORDER BY __t__.id ASC NULLS LAST');
		expect(dump.sql).toContain('ORDER BY __t1__.id ASC NULLS LAST');
		expect(dump.sql).toContain('jsonb_build_object');
		expect(dump.sql).toContain('AS posts_json');
		expect(dump.sql).toMatch(/WHERE __t__\."userId" = active_users\.id/i);
		expect(dump.sql).toMatch(/WHERE __t1__\."postId" = __t__\.id/i);
		expect(rows).toEqual([
			{
				id: 1,
				name: 'Ada',
				posts: [
					{
						id: 10,
						title: 'First',
						userId: 1,
						comments: [{ id: 100, body: 'Nice', postId: 10 }],
					},
				],
			},
			{ id: 2, name: 'No Posts', posts: [] },
		]);
		expect(rows[0]).not.toHaveProperty('posts_json');
		expect(compile).toHaveBeenCalledTimes(2);
		const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
		expect(bundle.plan?.decisions).toHaveLength(2);
	});

	it('mutation: nested json_agg hydrator scans tail decision as top-level column', async () => {
		const { nql } = createBlogBindingTag([
			{
				id: 1,
				name: 'Ada',
				post_comments_json: '{"owned":true}',
				author_posts_json: JSON.stringify([
					{
						id: 10,
						title: 'First',
						content: 'Post body',
						authorId: 1,
						published: true,
						createdAt: '2026-01-01T00:00:00.000Z',
						post_comments: [
							{
								id: 100,
								postId: 10,
								authorName: 'Lin',
								content: 'Nice',
								createdAt: '2026-01-02T00:00:00.000Z',
							},
						],
					},
				]),
			},
		]);

		const query = nql<{
			id: number;
			name: string;
			post_comments_json: string;
			author_posts: Array<{
				id: number;
				title: string;
				post_comments: Array<{ id: number; postId: number; content: string }>;
			}>;
		}>`authors
			| select id, name, post_comments_json
			| bind active_authors
active_authors | select *, author_posts.post_comments.*`;
		const dump = expectQueryDump(query.dump());
		const rows = await query.all();
		const decisions = dump.plan.decisions.filter(
			(decision) => decision.type === 'include-strategy',
		);

		expect(decisions).toHaveLength(2);
		expect(decisions[0]).toMatchObject({
			choice: 'json_agg',
			context: { intentPath: 'include[0]', nodeId: 'include[0]' },
		});
		expect(dump.plan.execution!.includes[0]).toMatchObject({
			strategy: 'json_agg',
			relationName: 'author_posts',
			intentPath: 'include[0]',
			ordering: { fallback: ['id'] },
		});
		expect(decisions[1]).toMatchObject({
			choice: 'json_agg',
			context: {
				intentPath: 'include[0].include[0]',
				nodeId: 'include[0].include[0]',
			},
		});
		expect(dump.plan.execution!.includes[0]!.children[0]).toMatchObject({
			strategy: 'json_agg',
			relationName: 'post_comments',
			intentPath: 'include[0].include[0]',
			ordering: { fallback: ['id'] },
		});
		expect(dump.sql).toContain('AS author_posts_json');
		expect(dump.sql).toContain('jsonb_build_object');
		expect(dump.sql).toContain('ORDER BY __t__.id ASC NULLS LAST');
		expect(dump.sql).toContain('ORDER BY __t1__.id ASC NULLS LAST');
		expect(rows).toEqual([
			{
				id: 1,
				name: 'Ada',
				post_comments_json: '{"owned":true}',
				author_posts: [
					{
						id: 10,
						title: 'First',
						content: 'Post body',
						authorId: 1,
						published: true,
						createdAt: '2026-01-01T00:00:00.000Z',
						post_comments: [
							{
								id: 100,
								postId: 10,
								authorName: 'Lin',
								content: 'Nice',
								createdAt: '2026-01-02T00:00:00.000Z',
							},
						],
					},
				],
			},
		]);
		expect(rows[0]).not.toHaveProperty('author_posts_json');
		expect(rows[0]).not.toHaveProperty('post_comments');
	});

	it('forces binding-final hasMany tail belongsTo includes through nested json_agg', () => {
		const { nql } = createBindingTag();

		const dump = expectQueryDump(
			nql<{
				id: number;
				name: string;
				posts: Array<{
					id: number;
					title: string;
					userId: number;
					user: { id: number; name: string } | null;
				}>;
			}>`users
			| select id, name
			| bind active_users
	active_users | select *, posts.user.*`.dump(),
		);

		const decisions = dump.plan.decisions.filter(
			(decision) => decision.type === 'include-strategy',
		);
		const tailDecision = decisions[1];

		expect(decisions).toHaveLength(2);
		expect(decisions[0]).toMatchObject({
			choice: 'json_agg',
			context: { intentPath: 'include[0]', nodeId: 'include[0]' },
		});
		expect(dump.plan.execution!.includes[0]).toMatchObject({
			strategy: 'json_agg',
			relationName: 'posts',
			intentPath: 'include[0]',
			sourceRange: { table: 'active_users' },
			targetRange: { table: 'posts' },
			relationType: 'hasMany',
			ordering: { fallback: ['id'] },
			path: { hops: [{ pairs: [{ fromColumn: 'id', toColumn: 'userId' }] }] },
		});
		expect(tailDecision).toMatchObject({
			choice: 'json_agg',
			context: {
				intentPath: 'include[0].include[0]',
				nodeId: 'include[0].include[0]',
			},
		});
		expect(dump.plan.execution!.includes[0]!.children[0]).toMatchObject({
			strategy: 'json_agg',
			relationName: 'user',
			intentPath: 'include[0].include[0]',
			sourceRange: { table: 'posts' },
			targetRange: { table: 'users' },
			relationType: 'belongsTo',
			ordering: { fallback: ['id'] },
			path: { hops: [{ pairs: [{ fromColumn: 'userId', toColumn: 'id' }] }] },
		});
		expect(dump.sql.match(/json_agg\(jsonb_build_object/g)).toHaveLength(2);
		expect(dump.sql).toContain('jsonb_build_object');
		expect(dump.sql).toContain('ORDER BY __t__.id ASC NULLS LAST');
		expect(dump.sql).toContain('ORDER BY __t1__.id ASC NULLS LAST');
		expect(dump.sql).toMatch(/WHERE __t1__\.id = __t__\."userId"/i);
		expect(dump.sql).not.toMatch(/\bJOIN\s+"?users"?\b/i);
		expect(dump.sql).not.toMatch(/cte_posts_user/i);
	});

	it('hydrates binding-final belongsTo includes to objects and nulls', async () => {
		const { nql } = createBindingTag([
			{
				id: 10,
				userId: 1,
				user_json: JSON.stringify([{ id: 1, name: 'Ada' }]),
			},
			{ id: 11, userId: null, user_json: '[]' },
		]);

		const rows = await nql<{
			id: number;
			userId: number | null;
			user: { id: number; name: string } | null;
		}>`posts
			| select id, userId
			| bind projected_posts
projected_posts | select *, user.*`.all();

		expect(rows).toEqual([
			{ id: 10, userId: 1, user: { id: 1, name: 'Ada' } },
			{ id: 11, userId: null, user: null },
		]);
		expect(rows[0]).not.toHaveProperty('user_json');
	});

	it('rejects binding-final relation include limits before creating a synthetic plan', () => {
		const { compile, nql } = createBindingTag();

		expect(() => {
			nql<{ id: number }>`users
				| where active = ${true}
				| select id
				| bind active_users
active_users | select id | limit posts 5`.dump();
		}).toThrow(
			/cannot use relation include limits|cannot select relation columns or use includes/,
		);
		expect(compile).not.toHaveBeenCalled();
	});

	it.each([
		[
			'nested where',
			{
				relation: 'posts',
				where: {
					kind: 'comparison',
					field: 'published',
					operator: 'eq',
					value: true,
				},
			},
			"unsupported option 'where'",
		],
		['limit', { relation: 'posts', limit: 5 }, "unsupported option 'limit'"],
		[
			'orderBy',
			{
				relation: 'posts',
				orderBy: [{ field: 'createdAt', direction: 'desc' }],
			},
			"unsupported option 'orderBy'",
		],
		[
			'via',
			{ relation: 'posts', via: 'publishedPosts' },
			"unsupported option 'via'",
		],
		[
			'strategy',
			{ relation: 'posts', strategy: 'flat' },
			"unsupported option 'strategy'",
		],
		[
			'recursive',
			{ relation: 'posts', recursive: { maxDepth: 2 } },
			"unsupported option 'recursive'",
		],
		[
			'select',
			{ relation: 'posts', select: { type: 'all' } },
			"unsupported option 'select'",
		],
		[
			'nested include option',
			{ relation: 'posts', include: [{ relation: 'comments', limit: 5 }] },
			"tail relation 'comments' include node carries unsupported option 'limit'",
		],
		[
			'unknown tail include option',
			{
				relation: 'posts',
				include: [
					{
						relation: 'comments',
						futureOption: true,
					} as IncludeIntent,
				],
			},
			"tail relation 'comments' include node carries unsupported option 'futureOption'",
		],
	] satisfies readonly (readonly [string, IncludeIntent, string])[])(
		'rejects binding-final include option %s with ref-#192 fail-loud message',
		async (_option, include, reason) => {
			const db = schema({
				users: {
					id: { type: 'integer', dbType: 'integer' },
					name: 'string',
				},
			} as const);

			vi.resetModules();
			vi.doMock('@dbsp/nql', async () => {
				const actual =
					await vi.importActual<typeof import('@dbsp/nql')>('@dbsp/nql');
				return {
					...actual,
					compile: vi.fn(() => ({
						success: true,
						ast: createBindingFinalBundle(include),
					})),
				};
			});

			try {
				const { createNqlTag: createMockedNqlTag } = await import('../nql.js');
				const nql = createMockedNqlTag(db.definition, db.model);
				let thrown: unknown;

				try {
					nql<{ id: number }>`active_users | select id`.dump();
				} catch (err) {
					thrown = err;
				}

				expect(thrown).toBeInstanceOf(Error);
				expect((thrown as Error).message).toContain(
					"NQL binding-final query 'active_users' cannot use relation include",
				);
				expect((thrown as Error).message).toContain('(ref-#192)');
				expect((thrown as Error).message).toContain(reason);
			} finally {
				vi.doUnmock('@dbsp/nql');
				vi.resetModules();
			}
		},
	);

	it('executes referenced query-final read-only bindings through the NQL bundle', async () => {
		const rows = [{ id: 1 }];
		const { adapter, compile, nql } = createBindingTag(rows);

		const result = await nql<{ id: number }>`users
			| where active = ${true}
			| select id
			| bind active_users
users | where id in (active_users) | select id`.all();

		expect(result).toEqual(rows);
		expect(adapter.execute).toHaveBeenCalledOnce();
		const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
		expect(bundle.bindings?.has('active_users')).toBe(true);
		expect(bundle.mutationBindings).toBeUndefined();
	});

	it('executes binding-final read-only queries through the NQL bundle', async () => {
		const rows = [{ id: 1 }];
		const { adapter, compile, nql } = createBindingTag(rows);

		const result = await nql<{ id: number }>`users
			| where active = ${true}
			| select id
			| bind active_users
active_users | select id`.all();

		expect(result).toEqual(rows);
		expect(adapter.execute).toHaveBeenCalledOnce();
		const bundle = expectCompiledNqlBundle(compile.mock.calls[0]?.[0]);
		expect(bundle.bindings?.has('active_users')).toBe(true);
		expect(bundle.query?.from).toBe('active_users');
		expect(bundle.mutationBindings).toBeUndefined();
	});

	it('executes mutation bindings before a query-final statement in one transaction', async () => {
		const execute = vi.fn<TestExecute>(async () => [{ id: 11 }]);
		const { adapter, compile, nql } = createMutationBindingTag(execute);

		const rows = await nql<{
			id: number;
		}>`insert into users set name = ${'Alice'} | select id | bind new_user
users | where id in (new_user) | select id`.all();

		expect(rows).toEqual([{ id: 11 }]);
		expect(adapter.transaction).toHaveBeenCalledOnce();
		expect(execute).toHaveBeenCalledTimes(2);
		const finalSql = execute.mock.calls[1]?.[0].sql ?? '';
		expect(finalSql).toContain(
			'WITH new_user(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL VALUES (CAST($1 AS integer)))',
		);
		expect(finalSql).not.toMatch(/WITH new_user\s+as\s+\(\s*insert/i);
		expect(execute.mock.calls[1]?.[0].parameters).toEqual([11]);
		expect(compile).toHaveBeenCalledTimes(2);
	});

	it('AC4 nql-binding: a read binding keeps a projected $1 constant in the final query', () => {
		const { nql } = createBindingTag();

		const dump = expectQueryDump(
			nql`posts | where id = 7 | select id | bind a
posts | where id = 9 | select '$1' as t`.dump(),
		);

		expect(dump.sql).toBe(
			"WITH a AS (SELECT posts.id FROM posts WHERE posts.id = $1) SELECT '$1' AS t FROM posts WHERE posts.id = $2",
		);
		expect(dump.params).toEqual([7, 9]);
	});

	it('AC4 runtime-binding-values: a runtime binding with rows keeps a constant after its VALUES', async () => {
		const execute = vi.fn<TestExecute>(async () => [{ id: 11 }]);
		const { nql } = createMutationBindingTag(execute);

		await nql<{
			id: number;
		}>`insert into users set name = ${'Alice'} | select id | bind new_user
users | where id in (new_user) | select id, 'Price: $1' as t`.all();

		expect(execute.mock.calls[1]?.[0].sql).toBe(
			"WITH new_user(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL VALUES (CAST($1 AS integer))) SELECT users.id, 'Price: $1' AS t FROM users WHERE users.id = ANY (SELECT new_user_subq_0.id FROM new_user AS new_user_subq_0)",
		);
		expect(execute.mock.calls[1]?.[0].parameters).toEqual([11]);
	});

	it('AC5 program-dump-read: dump() keeps each statement apart; top-level sql and params are the last statement', () => {
		const execute = vi.fn<TestExecute>(async () => [{ id: 7 }]);
		const { adapter, nql } = createMutationBindingTag(execute);

		const dump = expectQueryDump(
			nql<{
				id: number;
			}>`update posts set title = 'new' where id = 7 | select id | bind a
posts | where title = ${'Price $1'} and id in (a) | select id`.dump(),
		);

		expect(adapter.execute).not.toHaveBeenCalled();
		expect(dump.sequence).toEqual([
			{
				kind: 'mutation',
				bindName: 'a',
				sql: 'UPDATE posts SET title = $1 WHERE posts.id = $2 RETURNING posts.id AS id',
				params: ['new', 7],
			},
			{
				kind: 'query',
				sql: 'WITH a(id) AS (SELECT NULL::integer AS id WHERE false) SELECT posts.id FROM posts WHERE posts.title = $1 AND posts.id = ANY (SELECT a_subq_0.id FROM a AS a_subq_0)',
				params: ['Price $1'],
			},
		]);
		expect(dump.sql).toBe(dump.sequence?.[1]?.sql);
		expect(dump.params).toEqual(dump.sequence?.[1]?.params);
		expect(dump.plan).toBeDefined();
		expect(dump.meta?.compiledAt).toBeInstanceOf(Date);
	});

	it('executes mutation bindings before a mutation-final statement using typed CTE data-flow', async () => {
		const execute = vi
			.fn()
			.mockResolvedValueOnce([{ id: 12 }])
			.mockResolvedValueOnce([{ id: 12 }]);
		const { adapter, nql } = createMutationBindingTag(execute);

		const rows = await nql<{
			id: number;
		}>`insert into users set name = ${'Alice'} | select id | bind new_user
update users set active = ${true} where id in (new_user) | select id`.all();

		expect(rows).toEqual([{ id: 12 }]);
		expect(adapter.transaction).toHaveBeenCalledOnce();
		expect(execute).toHaveBeenCalledTimes(2);
		const update = execute.mock.calls[1]?.[0];
		expect(update.sql).toContain(
			'WITH new_user(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL VALUES (CAST($1 AS integer)))',
		);
		expect(update.sql).not.toMatch(/WITH new_user\s+as\s+\(\s*insert/i);
		expect(update.parameters).toEqual([12, true]);
	});

	it('uses raw mutation rows for bindings while returning transformed final rows', async () => {
		const afterMutation = vi.fn((ctx, rows: Array<{ id: number }>) => {
			return rows.map((row) => ({
				...row,
				id: ctx.operation === 'insert' ? -1 : -2,
			}));
		});
		const hooks = getHookStore(
			createHookManager().afterMutation(afterMutation as never),
		);
		const execute = vi
			.fn()
			.mockResolvedValueOnce([{ id: 15 }])
			.mockResolvedValueOnce([{ id: 15 }]);
		const { adapter, nql } = createMutationBindingTag(
			execute,
			undefined,
			hooks,
		);

		const rows = await nql<{
			id: number;
		}>`insert into users set name = ${'Alice'} | select id | bind new_user
update users set active = ${true} where id in (new_user) | select id`.all();

		expect(rows).toEqual([{ id: -2 }]);
		expect(afterMutation).toHaveBeenCalledTimes(2);
		expect(afterMutation.mock.calls[0]?.[1]).toEqual([{ id: 15 }]);
		expect(afterMutation.mock.calls[1]?.[1]).toEqual([{ id: 15 }]);
		expect(adapter.transaction).toHaveBeenCalledOnce();
		expect(execute).toHaveBeenCalledTimes(2);
		expect(execute.mock.calls[1]?.[0].parameters).toEqual([15, true]);
	});

	describe('carries the decoded JSON columns an adapter reports (#1181)', () => {
		// `embedding` is cast to vector: only the adapter's report makes it JSON text.
		const reporting = (
			adapter: Adapter,
			execute: TestExecute,
			report: Readonly<Record<string, 'json' | 'jsonArray'>>,
		) => {
			adapter.executeWithMeta = async <T>(query: CompiledQuery<T>) => {
				const rows = [...(await execute(query))] as T[];
				return { rows, rowCount: rows.length, decodedJsonColumns: report };
			};
		};

		it('through a mutation binding whose mutation runs hooks', async () => {
			const afterMutation = vi.fn((_ctx, rows: unknown[]) => rows);
			const hooks = getHookStore(
				createHookManager().afterMutation(afterMutation as never),
			);
			const execute = vi
				.fn()
				.mockResolvedValueOnce([{ embedding: [1, 2] }])
				.mockResolvedValueOnce([]);
			const { adapter, nql } = createMutationBindingTag(
				execute,
				undefined,
				hooks,
			);
			reporting(adapter, execute, { embedding: 'json' });

			await nql`update posts set title = ${'t'} where id = ${1} | select embedding | bind upd
upd | select embedding`.all();

			expect(afterMutation).toHaveBeenCalledOnce();
			expect(execute.mock.calls[1]?.[0].parameters).toEqual(['[1,2]']);
		});

		it('through a read binding kept across a mutation', async () => {
			const execute = vi
				.fn()
				.mockResolvedValueOnce([{ id: 1, embedding: [1, 2] }])
				.mockResolvedValueOnce([{ id: 1 }])
				.mockResolvedValueOnce([]);
			const { adapter, nql } = createMutationBindingTag(execute);
			reporting(adapter, execute, { embedding: 'json' });

			await nql`posts | select id, embedding | bind src
update posts set title = ${'t'} where id in (src | select id) | select id | bind upd
src | select embedding`.all();

			expect(execute.mock.calls.at(-1)?.[0].parameters).toContain('[1,2]');
		});

		it('leaves a read binding without a report on an adapter without executeWithMeta', async () => {
			const execute = vi
				.fn()
				.mockResolvedValueOnce([{ id: 1, profile: [1, 2] }])
				.mockResolvedValueOnce([{ id: 1 }])
				.mockResolvedValueOnce([]);
			const { adapter, nql } = createMutationBindingTag(execute);
			// Shadow the adapter's method: this adapter reports no result metadata.
			Object.defineProperty(adapter, 'executeWithMeta', { value: undefined });

			await nql`posts | select id, profile | bind src
update posts set title = ${'t'} where id in (src | select id) | select id | bind upd
src | select profile`.all();

			// No report: the cast type (jsonb) decides, so the array goes back as
			// JSON text; an empty report would have kept it as an array.
			const parameters = execute.mock.calls.at(-1)?.[0].parameters ?? [];
			expect(parameters).toContain('[1,2]');
		});
	});

	it('gives each run of an NQL program its own values', async () => {
		const hooks = getHookStore(
			createHookManager().beforeMutation(((ctx: {
				data: Record<string, { value: unknown }>;
			}) => {
				ctx.data.name!.value = `${ctx.data.name!.value}+h`;
				return undefined;
			}) as never),
		);
		const execute = vi.fn().mockResolvedValue([{ id: 15 }]);
		const { nql } = createMutationBindingTag(execute, undefined, hooks);
		const program = nql<{
			id: number;
		}>`insert into users set name = ${'first'} | select id | bind b
update users set name = ${'second'} where id in (b) | select id`;

		await program.all();
		const dumped = program.dump() as MutationDump;
		(dumped.intent as unknown as { set: Record<string, { value: unknown }> })
			.set.name!.value = 'modified';
		await program.all();

		const sent = execute.mock.calls.map(([query]) => query.parameters);
		expect(sent).toEqual([
			['first+h'],
			[15, 'second+h'],
			['first+h'],
			[15, 'second+h'],
		]);
		const update =
			'WITH b(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL VALUES (CAST($1 AS integer))) UPDATE users SET name = $2 WHERE users.id = ANY (SELECT b_subq_0.id FROM b AS b_subq_0) RETURNING users.id AS id';
		expect(execute.mock.calls[1]?.[0].sql).toBe(update);
		expect(execute.mock.calls[3]?.[0].sql).toBe(update);
	});

	it('keeps nested mutation RETURNING snapshots isolated from afterMutation hooks', async () => {
		const returnedProfile = {
			status: 'original',
			details: { archived: false },
		};
		const afterMutation = vi.fn(
			(_ctx, rows: Array<{ profile: typeof returnedProfile }>) => {
				rows[0]!.profile.status = 'mutated';
				rows[0]!.profile.details.archived = true;
				return rows;
			},
		);
		const hooks = getHookStore(
			createHookManager().afterMutation(afterMutation as never),
		);
		const execute = vi
			.fn()
			.mockResolvedValueOnce([{ profile: returnedProfile }])
			.mockResolvedValueOnce([{ profile: { status: 'from-query' } }]);
		const { nql } = createMutationBindingTag(execute, undefined, hooks);

		await nql<{
			profile: typeof returnedProfile;
		}>`update posts set title = ${'Touched'} where id = ${1} | select profile | bind touched
posts | where profile in (touched) | select profile`.all();

		expect(afterMutation).toHaveBeenCalledOnce();
		expect(returnedProfile).toEqual({
			status: 'mutated',
			details: { archived: true },
		});
		// The snapshot is rebound as the JSON text of the values returned (#1171).
		expect(execute.mock.calls[1]?.[0].parameters).toEqual([
			'{"status":"original","details":{"archived":false}}',
		]);
	});

	it('isolates plain mutation RETURNING snapshots while preserving custom scalar conversion', async () => {
		class V extends Array<number> {
			constructor(values: readonly number[]) {
				super();
				this.push(...values);
			}

			toPostgres(): string {
				return `[${this.join(',')}]`;
			}
		}

		const returnedProfile = {
			status: 'original',
			details: { archived: false },
		};
		const returnedEmbedding = new CustomVectorScalar([0.1, 0.2, 0.3]);
		const returnedEmbedding2 = new V([0.4]);
		const afterMutation = vi.fn(
			(
				_ctx,
				rows: Array<{
					profile: typeof returnedProfile;
					embedding: CustomVectorScalar;
					embedding2: V;
				}>,
			) => {
				rows[0]!.profile.status = 'mutated';
				rows[0]!.profile.details.archived = true;
				return rows;
			},
		);
		const hooks = getHookStore(
			createHookManager().afterMutation(afterMutation as never),
		);
		const execute = vi
			.fn()
			.mockResolvedValueOnce([
				{
					profile: returnedProfile,
					embedding: returnedEmbedding,
					embedding2: returnedEmbedding2,
				},
			])
			.mockResolvedValueOnce([
				{
					profile: { status: 'from-query' },
					embedding: returnedEmbedding,
					embedding2: returnedEmbedding2,
				},
			]);
		const { nql } = createMutationBindingTag(execute, undefined, hooks);

		await nql<{
			profile: typeof returnedProfile;
			embedding: CustomVectorScalar;
			embedding2: V;
		}>`update posts set title = ${'Touched'} where id = ${1} | select profile, embedding, embedding2 | bind touched
touched | select profile, embedding, embedding2`.all();

		expect(afterMutation).toHaveBeenCalledOnce();
		expect(returnedProfile).toEqual({
			status: 'mutated',
			details: { archived: true },
		});
		const parameters = execute.mock.calls[1]?.[0].parameters ?? [];
		expect(parameters[0]).toBe(
			'{"status":"original","details":{"archived":false}}',
		);
		expect(parameters[1]).toBeInstanceOf(CustomVectorScalar);
		expect((parameters[1] as CustomVectorScalar).toPostgres()).toBe(
			'[0.1,0.2,0.3]',
		);
		expect(parameters[2]).toStrictEqual(returnedEmbedding2);
		expect(Object.is(parameters[2], returnedEmbedding2)).toBe(false);
		expect(parameters[2]).toBeInstanceOf(V);
		expect(Object.getPrototypeOf(parameters[2])).toBe(V.prototype);
		expect(Object.getPrototypeOf(parameters[2])).not.toBe(Array.prototype);
		expect((parameters[2] as V).toPostgres()).toBe('[0.4]');
	});

	it('preserves enumerable __proto__ JSON keys without polluting snapshot prototypes', async () => {
		const returnedProfile = JSON.parse(
			'{"__proto__":{"polluted":true},"status":"original","details":{"archived":false}}',
		) as Record<string, unknown>;
		const afterMutation = vi.fn(
			(_ctx, rows: Array<{ profile: Record<string, unknown> }>) => {
				rows[0]!.profile.status = 'mutated';
				(rows[0]!.profile.details as Record<string, unknown>).archived = true;
				// biome-ignore lint/suspicious/noProto: testing __proto__ prototype-pollution handling — mutating the own __proto__ key from JSON.parse, not the prototype link
				(rows[0]!.profile.__proto__ as Record<string, unknown>).polluted =
					'mutated';
				return rows;
			},
		);
		const hooks = getHookStore(
			createHookManager().afterMutation(afterMutation as never),
		);
		const execute = vi
			.fn()
			.mockResolvedValueOnce([{ profile: returnedProfile }])
			.mockResolvedValueOnce([{ profile: { status: 'from-query' } }]);
		const { nql } = createMutationBindingTag(execute, undefined, hooks);

		await nql<{
			profile: Record<string, unknown>;
		}>`update posts set title = ${'Touched'} where id = ${1} | select profile | bind touched
touched | select profile`.all();

		expect(afterMutation).toHaveBeenCalledOnce();
		expect(returnedProfile.status).toBe('mutated');
		expect((returnedProfile.details as Record<string, unknown>).archived).toBe(
			true,
		);
		expect(
			// biome-ignore lint/suspicious/noProto: testing __proto__ prototype-pollution handling — asserting the own __proto__ key survives untouched
			(returnedProfile.__proto__ as Record<string, unknown>).polluted,
		).toBe('mutated');

		// The snapshot is rebound as JSON text that keeps the own __proto__ key (#1171).
		expect(execute.mock.calls[1]?.[0].parameters[0]).toBe(
			'{"__proto__":{"polluted":true},"status":"original","details":{"archived":false}}',
		);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});

	it('executes unreferenced mutation bindings but omits their CTE from later statements', async () => {
		const execute = vi
			.fn()
			.mockResolvedValueOnce([{ id: 21 }])
			.mockResolvedValueOnce([{ id: 22 }])
			.mockResolvedValueOnce([{ id: 22 }]);
		const { adapter, nql } = createMutationBindingTag(execute);

		const program = nql<{
			id: number;
		}>`insert into users set name = ${'Alice'} | select id | bind first_user
insert into users set name = ${'Bob'} | select id | bind second_user
update users set active = ${true} where id in (second_user) | select id`;
		const dump = program.dump() as MutationDump;
		const rows = await program.all();

		expect(rows).toEqual([{ id: 22 }]);
		expect(adapter.transaction).toHaveBeenCalledOnce();
		expect(execute).toHaveBeenCalledTimes(3);
		expect(dump.sequence).toHaveLength(3);
		expect(dump.sequence?.map((step) => step.bindName)).toEqual([
			'first_user',
			'second_user',
			undefined,
		]);
		const finalSql = execute.mock.calls[2]?.[0].sql ?? '';
		expect(finalSql).toContain(
			'WITH second_user(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL VALUES (CAST($1 AS integer)))',
		);
		expect(finalSql).not.toContain('first_user');
		expect(execute.mock.calls[2]?.[0].parameters).toEqual([22, true]);
	});

	it('does not trip the runtime binding parameter cap for unreferenced mutation bindings', async () => {
		const unusedRows = Array.from({ length: 32_001 }, (_, id) => ({ id }));
		const execute = vi
			.fn()
			.mockResolvedValueOnce(unusedRows)
			.mockResolvedValueOnce([{ id: 33 }])
			.mockResolvedValueOnce([{ id: 33 }]);
		const { adapter, nql } = createMutationBindingTag(execute);

		const rows = await nql<{
			id: number;
		}>`insert into users set name = ${'unused'} | select id | bind unused_users
insert into users set name = ${'kept'} | select id | bind kept_user
users | where id in (kept_user) | select id`.all();

		expect(rows).toEqual([{ id: 33 }]);
		expect(adapter.transaction).toHaveBeenCalledOnce();
		expect(execute).toHaveBeenCalledTimes(3);
		const finalSql = execute.mock.calls[2]?.[0].sql ?? '';
		expect(finalSql).toContain('kept_user(id) AS (');
		expect(finalSql).not.toContain('unused_users');
		expect(execute.mock.calls[2]?.[0].parameters).toEqual([33]);
	});

	it('fails loud when a referenced read snapshot exceeds the runtime binding parameter cap', async () => {
		const oversizedRows = Array.from({ length: 32_001 }, (_, id) => ({ id }));
		const execute = vi
			.fn()
			.mockResolvedValueOnce(oversizedRows)
			.mockResolvedValueOnce([{ id: 34 }]);
		const { nql } = createMutationBindingTag(execute);

		await expect(
			nql<{ id: number }>`users | select id | bind too_many_users
insert into users set name = ${'kept'} | select id | bind kept_user
too_many_users | select id`.all(),
		).rejects.toThrow(
			"NQL runtime binding 'too_many_users' would materialize 32001 VALUES parameters",
		);

		expect(execute).toHaveBeenCalledTimes(2);
	});

	it('emits transitive binding dependencies in dependency order only', async () => {
		const execute = vi
			.fn()
			.mockResolvedValueOnce([{ id: 40 }])
			.mockResolvedValueOnce([{ id: 41 }])
			.mockResolvedValueOnce([{ id: 41 }]);
		const { nql } = createMutationBindingTag(execute);

		await nql<{
			id: number;
		}>`insert into users set name = ${'unused'} | select id | bind unused_user
insert into users set name = ${'Alice'} | select id | bind new_user
new_user | select id | bind new_user_ids
users | where id in (new_user_ids) | select id`.all();

		const finalSql = execute.mock.calls[2]?.[0].sql ?? '';
		const newUserIndex = finalSql.indexOf('new_user(id) AS (');
		const newUserIdsIndex = finalSql.indexOf('new_user_ids');
		expect(newUserIndex).toBeGreaterThanOrEqual(0);
		expect(newUserIdsIndex).toBeGreaterThan(newUserIndex);
		expect(finalSql).not.toContain('unused_user');
		expect(execute.mock.calls[2]?.[0].parameters).toEqual([41]);
	});

	it('executes a final bound mutation exactly once', async () => {
		const execute = vi.fn().mockResolvedValueOnce([{ id: 31 }]);
		const { adapter, nql } = createMutationBindingTag(execute);

		const program = nql<{
			id: number;
		}>`users | where active = ${false} | select id | bind inactive_users
update users set active = ${true} where id in (inactive_users) | select id | bind touched_users`;
		const dump = program.dump() as MutationDump;
		const rows = await program.all();

		expect(rows).toEqual([{ id: 31 }]);
		expect(adapter.transaction).toHaveBeenCalledOnce();
		expect(execute).toHaveBeenCalledOnce();
		expect(dump.sequence).toHaveLength(2);
		expect(dump.sequence?.[1]).toMatchObject({
			kind: 'mutation',
			bindName: 'touched_users',
		});
	});

	it('accepts logical mutation RETURNING rows for a snake_case binding', async () => {
		const afterMutation = vi.fn((_ctx, rows: unknown[]) => rows);
		const hooks = getHookStore(
			createHookManager().afterMutation(afterMutation as never),
		);
		const execute = vi
			.fn()
			.mockResolvedValueOnce([{ authorId: 7 }])
			.mockResolvedValueOnce([{ authorId: 7 }]);
		const { nql } = createMutationBindingTag(execute, undefined, hooks, {
			dbCasing: 'snake_case',
		});

		const rows = await nql<{
			authorId: number;
		}>`update posts set title = ${'Touched'} where id = ${1} | select authorId | bind touched
posts | where authorId in (touched) | select authorId`.all();

		expect(rows).toEqual([{ authorId: 7 }]);
		expect(afterMutation).toHaveBeenCalledOnce();
		expect(afterMutation.mock.calls[0]?.[1]).toEqual([{ authorId: 7 }]);
		expect(execute).toHaveBeenCalledTimes(2);
		expect(execute.mock.calls[1]?.[0].parameters).toEqual([7]);
	});

	it('materializes identity-cased mutation RETURNING rows to logical binding columns', async () => {
		const execute = vi
			.fn()
			.mockResolvedValueOnce([{ authorId: 8 }])
			.mockResolvedValueOnce([{ authorId: 8 }]);
		const { nql } = createMutationBindingTag(execute, undefined, undefined, {
			dbCasing: 'camelCase',
		});

		const rows = await nql<{
			authorId: number;
		}>`update posts set title = ${'Touched'} where id = ${1} | select authorId | bind touched
posts | where authorId in (touched) | select authorId`.all();

		expect(rows).toEqual([{ authorId: 8 }]);
		expect(execute).toHaveBeenCalledTimes(2);
		expect(execute.mock.calls[1]?.[0].parameters).toEqual([8]);
	});

	it.each([
		['snake_case', 'authorId', 'authorId'],
		['snake_case', 'author_id', 'authorId'],
		['preserve', 'authorId', 'authorId'],
		['preserve', 'author_id', 'authorId'],
	] as const)(
		'materializes %s mutation binding projected as %s through its query-local CTE column %s',
		async (dbCasing, projectedColumn, expectedCteColumn) => {
			await expectAuthorBindingProjectionMaterializes(
				dbCasing,
				projectedColumn,
				expectedCteColumn,
			);
		},
	);

	it('fails loud when a mutation RETURNING row lacks the projected logical column', async () => {
		const execute = vi.fn().mockResolvedValueOnce([{ title: 'Touched' }]);
		const { nql } = createMutationBindingTag(execute, undefined, undefined, {
			dbCasing: 'snake_case',
		});

		await expect(
			nql`update posts set title = ${'Touched'} where id = ${1} | select authorId | bind touched
posts | where authorId in (touched) | select authorId`.all(),
		).rejects.toThrow(
			"NQL mutation binding 'touched' returned a row without projected column 'authorId'.",
		);
		expect(execute).toHaveBeenCalledOnce();
	});

	it('fails loud when a mutation binding projects an unknown column spelling', async () => {
		const execute = vi.fn();
		const { nql } = createMutationBindingTag(execute, undefined, undefined, {
			dbCasing: 'snake_case',
		});

		await expect(
			nql`update posts set title = ${'Touched'} where id = ${1} | select author_uuid | bind touched
posts | where authorId in (touched) | select authorId`.all(),
		).rejects.toThrow("Column 'author_uuid' does not exist on table 'posts'.");
		expect(execute).not.toHaveBeenCalled();
	});

	it('rolls back the whole tag program when a later mutation fails', async () => {
		const events: string[] = [];
		const execute = vi
			.fn()
			.mockResolvedValueOnce([{ id: 13 }])
			.mockRejectedValueOnce(new Error('update failed'));
		const transaction = vi.fn();
		const { nql } = createMutationBindingTag(execute, transaction);
		transaction.mockImplementation(async (fn) => {
			events.push('begin');
			const adapter = createPgCompileOnlyAdapter() as unknown as Adapter;
			adapter.execute = executeRows(execute);
			adapter.executeWithMeta = executeWithMetaFromRows(execute);
			adapter.transaction = transaction as Adapter['transaction'];
			markExecutionAvailable(adapter);
			try {
				const result = await fn(adapter);
				events.push('commit');
				return result;
			} catch (error) {
				events.push('rollback');
				throw error;
			}
		});

		await expect(
			nql`insert into users set name = ${'Alice'} | select id | bind new_user
update users set active = ${true} where id in (new_user) | select id`.all(),
		).rejects.toThrow('update failed');

		expect(events).toEqual(['begin', 'rollback']);
		expect(execute).toHaveBeenCalledTimes(2);
	});

	it('runs per-mutation hooks in statement order inside the transaction', async () => {
		const events: string[] = [];
		const hooks = getHookStore(
			createHookManager()
				.beforeMutation((ctx) => {
					events.push(`before:${ctx.operation}:${ctx.inTransaction}`);
					return ctx;
				})
				.afterMutation((ctx, rows) => {
					events.push(
						`after:${ctx.operation}:${ctx.inTransaction}:${rows.length}`,
					);
					return rows;
				}),
		);
		const execute = vi
			.fn()
			.mockResolvedValueOnce([{ id: 14 }])
			.mockResolvedValueOnce([{ id: 14 }]);
		const { nql } = createMutationBindingTag(execute, undefined, hooks);

		await nql`insert into users set name = ${'Alice'} | select id | bind new_user
update users set active = ${true} where id in (new_user) | select id`.all();

		expect(events).toEqual([
			'before:insert:true',
			'after:insert:true:1',
			'before:update:true',
			'after:update:true:1',
		]);
	});

	it('keeps inTransaction at its pre-branch seventh argument position', async () => {
		const transactionStates: (boolean | undefined)[] = [];
		const hooks = getHookStore(
			createHookManager().beforeMutation((ctx) => {
				transactionStates.push(ctx.inTransaction);
				return ctx;
			}),
		);
		const execute = vi.fn().mockResolvedValueOnce([{ id: 15 }]);
		const { nql } = createMutationBindingTag(
			execute,
			undefined,
			hooks,
			{},
			true,
		);

		await nql`insert into users set name = ${'Alice'} | select id`.all();

		expect(transactionStates).toEqual([true]);
	});

	it('fails loud for mutation bind without RETURNING', () => {
		const { nql } = createBindingTag();

		expect(() => {
			nql`insert into users set name = ${'Alice'} | bind new_user
users | select id`.dump();
		}).toThrow(/must include a `returning` clause/);
	});

	it('fails loud when a later statement references a non-projected mutation binding column', () => {
		const { nql } = createBindingTag();

		expect(() => {
			nql`insert into users set name = ${'Alice'} | select id | bind new_user
new_user | select name`.dump();
		}).toThrow(/Column 'name' is not projected by NQL binding 'new_user'/);
	});

	it('dump() exposes a compile-only sequence for mutation bindings without executing', () => {
		const execute = vi.fn(async () => [{ id: 14 }]);
		const { adapter, nql } = createMutationBindingTag(execute);

		const dump =
			nql`insert into users set name = ${'Alice'} | select id | bind new_user
update users set active = ${true} where id in (new_user) | select id`.dump() as MutationDump;

		expect(adapter.execute).not.toHaveBeenCalled();
		expect(dump.sequence).toEqual([
			{
				kind: 'mutation',
				bindName: 'new_user',
				sql: 'INSERT INTO users (name) VALUES ($1) RETURNING users.id AS id',
				params: ['Alice'],
			},
			{
				kind: 'mutation',
				sql: 'WITH new_user(id) AS (SELECT NULL::integer AS id WHERE false) UPDATE users SET active = $1 WHERE users.id = ANY (SELECT new_user_subq_0.id FROM new_user AS new_user_subq_0) RETURNING users.id AS id',
				params: [true],
			},
		]);
		expect(dump.sequence?.[1]?.sql).not.toMatch(
			/WITH new_user\s+as\s+\(\s*insert/i,
		);
		expect(dump.sql).toBe(dump.sequence?.[1]?.sql);
		expect(dump.params).toEqual([true]);
		expect(dump.intent).toMatchObject({ type: 'update', table: 'users' });
		expect(dump.meta?.compiledAt).toBeInstanceOf(Date);
	});

	it('dump() emits table-derived empty bindings for shorthand schema columns without originalDbType', () => {
		const execute = vi.fn(async () => [{ title: 'Touched' }]);
		const { nql } = createMutationBindingTag(execute);

		const dump =
			nql`update posts set title = ${'Touched'} where id = ${1} | select title | bind touched
posts | where title in (touched) | select title`.dump();

		expect(dump.sequence).toHaveLength(2);
		expect(dump.sequence?.[1]?.sql).toContain(
			'WITH touched(title) AS (SELECT NULL::text AS title WHERE false)',
		);
		expect(dump.sequence?.[1]?.sql).not.toContain('VALUES (NULL)');
	});
});
