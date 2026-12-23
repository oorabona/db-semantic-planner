// @ts-nocheck — coverage test: runtime assertions on AST nodes
/**
 * Coverage tests for table-ref-factory.ts
 *
 * Focuses on edge cases and branches not covered by table-ref.test.ts
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelIRImpl } from '../model-impl.js';
import type { TableIR } from '../model-ir.js';
import { resetLogger, setLogger } from './logger.js';
import { createOrm } from './orm.js';
import { ref, schema } from './schema.js';
import {
	BRAND,
	COLUMN_META,
	RELATION_META,
	RELATION_PATH,
	TABLE_META,
} from './table-ref.js';
import {
	createAllColumns,
	createColumnRef,
	createRelationRef,
	createTableRef,
	createTablesProxy,
} from './table-ref-factory.js';
import { createMockAdapter } from './test-utils.js';

describe('table-ref-factory coverage', () => {
	describe('enumeration of overlapping keys (#1602)', () => {
		const outfits = {
			derived: {
				id: 'integer',
				user: 'text',
				userId: ref('users'),
				otherId: ref('groups'),
			},
			starColumn: { id: 'integer', '*': 'text' },
			starDerived: {
				id: 'integer',
				'*_id': ref('users', { inverse: 'starOutfits' }),
			},
		};

		it.each([
			[
				'derived',
				'user',
				'ColumnRef',
				['*', 'groups', 'id', 'other', 'otherId', 'user', 'userId', 'users'],
			],
			['starColumn', '*', 'AllColumns', ['*', 'id']],
			['starDerived', '*', 'AllColumns', ['*', '*_id', 'id', 'users']],
		])(
			'lists the overlapping %s key once with its existing value',
			(name, key, brand, keys) => {
				const db = schema({
					...outfits,
					users: { id: 'integer' },
					groups: { id: 'integer' },
				});
				const adapter = createMockAdapter();
				const table = db.tables[name];
				if (name === 'starDerived') {
					expect(db.model.getRelation('starDerived.*')).toMatchObject({
						target: 'users',
						foreignKey: '*_id',
					});
				}
				expect(Object.keys(table).sort()).toEqual(keys);
				expect(table[key][BRAND]).toBe(brand);
				for (const orm of [
					createOrm({ schema: db, adapter }),
					createOrm({ schema: db, adapter, suppressDxWarnings: true }),
					createOrm({ model: db.model, adapter }),
				]) {
					const table = orm.tables[name];
					expect(Object.keys(table).sort()).toEqual(
						[
							...keys,
							'alterColumn',
							'indexes',
							'storageSize',
							'truncate',
							'vacuum',
						].sort(),
					);
					expect(table[key][BRAND]).toBe(brand);
					expect(table.id[COLUMN_META]).toBe('id');
					expect(table[TABLE_META]).toBe(name);
					expect(typeof table.truncate).toBe('function');
					expect(orm.from(table).columns(['id'])).toBeDefined();
				}
			},
		);
	});

	describe('createColumnRef', () => {
		it('should create column ref with table and column metadata', () => {
			const ref = createColumnRef('users', 'email');
			expect(ref[TABLE_META]).toBe('users');
			expect(ref[COLUMN_META]).toBe('email');
			expect(ref[BRAND]).toBe('ColumnRef');
		});

		it('should create column ref with relation path', () => {
			const ref = createColumnRef('posts', 'title', ['author']);
			expect(ref[TABLE_META]).toBe('posts');
			expect(ref[COLUMN_META]).toBe('title');
			expect(ref[RELATION_PATH]).toEqual(['author']);
		});

		it('keeps an empty relation path, which addresses the relation range', () => {
			const ref = createColumnRef('users', 'email', []);
			expect(ref[RELATION_PATH]).toEqual([]);
		});

		it('should support as() method for aliasing', () => {
			const ref = createColumnRef('users', 'email') as {
				as: (alias: string) => unknown;
			};
			const aliased = ref.as('userEmail');
			expect(aliased).toHaveProperty('_alias', 'userEmail');
		});

		it('should validate alias format', () => {
			const ref = createColumnRef('users', 'email') as {
				as: (alias: string) => unknown;
			};
			// Valid aliases
			expect(() => ref.as('validAlias')).not.toThrow();
			expect(() => ref.as('_underscore')).not.toThrow();
			expect(() => ref.as('camelCase123')).not.toThrow();

			// Invalid aliases
			expect(() => ref.as('123invalid')).toThrow(/Invalid alias/);
			expect(() => ref.as('with-dash')).toThrow(/Invalid alias/);
			expect(() => ref.as('with space')).toThrow(/Invalid alias/);
			expect(() => ref.as('with.dot')).toThrow(/Invalid alias/);
		});
	});

	describe('createAllColumns', () => {
		it('should create AllColumns marker', () => {
			const ref = createAllColumns('users');
			expect(ref[TABLE_META]).toBe('users');
			expect(ref[BRAND]).toBe('AllColumns');
		});
	});

	describe('createRelationRef', () => {
		const tables = new Map<string, TableIR>([
			[
				'users',
				{
					name: 'users',
					columns: [
						{ name: 'id', type: 'uuid', nullable: false },
						{ name: 'email', type: 'text', nullable: false },
					],
					primaryKey: 'id',
					foreignKeys: [],
					indexes: [],
				},
			],
			[
				'posts',
				{
					name: 'posts',
					columns: [
						{ name: 'id', type: 'uuid', nullable: false },
						{ name: 'title', type: 'text', nullable: false },
						{ name: 'authorId', type: 'uuid', nullable: false },
					],
					primaryKey: 'id',
					foreignKeys: [
						{
							columns: ['authorId'],
							references: { table: 'users', columns: ['id'] },
						},
					],
					indexes: [],
				},
			],
		]);

		const relations = new Map([
			[
				'posts.author',
				{
					name: 'author',
					source: 'posts',
					target: 'users',
					type: 'belongsTo',
					foreignKey: 'authorId',
					joinDefault: 'auto',
					includeDefault: 'auto',
					cardinality: 'one',
					optionality: 'required',
				},
			],
		]);

		const model = new ModelIRImpl(tables, relations);

		it('should create relation ref with metadata', () => {
			const ref = createRelationRef('posts', 'belongsTo', model);
			expect(ref[BRAND]).toBe('RelationRef');
			expect(ref[RELATION_META]).toEqual({
				target: 'posts',
				type: 'belongsTo',
			});
		});

		it('should build relation path from relationName and parentPath', () => {
			const ref = createRelationRef('posts', 'hasMany', model, 'posts', [
				'author',
			]);
			expect(ref[RELATION_PATH]).toEqual(['author', 'posts']);
		});

		it('should handle wildcard (*) access', () => {
			const ref = createRelationRef('posts', 'hasMany', model);
			const wildcard = (ref as unknown as Record<string, unknown>)['*'];
			expect(wildcard[TABLE_META]).toBe('posts');
			expect(wildcard[BRAND]).toBe('AllColumns');
		});

		it('should handle column access via Proxy', () => {
			const ref = createRelationRef('posts', 'hasMany', model);
			const column = (ref as unknown as Record<string, unknown>).title;
			expect(column[TABLE_META]).toBe('posts');
			expect(column[COLUMN_META]).toBe('title');
		});

		it('should handle nested relation access', () => {
			const ref = createRelationRef('posts', 'hasMany', model);
			const nested = (ref as unknown as Record<string, unknown>).author;
			expect(nested[BRAND]).toBe('RelationRef');
		});

		it('should return undefined for non-existent properties', () => {
			const ref = createRelationRef('posts', 'hasMany', model);
			const result = (ref as unknown as Record<string, unknown>)
				.nonExistentColumn;
			expect(result).toBeUndefined();
		});

		it('should support has() trap for columns', () => {
			const ref = createRelationRef('posts', 'hasMany', model);
			expect('title' in ref).toBe(true);
			expect('nonExistent' in ref).toBe(false);
		});

		it('should support has() trap for wildcard', () => {
			const ref = createRelationRef('posts', 'hasMany', model);
			expect('*' in ref).toBe(true);
		});

		it('should support has() trap for symbols', () => {
			const ref = createRelationRef('posts', 'hasMany', model);
			expect(BRAND in ref).toBe(true);
			expect(Symbol('other') in ref).toBe(false);
		});

		it('should support ownKeys() trap', () => {
			const ref = createRelationRef('posts', 'hasMany', model);
			const keys = Reflect.ownKeys(ref);
			expect(keys).toContain('*');
			expect(keys).toContain('id');
			expect(keys).toContain('title');
			expect(keys).toContain('authorId');
		});

		it('should support getOwnPropertyDescriptor() trap', () => {
			const ref = createRelationRef('posts', 'hasMany', model);
			const desc = Object.getOwnPropertyDescriptor(ref, 'title');
			expect(desc).toBeDefined();
			expect(desc?.enumerable).toBe(true);
			expect(desc?.configurable).toBe(true);
		});

		it('should handle inverse relations', () => {
			const ref = createRelationRef('users', 'belongsTo', model);
			// Access posts via inverse relation
			const posts = (ref as unknown as Record<string, unknown>).posts;
			expect(posts[BRAND]).toBe('RelationRef');
		});
	});

	describe('createTableRef', () => {
		const tables = new Map<string, TableIR>([
			[
				'users',
				{
					name: 'users',
					columns: [
						{ name: 'id', type: 'uuid', nullable: false },
						{ name: 'email', type: 'text', nullable: false },
						{ name: 'constructor', type: 'text', nullable: false }, // Reserved word
					],
					primaryKey: 'id',
					foreignKeys: [],
					indexes: [],
				},
			],
			[
				'posts',
				{
					name: 'posts',
					columns: [
						{ name: 'id', type: 'uuid', nullable: false },
						{ name: 'title', type: 'text', nullable: false },
						{ name: 'authorId', type: 'uuid', nullable: false },
					],
					primaryKey: 'id',
					foreignKeys: [
						{
							columns: ['authorId'],
							references: { table: 'users', columns: ['id'] },
						},
					],
					indexes: [],
				},
			],
		]);

		const relations = new Map([
			[
				'posts.author',
				{
					name: 'author',
					source: 'posts',
					target: 'users',
					type: 'belongsTo',
					foreignKey: 'authorId',
					joinDefault: 'auto',
					includeDefault: 'auto',
					cardinality: 'one',
					optionality: 'required',
				},
			],
		]);

		const model = new ModelIRImpl(tables, relations);

		it('should create table ref with metadata', () => {
			const ref = createTableRef('users', model);
			expect(ref[TABLE_META]).toBe('users');
			expect(ref[BRAND]).toBe('TableRef');
		});

		it('should throw if table does not exist', () => {
			expect(() => createTableRef('nonExistent', model)).toThrow(
				/Table "nonExistent" not found/,
			);
		});

		it('should handle wildcard (*) access', () => {
			const ref = createTableRef('users', model);
			const wildcard = (ref as unknown as Record<string, unknown>)['*'];
			expect(wildcard[TABLE_META]).toBe('users');
			expect(wildcard[BRAND]).toBe('AllColumns');
		});

		it('should handle column access', () => {
			const ref = createTableRef('users', model);
			const column = (ref as unknown as Record<string, unknown>).email;
			expect(column[TABLE_META]).toBe('users');
			expect(column[COLUMN_META]).toBe('email');
		});

		it('should handle relation access', () => {
			const ref = createTableRef('posts', model);
			const relation = (ref as unknown as Record<string, unknown>).author;
			expect(relation[BRAND]).toBe('RelationRef');
		});

		it('should handle reserved word column names', () => {
			// Create a table with a non-built-in reserved word
			const tablesWithReserved = new Map<string, TableIR>([
				[
					'test',
					{
						name: 'test',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'class', type: 'text', nullable: false }, // Reserved word but not built-in
						],
						primaryKey: 'id',
						foreignKeys: [],
						indexes: [],
					},
				],
			]);

			const modelWithReserved = new ModelIRImpl(tablesWithReserved, new Map());
			const ref = createTableRef('test', modelWithReserved);

			// A reserved word is a column name like any other
			const column = (ref as unknown as Record<string, unknown>).class;
			expect(column[COLUMN_META]).toBe('class');
		});

		it('should return undefined for non-existent properties', () => {
			const ref = createTableRef('users', model);
			const result = (ref as unknown as Record<string, unknown>).nonExistent;
			expect(result).toBeUndefined();
		});

		it('should support has() trap for columns', () => {
			const ref = createTableRef('users', model);
			expect('email' in ref).toBe(true);
			expect('nonExistent' in ref).toBe(false);
		});

		it('should support has() trap for wildcard', () => {
			const ref = createTableRef('users', model);
			expect('*' in ref).toBe(true);
		});

		it('should support has() trap for symbols', () => {
			const ref = createTableRef('users', model);
			expect(BRAND in ref).toBe(true);
			expect(Symbol('other') in ref).toBe(false);
		});

		it('should support ownKeys() trap', () => {
			const ref = createTableRef('users', model);
			const keys = Reflect.ownKeys(ref);
			expect(keys).toContain('*');
			expect(keys).toContain('id');
			expect(keys).toContain('email');
		});

		it('should support getOwnPropertyDescriptor() trap', () => {
			const ref = createTableRef('users', model);
			const desc = Object.getOwnPropertyDescriptor(ref, 'email');
			expect(desc).toBeDefined();
			expect(desc?.enumerable).toBe(true);
			expect(desc?.configurable).toBe(true);
		});

		it('should handle inverse relations', () => {
			const ref = createTableRef('users', model);
			// posts should be available as inverse relation
			const posts = (ref as unknown as Record<string, unknown>).posts;
			expect(posts[BRAND]).toBe('RelationRef');
		});

		it('should skip self-referential inverse relations', () => {
			// Create a self-referential table
			const selfRefTables = new Map<string, TableIR>([
				[
					'categories',
					{
						name: 'categories',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'parentId', type: 'uuid', nullable: true },
						],
						primaryKey: 'id',
						foreignKeys: [
							{
								columns: ['parentId'],
								references: { table: 'categories', columns: ['id'] },
							},
						],
						indexes: [],
					},
				],
			]);

			const selfRefRelations = new Map([
				[
					'categories.parent',
					{
						name: 'parent',
						source: 'categories',
						target: 'categories',
						type: 'belongsTo',
						foreignKey: 'parentId',
						joinDefault: 'auto',
						includeDefault: 'auto',
						cardinality: 'one',
						optionality: 'optional',
					},
				],
			]);

			const selfRefModel = new ModelIRImpl(selfRefTables, selfRefRelations);
			const ref = createTableRef('categories', selfRefModel);

			// Should have direct relation
			const parent = (ref as unknown as Record<string, unknown>).parent;
			expect(parent[BRAND]).toBe('RelationRef');
		});
	});

	describe('createTablesProxy', () => {
		const tables = new Map<string, TableIR>([
			[
				'users',
				{
					name: 'users',
					columns: [{ name: 'id', type: 'uuid', nullable: false }],
					primaryKey: 'id',
					foreignKeys: [],
					indexes: [],
				},
			],
			[
				'posts',
				{
					name: 'posts',
					columns: [{ name: 'id', type: 'uuid', nullable: false }],
					primaryKey: 'id',
					foreignKeys: [],
					indexes: [],
				},
			],
		]);

		const model = new ModelIRImpl(tables, new Map());

		it('should create tables proxy', () => {
			const proxy = createTablesProxy(model, ['users', 'posts']);
			expect(proxy).toBeDefined();
		});

		it('should return TableRef for valid table names', () => {
			const proxy = createTablesProxy(model, ['users', 'posts']);
			const users = (proxy as unknown as Record<string, unknown>).users;
			expect(users[BRAND]).toBe('TableRef');
			expect(users[TABLE_META]).toBe('users');
		});

		it('should cache TableRef instances', () => {
			const proxy = createTablesProxy(model, ['users', 'posts']);
			const users1 = (proxy as unknown as Record<string, unknown>).users;
			const users2 = (proxy as unknown as Record<string, unknown>).users;
			expect(users1).toBe(users2); // Same instance
		});

		it('should return undefined for non-existent tables', () => {
			const proxy = createTablesProxy(model, ['users', 'posts']);
			const result = (proxy as unknown as Record<string, unknown>).nonExistent;
			expect(result).toBeUndefined();
		});

		it('should return undefined for symbols', () => {
			const proxy = createTablesProxy(model, ['users', 'posts']);
			const result = (proxy as unknown as Record<symbol, unknown>)[
				Symbol('test')
			];
			expect(result).toBeUndefined();
		});

		it('should support has() trap', () => {
			const proxy = createTablesProxy(model, ['users', 'posts']);
			expect('users' in proxy).toBe(true);
			expect('posts' in proxy).toBe(true);
			expect('nonExistent' in proxy).toBe(false);
		});

		it('should return false for has() with symbols', () => {
			const proxy = createTablesProxy(model, ['users', 'posts']);
			expect(Symbol('test') in proxy).toBe(false);
		});

		it('should support ownKeys() trap', () => {
			const proxy = createTablesProxy(model, ['users', 'posts']);
			const keys = Reflect.ownKeys(proxy);
			expect(keys).toEqual(['users', 'posts']);
		});

		it('should support getOwnPropertyDescriptor() trap', () => {
			const proxy = createTablesProxy(model, ['users', 'posts']);
			const desc = Object.getOwnPropertyDescriptor(proxy, 'users');
			expect(desc).toBeDefined();
			expect(desc?.enumerable).toBe(true);
			expect(desc?.configurable).toBe(true);
		});

		it('should create TableRef in getOwnPropertyDescriptor if not cached', () => {
			const proxy = createTablesProxy(model, ['users', 'posts']);
			// First call should create and cache
			const desc1 = Object.getOwnPropertyDescriptor(proxy, 'users');
			expect(desc1?.value[BRAND]).toBe('TableRef');
			// Second call should return cached
			const desc2 = Object.getOwnPropertyDescriptor(proxy, 'users');
			expect(desc1?.value).toBe(desc2?.value);
		});

		it('should return undefined for getOwnPropertyDescriptor on non-existent', () => {
			const proxy = createTablesProxy(model, ['users', 'posts']);
			const desc = Object.getOwnPropertyDescriptor(proxy, 'nonExistent');
			expect(desc).toBeUndefined();
		});
	});

	describe('declared names win over the members of the ref (#1703, #1707, #1728)', () => {
		const NAMES = [
			'toString',
			'valueOf',
			'constructor',
			'hasOwnProperty',
			'_type',
			'name',
			'length',
			'class',
			'delete',
		];
		const db = schema({
			departments: {
				id: { type: 'integer', primaryKey: true },
				...Object.fromEntries(NAMES.map((name) => [name, 'text'])),
			},
			employees: {
				id: { type: 'integer', primaryKey: true },
				department_id: ref('departments', { as: 'department' }),
			},
		});
		const orm = createOrm({ schema: db, adapter: createMockAdapter() });
		const places = [
			['db.tables', () => db.tables.departments],
			['orm.tables', () => orm.tables.departments],
			['a relation', () => orm.tables.employees.department],
		];

		afterEach(() => {
			resetLogger();
		});

		it.each(places)(
			'returns each column from %s, without a warning',
			(_, read) => {
				const warn = vi.fn();
				setLogger({ warn });
				const table = read();
				expect(
					NAMES.map((name) => [
						table[name]?.[BRAND],
						table[name]?.[TABLE_META],
						table[name]?.[COLUMN_META],
					]),
				).toStrictEqual(
					NAMES.map((name) => ['ColumnRef', 'departments', name]),
				);
				expect(warn).not.toHaveBeenCalled();
			},
		);

		it.each(places)('enumerates each column of %s once', (_, read) => {
			const keys = Object.keys(read());
			expect(keys.filter((key) => NAMES.includes(key)).sort()).toStrictEqual(
				[...NAMES].sort(),
			);
			expect(new Set(keys).size).toBe(keys.length);
			expect(
				Object.getOwnPropertyDescriptor(read(), '_type')?.value?.[COLUMN_META],
			).toBe('_type');
		});

		it('keeps the members of the ref when no column or relation has their name', () => {
			const table = db.tables.employees;
			expect(table.toString).toBe(Object.prototype.toString);
			expect(table.missing).toBeUndefined();
			const relation = createRelationRef('employees', 'hasMany', db.model);
			expect(relation.toString).toBe(Object.prototype.toString);
			expect('_type' in relation).toBe(true);
			expect(relation._type).toBeUndefined();
		});

		describe('relations named like a member', () => {
			const id = { type: 'integer', primaryKey: true };
			const sites = schema(
				{
					users: { id },
					kinds: { id },
					valueOf: { id },
					constructor: { id },
					people: { id },
					sites: {
						id,
						toString_id: ref('users'),
						kindId: ref('kinds', { as: '_type' }),
						valueId: 'integer',
						firstId: 'integer',
						secondId: 'integer',
						ownerId: 'integer',
						guardId: 'integer',
					},
					hasOwnProperty: { id, siteId: ref('sites') },
					crews: { id, siteId: ref('sites', { as: 'site' }) },
				},
				{
					sites: {
						foreignKeys: [
							['valueOf', 'valueId', 'value'],
							['constructor', 'firstId', 'first'],
							['constructor', 'secondId', 'second'],
							['people', 'ownerId', 'owner'],
							['people', 'guardId', 'guard'],
						].map(([table, column, as]) =>
							ref(table, {
								name: `${as}_fk`,
								columns: [column],
								as,
								inverse: `${as}Sites`,
							}),
						),
					},
				},
			);
			const maps = [
				['db.tables', sites.tables],
				[
					'orm.tables',
					createOrm({ schema: sites, adapter: createMockAdapter() }).tables,
				],
			];
			const read = (parent, name) => [
				parent[name]?.[BRAND],
				parent[name]?.[RELATION_META],
				parent[name]?.[RELATION_PATH],
			];

			it.each(maps)('returns each relation from a table of %s', (_, tables) => {
				expect(
					['toString', '_type', 'valueOf', 'hasOwnProperty'].map((name) =>
						read(tables.sites, name),
					),
				).toStrictEqual([
					['RelationRef', { target: 'users', type: 'belongsTo' }, ['toString']],
					['RelationRef', { target: 'kinds', type: 'belongsTo' }, ['_type']],
					['RelationRef', { target: 'valueOf', type: 'belongsTo' }, ['value']],
					[
						'RelationRef',
						{ target: 'hasOwnProperty', type: 'hasMany' },
						['hasOwnProperty'],
					],
				]);
			});

			it.each(maps)(
				'returns each relation after a relation of %s',
				(_, tables) => {
					expect(
						['toString', '_type', 'valueOf', 'hasOwnProperty'].map((name) =>
							read(tables.crews.site, name),
						),
					).toStrictEqual([
						[
							'RelationRef',
							{ target: 'users', type: 'belongsTo' },
							['site', 'toString'],
						],
						[
							'RelationRef',
							{ target: 'kinds', type: 'belongsTo' },
							['site', '_type'],
						],
						[
							'RelationRef',
							{ target: 'valueOf', type: 'belongsTo' },
							['site', 'value'],
						],
						[
							'RelationRef',
							{ target: 'hasOwnProperty', type: 'hasMany' },
							['site', 'hasOwnProperty'],
						],
					]);
				},
			);

			it('keeps the member when a table name matches two relations', () => {
				expect(
					['first', 'second'].map((name) =>
						read(sites.tables.crews.site, name),
					),
				).toStrictEqual([
					[
						'RelationRef',
						{ target: 'constructor', type: 'belongsTo' },
						['site', 'first'],
					],
					[
						'RelationRef',
						{ target: 'constructor', type: 'belongsTo' },
						['site', 'second'],
					],
				]);
				expect(sites.tables.sites.constructor).toBe(Object);
				expect(sites.tables.crews.site.constructor).toBe(Object);
				expect(sites.tables.crews.site.people).toBeUndefined();
			});

			it('keeps the members after a relation when nothing has their name', () => {
				const { site } = sites.tables.crews;
				expect(site.isPrototypeOf).toBe(Object.prototype.isPrototypeOf);
				expect(site.missing).toBeUndefined();
			});
		});

		it('enumerates a physical star column once after a relation (#1699)', () => {
			const { owner } = schema({
				owners: { id: 'integer', '*': 'text' },
				posts: { id: 'integer', ownerId: ref('owners') },
			}).tables.posts;
			expect(Object.keys(owner)).toStrictEqual(['_type', '*', 'id']);
			expect(owner['*'][BRAND]).toBe('AllColumns');
		});
	});
});
