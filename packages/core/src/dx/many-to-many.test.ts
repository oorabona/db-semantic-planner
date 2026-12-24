import { NotYetSupportedError } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import { plan } from '../planner.js';
import { exists } from './filters.js';
import { createOrm } from './orm.js';
import {
	manyToMany,
	ref,
	type SchemaDefinition,
	type SchemaOptions,
	SchemaValidationError,
	schema,
} from './schema.js';
import { RELATION_META } from './table-ref.js';
import { createMockAdapter } from './test-utils.js';

const definition: SchemaDefinition = {
	posts: { id: 'integer' },
	tags: { id: 'integer', name: 'text' },
	postTags: { postId: ref('posts'), tagId: ref('tags') },
};
const options = (
	source = 'posts',
	name = 'tags',
	target = 'tags',
	through = 'postTags',
	inverse = 'posts',
	sourceForeignKey = ['postId'],
	targetForeignKey = ['tagId'],
): SchemaOptions => ({
	relations: {
		[source]: {
			[name]: manyToMany(target, {
				through,
				inverse,
				sourceForeignKey,
				targetForeignKey,
			}),
		},
	},
});
it('emits exact forward and inverse declarations', () => {
	const model = schema(definition, undefined, options()).model;
	const common = {
		type: 'belongsToMany',
		through: 'postTags',
		cardinality: 'many',
		optionality: 'optional',
		includeStrategy: 'auto',
		joinDefault: 'auto',
	};
	expect(model.getRelation('posts.tags')).toEqual({
		...common,
		name: 'tags',
		source: 'posts',
		target: 'tags',
		foreignKey: ['postId'],
		otherKey: ['tagId'],
		throughSourceKey: ['postId'],
		throughTargetKey: ['tagId'],
		sourceKey: ['id'],
		targetKey: ['id'],
	});
	expect(model.getRelation('tags.posts')).toEqual({
		...common,
		name: 'posts',
		source: 'tags',
		target: 'posts',
		foreignKey: ['tagId'],
		otherKey: ['postId'],
		throughSourceKey: ['tagId'],
		throughTargetKey: ['postId'],
		sourceKey: ['id'],
		targetKey: ['id'],
	});
});

it('keeps both declared many-to-many names reachable on both maps in each order', () => {
	for (const input of [
		definition,
		Object.fromEntries(Object.entries(definition).reverse()),
	]) {
		const db = schema(
			input,
			undefined,
			options('posts', 'linkedTags', 'tags', 'postTags', 'taggedPosts'),
		);
		const orm = createOrm({ schema: db, adapter: createMockAdapter() });
		for (const tables of [db.tables, orm.tables]) {
			const posts: object = Reflect.get(tables, 'posts') ?? {};
			const tags: object = Reflect.get(tables, 'tags') ?? {};
			expect(Reflect.get(posts, 'linkedTags')?.[RELATION_META]).toEqual({
				target: 'tags',
				type: 'hasMany',
			});
			expect(Reflect.get(tags, 'taggedPosts')?.[RELATION_META]).toEqual({
				target: 'posts',
				type: 'hasMany',
			});
		}
	}
});

it('refuses a declared many-to-many name shared by a derived table-name inverse', () => {
	const input = {
		...definition,
		posts: {
			id: { type: 'integer', primaryKey: true, unique: true },
			region: { type: 'integer', primaryKey: true },
		},
		archives: { postId: 'integer', region: 'integer' },
	} as const;
	const build = () =>
		schema(
			input,
			{
				archives: {
					foreignKeys: [
						ref('posts', {
							columns: ['postId', 'region'],
							references: ['id', 'region'],
						}),
					],
				},
			},
			options('posts', 'archives'),
		);
	expect(build).toThrow(SchemaValidationError);
	expect(build).toThrow(
		/"posts"\."archives".*collides with another relation name/,
	);
	expect(build).toThrow(
		/constraint foreign key.*\(derived\).*many-to-many.*\(declared\)/,
	);
});

it.each([
	['posts', 'postId', 'tags'],
	['tags', 'tagId', 'posts'],
])(
	'refuses a declared inverse shared by a many-to-many name on %s',
	(table, column, alias) => {
		const input = {
			...definition,
			watched: { id: 'integer', [column]: ref(table, { inverse: alias }) },
		} as const;
		const build = () => schema(input, undefined, options());
		expect(build).toThrow(SchemaValidationError);
		expect(build).toThrow(`relation name "${table}"."${alias}"`);
		expect(build).toThrow(`"watched"."${column}"`);
		expect(build).toThrow('many-to-many');
	},
);

it('refuses a many-to-many inverse that shares a DDL helper name', () => {
	const build = () =>
		schema(
			definition,
			undefined,
			options('posts', 'tags', 'tags', 'postTags', 'truncate'),
		);
	expect(build).toThrow(SchemaValidationError);
	expect(build).toThrow(/"tags"\."truncate".*many-to-many/i);
});
for (const [name, opts, message] of [
	['unknown source', options('missing'), "unknown source table 'missing'"],
	[
		'unknown target',
		options('posts', 'tags', 'missing'),
		"unknown target table 'missing'",
	],
	[
		'unknown junction',
		options('posts', 'tags', 'tags', 'missing'),
		"unknown junction table 'missing'",
	],
	[
		'wrong foreign key',
		options('posts', 'tags', 'tags', 'postTags', 'posts', ['tagId']),
		'not a declared foreign key',
	],
	[
		'arity mismatch',
		options('posts', 'tags', 'tags', 'postTags', 'posts', []),
		'arity mismatch',
	],
	[
		'column collision',
		options('posts', 'id'),
		'relation name "posts"."id": collides',
	],
	[
		'inverse collision',
		options('posts', 'tags', 'tags', 'postTags', 'name'),
		'relation name "tags"."name": collides',
	],
	['relation collision', options('posts', 'post_postTags'), 'collides'],
] as const)
	it(`rejects ${name} by name`, () => {
		const build = () => schema(definition, undefined, opts);
		expect(build).toThrow(SchemaValidationError);
		expect(build).toThrow(message);
	});
it('rejects a junction without pair uniqueness', () => {
	expect(() =>
		schema(
			{
				...definition,
				postTags: { id: 'integer', postId: ref('posts'), tagId: ref('tags') },
			},
			undefined,
			options(),
		),
	).toThrow(
		"junction 'postTags' foreign keys are not covered by a primary key or unique constraint",
	);
});
it('accepts a junction with an explicit unique index', () => {
	expect(
		schema(
			{
				...definition,
				postTags: { id: 'integer', postId: ref('posts'), tagId: ref('tags') },
			},
			{
				postTags: { indexes: [{ columns: ['postId', 'tagId'], unique: true }] },
			},
			options(),
		).model.getRelation('posts.tags')?.type,
	).toBe('belongsToMany');
});
it('refuses every include strategy at planning', () => {
	const model = schema(definition, undefined, options()).model;
	for (const strategy of [
		'auto',
		'join',
		'json_agg',
		'lateral',
		'cte',
		'flat',
	] as const)
		expect(() =>
			plan(
				{
					type: 'select',
					from: 'posts',
					include: [
						{
							relation: 'tags',
							...(strategy === 'flat' ? { strategy: 'flat' as const } : {}),
						},
					],
				},
				model,
				{ defaultIncludeStrategy: strategy === 'flat' ? 'auto' : strategy },
			),
		).toThrow(
			new NotYetSupportedError(
				"many-to-many traversal 'posts.tags'",
				'include',
				787,
			),
		);
});
it('refuses a relation join at planning', () => {
	const model = schema(definition, undefined, options()).model;
	expect(() =>
		plan(
			{
				type: 'select',
				from: 'posts',
				joins: [{ relation: 'tags', type: 'inner' }],
			},
			model,
		),
	).toThrow(
		new NotYetSupportedError(
			"many-to-many traversal 'posts.tags'",
			'join',
			787,
		),
	);
});
it('retains ordered composite referenced keys on both directions', () => {
	const model = schema(
		{
			posts: {
				tenant: { type: 'integer', primaryKey: true },
				code: { type: 'text', primaryKey: true },
			},
			tags: {
				tenant: { type: 'integer', primaryKey: true },
				code: { type: 'text', primaryKey: true },
			},
			postTags: { tenant: 'integer', post: 'text', tag: 'text' },
		},
		{
			postTags: {
				foreignKeys: [
					ref('posts', {
						columns: ['tenant', 'post'],
						references: ['tenant', 'code'],
						as: 'linkedPost',
					}),
					ref('tags', {
						columns: ['tenant', 'tag'],
						references: ['tenant', 'code'],
						as: 'linkedTag',
					}),
				],
				indexes: [{ columns: ['tenant', 'post', 'tag'], unique: true }],
			},
		},
		options(
			'posts',
			'tags',
			'tags',
			'postTags',
			'posts',
			['tenant', 'post'],
			['tenant', 'tag'],
		),
	).model;
	expect(model.getRelation('posts.tags')).toMatchObject({
		foreignKey: ['tenant', 'post'],
		otherKey: ['tenant', 'tag'],
		sourceKey: ['tenant', 'code'],
		targetKey: ['tenant', 'code'],
	});
	expect(model.getRelation('tags.posts')).toMatchObject({
		foreignKey: ['tenant', 'tag'],
		otherKey: ['tenant', 'post'],
		sourceKey: ['tenant', 'code'],
		targetKey: ['tenant', 'code'],
	});
});
it('rejects a junction foreign key to an external table of the same name', () => {
	expect(() =>
		schema(
			{
				...definition,
				postTags: {
					postId: 'integer',
					tagId: ref('tags'),
				},
			},
			{
				postTags: {
					foreignKeys: [
						ref('posts', {
							schema: 'external',
							columns: ['postId'],
							references: ['id'],
						}),
					],
				},
			},
			options(),
		),
	).toThrow("not a declared foreign key referencing 'posts' key vector");
});
it('rejects a composite junction foreign key referencing a non-key vector', () => {
	expect(() =>
		schema(
			{
				posts: { id: 'integer', a: 'integer', b: 'integer' },
				tags: { id: 'integer' },
				postTags: { a: 'integer', b: 'integer', tagId: ref('tags') },
			},
			{
				postTags: {
					foreignKeys: [
						ref('posts', {
							columns: ['a', 'b'],
							references: ['a', 'b'],
							as: 'post',
						}),
					],
					indexes: [{ columns: ['a', 'b', 'tagId'], unique: true }],
				},
			},
			options('posts', 'tags', 'tags', 'postTags', 'posts', ['a', 'b']),
		),
	).toThrow("does not reference a key vector of 'posts'");
});

it('rejects hash unique indexes as junction uniqueness proof', () => {
	expect(() =>
		schema(
			{
				...definition,
				postTags: { id: 'integer', postId: ref('posts'), tagId: ref('tags') },
			},
			{
				postTags: {
					indexes: [
						{ columns: ['postId', 'tagId'], unique: true, method: 'hash' },
					],
				},
			},
			options(),
		),
	).toThrow("junction 'postTags' foreign keys are not covered");
});
it('names nested include refusals from the query root once', () => {
	const model = schema(
		{
			...definition,
			authors: { id: 'integer' },
			posts: { id: 'integer', authorId: ref('authors', { inverse: 'posts' }) },
		},
		undefined,
		options(),
	).model;
	expect(() =>
		plan(
			{
				type: 'select',
				from: 'authors',
				include: [{ relation: 'posts', include: [{ relation: 'tags' }] }],
			},
			model,
			{ defaultIncludeStrategy: 'json_agg' },
		),
	).toThrow(
		new NotYetSupportedError(
			"many-to-many traversal 'authors.posts.tags'",
			'include',
			787,
		),
	);
});
it('refuses a default filter crossing a many-to-many relation as not yet', () => {
	expect(() =>
		schema(definition, undefined, {
			...options(),
			defaultFilters: { posts: exists('tags') },
		}),
	).toThrow(NotYetSupportedError);
	expect(() =>
		schema(definition, undefined, {
			...options(),
			defaultFilters: { posts: exists('tags') },
		}),
	).toThrow(
		new NotYetSupportedError(
			"many-to-many traversal exists('tags')",
			'WHERE condition',
			787,
		),
	);
});

describe('keys from a declared UNIQUE constraint', () => {
	// Junction pair, and the composite key of 'posts' that the junction references.
	const build = (
		junction: { deferrable?: boolean } | undefined,
		end: { deferrable?: boolean } | undefined,
		relation = options(
			'posts',
			'tags',
			'tags',
			'postTags',
			'posts',
			['area', 'code'],
			['tagId'],
		),
	) =>
		schema(
			{
				posts: { id: 'integer', area: 'integer', code: 'integer' },
				tags: { id: 'integer' },
				postTags: {
					id: 'integer',
					area: 'integer',
					code: 'integer',
					tagId: ref('tags'),
				},
			},
			{
				posts: {
					uniqueConstraints: end
						? [{ name: 'posts_pair', columns: ['code', 'area'], ...end }]
						: [],
				},
				postTags: {
					uniqueConstraints: junction
						? [
								{
									name: 'post_tags_key',
									columns: ['area', 'code', 'tagId'],
									...junction,
								},
							]
						: [],
					foreignKeys: [
						ref('posts', {
							columns: ['area', 'code'],
							references: ['area', 'code'],
						}),
					],
				},
			},
			relation,
		);

	it('accepts one for the junction and for the referenced end table', () => {
		expect(build({}, {}).model.getRelation('posts.tags')).toMatchObject({
			sourceKey: ['area', 'code'],
			throughSourceKey: ['area', 'code'],
			throughTargetKey: ['tagId'],
		});
	});

	it('reads the composite key of the target table too', () => {
		const fromTags = options(
			'tags',
			'posts',
			'posts',
			'postTags',
			'tags',
			['tagId'],
			['area', 'code'],
		);
		expect(
			build({}, {}, fromTags).model.getRelation('tags.posts'),
		).toMatchObject({
			throughSourceKey: ['tagId'],
			throughTargetKey: ['area', 'code'],
			targetKey: ['area', 'code'],
		});
		expect(() => build({}, { deferrable: true }, fromTags)).toThrow(
			new SchemaValidationError(
				"Many-to-many relation 'tags.posts': junction foreign key [area,code] does not reference a key vector of 'posts'.",
			),
		);
	});

	const uncovered =
		"Many-to-many relation 'posts.tags': junction 'postTags' foreign keys are not covered by a primary key or unique constraint.";
	const unreferenced =
		"Many-to-many relation 'posts.tags': junction foreign key [area,code] does not reference a key vector of 'posts'.";
	it.each([
		['a junction without one', undefined, {}, uncovered],
		['a deferrable one on the junction', { deferrable: true }, {}, uncovered],
		['an end table without one', {}, undefined, unreferenced],
		[
			'a deferrable one on the end table',
			{},
			{ deferrable: true },
			unreferenced,
		],
	])('refuses %s', (_case, junction, end, message) => {
		expect(() => build(junction, end)).toThrow(
			new SchemaValidationError(message),
		);
	});
});
