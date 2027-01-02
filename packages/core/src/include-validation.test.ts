import { describe, expect, it } from 'vitest';
import { ref, schema } from './dx/schema.js';
import { plan, selectIncludeStrategy } from './planner.js';

const model = schema({
	users: { id: { type: 'integer', primaryKey: true } },
	posts: {
		id: { type: 'integer', primaryKey: true },
		userId: ref('users', { inverse: 'posts' }),
	},
	comments: {
		id: { type: 'integer' },
		postId: ref('posts', { inverse: 'comments' }),
		authorId: ref('profiles', { as: 'author' }),
		editorId: ref('profiles', { as: 'editor' }),
	},
	profiles: { id: { type: 'integer', primaryKey: true } },
	secrets: {
		id: { type: 'integer', primaryKey: true },
		userId: ref('users', { inverse: 'foo_b_ar' }),
	},
	publics: {
		id: { type: 'integer', primaryKey: true },
		userId: ref('users', { inverse: 'foo_bAr' }),
	},
}).model;

function exactError(fn: () => unknown, message: string) {
	let error: unknown;
	try {
		fn();
	} catch (caught) {
		error = caught;
	}
	expect(error).toBeInstanceOf(Error);
	expect((error as Error).message).toBe(message);
	return error;
}

describe('include validation regressions', () => {
	it('names the nested path for camelCase collisions too', () => {
		const collisionModel = Object.assign(Object.create(model) as typeof model, {
			getRelationsFrom: (table: string) =>
				table === 'comments'
					? model
							.getRelationsFrom(table)
							.filter((r) => r.target === 'profiles')
							.map((r, i) => ({ ...r, name: i === 0 ? 'foo_b_ar' : 'foo_bAr' }))
					: model.getRelationsFrom(table),
		});
		exactError(
			() =>
				plan(
					{
						type: 'select',
						from: 'users',
						include: [
							{
								relation: 'posts',
								include: [
									{ relation: 'comments', include: [{ relation: 'fooBAr' }] },
								],
							},
						],
					},
					collisionModel,
					{ adapter: { resolveIncludeStrategy: selectIncludeStrategy } },
				),
			"include('posts.comments.fooBAr'): 'fooBAr' is not a relation of table 'comments'. One of its relations may be meant: 'foo_b_ar' (authorId -> profiles), 'foo_bAr' (editorId -> profiles).",
		);
	});

	it('refuses camelCase collisions rather than selecting the first relation', () => {
		exactError(
			() =>
				plan(
					{ type: 'select', from: 'users', include: [{ relation: 'fooBAr' }] },
					model,
				),
			"include('fooBAr'): 'fooBAr' is not a relation of table 'users'. One of its relations may be meant: 'foo_b_ar' (secrets.userId), 'foo_bAr' (publics.userId), 'posts' (posts.userId).",
		);
	});
	it('refuses unknown nested order fields before checking total order', () => {
		exactError(
			() =>
				plan(
					{
						type: 'select',
						from: 'users',
						include: [
							{
								relation: 'posts',
								include: [
									{
										relation: 'comments',
										limit: 1,
										orderBy: [{ field: 'missing', direction: 'asc' }],
									},
								],
							},
						],
					},
					model,
					{ adapter: { resolveIncludeStrategy: selectIncludeStrategy } },
				),
			'Include posts.comments orderBy field "missing" is not a column of target table "comments"',
		);
	});
	it('names the full three-level path and the relations to that table', () => {
		const error = exactError(
			() =>
				plan(
					{
						type: 'select',
						from: 'users',
						include: [
							{
								relation: 'posts',
								include: [
									{
										relation: 'comments',
										include: [{ relation: 'profiles' }],
									},
								],
							},
						],
					},
					model,
					{ adapter: { resolveIncludeStrategy: selectIncludeStrategy } },
				),
			"include('posts.comments.profiles'): 'profiles' is not a relation of table 'comments'. One of its relations may be meant: 'author' (authorId -> profiles), 'editor' (editorId -> profiles), 'post' (postId -> posts).",
		);
		expect(error).toMatchObject({
			table: 'comments',
			requested: 'profiles',
			available: ['post', 'author', 'editor'],
		});
	});
});
