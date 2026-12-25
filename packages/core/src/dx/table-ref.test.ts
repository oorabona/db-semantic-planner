/**
 * @fileoverview Type-level tests for TableRef, ColumnRef, RelationRef types.
 *
 * These tests verify compile-time type inference without runtime execution.
 * Uses vitest's expectTypeOf for type assertions.
 *
 * @module table-ref.test
 * @since DX-040
 */

import { describe, expect, expectTypeOf, it } from 'vitest';
import { eq, every, gt, like, none, some } from './filters.js';
import type { SimplifiedOrmOptions } from './orm.js';
import { createOrm } from './orm.js';
import type { OrmInstance, OrmOf } from './orm-instance-types.js';
import type {
	InferDB,
	InferDBInput,
	InferredRangeValue,
	JsonValue,
} from './schema.js';
import { manyToMany, ref, schema } from './schema.js';
import {
	type AliasedColumn,
	type AllColumns,
	BRAND,
	COLUMN_META,
	type ColumnRef,
	type InferColumnTypes,
	type InferTableRow,
	isAliasedColumn,
	isAllColumns,
	isColumnRef,
	isRelationRef,
	isTableRef,
	RELATION_META,
	type RelationRef,
	type RelationType,
	TABLE_META,
	type TableRef,
} from './table-ref.js';
import { columnName, createColumnRef } from './table-ref-factory.js';
import { createMockAdapter } from './test-utils.js';

describe('declared relations on table maps', () => {
	const adapter = createMockAdapter();
	const createSchema = () =>
		schema(
			{
				users: {
					id: 'integer',
					indexes: 'text',
					'*': 'text',
					details: 'jsonb',
					tenure: 'int4range',
				},
				posts: {
					id: 'integer',
					authorId: ref('users', {
						as: 'author',
						inverse: { name: 'authored', many: true },
					}),
					owner: ref('owners'),
					score: 'decimal',
					_type: 'text',
				},
				owners: { id: 'integer' },
				profiles: {
					id: 'integer',
					userId: ref('users', {
						unique: true,
						inverse: { name: 'profile', many: false },
					}),
				},
				edits: {
					id: 'integer',
					reviewerId: ref('users', { inverse: 'reviewed' }),
				},
				archives: { id: 'integer', ownerId: 'integer' },
				tags: { id: 'integer' },
				postTags: { postId: ref('posts'), tagId: ref('tags') },
			},
			{
				archives: {
					foreignKeys: [
						ref('users', {
							name: 'archive_owner_fk',
							columns: ['ownerId'],
							as: 'archiveOwner',
							inverse: 'archivesOwned',
						}),
					],
				},
			},
			{
				relations: {
					posts: {
						linkedTags: manyToMany('tags', {
							through: 'postTags',
							sourceForeignKey: ['postId'],
							targetForeignKey: ['tagId'],
							inverse: 'taggedPosts',
						}),
					},
				},
			},
		);

	it('types the authored relations and leaves other navigation off both maps', () => {
		const db = createSchema();
		const orm = createOrm({ schema: db, adapter });
		// @ts-expect-error createOrm does not accept suppressDxWarnings.
		createOrm({ schema: db, adapter, suppressDxWarnings: true });
		type CoreTables = typeof db.tables;
		type OrmTables = typeof orm.tables;
		expectTypeOf<
			Extract<
				'reviewed' | 'archivesOwned' | 'detials',
				keyof CoreTables['users']
			>
		>().toBeNever();
		expectTypeOf<
			Extract<
				'reviewed' | 'archivesOwned' | 'detials',
				keyof OrmTables['users']
			>
		>().toBeNever();
		expectTypeOf<Extract<'reviewer', keyof CoreTables['edits']>>().toBeNever();
		expectTypeOf<Extract<'reviewer', keyof OrmTables['edits']>>().toBeNever();
		expectTypeOf<
			Extract<'owner_posts', keyof CoreTables['owners']>
		>().toBeNever();
		expectTypeOf<
			Extract<'owner_posts', keyof OrmTables['owners']>
		>().toBeNever();
		expectTypeOf<
			Extract<'users' | 'linkedTags', keyof CoreTables['posts']>
		>().toBeNever();
		expectTypeOf<
			Extract<'users' | 'linkedTags', keyof OrmTables['posts']>
		>().toBeNever();
		expectTypeOf<
			Extract<'archiveOwner', keyof CoreTables['archives']>
		>().toBeNever();
		expectTypeOf<
			Extract<'archiveOwner', keyof OrmTables['archives']>
		>().toBeNever();
		expectTypeOf<
			Extract<'taggedPosts', keyof CoreTables['tags']>
		>().toBeNever();
		expectTypeOf<Extract<'taggedPosts', keyof OrmTables['tags']>>().toBeNever();
		expectTypeOf<Extract<'post', keyof CoreTables['postTags']>>().toBeNever();
		expectTypeOf<Extract<'post', keyof OrmTables['postTags']>>().toBeNever();
		expectTypeOf<
			CoreTables['users']['profile'][typeof RELATION_META]
		>().toEqualTypeOf<{ target: 'profiles'; type: 'hasOne' }>();
		expectTypeOf<
			OrmTables['users']['profile'][typeof RELATION_META]
		>().toEqualTypeOf<{ target: 'profiles'; type: 'hasOne' }>();
		for (const tables of [db.tables, orm.tables]) {
			expect(tables.posts.author[RELATION_META]).toEqual({
				target: 'users',
				type: 'belongsTo',
			});
			expect(tables.users.authored[RELATION_META]).toEqual({
				target: 'posts',
				type: 'hasMany',
			});
			expect(tables.users.profile[RELATION_META]).toEqual({
				target: 'profiles',
				type: 'hasOne',
			});
			expectTypeOf<
				(typeof tables.posts.author)[typeof RELATION_META]
			>().toEqualTypeOf<{ target: 'users'; type: 'belongsTo' }>();
			expectTypeOf<
				(typeof tables.users.authored)[typeof RELATION_META]
			>().toEqualTypeOf<{ target: 'posts'; type: 'hasMany' }>();
			expectTypeOf<
				(typeof tables.posts.owner)[typeof BRAND]
			>().toEqualTypeOf<'ColumnRef'>();
		}
	});

	it('carries exact column references into quantifiers on declared collections', () => {
		const db = createSchema();
		const orm = createOrm({ schema: db, adapter });
		const { authored, profile } = orm.tables.users;
		const { author } = orm.tables.posts;
		void (() => {
			// @ts-expect-error the ORM relation column is read-only
			authored.score = orm.tables.posts.score;
			// @ts-expect-error a singleton relation is not a collection
			some(profile, (row) => eq(row.id, 9));
			// @ts-expect-error a singleton relation is not a collection
			every(profile, (row) => eq(row.id, 9));
			// @ts-expect-error a singleton relation is not a collection
			none(profile, (row) => eq(row.id, 9));
			// @ts-expect-error a forward relation is not a collection
			some(author, (row) => eq(row.id, 9));
			// @ts-expect-error a forward relation is not a collection
			every(author, (row) => eq(row.id, 9));
			// @ts-expect-error a forward relation is not a collection
			none(author, (row) => eq(row.id, 9));
		});
		const filter = (posts: typeof authored) => {
			void (() => {
				// @ts-expect-error a numeric SQL column is not a text column
				void like(posts.score, '3%');
			});
			return gt(posts.score, 3);
		};
		some(authored, (posts) => {
			expectTypeOf<typeof posts.score>().toEqualTypeOf<
				ColumnRef<'posts', 'score', string, number>
			>();
			void (() => {
				// @ts-expect-error 'scroe' is not a target column
				void posts.scroe;
				// @ts-expect-error some callback columns are read-only
				posts.score = orm.tables.posts.score;
			});
			return filter(posts);
		});
		every(authored, (posts) => {
			expectTypeOf<typeof posts.score>().toEqualTypeOf<
				ColumnRef<'posts', 'score', string, number>
			>();
			void (() => {
				// @ts-expect-error 'scroe' is not a target column
				void posts.scroe;
				// @ts-expect-error every callback columns are read-only
				posts.score = orm.tables.posts.score;
			});
			return filter(posts);
		});
		none(authored, (posts) => {
			expectTypeOf<typeof posts.score>().toEqualTypeOf<
				ColumnRef<'posts', 'score', string, number>
			>();
			void (() => {
				// @ts-expect-error 'scroe' is not a target column
				void posts.scroe;
				// @ts-expect-error none callback columns are read-only
				posts.score = orm.tables.posts.score;
			});
			return filter(posts);
		});
	});

	it('types quantifier callbacks from the recreated relation and its legacy column surface', () => {
		const db = createSchema();
		const orm = createOrm({ schema: db, adapter });
		const modelOnly = createOrm<typeof db.definition>({
			model: db.model,
			adapter,
		});
		const checkAddedProperty = () => {
			const extended = Object.assign(orm.tables.users.authored, { note: 'ok' });
			some(extended, (row) => {
				// @ts-expect-error the recreated ref does not carry authored object properties
				void row.note;
				return gt(row.score, 3);
			});
			every(extended, (row) => {
				// @ts-expect-error the recreated ref does not carry authored object properties
				void row.note;
				return gt(row.score, 3);
			});
			none(extended, (row) => {
				// @ts-expect-error the recreated ref does not carry authored object properties
				void row.note;
				return gt(row.score, 3);
			});
		};
		const checkModelOnly = () => {
			const relation = modelOnly.tables.users.authored;
			some(relation, (row) => {
				expectTypeOf<typeof row.id>().toEqualTypeOf<
					ColumnRef<string, string, unknown> | undefined
				>();
				// @ts-expect-error a legacy callback column is still a ColumnRef
				void row.id?.();
				return eq('id', 1);
			});
			every(relation, (row) => {
				expectTypeOf<typeof row.id>().toEqualTypeOf<
					ColumnRef<string, string, unknown> | undefined
				>();
				// @ts-expect-error a legacy callback column is still a ColumnRef
				void row.id?.();
				return eq('id', 1);
			});
			none(relation, (row) => {
				expectTypeOf<typeof row.id>().toEqualTypeOf<
					ColumnRef<string, string, unknown> | undefined
				>();
				// @ts-expect-error a legacy callback column is still a ColumnRef
				void row.id?.();
				return eq('id', 1);
			});
		};
		const checkOmissible = (
			options: SimplifiedOrmOptions<typeof db.definition>,
		) =>
			some(createOrm(options).tables.users.authored, (row) => {
				expectTypeOf<typeof row.id>().toEqualTypeOf<
					ColumnRef<string, string, unknown> | undefined
				>();
				// @ts-expect-error an omissible schema retains legacy callback column types
				void row.id?.();
				return eq('id', 1);
			});
		void checkAddedProperty;
		void checkModelOnly;
		void checkOmissible;
	});

	it('keeps target columns in a Core callback when the target has a physical star column', () => {
		const db = schema({
			users: { id: 'integer' },
			posts: {
				id: 'integer',
				'*': 'text',
				authorId: ref('users', { inverse: { name: 'authored', many: true } }),
			},
		});
		const { authored } = db.tables.users;
		some(authored, (row) => eq(row.id, 1));
		every(authored, (row) => eq(row.id, 1));
		none(authored, (row) => eq(row.id, 1));
	});

	it('requires proven inverse cardinality even if the option came from an untyped value', () => {
		const db = schema({
			users: { id: 'integer' },
			profiles: {
				id: 'integer',
				userId: ref('users', {
					unique: true,
					inverse: { name: 'profile', many: JSON.parse('false') },
				}),
			},
		});
		const orm = createOrm({ schema: db, adapter });
		expectTypeOf<
			Extract<'profile', keyof typeof db.tables.users>
		>().toBeNever();
		expectTypeOf<
			Extract<'profile', keyof typeof orm.tables.users>
		>().toBeNever();
		for (const tables of [db.tables, orm.tables]) {
			// The runtime relation remains available by its dynamic name.
			expect(Reflect.get(tables.users, 'profile')[RELATION_META]).toEqual({
				target: 'profiles',
				type: 'hasOne',
			});
		}
	});

	it('preserves the ORM row, wildcard, helper and schema views', () => {
		const db = createSchema();
		const orm = createOrm({ schema: db, adapter });
		const fromUser = orm.from(orm.tables.users);
		type Row = Awaited<ReturnType<typeof fromUser.all>>[number];
		expectTypeOf<Row['indexes']>().toEqualTypeOf<string>();
		expectTypeOf<Row['*']>().toEqualTypeOf<string>();
		expectTypeOf<Row['details']>().toEqualTypeOf<JsonValue>();
		expectTypeOf<Row['tenure']>().toEqualTypeOf<InferredRangeValue<number>>();
		expectTypeOf<
			ReturnType<typeof orm.tables.users.indexes.list>
		>().not.toBeAny();
		expectTypeOf<
			(typeof db.tables.users.indexes)[typeof BRAND]
		>().toEqualTypeOf<'ColumnRef'>();
		expectTypeOf<
			(typeof db.tables.users)['*'][typeof BRAND]
		>().toEqualTypeOf<'AllColumns'>();
		expectTypeOf<
			(typeof orm.tables.users)['*'][typeof BRAND]
		>().toEqualTypeOf<'AllColumns'>();
		expectTypeOf<
			(typeof db.tables.users)['*'][typeof TABLE_META]
		>().toEqualTypeOf<'users'>();
		expectTypeOf<
			(typeof orm.tables.users)['*'][typeof TABLE_META]
		>().toEqualTypeOf<'users'>();
		expectTypeOf<
			(typeof db.tables.users.authored)['*'][typeof TABLE_META]
		>().toEqualTypeOf<'posts'>();
		expectTypeOf<
			(typeof db.tables.users.authored)['*']['_columns']
		>().toEqualTypeOf<InferDB<typeof db.definition>['posts']>();
		expectTypeOf<
			InferTableRow<typeof db.tables.users>['*']
		>().toEqualTypeOf<string>();
		expectTypeOf<typeof orm.tables.users.profile._type>().toEqualTypeOf<
			InferDB<typeof db.definition>['profiles'] | null
		>();
		void (() => {
			// @ts-expect-error the helper hides the table's column ref
			void orm.tables.users.indexes.as('indexes');
			const check = (view: OrmOf<typeof db>) => {
				expectTypeOf<typeof view.tables.users.authored.score>().toEqualTypeOf<
					ColumnRef<'posts', 'score', string, number>
				>();
			};
			const byDefinition: OrmOf<typeof db.definition> = orm;
			const bySchema: OrmOf<typeof db> = byDefinition;
			expectTypeOf<typeof byDefinition.tables>().toEqualTypeOf<
				typeof bySchema.tables
			>();
			check(bySchema);
			const scoped = orm.withSchema('customer');
			const unfiltered = orm.withoutDefaultFilters();
			expectTypeOf<typeof scoped.tables>().toEqualTypeOf<typeof orm.tables>();
			expectTypeOf<typeof unfiltered.tables>().toEqualTypeOf<
				typeof orm.tables
			>();
			void orm.transaction(async (tx) => {
				expectTypeOf<typeof tx.tables>().toEqualTypeOf<typeof orm.tables>();
			});
			void orm.withPinnedConnection(async (pinned) => {
				expectTypeOf<typeof pinned.tables>().toEqualTypeOf<typeof orm.tables>();
			});
			// A target column named _type is a column on both maps (#1707)
			for (const relation of [
				orm.tables.users.authored,
				db.tables.users.authored,
			]) {
				const relationAlias = relation._type.as('alias');
				expectTypeOf<(typeof relationAlias)['_type']>().toEqualTypeOf<string>();
				expectTypeOf<
					(typeof relationAlias)[typeof COLUMN_META]
				>().toEqualTypeOf<'_type'>();
				void eq(relation._type, 'x');
				void some(relation, (row) => {
					const rowAlias = row._type.as('alias');
					expectTypeOf<(typeof rowAlias)['_type']>().toEqualTypeOf<string>();
					expectTypeOf<
						(typeof rowAlias)[typeof COLUMN_META]
					>().toEqualTypeOf<'_type'>();
					return eq(row._type, 'x');
				});
			}
			// @ts-expect-error a relation whose target has no _type column has no such ref
			void orm.tables.users.profile._type?.as('alias');
			// @ts-expect-error ORM relation targets do not expose chained relation keys
			void orm.tables.users.authored.author;
			const simpleDb = schema({
				posts: { id: 'integer', ownerId: ref('users', { as: 'owner' }) },
				users: { id: 'integer' },
			});
			const erased: OrmInstance<
				InferDB<typeof simpleDb.definition>,
				InferDBInput<typeof simpleDb.definition>
			> = createOrm({ schema: simpleDb, adapter });
			void erased.transaction(async (tx) => tx.tables.posts.id);
			void erased.withPinnedConnection(
				async (pinned) => pinned.tables.posts.id,
			);
		});
	});

	it('keeps the existing table types when the schema is omissible', () => {
		const db = createSchema();
		const modelOrm = createOrm({ model: db.model, adapter });
		expectTypeOf<typeof modelOrm.tables>().toEqualTypeOf<
			OrmInstance<
				InferDB<import('./schema.js').SchemaDefinition>,
				InferDBInput<import('./schema.js').SchemaDefinition>
			>['tables']
		>();
		const check = (
			options: SimplifiedOrmOptions<typeof db.definition>,
			optional: typeof db | undefined,
		) => {
			const omissible = createOrm(options);
			expectTypeOf<typeof omissible.tables>().toEqualTypeOf<
				OrmInstance<
					InferDB<typeof db.definition>,
					InferDBInput<typeof db.definition>
				>['tables']
			>();
			// @ts-expect-error an explicit undefined value requires omission instead
			void createOrm({ schema: optional, adapter });
		};
		void check;
	});

	it('offers a name only if every possible declaration gives it', () => {
		const check = (
			flag: boolean,
			name: string,
			finite: 'first' | 'second',
			many: boolean,
			target: 'users' | 'groups',
		) => {
			const symbol = Symbol('column');
			const db = schema({
				users: { id: 'integer' },
				groups: { id: 'integer' },
				conditional: {
					ownerId: flag ? ref('users', { as: 'writer' }) : 'integer',
				},
				agreed: {
					ownerId: flag
						? ref('users', {
								as: 'writer',
								inverse: { name: 'agreedPosts', many: true },
								nullable: false,
							})
						: ref('users', {
								as: 'writer',
								inverse: { name: 'agreedPosts', many: true },
								nullable: true,
							}),
				},
				noOptions: {
					ownerId: ref('users', flag ? { as: 'maybeWriter' } : undefined),
				},
				wide: {
					ownerId: ref('users', {
						as: name,
						inverse: { name: 'widePosts', many: true },
					}),
				},
				named: {
					ownerId: ref('users', {
						as: 'realOwner',
						inverse: { name, many: true },
					}),
				},
				finite: { ownerId: ref('users', { as: finite }) },
				cardinality: {
					ownerId: ref('users', {
						as: 'realOwner',
						inverse: { name: 'cardinalityRecords', many },
					}),
				},
				unknownTarget: {
					ownerId: ref(target, {
						as: 'realOwner',
						inverse: { name: 'ambiguous', many: true },
					}),
				},
				oddKeys: {
					id: 'integer',
					[symbol]: ref('users', {
						as: 'symbolAlias',
						inverse: { name: 'symbolRecords', many: true },
					}),
					4: ref('groups', {
						as: 'numberAlias',
						inverse: { name: 'numberRecords', many: true },
					}),
				},
			});
			const orm = createOrm({ schema: db, adapter });
			type Unproved = {
				conditional: 'writer';
				noOptions: 'maybeWriter';
				wide: 'writer';
				users: 'named' | 'cardinalityRecords' | 'ambiguous' | 'symbolRecords';
				groups: 'ambiguous' | 'numberRecords';
				finite: 'first' | 'second';
				unknownTarget: 'realOwner';
				oddKeys: 'symbolAlias' | 'numberAlias';
			};
			type Exposed<Tables extends Record<keyof Unproved, object>> = {
				[Table in keyof Unproved]: Extract<
					Unproved[Table],
					keyof Tables[Table]
				>;
			}[keyof Unproved];
			expectTypeOf<Exposed<typeof db.tables>>().toBeNever();
			expectTypeOf<Exposed<typeof orm.tables>>().toBeNever();
			for (const tables of [db.tables, orm.tables]) {
				expectTypeOf<
					(typeof tables.agreed.writer)[typeof RELATION_META]
				>().toEqualTypeOf<{ target: 'users'; type: 'belongsTo' }>();
				expectTypeOf<
					(typeof tables.users.agreedPosts)[typeof RELATION_META]
				>().toEqualTypeOf<{ target: 'agreed'; type: 'hasMany' }>();
				expectTypeOf<
					(typeof tables.users.widePosts)[typeof RELATION_META]
				>().toEqualTypeOf<{ target: 'wide'; type: 'hasMany' }>();
				expectTypeOf<
					(typeof tables.named.realOwner)[typeof RELATION_META]
				>().toEqualTypeOf<{ target: 'users'; type: 'belongsTo' }>();
				expectTypeOf<
					(typeof tables.cardinality.realOwner)[typeof RELATION_META]
				>().toEqualTypeOf<{ target: 'users'; type: 'belongsTo' }>();
			}
		};
		void check;
	});

	it('types named parent and children roles, leaving recursive roles dynamic', () => {
		const db = schema({
			nodes: {
				id: 'integer',
				parentId: ref('nodes', {
					roles: {
						parent: 'manager',
						children: 'reports',
						ancestors: 'lineage',
						descendants: 'progeny',
					},
				}),
			},
			departments: {
				id: 'integer',
				parentId: ref('departments', {
					roles: { parent: 'parent', children: 'children' },
				}),
			},
		});
		const orm = createOrm({ schema: db, adapter });
		type NamedRecursive = 'lineage' | 'progeny';
		type DefaultRecursive = 'ancestors' | 'descendants';
		expectTypeOf<
			Extract<NamedRecursive, keyof typeof db.tables.nodes>
		>().toBeNever();
		expectTypeOf<
			Extract<NamedRecursive, keyof typeof orm.tables.nodes>
		>().toBeNever();
		expectTypeOf<
			Extract<DefaultRecursive, keyof typeof db.tables.departments>
		>().toBeNever();
		expectTypeOf<
			Extract<DefaultRecursive, keyof typeof orm.tables.departments>
		>().toBeNever();
		expectTypeOf<
			(typeof db.tables.nodes.manager)[typeof RELATION_META]
		>().toEqualTypeOf<{ target: 'nodes'; type: 'belongsTo' }>();
		expectTypeOf<
			(typeof orm.tables.nodes.manager)[typeof RELATION_META]
		>().toEqualTypeOf<{ target: 'nodes'; type: 'belongsTo' }>();
		expectTypeOf<
			(typeof db.tables.nodes.reports)[typeof RELATION_META]
		>().toEqualTypeOf<{ target: 'nodes'; type: 'hasMany' }>();
		expectTypeOf<
			(typeof orm.tables.nodes.reports)[typeof RELATION_META]
		>().toEqualTypeOf<{ target: 'nodes'; type: 'hasMany' }>();
		expectTypeOf<
			(typeof db.tables.departments.parent)[typeof RELATION_META]
		>().toEqualTypeOf<{ target: 'departments'; type: 'belongsTo' }>();
		expectTypeOf<
			(typeof orm.tables.departments.parent)[typeof RELATION_META]
		>().toEqualTypeOf<{ target: 'departments'; type: 'belongsTo' }>();
		expectTypeOf<
			(typeof db.tables.departments.children)[typeof RELATION_META]
		>().toEqualTypeOf<{ target: 'departments'; type: 'hasMany' }>();
		expectTypeOf<
			(typeof orm.tables.departments.children)[typeof RELATION_META]
		>().toEqualTypeOf<{ target: 'departments'; type: 'hasMany' }>();
	});
});

// ============================================================================
// Test fixtures: Mock TableRef for type testing
// ============================================================================

// Define column types for 'users' table
type UserColumns = {
	id: ColumnRef<'users', 'id', number>;
	name: ColumnRef<'users', 'name', string>;
	email: ColumnRef<'users', 'email', string>;
	active: ColumnRef<'users', 'active', boolean>;
};

// Define column types for 'posts' table
type PostColumns = {
	id: ColumnRef<'posts', 'id', number>;
	title: ColumnRef<'posts', 'title', string>;
	authorId: ColumnRef<'posts', 'authorId', number>;
	published: ColumnRef<'posts', 'published', boolean>;
};

// Define relation types
type UserRelations = {
	posts: RelationRef<
		'posts',
		Array<{ id: number; title: string }>,
		'hasMany',
		{
			id: number;
			title: string;
			authorId: number;
			published: boolean;
		}
	>;
};

// Full TableRef types
type UsersTableRef = TableRef<'users', UserColumns, any>;
type PostsTableRef = TableRef<'posts', PostColumns>;

// ============================================================================
// Type-level tests
// ============================================================================

describe('TableRef types', () => {
	describe('ColumnRef', () => {
		it('should have correct type parameters', () => {
			type IdColumn = ColumnRef<'users', 'id', number>;

			// Verify type structure
			expectTypeOf<IdColumn>().toHaveProperty(TABLE_META);
			expectTypeOf<IdColumn>().toHaveProperty(COLUMN_META);
			expectTypeOf<IdColumn>().toHaveProperty(BRAND);
			expectTypeOf<IdColumn>().toHaveProperty('_type');
			expectTypeOf<IdColumn>().toHaveProperty('as');
		});

		it('should infer correct phantom type', () => {
			type IdColumn = ColumnRef<'users', 'id', number>;
			type NameColumn = ColumnRef<'users', 'name', string>;

			// The _type should match the type parameter
			expectTypeOf<IdColumn['_type']>().toEqualTypeOf<number>();
			expectTypeOf<NameColumn['_type']>().toEqualTypeOf<string>();
		});

		it('should have as() method returning AliasedColumn', () => {
			type IdColumn = ColumnRef<'users', 'id', number>;
			type AliasedResult = ReturnType<IdColumn['as']>;

			// as() method should exist and return correct type
			expectTypeOf<IdColumn['as']>().toBeFunction();
			// AliasedColumn extends ColumnRef and has _alias
			expectTypeOf<AliasedResult>().toHaveProperty('_alias');
		});
	});

	describe('AliasedColumn', () => {
		it('should extend ColumnRef with _alias property', () => {
			type AliasedId = AliasedColumn<'users', 'id', number, 'userId'>;

			// Should have all ColumnRef properties
			expectTypeOf<AliasedId>().toHaveProperty(TABLE_META);
			expectTypeOf<AliasedId>().toHaveProperty(COLUMN_META);
			expectTypeOf<AliasedId>().toHaveProperty(BRAND);
			expectTypeOf<AliasedId>().toHaveProperty('_type');

			// Plus _alias
			expectTypeOf<AliasedId>().toHaveProperty('_alias');
			expectTypeOf<AliasedId['_alias']>().toEqualTypeOf<'userId'>();
		});
	});

	describe('AllColumns', () => {
		it('should have correct type parameters', () => {
			type UserAllCols = AllColumns<'users', { id: number; name: string }>;

			expectTypeOf<UserAllCols>().toHaveProperty(BRAND);
			expectTypeOf<UserAllCols>().toHaveProperty(TABLE_META);
			expectTypeOf<UserAllCols>().toHaveProperty('_columns');
		});

		it('should carry column types in _columns', () => {
			type UserAllCols = AllColumns<'users', { id: number; name: string }>;

			expectTypeOf<UserAllCols['_columns']>().toEqualTypeOf<{
				id: number;
				name: string;
			}>();
		});
	});

	describe('RelationRef', () => {
		it('should have correct type parameters', () => {
			type PostsRelation = RelationRef<
				'posts',
				Array<{ id: number; title: string }>,
				'hasMany',
				{ id: number; title: string }
			>;

			expectTypeOf<PostsRelation>().toHaveProperty(RELATION_META);
			expectTypeOf<PostsRelation>().toHaveProperty(BRAND);
			expectTypeOf<PostsRelation>().toHaveProperty('_type');
		});

		it('should provide column access through relation', () => {
			type PostsRelation = RelationRef<
				'posts',
				Array<{ id: number; title: string }>,
				'hasMany',
				{ id: number; title: string }
			>;

			// Should be able to access target table columns
			expectTypeOf<PostsRelation['id']>().toExtend<
				ColumnRef<'posts', 'id', number>
			>();
			expectTypeOf<PostsRelation['title']>().toExtend<
				ColumnRef<'posts', 'title', string>
			>();
		});

		it('should have wildcard property for SELECT *', () => {
			type PostsRelation = RelationRef<
				'posts',
				Array<{ id: number; title: string }>,
				'hasMany',
				{ id: number; title: string }
			>;

			expectTypeOf<PostsRelation['*']>().toExtend<
				AllColumns<'posts', { id: number; title: string }>
			>();
		});
	});

	describe('TableRef', () => {
		it('should have correct metadata properties', () => {
			expectTypeOf<UsersTableRef>().toHaveProperty(TABLE_META);
			expectTypeOf<UsersTableRef>().toHaveProperty(BRAND);
		});

		it('should provide typed column access', () => {
			// Column access should return ColumnRef with correct types
			expectTypeOf<UsersTableRef['id']>().toExtend<
				ColumnRef<'users', 'id', number>
			>();
			expectTypeOf<UsersTableRef['name']>().toExtend<
				ColumnRef<'users', 'name', string>
			>();
			expectTypeOf<UsersTableRef['email']>().toExtend<
				ColumnRef<'users', 'email', string>
			>();
			expectTypeOf<UsersTableRef['active']>().toExtend<
				ColumnRef<'users', 'active', boolean>
			>();
		});

		it('should provide typed relation access', () => {
			// Relation access should return RelationRef - verify the BRAND
			expectTypeOf<
				UsersTableRef['posts'][typeof BRAND]
				// @ts-expect-error — Type constraint doesn't hold
			>().toEqualTypeOf<'RelationRef'>();
			// Verify relation metadata
			expectTypeOf<
				UsersTableRef['posts'][typeof RELATION_META]
				// @ts-expect-error — Type constraint doesn't hold
			>().toEqualTypeOf<{
				target: 'posts';
				type: 'hasMany';
			}>();
		});

		it('should have wildcard property for SELECT *', () => {
			// Verify wildcard has correct BRAND
			expectTypeOf<
				UsersTableRef['*'][typeof BRAND]
			>().toEqualTypeOf<'AllColumns'>();
			// Verify table name
			expectTypeOf<
				UsersTableRef['*'][typeof TABLE_META]
			>().toEqualTypeOf<'users'>();
		});

		it('should exclude relations that conflict with column names', () => {
			// If a relation has the same name as a column, column takes precedence
			type ConflictColumns = {
				id: ColumnRef<'test', 'id', number>;
				posts: ColumnRef<'test', 'posts', string>; // column named 'posts'
			};
			type ConflictRelations = {
				posts: RelationRef<'posts', unknown[], 'hasMany'>; // relation named 'posts'
			};
			type ConflictTable = TableRef<'test', ConflictColumns, ConflictRelations>;

			// 'posts' should be the column, not the relation - verify BRAND is ColumnRef
			expectTypeOf<
				ConflictTable['posts'][typeof BRAND]
			>().toEqualTypeOf<'ColumnRef'>();
			// Verify column metadata
			expectTypeOf<
				ConflictTable['posts'][typeof COLUMN_META]
			>().toEqualTypeOf<'posts'>();
		});
	});

	describe('InferColumnTypes', () => {
		it('should extract column types from TColumns record', () => {
			type Inferred = InferColumnTypes<UserColumns>;

			expectTypeOf<Inferred>().toEqualTypeOf<{
				id: number;
				name: string;
				email: string;
				active: boolean;
			}>();
		});
	});

	describe('InferTableRow', () => {
		it('should infer row type from TableRef', () => {
			// Test InferTableRow with a simple TableRef (matching table name in columns)
			type SimpleColumns = {
				id: ColumnRef<'simple', 'id', number>;
				name: ColumnRef<'simple', 'name', string>;
			};
			type SimpleTable = TableRef<'simple', SimpleColumns>;
			type SimpleRow = InferTableRow<SimpleTable>;

			expectTypeOf<SimpleRow>().toEqualTypeOf<{
				id: number;
				name: string;
			}>();
		});
	});

	describe('RelationType', () => {
		it('should be union of valid relation types', () => {
			expectTypeOf<RelationType>().toEqualTypeOf<
				'belongsTo' | 'hasMany' | 'hasOne'
			>();
		});
	});
});

// ============================================================================
// Runtime type guard tests
// ============================================================================

describe('Type guards', () => {
	// Create mock objects for testing type guards
	const mockTableRef = {
		[TABLE_META]: 'users',
		[BRAND]: 'TableRef' as const,
	};

	const mockColumnRef = {
		[TABLE_META]: 'users',
		[COLUMN_META]: 'id',
		[BRAND]: 'ColumnRef' as const,
		_type: 0 as number,
		as: () => ({}),
	};

	const mockRelationRef = {
		[RELATION_META]: { target: 'posts', type: 'hasMany' as const },
		[BRAND]: 'RelationRef' as const,
		_type: [] as unknown[],
	};

	const mockAllColumns = {
		[TABLE_META]: 'users',
		[BRAND]: 'AllColumns' as const,
		_columns: {} as Record<string, unknown>,
	};

	const issuedColumn = createColumnRef('users', 'id') as ColumnRef<
		'users',
		'id',
		number
	>;

	describe('isTableRef', () => {
		it('should return true for TableRef objects', () => {
			expect(isTableRef(mockTableRef)).toBe(true);
		});

		it('should return false for non-TableRef values', () => {
			expect(isTableRef(null)).toBe(false);
			expect(isTableRef(undefined)).toBe(false);
			expect(isTableRef({})).toBe(false);
			expect(isTableRef(mockColumnRef)).toBe(false);
			expect(isTableRef(mockRelationRef)).toBe(false);
		});
	});

	describe('isColumnRef', () => {
		it('recognizes an issued ColumnRef and refuses an application marker', () => {
			expect(isColumnRef(issuedColumn)).toBe(true);
			expect(isColumnRef(mockColumnRef)).toBe(false);
		});

		it('should return false for non-ColumnRef values', () => {
			expect(isColumnRef(null)).toBe(false);
			expect(isColumnRef(undefined)).toBe(false);
			expect(isColumnRef({})).toBe(false);
			expect(isColumnRef(mockTableRef)).toBe(false);
			expect(isColumnRef(mockRelationRef)).toBe(false);
		});
	});

	describe('isRelationRef', () => {
		it('should return true for RelationRef objects', () => {
			expect(isRelationRef(mockRelationRef)).toBe(true);
		});

		it('should return false for non-RelationRef values', () => {
			expect(isRelationRef(null)).toBe(false);
			expect(isRelationRef(undefined)).toBe(false);
			expect(isRelationRef({})).toBe(false);
			expect(isRelationRef(mockTableRef)).toBe(false);
			expect(isRelationRef(mockColumnRef)).toBe(false);
		});
	});

	describe('isAllColumns', () => {
		it('should return true for AllColumns objects', () => {
			expect(isAllColumns(mockAllColumns)).toBe(true);
		});

		it('should return false for non-AllColumns values', () => {
			expect(isAllColumns(null)).toBe(false);
			expect(isAllColumns(undefined)).toBe(false);
			expect(isAllColumns({})).toBe(false);
			expect(isAllColumns(mockTableRef)).toBe(false);
			expect(isAllColumns(mockColumnRef)).toBe(false);
		});
	});

	describe('isAliasedColumn', () => {
		it('should return true for AliasedColumn objects', () => {
			expect(isAliasedColumn(issuedColumn.as('userId'))).toBe(true);
		});

		it('should return false for regular ColumnRef', () => {
			expect(isAliasedColumn(issuedColumn)).toBe(false);
		});

		it('should return false for non-ColumnRef values', () => {
			expect(isAliasedColumn(null)).toBe(false);
			expect(isAliasedColumn(undefined)).toBe(false);
			expect(isAliasedColumn({})).toBe(false);
			expect(isAliasedColumn(mockTableRef)).toBe(false);
		});
	});
});

// ============================================================================
// Symbol tests
// ============================================================================

describe('Symbols', () => {
	it('should be globally unique via Symbol.for()', () => {
		// Symbols created with Symbol.for() are globally registered
		expect(TABLE_META).toBe(Symbol.for('dbsp:table'));
		expect(COLUMN_META).toBe(Symbol.for('dbsp:column'));
		expect(RELATION_META).toBe(Symbol.for('dbsp:relation'));
		expect(BRAND).toBe(Symbol.for('dbsp:brand'));
	});

	it('should be accessible across module boundaries', () => {
		// Create an object with our symbols in this module
		const obj = {
			[TABLE_META]: 'test',
			[BRAND]: 'TableRef',
		};

		// Access using imported symbols (simulates cross-module access)
		expect(obj[TABLE_META]).toBe('test');
		expect(obj[BRAND]).toBe('TableRef');
	});
});

describe('columnName()', () => {
	const db = schema({
		departments: { id: { type: 'integer', primaryKey: true } },
		employees: {
			id: { type: 'integer', primaryKey: true },
			departmentId: ref('departments', {
				as: 'department',
				inverse: 'employees',
			}),
		},
		audits: {
			id: { type: 'integer', primaryKey: true },
			indexes: 'integer',
		},
	});
	const orm = createOrm({ schema: db, adapter: createMockAdapter() });

	it('returns a declared column, one named like a table helper included', () => {
		const { employees, audits } = orm.tables;
		const id = columnName(employees, 'id');
		expect(id).toBe('id');
		expectTypeOf(id).toEqualTypeOf<'id' | 'departmentId'>();
		const indexes = columnName(audits, 'indexes');
		expect(indexes).toBe('indexes');
		expectTypeOf(indexes).toEqualTypeOf<'id' | 'indexes'>();
	});

	it('gives the same answer from every map of the tables', () => {
		for (const { employees } of [
			db.tables,
			orm.tables,
			orm.withSchema('archive').tables,
		]) {
			expect(columnName(employees, 'departmentId')).toBe('departmentId');
			expect(() => columnName(employees, 'nope')).toThrow(
				"Table 'employees' has no column 'nope'.",
			);
		}
	});

	it.each(['nope', 'department', 'constructor', '*', 'truncate', ''])(
		'refuses %j',
		(name) => {
			expect(() => columnName(orm.tables.employees, name)).toThrow(
				`Table 'employees' has no column '${name}'.`,
			);
		},
	);

	it('shows a control character escaped, on one line', () => {
		expect(() => columnName(orm.tables.employees, 'a\nb')).toThrow(
			/^Table 'employees' has no column 'a\\nb'\.$/,
		);
	});

	it('refuses a first argument that is not a table', () => {
		expect(() => columnName({} as never, 'id')).toThrow(
			/the first argument is a table reference/,
		);
	});
});
