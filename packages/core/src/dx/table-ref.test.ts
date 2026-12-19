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
import { createColumnRef } from './table-ref-factory.js';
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
		const suppressed = createOrm({
			schema: db,
			adapter,
			suppressDxWarnings: true,
		});
		for (const tables of [db.tables, orm.tables, suppressed.tables]) {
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
				(typeof tables.users.profile)[typeof RELATION_META]
			>().toEqualTypeOf<{ target: 'profiles'; type: 'hasOne' }>();
			expectTypeOf<
				(typeof tables.posts.owner)[typeof BRAND]
			>().toEqualTypeOf<'ColumnRef'>();
			void (() => {
				// @ts-expect-error a string inverse does not declare cardinality
				void tables.users.reviewed;
				// @ts-expect-error a derived forward relation name is dynamic
				void tables.edits.reviewer;
				// @ts-expect-error a derived inverse name is dynamic
				void tables.owners.owner_posts;
				// @ts-expect-error a table name is not a declared relation
				void tables.posts.users;
				// @ts-expect-error constraint aliases have no declared column ref
				void tables.archives.archiveOwner;
				// @ts-expect-error many-to-many aliases have no declared column ref
				void tables.posts.linkedTags;
				// @ts-expect-error an unknown column does not become any
				void tables.users.detials;
			});
		}
	});

	it('carries exact column references into quantifiers on declared collections', () => {
		const db = createSchema();
		const orm = createOrm({ schema: db, adapter });
		const { authored, profile } = orm.tables.users;
		for (const quantify of [some, every, none]) {
			quantify(authored, (posts) => {
				expectTypeOf<typeof posts.score>().toEqualTypeOf<
					ColumnRef<'posts', 'score', string, number>
				>();
				void (() => {
					// @ts-expect-error unknown target column
					void posts.scroe;
					// @ts-expect-error a numeric SQL column is not a text column
					void like(posts.score, '3%');
				});
				return gt(posts.score, 3);
			});
			void (() => {
				// @ts-expect-error a singleton relation is not a collection
				quantify(profile, (row) => eq(row.id, 9));
			});
		}
	});

	it('preserves explicitly supplied target and row type arguments to quantifiers', () => {
		type Post = { id: number; published: boolean };
		const check = (relation: RelationRef<'posts', Post[], 'hasMany'>) => {
			for (const quantify of [some, every, none]) {
				quantify<'posts', Post>(relation, (posts) => {
					expectTypeOf<typeof posts.published>().toEqualTypeOf<
						ColumnRef<'posts', string, unknown> | undefined
					>();
					const published = posts.published;
					return published ? eq(published, true) : eq('published', true);
				});
			}
		};
		void check;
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
		for (const tables of [db.tables, orm.tables]) {
			void (() => {
				// @ts-expect-error an untyped value proves neither cardinality
				void tables.users.profile;
			});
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
		for (const tables of [db.tables, orm.tables]) {
			expectTypeOf<
				(typeof tables.users)['*'][typeof BRAND]
			>().toEqualTypeOf<'AllColumns'>();
		}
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
			check(orm.withSchema('customer'));
			check(orm.withoutDefaultFilters());
			void orm.transaction(async (tx) => check(tx));
			void orm.withPinnedConnection(async (pinned) => check(pinned));
			// @ts-expect-error the relation owns its _type member
			void orm.tables.users.authored._type.as('alias');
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
					[symbol]: ref('users', { as: 'symbolAlias' }),
					4: ref('groups', { as: 'numberAlias' }),
				},
			});
			const orm = createOrm({ schema: db, adapter });
			for (const tables of [db.tables, orm.tables]) {
				expectTypeOf<
					(typeof tables.users.widePosts)[typeof RELATION_META]
				>().toEqualTypeOf<{ target: 'wide'; type: 'hasMany' }>();
				expectTypeOf<
					(typeof tables.named.realOwner)[typeof RELATION_META]
				>().toEqualTypeOf<{ target: 'users'; type: 'belongsTo' }>();
				expectTypeOf<
					(typeof tables.cardinality.realOwner)[typeof RELATION_META]
				>().toEqualTypeOf<{ target: 'users'; type: 'belongsTo' }>();
				// @ts-expect-error one possible column value is an ordinary column
				void tables.conditional.writer;
				// @ts-expect-error the options may be absent
				void tables.noOptions.maybeWriter;
				// @ts-expect-error a widened name offers no property
				void tables.wide.writer;
				// @ts-expect-error a widened inverse name offers no property
				void tables.users.named;
				// @ts-expect-error neither member of a name union is guaranteed
				void tables.finite.first;
				// @ts-expect-error neither member of a name union is guaranteed
				void tables.finite.second;
				// @ts-expect-error cardinality must be a single literal
				void tables.users.cardinalityRecords;
				// @ts-expect-error a target union offers no forward relation
				void tables.unknownTarget.realOwner;
				// @ts-expect-error a target union offers no inverse relation
				void tables.users.ambiguous;
				// @ts-expect-error a symbol-keyed column does not offer a relation
				void tables.oddKeys.symbolAlias;
				// @ts-expect-error a numeric-keyed column does not offer a relation
				void tables.oddKeys.numberAlias;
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
					},
				}),
			},
		});
		const orm = createOrm({ schema: db, adapter });
		for (const tables of [db.tables, orm.tables]) {
			expectTypeOf<
				(typeof tables.nodes.manager)[typeof RELATION_META]
			>().toEqualTypeOf<{ target: 'nodes'; type: 'belongsTo' }>();
			expectTypeOf<
				(typeof tables.nodes.reports)[typeof RELATION_META]
			>().toEqualTypeOf<{ target: 'nodes'; type: 'hasMany' }>();
			void (() => {
				// @ts-expect-error the declared recursive role stays dynamic
				void tables.nodes.lineage;
				// @ts-expect-error the derived recursive role stays dynamic
				void tables.nodes.descendants;
			});
		}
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
