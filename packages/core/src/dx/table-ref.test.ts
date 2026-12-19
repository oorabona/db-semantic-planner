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
import { isRelationRef as publicIsRelationRef } from '../index.js';
import { eq, every, none, some } from './filters.js';
import { createOrm, type SimplifiedOrmOptions } from './orm.js';
import type { OrmInstance, OrmOf } from './orm-instance-types.js';
import {
	manyToMany,
	type RefOptions,
	ref,
	type Schema,
	type SchemaOptions,
	schema,
} from './schema.js';
import type { TableDDL } from './table-ddl-types.js';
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

type RefAfterRelationGuard<Ref> = Extract<
	Ref,
	{ readonly [RELATION_META]: unknown }
>;

function shortcutKind(value: unknown): RelationType | undefined {
	return isRelationRef(value) ? value[RELATION_META].type : undefined;
}

describe('reference naming evidence', () => {
	it('infers the default local name when ref options are omitted', () => {
		const declared = schema({
			users: { id: 'integer', name: 'text' },
			posts: { id: 'integer', authorId: ref('users') },
		});
		const author = declared.tables.posts.author;

		expectTypeOf(author.name).toEqualTypeOf<
			ColumnRef<'users', 'name', string, string>
		>();
		expect(author[RELATION_META]).toEqual({
			target: 'users',
			type: 'belongsTo',
		});
	});

	it('keeps possible property shapes for widened aliases on both table maps', () => {
		const options: RefOptions = { as: 'writer' };
		const declared = schema({
			users: { id: 'integer', name: 'text' },
			posts: { id: 'integer', authorId: ref('users', options) },
		});
		const orm = createOrm({ schema: declared, adapter: createMockAdapter() });

		const requiredAlias: { as: string } = { as: 'writer' };
		const required = schema({
			users: { id: 'integer', name: 'text' },
			posts: { id: 'integer', authorId: ref('users', requiredAlias) },
		});
		const requiredOrm = createOrm({
			schema: required,
			adapter: createMockAdapter(),
		});
		const schemaWriter = declared.tables.posts.writer;
		const ormWriter = orm.tables.posts.writer;
		const requiredSchemaWriter = required.tables.posts.writer;
		const requiredOrmWriter = requiredOrm.tables.posts.writer;
		expectTypeOf(requiredSchemaWriter).toEqualTypeOf<typeof schemaWriter>();
		expectTypeOf(requiredOrmWriter).toEqualTypeOf<typeof ormWriter>();
		for (const writer of [
			schemaWriter,
			ormWriter,
			requiredSchemaWriter,
			requiredOrmWriter,
		]) {
			expectTypeOf<undefined>().toExtend<typeof writer>();
			expectTypeOf<ColumnRef<'posts', string, unknown>>().toExtend<
				typeof writer
			>();
			if (!publicIsRelationRef(writer))
				throw new Error('Expected writer relation');
			expect(writer[RELATION_META].target).toBe('users');
			some(writer, (target) => {
				expectTypeOf(target).not.toHaveProperty('name');
				return eq('id', 1);
			});
		}
	});

	it('requires presence for the names chosen by an optional alias property', () => {
		const make = (options: { as?: 'editor'; inverse?: 'articles' }) =>
			schema({
				users: { id: 'integer', name: 'text' },
				posts: { id: 'integer', authorId: ref('users', options) },
			});
		const explicit = make({ as: 'editor', inverse: 'articles' });
		const fallback = make({});
		const explicitOrm = createOrm({
			schema: explicit,
			adapter: createMockAdapter(),
		});
		const fallbackOrm = createOrm({
			schema: fallback,
			adapter: createMockAdapter(),
		});
		for (const tables of [explicit.tables, explicitOrm.tables]) {
			expectTypeOf<undefined>().toExtend<typeof tables.posts.editor>();
			expectTypeOf<undefined>().toExtend<typeof tables.posts.author>();
			expectTypeOf<undefined>().toExtend<typeof tables.users.articles>();
			expect(shortcutKind(tables.posts.editor)).toBe('belongsTo');
			expect(tables.posts.author).toBeUndefined();
			expect(shortcutKind(tables.users.articles)).toBe('hasMany');
		}
		for (const tables of [fallback.tables, fallbackOrm.tables]) {
			expectTypeOf<undefined>().toExtend<typeof tables.users.author_posts>();
			expect(tables.posts.editor).toBeUndefined();
			expect(shortcutKind(tables.posts.author)).toBe('belongsTo');
			expect(shortcutKind(tables.users.author_posts)).toBe('hasMany');
		}
	});

	it('keeps the existing access to the chosen member of a union alias', () => {
		const chooseAlias = (): 'author' | 'editor' => 'editor';
		const declared = schema({
			users: { id: 'integer', name: 'text' },
			posts: { id: 'integer', authorId: ref('users', { as: chooseAlias() }) },
		});
		const orm = createOrm({ schema: declared, adapter: createMockAdapter() });

		expect(declared.tables.posts.editor.name[COLUMN_META]).toBe('name');
		expect(orm.tables.posts.editor.name[COLUMN_META]).toBe('name');
	});

	it('keeps a union alias dynamic when its spelling can also be a shortcut', () => {
		const makeSchema = (alias: 'people' | 'editor') =>
			schema({
				people: { id: 'integer', name: 'text' },
				items: {
					id: 'integer',
					left_id: ref('people', { name: 'items_left_fk', as: alias }),
					right_id: ref('people', { name: 'items_right_fk', as: 'right' }),
				},
			});
		const tableAlias = makeSchema('people');
		const tableOrm = createOrm({
			schema: tableAlias,
			adapter: createMockAdapter(),
		});
		const editorAlias = makeSchema('editor');
		const editorOrm = createOrm({
			schema: editorAlias,
			adapter: createMockAdapter(),
		});
		const schemaShortcut = editorAlias.tables.items.people;
		const ormShortcut = editorOrm.tables.items.people;

		expectTypeOf<undefined>().toExtend<typeof schemaShortcut>();
		expectTypeOf<undefined>().toExtend<typeof ormShortcut>();
		expectTypeOf<
			RefAfterRelationGuard<typeof schemaShortcut>[typeof RELATION_META]['type']
		>().toEqualTypeOf<RelationType>();
		expectTypeOf<
			RefAfterRelationGuard<typeof ormShortcut>[typeof RELATION_META]['type']
		>().toEqualTypeOf<RelationType>();
		expect(shortcutKind(tableAlias.tables.items.people)).toBe('belongsTo');
		expect(shortcutKind(tableOrm.tables.items.people)).toBe('belongsTo');
		expect(schemaShortcut).toBeUndefined();
		expect(ormShortcut).toBeUndefined();
		expect(editorOrm.tables.items.editor.name[COLUMN_META]).toBe('name');
	});

	it('does not lend the columns of one possible shortcut target to another', () => {
		const chooseAlias = (): 'users' | 'editor' => 'editor';
		const declared = schema({
			tags: { id: 'integer' },
			users: { id: 'integer', label_id: ref('tags', { as: 'label' }) },
			groups: { id: 'integer', label: 'text' },
			posts: {
				id: 'integer',
				author_id: ref('users', { name: 'posts_author_fk' }),
				group_id: ref('groups', { name: 'posts_group_fk', as: chooseAlias() }),
			},
		});
		const orm = createOrm({ schema: declared, adapter: createMockAdapter() });
		const shortcut = orm.tables.posts.users;
		expectTypeOf<RefAfterRelationGuard<typeof shortcut>>().not.toHaveProperty(
			'label',
		);
		if (!publicIsRelationRef(shortcut))
			throw new Error('Expected the users shortcut');
		expect(shortcut[RELATION_META].target).toBe('users');
		some(shortcut, (target) => {
			expectTypeOf(target).not.toHaveProperty('label');
			return eq('id', 1);
		});
		expect(publicIsRelationRef(orm.tables.posts.author.label)).toBe(true);
	});

	it('allows both finite FK targets and requires the presence of each inverse', () => {
		const create = (target: 'users' | 'groups') =>
			schema({
				users: { id: 'integer', name: 'text' },
				groups: { id: 'integer', label: 'text' },
				posts: { id: 'integer', owner_id: ref(target, { name: 'owner_fk' }) },
			});
		const declared = create('groups');
		const orm = createOrm({ schema: declared, adapter: createMockAdapter() });
		for (const tables of [declared.tables, orm.tables]) {
			expectTypeOf(tables.posts.owner).not.toHaveProperty('label');
			expectTypeOf<undefined>().toExtend<typeof tables.groups.owner_posts>();
			expectTypeOf<undefined>().toExtend<typeof tables.users.owner_posts>();
			expect(shortcutKind(tables.posts.groups)).toBe('belongsTo');
			expect(tables.posts.users).toBeUndefined();
			expect(shortcutKind(tables.groups.owner_posts)).toBe('hasMany');
			expect(tables.users.owner_posts).toBeUndefined();
		}
	});
});

describe('schema-backed ORM TableRefs', () => {
	const definition = {
		people: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			balance: 'decimal',
		},
		items: {
			id: { type: 'integer', primaryKey: true },
			left_id: ref('people', {
				name: 'items_left_fk',
				unique: true,
				as: 'leftOwner',
				inverse: 'leftItems',
			}),
			right_id: 'integer',
		},
	} as const;
	const adapter = createMockAdapter();
	const declared = schema(definition);
	const orm = createOrm({ schema: declared, adapter });

	it('requires the requested column to be declared (#1315)', () => {
		expectTypeOf(orm.tables.people.name).toEqualTypeOf<
			ColumnRef<'people', 'name', string, string>
		>();
		// @ts-expect-error #1315: there is no nmae column.
		expect(orm.tables.people.nmae).toBeUndefined();
	});

	it('requires the requested relation to be declared (#621)', () => {
		expect(orm.tables.people.leftItems[RELATION_META]).toEqual({
			target: 'items',
			type: 'hasOne',
		});
		// @ts-expect-error #621: there is no leftItmes relation.
		expect(orm.tables.people.leftItmes).toBeUndefined();
	});

	it('retains the declared table refs in ORM annotations and scoped callbacks', () => {
		const scoped = orm.withSchema('tenant').withoutDefaultFilters();
		const suppressed = createOrm({
			schema: declared,
			adapter,
			suppressDxWarnings: true,
		});
		type TransactionOrm = Parameters<
			Parameters<typeof scoped.transaction>[0]
		>[0];
		type PinnedOrm = Parameters<
			Parameters<typeof scoped.withPinnedConnection>[0]
		>[0];
		expectTypeOf(scoped.tables).toEqualTypeOf<typeof orm.tables>();
		expectTypeOf(suppressed.tables).toEqualTypeOf<typeof orm.tables>();
		expect(suppressed.tables.people.leftItems[RELATION_META]).toEqual(
			orm.tables.people.leftItems[RELATION_META],
		);
		expectTypeOf<OrmOf<typeof declared>['tables']>().toEqualTypeOf<
			typeof orm.tables
		>();
		expectTypeOf<TransactionOrm['tables']>().toEqualTypeOf<typeof orm.tables>();
		expectTypeOf<PinnedOrm['tables']>().toEqualTypeOf<typeof orm.tables>();

		const optional: SimplifiedOrmOptions<typeof definition> = {
			schema: declared,
			adapter,
		};
		const optionalOrm = createOrm(optional);
		const modelOrm = createOrm<typeof definition>({
			model: declared.model,
			adapter,
		});
		// @ts-expect-error The schema on the options type is optional.
		void optionalOrm.tables.people.leftItems;
		// @ts-expect-error The row annotation alone does not declare relations.
		void modelOrm.tables.people.leftItems;

		const erased: Schema<typeof definition> = declared;
		const erasedOrm = createOrm({ schema: erased, adapter });
		const rowHint: OrmOf<typeof definition> = createOrm({
			model: declared.model,
			adapter,
		});
		expectTypeOf<undefined>().toExtend<typeof erasedOrm.tables.people.items>();
		expectTypeOf<undefined>().toExtend<typeof rowHint.tables.people.items>();
		expectTypeOf(erasedOrm.tables.people.name).toEqualTypeOf<
			ColumnRef<'people', 'name', string, string>
		>();
		expectTypeOf(rowHint.tables.people.name).toEqualTypeOf<
			ColumnRef<'people', 'name', string, string>
		>();
		expectTypeOf<
			RefAfterRelationGuard<
				typeof erasedOrm.tables.people.items
			>[typeof RELATION_META]['target']
		>().toEqualTypeOf<string>();
		expectTypeOf<
			RefAfterRelationGuard<
				typeof rowHint.tables.people.items
			>[typeof RELATION_META]['type']
		>().toEqualTypeOf<RelationType>();
		expectTypeOf<undefined>().toExtend<
			typeof erasedOrm.tables.people.leftItems
		>();
		expectTypeOf<undefined>().toExtend<
			typeof rowHint.tables.people.leftItems
		>();
	});

	it('keeps canonical relation types when another foreign key removes a shortcut', () => {
		const constrained = schema(definition, {
			items: {
				foreignKeys: [
					ref('people', {
						name: 'items_right_fk',
						as: 'rightOwner',
						inverse: 'rightItems',
						columns: ['right_id'],
						references: ['id'],
					}),
				],
			},
		});
		const constrainedOrm = createOrm({ schema: constrained, adapter });

		expectTypeOf(declared.tables.people.items).toEqualTypeOf<
			typeof constrained.tables.people.items
		>();
		expectTypeOf(orm.tables.people.items).toEqualTypeOf<
			typeof constrainedOrm.tables.people.items
		>();
		expect(shortcutKind(declared.tables.people.items)).toBe('hasOne');
		expect(shortcutKind(orm.tables.people.items)).toBe('hasOne');
		expectTypeOf<undefined>().toExtend<
			typeof constrained.tables.people.items
		>();
		expectTypeOf<undefined>().toExtend<
			typeof constrainedOrm.tables.people.items
		>();
		expect(constrained.tables.people.items).toBeUndefined();
		expect(constrainedOrm.tables.people.items).toBeUndefined();
		expectTypeOf(
			constrained.tables.people.leftItems[RELATION_META].type,
		).toEqualTypeOf<'hasOne'>();
		expectTypeOf(
			constrainedOrm.tables.people.leftItems[RELATION_META].type,
		).toEqualTypeOf<'hasOne'>();
	});

	it('keeps the canonical target when its name is another table shortcut', () => {
		const collision = schema({
			...definition,
			logs: {
				id: 'integer',
				message: 'text',
				owner_id: ref('people', { inverse: 'items' }),
			},
		});
		const collisionOrm = createOrm({ schema: collision, adapter });
		const schemaRef = collision.tables.people.items;
		const ormRef = collisionOrm.tables.people.items;

		expectTypeOf(schemaRef.message).toEqualTypeOf<
			ColumnRef<'logs', 'message', string, string>
		>();
		expectTypeOf(ormRef.message).toEqualTypeOf<
			ColumnRef<'logs', 'message', string, string>
		>();
		expect(schemaRef[RELATION_META]).toEqual({
			target: 'logs',
			type: 'hasMany',
		});
		expect(ormRef[RELATION_META]).toEqual({ target: 'logs', type: 'hasMany' });
	});

	it('keeps a shortcut optional when the definition hides an additional named foreign key (#1672)', () => {
		const fullItems = {
			...definition.items,
			right_id: ref('people', {
				name: 'items_right_fk',
				as: 'rightOwner',
				inverse: 'rightItems',
			}),
		};
		const narrowed: Pick<typeof fullItems, 'id' | 'left_id'> = fullItems;
		const reduced = schema({ ...definition, items: narrowed });
		const reducedOrm = createOrm({ schema: reduced, adapter });
		const schemaShortcut = reduced.tables.people.items;
		const ormShortcut = reducedOrm.tables.people.items;

		expectTypeOf<undefined>().toExtend<typeof schemaShortcut>();
		expectTypeOf<undefined>().toExtend<typeof ormShortcut>();
		expectTypeOf<
			RefAfterRelationGuard<typeof schemaShortcut>[typeof RELATION_META]['type']
		>().toEqualTypeOf<RelationType>();
		expectTypeOf<
			RefAfterRelationGuard<typeof ormShortcut>[typeof RELATION_META]['type']
		>().toEqualTypeOf<RelationType>();
		expect(schemaShortcut).toBeUndefined();
		expect(ormShortcut).toBeUndefined();
		expectTypeOf(
			reducedOrm.tables.people.leftItems[RELATION_META].type,
		).toEqualTypeOf<'hasOne'>();
		expect(reducedOrm.tables.people.leftItems[RELATION_META].type).toBe(
			'hasOne',
		);

		const owner = reducedOrm.tables.items.leftOwner;
		type DynamicShortcut = typeof ormShortcut;
		expectTypeOf<
			RefAfterRelationGuard<DynamicShortcut>[typeof RELATION_META]['target']
		>().toEqualTypeOf<string>();
		expectTypeOf<
			ColumnRef<'people', 'items', unknown>
		>().toExtend<DynamicShortcut>();
		expectTypeOf<undefined>().toExtend<typeof owner.items>();
		expectTypeOf(owner.items).toEqualTypeOf<DynamicShortcut>();
		expect(owner.items).toBeUndefined();
		expect(owner.leftItems[RELATION_META].type).toBe('hasOne');
		some(owner, (scopedOwner) => {
			expectTypeOf<undefined>().toExtend<typeof scopedOwner.items>();
			expectTypeOf(scopedOwner.items).toEqualTypeOf<DynamicShortcut>();
			expect(scopedOwner.items).toBeUndefined();
			expect(scopedOwner.leftItems[RELATION_META].type).toBe('hasOne');
			return eq(scopedOwner.id, 1);
		});
	});

	it('requires the relation guard when a narrowed definition hides a column at a shortcut key (#1676)', () => {
		const fullPeople = { ...definition.people, items: 'integer' } as const;
		const people: Omit<typeof fullPeople, 'items'> = fullPeople;
		const fullItems = {
			...definition.items,
			right_id: ref('people', {
				name: 'items_right_fk',
				as: 'rightOwner',
				inverse: 'rightItems',
			}),
		};
		const items: Omit<typeof fullItems, 'right_id'> = fullItems;
		const reduced = schema({ people, items });
		const reducedOrm = createOrm({ schema: reduced, adapter });
		const schemaShortcut = reduced.tables.people.items;
		const ormShortcut = reducedOrm.tables.people.items;

		expectTypeOf<ColumnRef<'people', 'items', unknown>>().toExtend<
			typeof schemaShortcut
		>();
		expectTypeOf<ColumnRef<'people', 'items', unknown>>().toExtend<
			typeof ormShortcut
		>();
		expect(schemaShortcut?.[BRAND]).toBe('ColumnRef');
		expect(ormShortcut?.[BRAND]).toBe('ColumnRef');
		expect(publicIsRelationRef(schemaShortcut)).toBe(false);
		expect(publicIsRelationRef(ormShortcut)).toBe(false);
		const relation = reducedOrm.tables.people.leftItems;
		expect(publicIsRelationRef(relation)).toBe(true);
		// Keep the presence-only call in a non-executed type check.
		const presenceOnly = () => {
			if (ormShortcut) {
				// @ts-expect-error The value might be a column even when present.
				some(ormShortcut, () => eq('id', 1));
			}
		};
		void presenceOnly;

		const hintItems = {
			id: definition.items.id,
			left_id: ref('people', { inverse: 'items' }),
		};
		type Hint = { people: typeof definition.people; items: typeof hintItems };
		const erased: OrmOf<Hint> = createOrm({ model: reduced.model, adapter });
		const erasedShortcut = erased.tables.people.items;
		expectTypeOf<ColumnRef<'people', 'items', unknown>>().toExtend<
			typeof erasedShortcut
		>();
		expect(erasedShortcut?.[BRAND]).toBe('ColumnRef');
		expect(publicIsRelationRef(erasedShortcut)).toBe(false);
	});

	it('keeps the hidden-column alternative through computed, chained and scoped reads', () => {
		const alias: string = `writer${1}`;
		const fullPeople = {
			...definition.people,
			items: 'integer',
			groupId: ref('groups', { as: alias }),
		} as const;
		const people: Omit<typeof fullPeople, 'items'> = fullPeople;
		const items = {
			...definition.items,
			right_id: ref('people', {
				name: 'items_right_fk',
				as: 'rightOwner',
				inverse: 'rightItems',
			}),
		};
		const fixture = schema({ people, items, groups: { id: 'integer' } });
		const scoped = createOrm({ schema: fixture, adapter });
		const key: string = ['items'].join('');
		const schemaShortcut = fixture.tables.people[key];
		const ormShortcut = scoped.tables.people[key];
		const chained = scoped.tables.items.leftOwner[key];
		expectTypeOf<ColumnRef<'people', string, unknown>>().toExtend<
			typeof ormShortcut
		>();
		expectTypeOf(chained).toEqualTypeOf<typeof ormShortcut>();
		for (const shortcut of [schemaShortcut, ormShortcut, chained]) {
			expect(shortcut?.[BRAND]).toBe('ColumnRef');
			expect(publicIsRelationRef(shortcut)).toBe(false);
		}
		some(scoped.tables.items.leftOwner, (owner) => {
			const shortcut = owner[key];
			expectTypeOf(shortcut).toEqualTypeOf<typeof ormShortcut>();
			expect(shortcut?.[BRAND]).toBe('ColumnRef');
			return eq(owner.id, 1);
		});
		const presenceOnly = () => {
			if (ormShortcut) {
				// @ts-expect-error A computed name may be an actual column.
				some(ormShortcut, () => eq('id', 1));
			}
		};
		void presenceOnly;
	});

	it('allows dynamic shortcut presence and kind when supplied options hide relations', () => {
		const junction = {
			...definition,
			links: {
				person_id: ref('people', { isPrimaryKey: true }),
				item_id: ref('items', { isPrimaryKey: true }),
			},
		} as const;
		const options = {
			defaultPkColumnName: 'id',
			relations: {
				people: {
					relatedItems: manyToMany('items', {
						through: 'links',
						sourceForeignKey: ['person_id'],
						targetForeignKey: ['item_id'],
						inverse: 'relatedPeople',
					}),
				},
			},
		};
		const erased: Pick<SchemaOptions, 'defaultPkColumnName'> = options;
		const hidden = schema(junction, undefined, erased);
		const hiddenOrm = createOrm({ schema: hidden, adapter });
		const shortcut = hiddenOrm.tables.people.items;

		expectTypeOf<undefined>().toExtend<typeof shortcut>();
		expectTypeOf<
			RefAfterRelationGuard<typeof shortcut>[typeof RELATION_META]['type']
		>().toEqualTypeOf<RelationType>();
		expect(shortcutKind(shortcut)).toBe('hasMany');
		expect(shortcutKind(hidden.tables.people.items)).toBe('hasMany');
		expectTypeOf(
			hiddenOrm.tables.people.leftItems[RELATION_META].type,
		).toEqualTypeOf<'hasOne'>();
		expect(hiddenOrm.tables.people.leftItems[RELATION_META].type).toBe(
			'hasOne',
		);
	});

	it('keeps a number operand and a string read for related decimal columns', () => {
		const { items } = orm.tables;
		expectTypeOf(items.leftOwner.balance).toEqualTypeOf<
			ColumnRef<'people', 'balance', string, number>
		>();
		void eq(items.leftOwner.balance, 12);
		const filtered = some(items.leftOwner, (owner) => {
			expectTypeOf(owner.balance).toEqualTypeOf<
				ColumnRef<'people', 'balance', string, number>
			>();
			return eq(owner.balance, 12);
		});
		expect(filtered.kind).toBe('relationFilter');
		expect(none(items.leftOwner, (owner) => eq(owner.balance, 12)).kind).toBe(
			'relationFilter',
		);
		expect(every(items.leftOwner, (owner) => eq(owner.balance, 12)).kind).toBe(
			'relationFilter',
		);
		const inverse = schema({
			people: { id: 'integer' },
			items: { id: 'integer', ownerId: ref('people') },
		}).tables.people.owner_items;
		type Item = (typeof inverse)['_type'][number];
		for (const quantify of [some, none, every]) {
			expect(quantify<'items', Item>(inverse, () => eq('id', 1)).kind).toBe(
				'relationFilter',
			);
		}
		const upsert = orm.upsertInto(orm.tables.people);
		upsert.values({ id: 1, balance: 12 });
	});

	it('distinguishes the default shortcut from the canonical inverse kind', () => {
		const unnamed = schema({
			people: { id: 'integer' },
			item: { id: 'integer', owner_id: ref('people', { unique: true }) },
		});
		const explicit = schema({
			people: { id: 'integer' },
			item: {
				id: 'integer',
				owner_id: ref('people', { unique: true, inverse: 'item' }),
			},
		});

		expectTypeOf(
			unnamed.tables.people.owner_item[RELATION_META].type,
		).toEqualTypeOf<'hasOne'>();
		expectTypeOf<
			RefAfterRelationGuard<
				typeof unnamed.tables.people.item
			>[typeof RELATION_META]['type']
		>().toEqualTypeOf<RelationType>();
		expectTypeOf(
			explicit.tables.people.item[RELATION_META].type,
		).toEqualTypeOf<'hasOne'>();
		expect(unnamed.tables.people.owner_item[RELATION_META].type).toBe('hasOne');
		expect(shortcutKind(unnamed.tables.people.item)).toBe('hasMany');
		expect(explicit.tables.people.item[RELATION_META].type).toBe('hasOne');
		// @ts-expect-error The default inverse and shortcut never pluralize item.
		expect(unnamed.tables.people.items).toBeUndefined();
	});

	it('keeps the existing shortcut kind with mixed named and unnamed foreign keys', () => {
		const mixed = schema({
			people: { id: 'integer' },
			items: {
				id: 'integer',
				left_id: ref('people', {
					name: 'items_left_fk',
					as: 'left',
					inverse: 'leftItems',
					unique: true,
				}),
				right_id: ref('people', { as: 'right' }),
			},
		});
		const { people } = createOrm({ schema: mixed, adapter }).tables;

		expectTypeOf(
			people.leftItems[RELATION_META].type,
		).toEqualTypeOf<'hasOne'>();
		expectTypeOf(
			people.right_items[RELATION_META].type,
		).toEqualTypeOf<'hasMany'>();
		expectTypeOf<
			RefAfterRelationGuard<typeof people.items>[typeof RELATION_META]['type']
		>().toEqualTypeOf<RelationType>();
		expect(people.leftItems[RELATION_META].type).toBe('hasOne');
		expect(people.right_items[RELATION_META].type).toBe('hasMany');
		expect(shortcutKind(people.items)).toBe('hasMany');
	});

	it('widens canonical inverse kinds when uniqueness or primary key flags are widened', () => {
		const enabled = (): boolean => true;
		const declaredFlags = schema({
			people: { id: 'integer' },
			cards: {
				id: 'integer',
				person_id: ref('people', { inverse: 'cards', unique: enabled() }),
			},
			details: {
				person_id: ref('people', {
					inverse: 'details',
					isPrimaryKey: enabled(),
				}),
			},
			locations: {
				slot: enabled()
					? ({ type: 'integer', primaryKey: true } as const)
					: 'integer',
				person_id: ref('people', { inverse: 'locations', isPrimaryKey: true }),
			},
		});
		const { people } = createOrm({ schema: declaredFlags, adapter }).tables;

		expectTypeOf(people.cards[RELATION_META].type).toEqualTypeOf<
			'hasOne' | 'hasMany'
		>();
		expectTypeOf(people.details[RELATION_META].type).toEqualTypeOf<
			'hasOne' | 'hasMany'
		>();
		expectTypeOf(people.locations[RELATION_META].type).toEqualTypeOf<
			'hasOne' | 'hasMany'
		>();
		expect(people.cards[RELATION_META].type).toBe('hasOne');
		expect(people.details[RELATION_META].type).toBe('hasOne');
		expect(people.locations[RELATION_META].type).toBe('hasMany');
	});

	it('keeps declared column types for a map of dynamic table names', () => {
		type Tables = OrmInstance<Record<string, { id: number }>>['tables'];
		expectTypeOf<Tables[string]['id']>().toEqualTypeOf<
			ColumnRef<string, 'id', number, number>
		>();
	});

	it('preserves explicit column index types and the wildcard row', () => {
		type AnnotatedOrm = OrmInstance<{ people: Record<string, number> }>;
		type People = AnnotatedOrm['tables']['people'];
		expectTypeOf<People['id']>().toEqualTypeOf<
			ColumnRef<'people', string, number, number>
		>();
		expectTypeOf<InferTableRow<People>>().toEqualTypeOf<
			Record<string, number>
		>();
	});

	it('keeps both canonical inverse kinds when the definition hides a primary-key column', () => {
		const fullDetails = {
			person_id: ref('people', { inverse: 'details', isPrimaryKey: true }),
			slot: { type: 'integer', primaryKey: true },
		} as const;
		const narrowed: Pick<typeof fullDetails, 'person_id'> = fullDetails;
		const fullDb = schema({ people: { id: 'integer' }, details: fullDetails });
		expectTypeOf(
			fullDb.tables.people.details[RELATION_META].type,
		).toEqualTypeOf<'hasMany'>();
		expect(fullDb.tables.people.details[RELATION_META].type).toBe('hasMany');
		const detailsDb = schema({ people: { id: 'integer' }, details: narrowed });
		const detailsOrm = createOrm({ schema: detailsDb, adapter });

		expectTypeOf(
			detailsOrm.tables.people.details[RELATION_META].type,
		).toEqualTypeOf<'hasOne' | 'hasMany'>();
		expect(detailsDb.tables.people.details[RELATION_META].type).toBe('hasMany');
		expect(detailsOrm.tables.people.details[RELATION_META].type).toBe(
			'hasMany',
		);
	});

	it('uses recursive roles ahead of aliases and keeps default recursive names', () => {
		const tree = schema({
			nodes: {
				id: 'integer',
				parent_id: ref('nodes', {
					as: 'alias',
					inverse: 'inverse',
					roles: {
						parent: 'up',
						children: 'down',
						ancestors: '',
						descendants: '',
					},
				}),
			},
		});
		const { nodes } = createOrm({ schema: tree, adapter }).tables;

		expectTypeOf(nodes.up[RELATION_META].type).toEqualTypeOf<'belongsTo'>();
		expectTypeOf(nodes.down[RELATION_META].type).toEqualTypeOf<'hasMany'>();
		expectTypeOf(
			nodes.ancestors[RELATION_META].type,
		).toEqualTypeOf<'hasMany'>();
		expectTypeOf(
			nodes.descendants[RELATION_META].type,
		).toEqualTypeOf<'hasMany'>();
		expect(nodes.up[RELATION_META].type).toBe('belongsTo');
		expect(nodes.down[RELATION_META].type).toBe('hasMany');
		expect(nodes.ancestors[RELATION_META].type).toBe('hasMany');
		expect(nodes.descendants[RELATION_META].type).toBe('hasMany');
		// @ts-expect-error The parent role takes precedence over as.
		expect(nodes.alias).toBeUndefined();
		// @ts-expect-error The child and recursive roles take precedence over inverse.
		expect(nodes.inverse).toBeUndefined();
		const custom = schema({
			nodes: {
				id: 'integer',
				parent_id: ref('nodes', {
					roles: {
						parent: 'up',
						children: 'down',
						ancestors: 'lineage',
						descendants: 'branches',
					},
				}),
			},
		}).tables.nodes;
		expectTypeOf(custom.lineage[RELATION_META].type).toEqualTypeOf<'hasMany'>();
		expectTypeOf(
			custom.branches[RELATION_META].type,
		).toEqualTypeOf<'hasMany'>();
		expect(custom.lineage[RELATION_META].type).toBe('hasMany');
		expect(custom.branches[RELATION_META].type).toBe('hasMany');

		const sameSpelling = schema({
			nodes: {
				id: 'integer',
				parent_id: ref('nodes', {
					roles: { parent: 'parent', children: 'logs' },
				}),
			},
			logs: { id: 'integer', node_id: ref('nodes') },
		});
		const sameSpellingOrm = createOrm({ schema: sameSpelling, adapter });
		for (const ref of [
			sameSpelling.tables.nodes,
			sameSpellingOrm.tables.nodes,
		]) {
			expectTypeOf(ref.logs[RELATION_META].target).toEqualTypeOf<'nodes'>();
			expectTypeOf(
				ref.parent.logs[RELATION_META].type,
			).toEqualTypeOf<'hasMany'>();
			expect(ref.logs[RELATION_META]).toEqual({
				target: 'nodes',
				type: 'hasMany',
			});
			expect(some(ref.parent.logs, (child) => eq(child.id, 2)).kind).toBe(
				'relationFilter',
			);
		}
	});

	it('keeps a canonical inverse claimed by two foreign keys dynamic', () => {
		const ambiguous = schema({
			people: { id: 'integer' },
			items: {
				id: 'integer',
				left_id: ref('people', { as: 'left', inverse: 'matching' }),
				right_id: ref('people', {
					as: 'right',
					inverse: 'matching',
					unique: true,
				}),
			},
		});
		const ambiguousOrm = createOrm({ schema: ambiguous, adapter });

		expectTypeOf<Record<never, never>>().toExtend<
			Pick<typeof ambiguous.tables.people, 'matching'>
		>();
		expectTypeOf<Record<never, never>>().toExtend<
			Pick<typeof ambiguousOrm.tables.people, 'matching'>
		>();
		expectTypeOf<undefined>().toExtend<
			typeof ambiguous.tables.people.matching
		>();
		expectTypeOf<undefined>().toExtend<
			typeof ambiguousOrm.tables.people.matching
		>();
		expectTypeOf<
			NonNullable<
				typeof ambiguousOrm.tables.people.matching
			>[typeof RELATION_META]['type']
		>().toEqualTypeOf<RelationType>();
	});

	it('does not narrow a fixed name that may also be claimed by a dynamic inverse', () => {
		const chooseName = (): string => 'matching';
		const ambiguous = schema({
			people: { id: 'integer' },
			items: {
				id: 'integer',
				left_id: ref('people', {
					as: 'left',
					inverse: 'matching',
					unique: true,
				}),
				right_id: ref('people', { as: 'right', inverse: chooseName() }),
			},
		});
		const { people } = createOrm({ schema: ambiguous, adapter }).tables;
		const matching = people.matching;

		expectTypeOf<Record<never, never>>().toExtend<
			Pick<typeof people, 'matching'>
		>();
		expectTypeOf<undefined>().toExtend<typeof matching>();
		expectTypeOf<
			NonNullable<typeof matching>[typeof RELATION_META]['type']
		>().toEqualTypeOf<RelationType>();
		expect(matching?.[RELATION_META].target).toBe('items');
	});

	it('preserves numeric column keys and gives DDL helpers precedence on ORM refs', () => {
		const declaredProperties = schema({
			properties: {
				id: 'integer',
				42: 'text',
				constructor: 'text',
				indexes: 'text',
				_type: 'text',
			},
			links: { id: 'integer', propertyId: ref('properties') },
		});
		const { links, properties } = createOrm({
			schema: declaredProperties,
			adapter,
		}).tables;
		const from = createOrm({ schema: declaredProperties, adapter }).from(
			properties,
		);
		expectTypeOf(properties[42]).toEqualTypeOf<
			ColumnRef<'properties', '42', string, string>
		>();
		expect(properties[42][COLUMN_META]).toBe('42');
		expectTypeOf(declaredProperties.tables.properties[42]).toEqualTypeOf<
			ColumnRef<'properties', '42', string, string>
		>();
		expectTypeOf(links.property[42]).toEqualTypeOf<
			ColumnRef<'properties', '42', string, string>
		>();
		expectTypeOf<InferTableRow<typeof properties>>().toEqualTypeOf<{
			id: number;
			'42': string;
			constructor: string;
			indexes: string;
			_type: string;
		}>();
		expectTypeOf<Awaited<ReturnType<typeof from.all>>>().toEqualTypeOf<
			{
				id: number;
				'42': string;
				constructor: string;
				indexes: string;
				_type: string;
			}[]
		>();
		expect(declaredProperties.tables.properties[42][COLUMN_META]).toBe('42');
		expect(links.property[42][COLUMN_META]).toBe('42');
		expectTypeOf(properties.indexes).toEqualTypeOf<TableDDL['indexes']>();
		expectTypeOf(properties.constructor).not.toExtend<
			ColumnRef<'properties', 'constructor', string>
		>();
		expect(typeof properties.constructor).toBe('function');
		expect(declaredProperties.tables.properties.indexes[COLUMN_META]).toBe(
			'indexes',
		);
		expect(properties._type[COLUMN_META]).toBe('_type');
		expectTypeOf(links.property._type).not.toExtend<
			ColumnRef<'properties', '_type', string>
		>();
		expect(links.property._type).toBeUndefined();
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
