import {
	and,
	caseWhen,
	createOrm,
	eq,
	exists,
	fn,
	literal,
	manyToMany,
	not,
	notExists,
	or,
	ref,
	schema,
	some,
} from '@dbsp/core';
import type { ModelIR, RelationIR, WhereIntent } from '@dbsp/types';
import { NotYetSupportedError } from '@dbsp/types';
import { expect, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

const base = schema({
	posts: { id: { type: 'integer', primaryKey: true } },
	tags: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		postId: 'integer',
	},
	postTags: { postId: 'integer', tagId: 'integer' },
}).model;
const relation: RelationIR = {
	name: 'tags',
	source: 'posts',
	target: 'tags',
	type: 'belongsToMany',
	through: 'postTags',
	foreignKey: 'postId',
	otherKey: 'tagId',
	cardinality: 'many',
	optionality: 'optional',
	includeStrategy: 'auto',
	joinDefault: 'auto',
};
const relations = new Map([
	['posts.tags', relation],
	[
		'posts.posts',
		{ ...relation, name: 'posts', target: 'posts', type: 'hasMany' as const },
	],
]);
const model: ModelIR = {
	...base,
	getTable: (name) => base.getTable(name),
	isAmbiguous: (source, target) => base.isAmbiguous(source, target),
	relations,
	getRelation: (name) => relations.get(name),
	getRelationsFrom: (source) =>
		[...relations.values()].filter((r) => r.source === source),
	getRelationsTo: (target) =>
		[...relations.values()].filter((r) => r.target === target),
};
const orm = createOrm({
	model,
	adapter: createPgCompileOnlyAdapter({ model }),
});
const forms = [
	'exists',
	'notExists',
	'some',
	'every',
	'none',
	'relationFilter',
] as const;
for (const form of forms) {
	const predicate: WhereIntent =
		form === 'exists' || form === 'notExists'
			? (form === 'exists' ? exists : notExists)('tags', {
					where: eq('name', 'admin'),
				})
			: {
					kind: 'relationFilter',
					relation: 'tags',
					where: eq('name', 'admin'),
					mode: form === 'relationFilter' ? 'some' : form,
				};
	const refusal = new NotYetSupportedError(
		`many-to-many traversal ${predicate.kind}('tags')`,
		'WHERE condition',
		787,
	);
	for (const [route, wrap] of [
		['direct', (p: WhereIntent) => p],
		['legacy dotted', (p: WhereIntent) => and(p, eq('posts.id', 1))],
		['logical', (p: WhereIntent) => not(or(eq('id', 1), p))],
	] as const) {
		it(`${form} refuses ${route} root lowering`, () => {
			expect(() =>
				orm.select('posts').where(wrap(predicate)).dump(),
			).toThrowError(refusal);
		});
	}
}
it('refuses a path containing a many-to-many hop', () => {
	expect(() =>
		orm
			.select('posts')
			.where({
				kind: 'relationFilter',
				relation: ['posts', 'tags'],
				where: eq('name', 'admin'),
				mode: 'some',
			})
			.dump(),
	).toThrowError(
		new NotYetSupportedError(
			"many-to-many traversal relationFilter('posts.tags')",
			'WHERE condition',
			787,
		),
	);
});
it('types the many-to-many refusal in HAVING, CASE WHEN, FILTER and mutation WHERE', () => {
	const refusal = (position: string) =>
		new NotYetSupportedError(
			"many-to-many traversal exists('tags')",
			`${position} condition`,
			787,
		);
	expect(() =>
		orm.select('posts').groupBy(['id']).having(exists('tags')).dump(),
	).toThrowError(NotYetSupportedError);
	expect(() =>
		orm.select('posts').groupBy(['id']).having(exists('tags')).dump(),
	).toThrowError(refusal('HAVING'));
	expect(() =>
		orm
			.select('posts')
			.columns([
				caseWhen(exists('tags'), literal('y')).else(literal('n')).as('t'),
			])
			.dump(),
	).toThrowError(refusal('CASE WHEN'));
	expect(() =>
		orm
			.select('posts')
			.columns([fn('count', '*').filter(exists('tags')).as('n')])
			.dump(),
	).toThrowError(refusal('FILTER'));
	expect(() =>
		orm.update('posts').set({ id: 2 }).where(exists('tags')).dump(),
	).toThrowError(refusal('WHERE'));
});

const id = { type: 'integer', primaryKey: true } as const;
const homonym = schema(
	{
		users: { id },
		posts: { id, userId: ref('users', { as: 'user', inverse: 'posts' }) },
		comments: { id, postId: ref('posts', { as: 'post', inverse: 'comments' }) },
		tags: { id, postId: ref('posts', { as: 'post', inverse: 'tags' }) },
		labels: { id },
		commentLabels: {
			commentId: ref('comments', { as: 'comment', inverse: 'links' }),
			labelId: ref('labels', { as: 'label', inverse: 'links' }),
		},
	},
	undefined,
	{
		relations: {
			comments: {
				tags: manyToMany('labels', {
					through: 'commentLabels',
					sourceForeignKey: ['commentId'],
					targetForeignKey: ['labelId'],
					inverse: 'comments',
				}),
			},
		},
	},
);

it('reads the relation core resolved when another table declares its name many-to-many', () => {
	const db = createOrm({
		schema: homonym,
		adapter: createPgCompileOnlyAdapter(),
	});
	// biome-ignore lint/suspicious/noExplicitAny: inverse relations are not typed on the table ref
	const users = db.tables.users as any;
	// The innermost relation is the tags of the enclosing post, not of the comment.
	// biome-ignore lint/suspicious/noExplicitAny: see above
	const condition = some(users.posts, (p: any) =>
		// biome-ignore lint/suspicious/noExplicitAny: see above
		some(p.comments, () => some(p.tags, (t: any) => eq(t.id, 1))),
	);
	const { sql, params } = db
		.select('users')
		.columns(['id'])
		.groupBy(['id'])
		.having(condition)
		.dump();
	expect(sql).toBe(
		'SELECT users.id FROM users GROUP BY users.id HAVING EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0."userId" AND EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_exists_0.id = comments_exists_1."postId" AND EXISTS (SELECT 1 FROM tags AS tags_exists_2 WHERE posts_exists_0.id = tags_exists_2."postId" AND tags_exists_2.id = $1)))',
	);
	expect(params).toEqual([1]);
});

it('still refuses a many-to-many relation in the same HAVING position', () => {
	const db = createOrm({
		schema: homonym,
		adapter: createPgCompileOnlyAdapter(),
	});
	expect(() =>
		db
			.select('users')
			.columns(['id'])
			.groupBy(['id'])
			.having(exists('posts.comments.tags'))
			.dump(),
	).toThrow(
		new NotYetSupportedError(
			"many-to-many traversal exists('posts.comments.tags')",
			'HAVING condition',
			787,
		),
	);
});
