import { REF_BRAND } from '@dbsp/types';
/**
 * ARCH-005: Unified Schema API Tests
 *
 * Tests for schema() + ref() API.
 * Structure: AAA (Arrange-Act-Assert) for unit tests.
 */

import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { avg, sum } from './aggregates.js';
import type { IntervalValue } from './db-type-read-type.js';
import { eq, inArray, like } from './filters.js';
import { createOrm } from './orm.js';
import type {
	InferDB,
	InferDBInput,
	JsonValue,
	RefOptions,
	SchemaConstraints,
	SchemaDefinition,
	SchemaExtras,
	SchemaTableOptions,
} from './schema.js';
import {
	isRef,
	manyToMany,
	ref,
	SchemaValidationError,
	schema,
	schemaToModelIR,
} from './schema.js';
import type { ColumnRef } from './table-ref.js';
import * as tableRefs from './table-ref-factory.js';
import { stringMutationOrm } from './test-compat/issue-441.js';
import { createMockAdapter } from './test-utils.js';

describe('declared inverse cardinality', () => {
	const users = {
		id: 'integer',
		occupied: 'text',
	} as const;

	it('builds the same inverse as the string form and retains the authored object', () => {
		const people = {
			...users,
			code: { type: 'integer', unique: true },
		} as const;
		const inverse = { name: 'authored', many: true } as const;
		const authored = ref('users', {
			schema: '  ',
			references: ['code'],
			inverse,
		});
		const posts = { id: 'integer', authorId: authored } as const;
		const shape = schema({
			users: people,
			posts,
			profiles: {
				id: 'integer',
				ownerId: ref('users', {
					unique: true,
					inverse: { name: 'profile', many: false },
				}),
			},
		});
		const legacy = schema({
			users: people,
			posts: {
				...posts,
				authorId: ref('users', { references: ['code'], inverse: 'authored' }),
			},
		});
		expect(authored.options.inverse).toStrictEqual({
			name: 'authored',
			many: true,
		});
		expect(shape.definition.posts.authorId.options.inverse).toStrictEqual({
			name: 'authored',
			many: true,
		});
		expect(shape.definition.profiles.ownerId.options.inverse).toStrictEqual({
			name: 'profile',
			many: false,
		});
		expect(shape.model.getRelation('users.authored')).toEqual(
			legacy.model.getRelation('users.authored'),
		);
		expect(shape.model.getRelation('users.authored')).toMatchObject({
			name: 'authored',
			source: 'users',
			target: 'posts',
			type: 'hasMany',
			foreignKey: 'authorId',
			sourceKey: ['code'],
		});
	});

	it('preserves explicit ref option types when the value can be absent', () => {
		const makeRef = (options: RefOptions | undefined) =>
			ref<'users', RefOptions>('users', options);
		expect(makeRef(undefined).options).toEqual({});
		expect(makeRef({ inverse: 'owned' }).options).toEqual({
			inverse: 'owned',
		});
	});

	it.each([
		['plain', 'personId', {}, {}, true, 'hasMany'],
		['unique', 'personId', { unique: true }, {}, false, 'hasOne'],
		[
			'sole marked primary key',
			'personId',
			{ isPrimaryKey: true },
			{},
			false,
			'hasOne',
		],
		[
			'composite primary key',
			'personId',
			{ isPrimaryKey: true },
			{ region: { type: 'integer', primaryKey: true } },
			true,
			'hasMany',
		],
		['implicit primary key', 'id', {}, {}, true, 'hasMany'],
	] as const)(
		'checks the %s inverse against the built cardinality',
		(_, column, options, other, many, cardinality) => {
			const name = `author's "posts"`;
			const build = (declared: boolean) =>
				schema({
					users,
					posts: {
						...other,
						[column]: ref('users', {
							...options,
							inverse: { name, many: declared },
						}),
					},
				});
			expect(build(many).model.getRelation(`users.${name}`)?.type).toBe(
				cardinality,
			);
			expect(() => build(!many)).toThrow(SchemaValidationError);
			expect(() => build(!many)).toThrow(
				expect.objectContaining({ table: 'posts', column }),
			);
			for (const part of [
				'posts',
				column,
				'users',
				JSON.stringify(name),
				many
					? 'as hasOne, but the foreign key produces hasMany'
					: 'as hasMany, but the foreign key produces hasOne',
			]) {
				expect(() => build(!many)).toThrow(part);
			}
		},
	);

	it('checks inverse cardinality before publishing any table map', () => {
		const map = vi.spyOn(tableRefs, 'createTablesProxy');
		const build = (many: boolean) =>
			schema({
				users,
				posts: {
					id: 'integer',
					ownerId: ref('users', { inverse: { name: 'authored', many } }),
				},
			});
		try {
			expect(() => build(false)).toThrow(SchemaValidationError);
			expect(map).not.toHaveBeenCalled();
			build(true);
			expect(map).toHaveBeenCalledOnce();
		} finally {
			map.mockRestore();
		}
	});

	it.each([
		{ many: true },
		{ name: 'authored' },
		{ name: 7, many: true },
		{ name: 'authored', many: 1 },
		{ name: 'authored', many: false, ['other' as string]: true },
		{ name: 'authored', many: true, [Symbol('extra')]: true },
	])(
		'rejects malformed inverse options before cardinality validation (%j)',
		(inverse) => {
			const build = () =>
				schema({
					users,
					posts: {
						id: 'integer',
						ownerId: ref('users', { inverse: inverse as never }),
					},
				});
			expect(build).toThrow(SchemaValidationError);
			expect(build).toThrow(
				expect.objectContaining({ table: 'posts', column: 'ownerId' }),
			);
			expect(build).toThrow(/inverse.*name.*many/i);
		},
	);

	it.each([
		'',
		'occupied',
		'*',
		'truncate',
		'constructor',
		'dotted.name',
		'shared',
	])('orders name admission before cardinality for %j', (name) => {
		const build = (inverse: string | { name: string; many: boolean }) =>
			schema({
				users: { ...users, teamId: ref('teams', { as: 'shared' }) },
				teams: { id: 'integer' },
				posts: { id: 'integer', ownerId: ref('users', { inverse }) },
			});
		let message: string;
		try {
			build(name);
			throw new Error('Expected the string inverse to be refused');
		} catch (error) {
			if (!(error instanceof SchemaValidationError)) throw error;
			message = error.message;
		}
		for (const many of [false, true]) {
			const invalid = () => build({ name, many });
			expect(invalid).toThrow(SchemaValidationError);
			expect(invalid).toThrow(expect.objectContaining({ message }));
		}
	});

	it.each([
		'scalar navigable',
		'scalar without aliases',
		'composite',
		'absent source',
		'external target',
	] as const)('refuses an object inverse on a %s constraint FK', (kind) => {
		const primaryKey = { type: 'integer', primaryKey: true } as const;
		const composite = kind === 'composite';
		const source = kind === 'absent source' ? 'missing' : 'posts';
		const target = composite ? { id: primaryKey, region: primaryKey } : users;
		const build = () =>
			schema(
				{
					users: target,
					posts: { id: 'integer', ownerId: 'integer', region: 'integer' },
				},
				{
					[source]: {
						foreignKeys: [
							ref('users', {
								name: 'owned_posts',
								columns: composite ? ['ownerId', 'region'] : ['ownerId'],
								references: composite ? ['id', 'region'] : ['id'],
								...(kind === 'external target' ? { schema: 'auth' } : {}),
								...(kind === 'scalar without aliases' ? {} : { as: 'owner' }),
								inverse: { name: 'owned', many: true },
							}),
						],
					},
				},
			);
		expect(build).toThrow(SchemaValidationError);
		expect(build).toThrow(expect.objectContaining({ table: source }));
		expect(build).toThrow(/inverse.*owned_posts|owned_posts.*inverse/i);
	});

	const inheritedOptions = {
		foreignKeys: [
			ref('users', {
				name: 'owned_posts',
				columns: ['ownerId'],
				as: 'owner',
				inverse: { name: 'owned', many: true },
			}),
		],
	};

	it.each([
		[
			'an inherited entry for a modeled table',
			Object.setPrototypeOf({}, { posts: inheritedOptions }),
		],
		[
			'an inherited entry for an absent table',
			Object.setPrototypeOf({}, { missing: inheritedOptions }),
		],
		['a __proto__ literal', { __proto__: inheritedOptions }],
		[
			'a non-enumerable entry',
			Object.defineProperty({}, 'posts', { value: inheritedOptions }),
		],
	] as const)('keeps the model unchanged with %s', (_, constraints) => {
		const posts = { id: 'integer', ownerId: 'integer' } as const;
		const definition = { users, posts, ['__proto__']: posts } as const;
		const expected = schema(definition).model;
		const actual = schema(definition, constraints).model;
		expect(actual.tables).toEqual(expected.tables);
		expect(actual.relations).toEqual(expected.relations);
		expect(actual.getTable('posts')?.foreignKeys).toEqual([]);
		expect(actual.getTable('__proto__')?.foreignKeys).toEqual([]);
	});

	describe('option primaryKey of a table (#1742)', () => {
		const visits = {
			a: { type: 'integer', primaryKey: true },
			b: { type: 'integer', primaryKey: true },
			note: 'string',
		} as const;
		const badges = { userId: ref('users', { isPrimaryKey: true }) };
		const noKey = { note: 'string' } as const;
		const MARK = "'primaryKey: true' ('isPrimaryKey: true' in a ref()).";

		it.each([
			[
				'false beside a marked column',
				{ visits },
				{ visits: { primaryKey: false } },
				'is false, and the table marks "a", "b" as primary key. Remove the option or the mark.',
			],
			[
				'false beside a marked ref()',
				{ users, visits: badges },
				{ visits: { primaryKey: false } },
				'is false, and the table marks "userId" as primary key. Remove the option or the mark.',
			],
			...(
				[
					['one column less', ['b'], '"b"'],
					['an unknown column', ['a', 'c'], '"a", "c"'],
					['a column that is not in the key', ['a', 'note'], '"a", "note"'],
					['a column twice', ['a', 'a'], '"a", "a"'],
					['one column more', ['a', 'b', 'b'], '"a", "b", "b"'],
					['no column', [], ''],
				] as const
			).map(
				([label, columns, listed]) =>
					[
						label,
						{ visits },
						{ visits: { primaryKey: { columns } } },
						`has the columns (${listed}), and the columns of the table give the key ("a", "b"). List the same columns, or mark the ones of the key with ${MARK}`,
					] as const,
			),
			[
				'an object for a table without a key',
				{ visits: noKey },
				{ visits: { primaryKey: { columns: ['note'] } } },
				`needs a key: mark its columns with ${MARK}`,
			],
			[
				'a name for a table without a key',
				{ visits: noKey },
				{ visits: { primaryKey: { name: 'k' } } },
				`needs a key: mark its columns with ${MARK}`,
			],
			[
				'an object without a value',
				{ visits },
				{ visits: { primaryKey: {} } },
				"needs 'columns' or 'name', or the value false.",
			],
			[
				'an empty name',
				{ visits },
				{ visits: { primaryKey: { name: '' } } },
				'has an empty name.',
			],
		] as const)('refuses %s', (_label, definition, constraints, message) => {
			expect(() => schema(definition as never, constraints as never)).toThrow(
				expect.objectContaining({
					name: 'SchemaValidationError',
					table: 'visits',
					message: expect.stringContaining(
						`Option primaryKey of table "visits" ${message}`,
					),
				}),
			);
		});

		it('refuses the option of a table that the schema does not define', () => {
			for (const primaryKey of [false, { name: 'k' }] as const)
				expect(() =>
					schema({ visits }, { visit: { primaryKey } } as never),
				).toThrow(
					'Option primaryKey names table "visit", which the schema does not define.',
				);
		});

		it('gives the order, the name, or no key, and keeps the relations of the marks', () => {
			const keyOf = (
				definition: Parameters<typeof schema>[0],
				primaryKey: SchemaTableOptions['primaryKey'],
			) => {
				const table = schema(definition, {
					visits: { primaryKey },
				} as never).model.getTable('visits');
				return [table?.primaryKey, table?.primaryKeyName];
			};
			expect(keyOf({ visits }, { columns: ['b', 'a'], name: 'k' })).toEqual([
				['b', 'a'],
				'k',
			]);
			expect(keyOf({ visits }, { columns: ['b', 'a'] })).toEqual([
				['b', 'a'],
				undefined,
			]);
			expect(keyOf({ visits }, { name: 'k' })).toEqual([['a', 'b'], 'k']);
			expect(keyOf({ visits: { id: 'integer' } }, false)).toEqual([
				undefined,
				undefined,
			]);
			expect(keyOf({ visits: { id: 'integer' } }, { name: 'k' })).toEqual([
				'id',
				'k',
			]);
			const two = {
				users,
				visits: {
					x: ref('users', { as: 'one' }),
					y: ref('users', { as: 'other' }),
				},
			};
			expect(keyOf(two, undefined)).toEqual([['x', 'y'], undefined]);
			expect(keyOf(two, false)).toEqual([undefined, undefined]);
			const badge = schema(
				{ users, badges },
				{ badges: { primaryKey: { name: 'one_each' } } },
			).model;
			expect(badge.getRelationsFrom('users').map(({ type }) => type)).toEqual([
				'hasOne',
			]);
		});

		it('keeps the key when the caller changes its list', () => {
			const columns = ['b', 'a'];
			const { model } = schema(
				{ visits },
				{ visits: { primaryKey: { columns } } },
			);
			columns.reverse();
			expect(model.getTable('visits')?.primaryKey).toEqual(['b', 'a']);
		});
	});

	it('refuses an object inverse under an own __proto__ key', () => {
		const build = () => schema({ users }, { ['__proto__']: inheritedOptions });
		expect(build).toThrow(SchemaValidationError);
		expect(build).toThrow(
			expect.objectContaining({
				table: '__proto__',
				message: expect.stringMatching(/owned_posts.*string inverse/),
			}),
		);
	});

	it('builds only the captured string-keyed entries when constraints are mixed', () => {
		const posts = { id: 'integer', ownerId: 'integer' } as const;
		const definition = { users, posts, ['__proto__']: posts } as const;
		const configured = {
			['__proto__']: {
				foreignKeys: [
					ref('users', {
						name: 'accepted_owner',
						columns: ['ownerId'],
						as: 'owner',
						inverse: 'owned',
					}),
				],
			},
			[Symbol('posts')]: inheritedOptions,
		};
		Object.setPrototypeOf(configured, {
			posts: {
				foreignKeys: [
					ref('users', {
						name: 'ignored_owner',
						columns: ['ownerId'],
						as: 'owner',
						inverse: 'ignoredPosts',
					}),
				],
			},
		});
		const { model } = schema(definition, configured);
		expect(model.getTable('__proto__')?.foreignKeys).toEqual([
			expect.objectContaining({
				name: 'accepted_owner',
				columns: ['ownerId'],
				references: { table: 'users', columns: ['id'] },
			}),
		]);
		expect(model.getRelation('__proto__.owner')?.target).toBe('users');
		expect(model.getRelation('users.owned')?.target).toBe('__proto__');
		expect(model.getTable('posts')?.foreignKeys).toEqual([]);
		expect(model.getRelation('posts.owner')).toBeUndefined();
		expect(model.getRelation('users.ignoredPosts')).toBeUndefined();
	});

	it('uses the captured constraint entry for both the FK and its relations', () => {
		let entry: SchemaConstraints[string] = {
			foreignKeys: [
				ref('users', {
					name: 'captured_owner',
					columns: ['ownerId'],
					as: 'owner',
					inverse: 'owned',
				}),
			],
		};
		const constraints = {
			get posts() {
				const captured = entry;
				entry = {
					foreignKeys: [
						ref('users', {
							name: 'later_editor',
							columns: ['editorId'],
							as: 'editor',
							inverse: 'edited',
						}),
					],
				};
				return captured;
			},
		};
		const { model } = schema(
			{
				users,
				posts: { id: 'integer', ownerId: 'integer', editorId: 'integer' },
			},
			constraints,
		);
		expect(model.getTable('posts')?.foreignKeys).toEqual([
			expect.objectContaining({ name: 'captured_owner', columns: ['ownerId'] }),
		]);
		expect(model.getRelation('posts.owner')?.target).toBe('users');
		expect(model.getRelation('users.owned')?.target).toBe('posts');
		expect(model.getRelation('posts.editor')).toBeUndefined();
		expect(model.getRelation('users.edited')).toBeUndefined();
	});

	it('uses the declared-name refusal for an object inverse combined with roles', () => {
		const build = () =>
			schema({
				nodes: {
					id: 'integer',
					parentId: ref('nodes', {
						roles: { parent: 'parent', children: 'children' },
						inverse: { name: 'related', many: true },
					}),
				},
			});
		expect(build).toThrow(SchemaValidationError);
		expect(build).toThrow(
			/"nodes"\."related".*inverse cannot be used with roles/,
		);
	});

	it('retains the string form on a constraint whose table is absent', () => {
		const constraints = {
			absent: {
				foreignKeys: [
					ref('users', {
						name: 'owned_posts',
						columns: ['ownerId'],
						inverse: 'owned',
					}),
				],
			},
		};
		const db = schema({ users }, constraints);
		expect(db.constraints).toBe(constraints);
		expect(db.model.getTable('absent')).toBeUndefined();
	});
});

describe('ref()', () => {
	describe('when called with target only', () => {
		it('should create a RefDefinition with default options', () => {
			// Arrange & Act
			const result = ref('users');

			// Assert
			expect(result[REF_BRAND]).toBe('ref');
			expect(result.target).toBe('users');
			expect(result.options).toEqual({});
		});
	});

	describe('when called with options', () => {
		it('should include all provided options', () => {
			// Arrange & Act
			const result = ref('users', {
				nullable: true,
				unique: true,
				onDelete: 'CASCADE',
				as: 'createdBy',
				inverse: 'createdDocuments',
			});

			// Assert
			expect(result.options.nullable).toBe(true);
			expect(result.options.unique).toBe(true);
			expect(result.options.onDelete).toBe('CASCADE');
			expect(result.options.as).toBe('createdBy');
			expect(result.options.inverse).toBe('createdDocuments');
		});

		it('should accept self-ref roles', () => {
			// Arrange & Act
			const result = ref('categories', {
				nullable: true,
				roles: {
					parent: 'parent',
					children: 'children',
					ancestors: 'lineage',
					descendants: 'subtree',
				},
			});

			// Assert
			expect(result.options.roles).toEqual({
				parent: 'parent',
				children: 'children',
				ancestors: 'lineage',
				descendants: 'subtree',
			});
		});
	});
});

describe('bigint js schema validation', () => {
	it('infers exact decimal reads separately from numeric input and floating storage (#351)', () => {
		const physicalType: string = 'numeric';
		const optionalStorage: { type: 'decimal'; dbType?: string } = {
			type: 'decimal',
			dbType: 'real',
		};
		const definition = schema({
			amounts: {
				id: 'integer',
				status: 'text',
				exact: 'decimal',
				explicitText: { type: 'decimal', js: 'string' },
				explicitNumber: { type: 'decimal', js: 'number' },
				nullableExact: { type: 'decimal', nullable: true },
				nullableNumber: { type: 'decimal', js: 'number', nullable: true },
				floating: { type: 'decimal', dbType: 'real' },
				upperReal: { type: 'decimal', dbType: 'REAL' },
				qualifiedFloat: { type: 'decimal', dbType: 'pg_catalog.float8' },
				domain: { type: 'decimal', dbType: 'p11_probe_numeric_domain' },
				quotedNumeric: {
					type: 'decimal',
					dbType: '"pg_catalog"."numeric"(12,4)',
				},
				spacedFloat: { type: 'decimal', dbType: 'double  precision' },
				optionalStorage,
				widened: { type: 'decimal', dbType: physicalType },
			},
		});
		type Row = InferDB<typeof definition.definition>['amounts'];
		expectTypeOf<Row['exact']>().toEqualTypeOf<string>();
		expectTypeOf<Row['explicitText']>().toEqualTypeOf<string>();
		expectTypeOf<Row['explicitNumber']>().toEqualTypeOf<number>();
		expectTypeOf<Row['nullableExact']>().toEqualTypeOf<string | null>();
		expectTypeOf<Row['nullableNumber']>().toEqualTypeOf<number | null>();
		expectTypeOf<Row['floating']>().toEqualTypeOf<number>();
		expectTypeOf<Row['upperReal']>().toEqualTypeOf<number>();
		expectTypeOf<Row['qualifiedFloat']>().toEqualTypeOf<number>();
		expectTypeOf<Row['domain']>().toEqualTypeOf<string | number>();
		expectTypeOf<Row['quotedNumeric']>().toEqualTypeOf<string>();
		expectTypeOf<Row['spacedFloat']>().toEqualTypeOf<number>();
		expectTypeOf<Row['optionalStorage']>().toEqualTypeOf<string | number>();
		expectTypeOf<Row['widened']>().toEqualTypeOf<string | number>();
		expectTypeOf<
			typeof definition.tables.amounts.exact._type
		>().toEqualTypeOf<string>();
		expectTypeOf<
			typeof definition.tables.amounts.exact._sqlType
		>().toEqualTypeOf<number>();
		expectTypeOf<
			typeof definition.tables.amounts.widened._type
		>().toEqualTypeOf<string | number>();
		expectTypeOf<
			typeof definition.tables.amounts.upperReal._type
		>().toEqualTypeOf<number>();
		expectTypeOf<
			typeof definition.tables.amounts.qualifiedFloat._type
		>().toEqualTypeOf<number>();
		expectTypeOf<typeof definition.tables.amounts.domain._type>().toEqualTypeOf<
			string | number
		>();
		expectTypeOf<
			typeof definition.tables.amounts.quotedNumeric._type
		>().toEqualTypeOf<string>();
		expectTypeOf<
			typeof definition.tables.amounts.spacedFloat._type
		>().toEqualTypeOf<number>();
		expectTypeOf<
			typeof definition.tables.amounts.optionalStorage._type
		>().toEqualTypeOf<string | number>();
		const orm = createOrm({ schema: definition, adapter: createMockAdapter() });
		const selected = orm
			.select('amounts')
			.columns([
				'exact',
				'explicitText',
				'explicitNumber',
				'nullableExact',
				'nullableNumber',
			]);
		type Selected = Awaited<ReturnType<typeof selected.all>>[number];
		expectTypeOf<Selected['exact']>().toEqualTypeOf<string>();
		expectTypeOf<Selected['explicitText']>().toEqualTypeOf<string>();
		expectTypeOf<Selected['explicitNumber']>().toEqualTypeOf<number>();
		expectTypeOf<Selected['nullableExact']>().toEqualTypeOf<string | null>();
		expectTypeOf<Selected['nullableNumber']>().toEqualTypeOf<number | null>();
		orm
			.withCte('b')
			.as((scope) => scope.select('amounts').where({ exact: 0.125 }));
		orm.select('amounts').union(orm.select('amounts'));
		orm.select('amounts').where({ exact: { $gte: 0.125 } });
		orm.select('amounts').where({ exact: { $in: [0.125] } });
		orm.from(orm.tables.amounts).where({ exact: { $gte: 0.125 } });
		inArray(orm.tables.amounts.exact, [0.125]);
		// @ts-expect-error A decimal reads as text but remains numeric in SQL.
		like(orm.tables.amounts.exact, '1%');
		sum(orm.tables.amounts.exact);
		const legacyRef = orm.tables.amounts.floating as ColumnRef<
			'amounts',
			'floating',
			number
		>;
		sum(legacyRef);
		avg(legacyRef);
		// @ts-expect-error An ordinary text field does not accept a numeric value.
		orm.select('amounts').where({ status: 42 });
		const referenced = schema({
			targets: { amount: { type: 'decimal', unique: true } },
			pointers: {
				amountId: ref('targets', { references: ['amount'], js: 'string' }),
			},
		});
		const refOrm = createOrm({
			schema: referenced,
			adapter: createMockAdapter(),
		});
		expectTypeOf<
			typeof refOrm.tables.pointers.amountId._type
		>().toEqualTypeOf<string>();
		expectTypeOf<
			typeof refOrm.tables.pointers.amountId._sqlType
		>().toEqualTypeOf<number>();
		// @ts-expect-error A decimal reference remains numeric in SQL despite its string read mode.
		like(refOrm.tables.pointers.amountId, '1%');
	});

	it('infers a row from the dbType of its columns (#1921, #1922)', () => {
		const optional: { type: 'string'; dbType?: 'int8' } = { type: 'string' };
		const either = { type: 'boolean', dbType: 'int8' } as {
			type: 'boolean';
			dbType: 'int8' | 'mood';
		};
		const db = schema({
			samples: {
				int8: { type: 'integer', dbType: 'INT8' },
				real: { type: 'string', dbType: 'real' },
				bool: { type: 'string', dbType: 'bool', nullable: true },
				stamp: { type: 'string', dbType: 'timestamp(3) with time zone' },
				bytes: { type: 'string', dbType: 'bytea' },
				json: { type: 'string', dbType: 'jsonb' },
				span: { type: 'string', dbType: 'interval day to second(3)' },
				point: { type: 'string', dbType: 'point' },
				circle: { type: 'string', dbType: 'circle' },
				dates: { type: 'string', dbType: 'date[]' },
				points: { type: 'string', dbType: 'point[]' },
				ranges: { type: 'integer', dbType: 'pg_catalog.numrange[]' },
				names: { type: 'string', dbType: 'character varying(20)[]' },
				grid: { type: 'boolean', dbType: 'int4[][]' },
				mood: { type: 'boolean', dbType: 'mood' },
				ownInt8: { type: 'boolean', dbType: 'app.int8' },
				optional,
				either,
				days: 'int8range',
				hours: 'tstzrange',
				small: { type: 'bigint', dbType: 'int4' },
				flags: { type: 'string', dbType: 'bool[]' },
				chars: { type: 'integer', dbType: 'char[]' },
				bytesOfOne: { type: 'integer', dbType: 'pg_catalog.char[]' },
				moods: { type: 'integer', dbType: 'mood[]' },
				widened: { type: 'string', dbType: 'int8' as string },
			},
			keys: { id: { type: 'integer', dbType: 'int8', primaryKey: true } },
			links: { key: ref('keys') },
		} as const);
		type Expected = {
			int8: bigint;
			real: number;
			bool: boolean | null;
			stamp: Date;
			bytes: Uint8Array;
			json: JsonValue;
			span: IntervalValue;
			point: { readonly x: number; readonly y: number };
			circle: {
				readonly x: number;
				readonly y: number;
				readonly radius: number;
			};
			dates: (Date | null)[];
			points: ({ readonly x: number; readonly y: number } | null)[];
			ranges: (string | null)[];
			names: (string | null)[];
			grid: boolean;
			mood: boolean;
			ownInt8: boolean;
			optional: string | bigint;
			either: boolean | bigint;
			days: string;
			hours: string;
			small: number;
			flags: (boolean | null)[];
			chars: (string | null)[];
			bytesOfOne: number;
			moods: number;
			widened: string;
		};
		const orm = createOrm({ adapter: createMockAdapter(), schema: db });
		type Row = Awaited<ReturnType<typeof read>>[number];
		const read = () => orm.select('samples').all();
		type Tables = typeof db.tables.samples;
		expectTypeOf<{
			[K in keyof Expected]: Row[K];
		}>().toEqualTypeOf<Expected>();
		expectTypeOf<{
			[K in keyof Expected]: Tables[K]['_type'];
		}>().toEqualTypeOf<Expected>();
		const readLinks = () => orm.select('links').all();
		expectTypeOf<
			Awaited<ReturnType<typeof readLinks>>[number]['key']
		>().toEqualTypeOf<bigint | number | string>();
		expectTypeOf<
			ReturnType<IntervalValue['toPostgres']>
		>().toEqualTypeOf<string>();
		expectTypeOf<IntervalValue['days']>().toEqualTypeOf<number | undefined>();
	});

	it('includes the inherited storage read type and the former ref read type', () => {
		const db = schema({
			big: { id: { type: 'integer', dbType: 'int8', primaryKey: true } },
			exact: { id: { type: 'integer', dbType: 'numeric', primaryKey: true } },
			small: { id: { type: 'bigint', dbType: 'int4', primaryKey: true } },
			links: {
				big: ref('big', { unique: true }),
				exact: ref('exact'),
				small: ref('small'),
			},
			copies: {
				big: ref('links', {
					references: ['big'],
					dbType: '  ',
					nullable: true,
				}),
			},
			overrides: { big: ref('big', { type: 'integer' }) },
		} as const);
		const { copies, links, overrides } = db.tables;
		expectTypeOf(links.big._type).toEqualTypeOf<bigint | number | string>();
		expectTypeOf(links.exact._type).toEqualTypeOf<number | string>();
		expectTypeOf(links.small._type).toEqualTypeOf<bigint | number>();
		expectTypeOf(overrides.big._type).toEqualTypeOf<number>();
		expectTypeOf(copies.big._type).toEqualTypeOf<
			bigint | number | string | null
		>();
		eq(links.big, 5000000000n);
		expect(
			db.model
				.getTable('links')
				?.columns.map(({ name, type, originalDbType }) => [
					name,
					type,
					originalDbType,
				]),
		).toEqual([
			['big', 'integer', 'int8'],
			['exact', 'integer', 'numeric'],
			['small', 'bigint', 'int4'],
		]);
		expect(db.model.getTable('copies')?.columns).toStrictEqual([
			{
				name: 'big',
				type: 'integer',
				nullable: true,
				originalDbType: 'int8',
				dbTypeInherited: true,
			},
		]);
	});

	it('refuses a js mode that inherited floating storage cannot honor', () => {
		const departments = {
			id: { type: 'decimal', dbType: 'float8', primaryKey: true },
		} as const;
		expect(() =>
			schema({
				departments,
				employees: { department_id: ref('departments', { js: 'string' }) },
			}),
		).toThrow(
			"column 'department_id': `js` read type is unavailable for floating storage. Set type: 'decimal' on the ref() to use its former storage.",
		);
		const previous = schema({
			departments,
			employees: {
				department_id: ref('departments', { type: 'decimal', js: 'string' }),
			},
		});
		expectTypeOf(
			previous.tables.employees.department_id._type,
		).toEqualTypeOf<string>();
		expect(previous.model.getTable('employees')?.columns).toEqual([
			{ name: 'department_id', type: 'decimal', js: 'string', nullable: false },
		]);
	});

	it('accepts JSON text for a logical string ref that inherits JSONB', () => {
		const db = schema({
			departments: {
				id: { type: 'string', dbType: 'jsonb', primaryKey: true },
			},
			employees: { id: 'integer', department_id: ref('departments') },
		});
		const orm = createOrm({ schema: db, adapter: createMockAdapter() });
		expectTypeOf(
			db.tables.employees.department_id._type,
		).toEqualTypeOf<JsonValue>();
		orm.insert('employees').values({ id: 1, department_id: '[]' });
		// @ts-expect-error A logical string column accepts JSON text rather than a raw array.
		orm.insert('employees').values({ id: 2, department_id: [] });
	});

	it('compares a column with the bytes, dates and arrays that it reads', () => {
		const maybe = { type: 'integer', dbType: 'int4[]', nullable: false } as {
			type: 'integer';
			dbType: 'int4[]';
			nullable: boolean;
		};
		const db = schema({
			samples: {
				prices: { type: 'decimal', dbType: 'numeric[]' },
				exactBytes: { type: 'decimal', dbType: 'bytea' },
				bytes: { type: 'string', dbType: 'bytea', nullable: true },
				range: 'int4range',
				ranges: { type: 'text', dbType: 'numrange[]' },
				dates: { type: 'string', dbType: 'date[]' },
				maybe,
			},
		} as const);
		const orm = createOrm({ adapter: createMockAdapter(), schema: db });
		const prices = ['1.20', null];
		const bytes = new Uint8Array([1]);
		const dates = [new Date(0), null];

		const { samples } = db.tables;
		eq(samples.prices, prices);
		inArray(samples.prices, [prices]);
		eq(samples.exactBytes, bytes);
		eq(samples.bytes, bytes);
		inArray(samples.bytes, [bytes]);
		eq(samples.range, '[1,3)');
		eq(samples.ranges, ['[1,3)']);
		eq(samples.dates, dates);
		eq(samples.maybe, [1]);
		// @ts-expect-error a number is not bytes
		eq(samples.bytes, 1);

		const columns = orm.tables.samples;
		eq(columns.prices, prices);
		inArray(columns.prices, [prices]);
		eq(columns.exactBytes, bytes);
		eq(columns.bytes, bytes);
		inArray(columns.bytes, [bytes]);
		eq(columns.range, '[1,3)');
		eq(columns.ranges, ['[1,3)']);
		eq(columns.dates, dates);
		eq(columns.maybe, [1]);
		// @ts-expect-error a number is not bytes
		eq(columns.bytes, 1);

		orm.select('samples').where({ prices });
		orm.select('samples').where({ bytes });
		// @ts-expect-error a number is not bytes
		orm.select('samples').where({ bytes: 1 });
		expect(eq(columns.prices, prices)).toMatchObject({
			field: 'samples.prices',
			value: prices,
		});
	});

	it('refuses the JSON arrays, points and circles read from a column declared string', () => {
		const db = schema({
			samples: {
				id: 'integer',
				json: { type: 'string', dbType: 'jsonb' },
				jsons: { type: 'string', dbType: 'jsonb[]' },
				point: { type: 'string', dbType: 'point' },
				points: { type: 'string', dbType: 'point[]' },
				circle: { type: 'string', dbType: 'circle' },
				span: { type: 'string', dbType: 'interval' },
				document: 'jsonb',
			},
		} as const);
		const orm = createOrm({ adapter: createMockAdapter(), schema: db });
		type Input = Parameters<
			ReturnType<typeof orm.insert<'samples'>>['values']
		>[0];
		const span = { days: 1, toPostgres: () => '1 day' };
		const accepted: Input = {
			id: 1,
			json: '[]',
			jsons: '{}',
			point: '(1,2)',
			points: '{"(1,2)"}',
			circle: '<(1,2),3>',
			span,
			document: [],
		};
		expect(accepted.document).toEqual([]);
		// @ts-expect-error the driver would write [] as {}
		orm.insert('samples').values({ ...accepted, json: [] });
		// @ts-expect-error the driver would write a nested array
		orm.insert('samples').values({ ...accepted, jsons: [[1, 2]] });
		// @ts-expect-error PostgreSQL does not read a point from this object
		orm.insert('samples').values({ ...accepted, point: { x: 1, y: 2 } });
		// @ts-expect-error nor from the elements of an array
		orm.insert('samples').values({ ...accepted, points: [{ x: 1, y: 2 }] });
		const circle = { x: 1, y: 2, radius: 3 };
		// @ts-expect-error nor a circle
		orm.insert('samples').values({ ...accepted, circle });
		// @ts-expect-error the driver would send [] as {}
		orm.select('samples').where({ json: [] });

		const { samples } = db.tables;
		eq(samples.json, '[]');
		eq(samples.document, []);
		eq(samples.span, span);
		eq(samples.span, '1 day');
		inArray(samples.document, [[], { a: 1 }]);
		// @ts-expect-error the driver would send [] as {}
		eq(samples.json, []);
		// @ts-expect-error the same in a list
		inArray(samples.json, [[]]);
		// @ts-expect-error PostgreSQL does not read a point from this object
		eq(samples.point, { x: 1, y: 2 });
		// @ts-expect-error nor from the elements of an array
		eq(samples.points, [{ x: 1, y: 2 }]);
		// @ts-expect-error nor a circle
		inArray(samples.circle, [circle]);
		// @ts-expect-error the driver would send a nested array
		eq(samples.jsons, [[1, 2]]);

		const columns = orm.tables.samples;
		eq(columns.json, '[]');
		eq(columns.document, []);
		eq(columns.span, span);
		eq(columns.span, '1 day');
		inArray(columns.document, [[], { a: 1 }]);
		// @ts-expect-error the driver would send [] as {}
		eq(columns.json, []);
		// @ts-expect-error the same in a list
		inArray(columns.json, [[]]);
		// @ts-expect-error PostgreSQL does not read a point from this object
		eq(columns.point, { x: 1, y: 2 });
		// @ts-expect-error nor from the elements of an array
		eq(columns.points, [{ x: 1, y: 2 }]);
		// @ts-expect-error nor a circle
		inArray(columns.circle, [circle]);
		// @ts-expect-error the driver would send a nested array
		eq(columns.jsons, [[1, 2]]);
	});

	it('rejects decimal bigint mode and floating-storage read modes (#351)', () => {
		expect(() =>
			schema({ amounts: { amount: { type: 'decimal', js: 'bigint' } } }),
		).toThrow(/decimal read type must be 'number' or 'string'/);
		for (const dbType of [
			'real',
			'double precision',
			'double  precision',
			'REAL',
			'pg_catalog.float8',
			'"pg_catalog"."float8"',
		]) {
			for (const js of ['number', 'string'] as const) {
				expect(() =>
					schema({
						amounts: { amount: { type: 'decimal', dbType, js } },
					}),
				).toThrow(/unavailable for floating storage/);
			}
		}
		for (const dbType of ['dec', 'DEC', 'dec(12,4)'])
			expect(() =>
				schema({
					amounts: { amount: { type: 'decimal', dbType, js: 'number' } },
				}),
			).not.toThrow();
		for (const dbType of [
			'numeric(12,4)[]',
			'dec(12,4)[]',
			'pg_catalog.dec',
			'p11_probe_numeric_domain',
		]) {
			expect(() =>
				schema({
					amounts: { amount: { type: 'decimal', dbType, js: 'number' } },
				}),
			).toThrow(/scalar exact storage/);
		}
		expect(() =>
			schema({
				amounts: {
					amount: { type: 'bigint', dbType: 'bigint[]', js: 'number' },
				},
			}),
		).toThrow(/scalar exact storage/);
		expect(() =>
			schema({
				amounts: {
					amount: { type: 'bigint', dbType: 'bigserial', js: 'number' },
				},
			}),
		).not.toThrow();
		expect(() =>
			schema({
				amounts: {
					amount: { type: 'bigint', dbType: '"bigserial"', js: 'number' },
				},
			}),
		).not.toThrow();
		expect(() =>
			schema({
				amounts: {
					amount: { type: 'bigint', dbType: '"Bigserial"', js: 'number' },
				},
			}),
		).toThrow(/scalar exact storage/);
		expect(() =>
			schema({
				amounts: {
					amount: { type: 'decimal', dbType: '"numeric"', js: 'number' },
				},
			}),
		).not.toThrow();
	});

	it('throws when js is used on a non-bigint column', () => {
		expect(() =>
			schema({
				events: {
					id: 'uuid',
					externalId: { type: 'uuid', js: 'bigint' },
				},
			}),
		).toThrow(
			"column 'externalId': `js` read type is only valid on `type: 'bigint'` or `type: 'decimal'` columns (got type 'uuid')",
		);
	});

	it('throws when ref js is inferred from a non-bigint target column', () => {
		expect(() =>
			schema({
				users: {
					id: 'uuid',
				},
				events: {
					id: 'uuid',
					userId: ref('users', { as: 'user', js: 'bigint' }),
				},
			}),
		).toThrow(
			"column 'userId': `js` read type is only valid on `type: 'bigint'` or `type: 'decimal'` columns (got type 'uuid')",
		);
	});

	it('throws for invalid js values', () => {
		expect(() =>
			schema({
				events: {
					id: 'uuid',
					sequence: { type: 'bigint', js: 'bad' } as never,
				},
			}),
		).toThrow(
			"column 'sequence': invalid `js` value 'bad'; expected 'bigint' | 'number' | 'string'",
		);
	});
});

describe('isRef()', () => {
	it('should return true for RefDefinition', () => {
		// Arrange
		const refDef = ref('users');

		// Act & Assert
		expect(isRef(refDef)).toBe(true);
	});

	it('should return false for string column type', () => {
		// Arrange
		const columnDef = 'text';

		// Act & Assert
		expect(isRef(columnDef)).toBe(false);
	});

	it('should return false for object column definition', () => {
		// Arrange
		const columnDef = { type: 'text' as const, unique: true };

		// Act & Assert
		expect(isRef(columnDef)).toBe(false);
	});
});

describe('schema()', () => {
	describe('when called with simple table definitions', () => {
		it('should return schema with definition, model, and tableNames', () => {
			// Arrange
			const def = {
				users: {
					id: 'uuid' as const,
					name: 'text' as const,
				},
			};

			// Act
			const result = schema(def);

			// Assert
			expect(result.definition).toBe(def);
			expect(result.model).toBeDefined();
			expect(result.tableNames).toEqual(['users']);
		});

		it('should build ModelIR with correct table structure', () => {
			// Arrange
			const def = {
				users: {
					id: 'uuid' as const,
					email: { type: 'text' as const, unique: true },
					age: { type: 'integer' as const, nullable: true },
				},
			};

			// Act
			const result = schema(def);
			const table = result.model.getTable('users');

			// Assert
			expect(table).toBeDefined();
			expect(table!.name).toBe('users');
			expect(table!.columns).toHaveLength(3);

			const emailCol = table!.columns.find((c) => c.name === 'email');
			expect(emailCol!.unique).toBe(true);
			expect(emailCol!.nullable).toBe(false);

			const ageCol = table!.columns.find((c) => c.name === 'age');
			expect(ageCol!.nullable).toBe(true);
		});
	});

	describe('when called with 1:N relations', () => {
		it('should infer belongsTo and hasMany relations', () => {
			// Arrange
			const def = {
				users: {
					id: 'uuid' as const,
					name: 'text' as const,
				},
				posts: {
					id: 'uuid' as const,
					title: 'text' as const,
					authorId: ref('users'),
				},
			};

			// Act
			const result = schema(def);

			// Assert
			// belongsTo on posts.author
			const author = result.model.getRelation('posts.author');
			expect(author).toBeDefined();
			expect(author!.type).toBe('belongsTo');
			expect(author!.source).toBe('posts');
			expect(author!.target).toBe('users');
			expect(author!.foreignKey).toBe('authorId');
			expect(author!.cardinality).toBe('one');

			// hasMany on users.author_posts
			const authorPosts = result.model.getRelation('users.author_posts');
			expect(authorPosts).toBeDefined();
			expect(authorPosts!.type).toBe('hasMany');
			expect(authorPosts!.source).toBe('users');
			expect(authorPosts!.target).toBe('posts');
			expect(authorPosts!.cardinality).toBe('many');
		});

		it('should handle custom inverse naming', () => {
			// Arrange
			const def = {
				users: { id: 'uuid' as const },
				posts: {
					id: 'uuid' as const,
					authorId: ref('users', { inverse: 'writings' }),
				},
			};

			// Act
			const result = schema(def);

			// Assert
			const writings = result.model.getRelation('users.writings');
			expect(writings).toBeDefined();
			expect(writings!.type).toBe('hasMany');
		});

		it('should handle custom local naming with as option', () => {
			// Arrange
			const def = {
				users: { id: 'uuid' as const },
				posts: {
					id: 'uuid' as const,
					authorId: ref('users', { as: 'writer' }),
				},
			};

			// Act
			const result = schema(def);

			// Assert
			const writer = result.model.getRelation('posts.writer');
			expect(writer).toBeDefined();
			expect(writer!.type).toBe('belongsTo');

			const writerPosts = result.model.getRelation('users.writer_posts');
			expect(writerPosts).toBeDefined();
		});
	});

	describe('when called with 1:1 relations (unique FK)', () => {
		it('should infer belongsTo and hasOne relations', () => {
			// Arrange
			const def = {
				users: {
					id: 'uuid' as const,
					name: 'text' as const,
				},
				profiles: {
					id: 'uuid' as const,
					bio: 'text' as const,
					userId: ref('users', { unique: true }),
				},
			};

			// Act
			const result = schema(def);

			// Assert
			// belongsTo on profiles.user
			const user = result.model.getRelation('profiles.user');
			expect(user).toBeDefined();
			expect(user!.type).toBe('belongsTo');
			expect(user!.cardinality).toBe('one');

			// hasOne on users.user_profiles (inverse pattern: {localRelation}_{table})
			const userProfiles = result.model.getRelation('users.user_profiles');
			expect(userProfiles).toBeDefined();
			expect(userProfiles!.type).toBe('hasOne');
			expect(userProfiles!.cardinality).toBe('one');
		});
	});

	describe('when called with nullable FK', () => {
		it('should mark relation as optional', () => {
			// Arrange
			const def = {
				users: { id: 'uuid' as const },
				posts: {
					id: 'uuid' as const,
					editorId: ref('users', { nullable: true }),
				},
			};

			// Act
			const result = schema(def);

			// Assert
			const editor = result.model.getRelation('posts.editor');
			expect(editor!.optionality).toBe('optional');
		});

		it('should mark non-nullable FK as required', () => {
			// Arrange
			const def = {
				users: { id: 'uuid' as const },
				posts: {
					id: 'uuid' as const,
					authorId: ref('users'),
				},
			};

			// Act
			const result = schema(def);

			// Assert
			const author = result.model.getRelation('posts.author');
			expect(author!.optionality).toBe('required');
		});
	});

	describe('when called with multi-FK to same table', () => {
		it('should require explicit as option and generate distinct relations', () => {
			// Arrange
			const def = {
				users: { id: 'uuid' as const },
				documents: {
					id: 'uuid' as const,
					createdById: ref('users', { as: 'createdBy' }),
					updatedById: ref('users', { as: 'updatedBy', nullable: true }),
				},
			};

			// Act
			const result = schema(def);

			// Assert
			const createdBy = result.model.getRelation('documents.createdBy');
			expect(createdBy).toBeDefined();
			expect(createdBy!.foreignKey).toBe('createdById');

			const updatedBy = result.model.getRelation('documents.updatedBy');
			expect(updatedBy).toBeDefined();
			expect(updatedBy!.foreignKey).toBe('updatedById');

			const createdByDocs = result.model.getRelation(
				'users.createdBy_documents',
			);
			expect(createdByDocs).toBeDefined();

			const updatedByDocs = result.model.getRelation(
				'users.updatedBy_documents',
			);
			expect(updatedByDocs).toBeDefined();
		});
	});

	describe('when called with self-referential FK', () => {
		it('should generate 4 relations with roles', () => {
			// Arrange
			const def = {
				categories: {
					id: 'uuid' as const,
					name: 'text' as const,
					parentId: ref('categories', {
						nullable: true,
						roles: {
							parent: 'parent',
							children: 'children',
						},
					}),
				},
			};

			// Act
			const result = schema(def);

			// Assert
			// Direct parent (belongsTo)
			const parent = result.model.getRelation('categories.parent');
			expect(parent).toBeDefined();
			expect(parent!.type).toBe('belongsTo');
			expect(parent!.optionality).toBe('optional');

			// Direct children (hasMany)
			const children = result.model.getRelation('categories.children');
			expect(children).toBeDefined();
			expect(children!.type).toBe('hasMany');

			// Recursive ancestors
			const ancestors = result.model.getRelation('categories.ancestors');
			expect(ancestors).toBeDefined();
			expect(ancestors!.recursive).toBeDefined();
			expect(ancestors!.recursive!.direction).toBe('up');
			expect(ancestors!.recursive!.through).toBe('parent');

			// Recursive descendants
			const descendants = result.model.getRelation('categories.descendants');
			expect(descendants).toBeDefined();
			expect(descendants!.recursive).toBeDefined();
			expect(descendants!.recursive!.direction).toBe('down');
			expect(descendants!.recursive!.through).toBe('children');
		});

		it('should use custom role names for recursive relations', () => {
			// Arrange
			const def = {
				employees: {
					id: 'uuid' as const,
					managerId: ref('employees', {
						nullable: true,
						roles: {
							parent: 'manager',
							children: 'directReports',
							ancestors: 'managementChain',
							descendants: 'allReports',
						},
					}),
				},
			};

			// Act
			const result = schema(def);

			// Assert
			expect(result.model.getRelation('employees.manager')).toBeDefined();
			expect(result.model.getRelation('employees.directReports')).toBeDefined();
			expect(
				result.model.getRelation('employees.managementChain'),
			).toBeDefined();
			expect(result.model.getRelation('employees.allReports')).toBeDefined();
		});
	});

	describe('when called with M:N junction table', () => {
		it('should treat it as a normal table with two refs', () => {
			// Arrange
			const def = {
				posts: { id: 'uuid' as const, title: 'text' as const },
				tags: { id: 'uuid' as const, name: 'text' as const },
				postTags: {
					postId: ref('posts'),
					tagId: ref('tags'),
				},
			};

			// Act
			const result = schema(def);

			// Assert
			// Junction table exists
			const postTagsTable = result.model.getTable('postTags');
			expect(postTagsTable).toBeDefined();
			expect(postTagsTable!.foreignKeys).toHaveLength(2);

			// Relations from junction table
			const post = result.model.getRelation('postTags.post');
			expect(post).toBeDefined();
			expect(post!.type).toBe('belongsTo');

			const tag = result.model.getRelation('postTags.tag');
			expect(tag).toBeDefined();
			expect(tag!.type).toBe('belongsTo');

			// Inverse relations to junction table
			const postPostTags = result.model.getRelation('posts.post_postTags');
			expect(postPostTags).toBeDefined();
			expect(postPostTags!.type).toBe('hasMany');

			const tagPostTags = result.model.getRelation('tags.tag_postTags');
			expect(tagPostTags).toBeDefined();
			expect(tagPostTags!.type).toBe('hasMany');
		});

		it('should allow adding metadata columns to junction table', () => {
			// Arrange
			const def = {
				users: { id: 'uuid' as const },
				projects: { id: 'uuid' as const },
				projectAssignments: {
					id: 'uuid' as const,
					userId: ref('users', { as: 'assignee' }),
					projectId: ref('projects'),
					role: 'text' as const,
					assignedAt: 'timestamp' as const,
				},
			};

			// Act
			const result = schema(def);

			// Assert
			const table = result.model.getTable('projectAssignments');
			expect(table!.columns).toHaveLength(5);

			const roleCol = table!.columns.find((c) => c.name === 'role');
			expect(roleCol).toBeDefined();
			expect(roleCol!.type).toBe('text');

			const assignee = result.model.getRelation('projectAssignments.assignee');
			expect(assignee).toBeDefined();
		});
	});
});

describe('schemaToModelIR() validation', () => {
	describe('when ref points to non-existent table', () => {
		it('should throw SchemaValidationError', () => {
			// Arrange
			const def = {
				posts: {
					id: 'uuid' as const,
					authorId: ref('users'), // users doesn't exist
				},
			};

			// Act & Assert
			expect(() => schemaToModelIR(def)).toThrow(SchemaValidationError);
			expect(() => schemaToModelIR(def)).toThrow(/non-existent table 'users'/);
		});
	});

	describe('when self-ref is missing roles', () => {
		it('should throw SchemaValidationError', () => {
			// Arrange
			const def = {
				categories: {
					id: 'uuid' as const,
					parentId: ref('categories'), // Missing roles
				},
			};

			// Act & Assert
			expect(() => schemaToModelIR(def)).toThrow(SchemaValidationError);
			expect(() => schemaToModelIR(def)).toThrow(/must have 'roles' option/);
		});
	});

	describe('when roles used on non-self-ref', () => {
		it('should throw SchemaValidationError', () => {
			// Arrange
			const def = {
				users: { id: 'uuid' as const },
				posts: {
					id: 'uuid' as const,
					authorId: ref('users', { roles: { parent: 'x', children: 'y' } }),
				},
			};

			// Act & Assert
			expect(() => schemaToModelIR(def)).toThrow(SchemaValidationError);
			expect(() => schemaToModelIR(def)).toThrow(
				/only valid for self-referential/,
			);
		});
	});

	describe('when multi-FK to same table without as option', () => {
		it('should throw SchemaValidationError', () => {
			// Arrange
			const def = {
				users: { id: 'uuid' as const },
				documents: {
					id: 'uuid' as const,
					createdById: ref('users'), // Missing 'as'
					updatedById: ref('users'), // Missing 'as'
				},
			};

			// Act & Assert
			expect(() => schemaToModelIR(def)).toThrow(SchemaValidationError);
			expect(() => schemaToModelIR(def)).toThrow(
				/require explicit 'as' naming/,
			);
		});
	});

	describe('when duplicate relation names exist', () => {
		it('should throw SchemaValidationError', () => {
			// Arrange
			const def = {
				users: { id: 'uuid' as const },
				posts: {
					id: 'uuid' as const,
					authorId: ref('users', { as: 'author' }),
					editorId: ref('users', { as: 'author' }), // Duplicate!
				},
			};

			// Act & Assert
			expect(() => schemaToModelIR(def)).toThrow(SchemaValidationError);
			expect(() => schemaToModelIR(def)).toThrow(
				/relation name "posts"\."author"/,
			);
		});
	});
});

describe('declared relation names', () => {
	function rejection(
		build: () => unknown,
		table: string,
		...mentions: string[]
	) {
		try {
			build();
		} catch (error) {
			expect(error).toBeInstanceOf(SchemaValidationError);
			const refusal = error as SchemaValidationError;
			expect(refusal.table).toBe(table);
			for (const text of mentions) expect(refusal.message).toContain(text);
			return refusal.message;
		}
		throw new Error('Expected schema() to refuse the declaration');
	}

	function reverse(definition: SchemaDefinition): SchemaDefinition {
		return Object.fromEntries(Object.entries(definition).reverse());
	}

	function expectBothOrders(
		definition: SchemaDefinition,
		constraints: SchemaConstraints | undefined,
		table: string,
		...mentions: string[]
	) {
		const forward = rejection(
			() => schema(definition, constraints),
			table,
			...mentions,
		);
		const backward = rejection(
			() => schema(reverse(definition), constraints),
			table,
			...mentions,
		);
		expect(forward).toBe(backward);
	}

	it('refuses an outgoing alias shared with a different FK inverse in either table order (#1668)', () => {
		expectBothOrders(
			{
				person: { id: 'integer', team_id: ref('teams', { as: 'shared' }) },
				article: {
					id: 'integer',
					owner_id: ref('person', { inverse: 'shared' }),
				},
				profile: {
					id: 'integer',
					personId: ref('person', { inverse: 'shared' }),
				},
				teams: { id: 'integer' },
			},
			undefined,
			'person',
			'shared',
			'team_id',
			'owner_id',
			'personId',
		);
	});

	it('names both declarations when two local aliases collide in either column order', () => {
		const users = { id: 'integer' } as const;
		const userId = ref('users', { as: 'shared' });
		const teamId = ref('users', { as: 'shared' });
		const forward = rejection(
			() => schema({ users, posts: { userId, teamId } }),
			'posts',
			'shared',
			'userId',
			'teamId',
		);
		const backward = rejection(
			() => schema({ users, posts: { teamId, userId } }),
			'posts',
			'shared',
			'userId',
			'teamId',
		);
		expect(forward).toBe(backward);
	});

	it.each([
		[false, 'posts', ['"posts".""', 'userId', 'groupId']],
		[true, 'accounts', ['"accounts"."*"']],
	] as const)(
		'orders duplicate empty aliases with an earlier violation present: %s',
		(earlierViolation, table, mentions) => {
			const users = { id: 'integer' } as const;
			const groups = { id: 'integer' } as const;
			const userId = ref('users', { as: '' });
			const groupId = ref('groups', { as: '' });
			const extra: SchemaDefinition = earlierViolation
				? { accounts: { userId: ref('users', { as: '*' }) } }
				: {};
			const forward = { users, groups, posts: { userId, groupId }, ...extra };
			const backward = { ...extra, groups, users, posts: { groupId, userId } };
			expect(rejection(() => schema(forward), table, ...mentions)).toBe(
				rejection(() => schema(backward), table, ...mentions),
			);
		},
	);

	it.each([{}, { as: 'owner' }])(
		'names the real relation beside a forbidden option at the same address (%j)',
		(ownerOptions) => {
			expectBothOrders(
				{
					users: { id: 'integer' },
					nodes: {
						id: 'integer',
						parentId: ref('nodes', {
							as: 'owner',
							roles: { parent: 'up', children: 'down' },
						}),
						ownerId: ref('users', ownerOptions),
					},
				},
				undefined,
				'nodes',
				'"nodes"."owner"',
				'as cannot be used with roles',
				'foreign key "nodes"."parentId" as',
				'foreign key "nodes"."ownerId" as',
			);
		},
	);

	it('refuses an index collision between different qualified relation pairs', () => {
		expectBothOrders(
			{
				a: { id: 'integer', 'b.cId': ref('x') },
				'a.b': { id: 'integer', xId: ref('x', { as: 'c' }) },
				x: { id: 'integer' },
			},
			undefined,
			'a',
			'"a"."b.c"',
			'"a.b"."c"',
		);
	});

	it.each(['constraint role', 'column alias', 'empty column alias'] as const)(
		'orders a forbidden %s without claiming its serialized relation key',
		(kind) => {
			const definition: SchemaDefinition = {
				a: {
					id: 'integer',
					[kind === 'empty column alias' ? 'b.Id' : 'b.sharedId']: ref('x'),
				},
				'a.a': { id: 'integer', xId: ref('x', { as: '*' }) },
				'a.b': {
					id: 'integer',
					xId: {
						'constraint role': 'integer' as const,
						'column alias': ref('a.b', {
							as: 'shared',
							roles: { parent: 'up', children: 'down' },
						}),
						'empty column alias': ref('x', { as: '' }),
					}[kind],
				},
				x: { id: 'integer' },
			};
			const constraints =
				kind === 'constraint role'
					? {
							'a.b': {
								foreignKeys: [
									ref('x', {
										columns: ['xId'],
										roles: { parent: 'shared', children: 'items' },
									}),
								],
							},
						}
					: undefined;
			expectBothOrders(definition, constraints, 'a.a', '"a.a"."*"', 'reserved');
		},
	);

	it('reports the first table and name when several declarations are invalid', () => {
		const id = 'integer';
		const uId = ref('users', { as: 'truncate' });
		const zId = ref('teams', { as: 'indexes' });
		for (const a of [
			{ id, uId, zId },
			{ id, zId, uId },
		] as const) {
			expectBothOrders(
				{
					b: { id, uId: ref('users', { as: '*' }) },
					a,
					users: { id },
					teams: { id },
				},
				undefined,
				'a',
				'indexes',
				'zId',
			);
		}
	});

	it('preserves the multiple-FK validation before declared-name admission', () => {
		expectBothOrders(
			{
				a: { id: 'integer', userId: ref('users', { as: '*' }) },
				b: { id: 'integer', userId: ref('users'), ownerId: ref('users') },
				users: { id: 'integer' },
			},
			undefined,
			'b',
			"require explicit 'as' naming",
		);
	});

	it.each([
		[ref('absent'), "references non-existent table 'absent'"],
		[
			ref('users', { references: ['missing'] }),
			"references non-existent column 'users.missing'",
		],
	] as const)(
		'reports an invalid FK before an unrelated alias violation (%s)',
		(invalid, message) => {
			expectBothOrders(
				{
					a: { id: 'integer', userId: ref('users', { as: '*' }) },
					posts: { id: 'integer', ownerId: invalid },
					users: { id: 'integer' },
				},
				undefined,
				'posts',
				message,
			);
		},
	);

	it.each([
		[ref('users', { as: '' }), 'userId'],
		[
			ref('posts', { roles: { parent: 'p', children: 'c', ancestors: '' } }),
			'ancestorsId',
		],
		[
			ref('posts', { roles: { parent: 'p', children: 'c', descendants: '' } }),
			'descendantsId',
		],
	] as const)(
		'reports an empty declaration before its derived fallback collides (%s)',
		(declaration, other) => {
			const explicitColumn = other === 'userId' ? 'user_id' : 'node_id';
			const explicit = [explicitColumn, declaration] as const;
			const derived = [other, ref('groups')] as const;
			const message = (
				entries: readonly (typeof explicit | typeof derived)[],
			) =>
				rejection(
					() =>
						schema({
							posts: { id: 'integer', ...Object.fromEntries(entries) },
							users: { id: 'integer' },
							groups: { id: 'integer' },
						}),
					'posts',
					'"posts".""',
					explicitColumn,
					'empty',
				);
			expect(message([explicit, derived])).toBe(message([derived, explicit]));
		},
	);

	it('preserves the existing refusal of duplicate derived local names', () => {
		expectBothOrders(
			{
				a: { id: 'integer', ownerId: ref('users', { as: '*' }) },
				posts: { id: 'integer', user_id: ref('users'), userId: ref('groups') },
				users: { id: 'integer' },
				groups: { id: 'integer' },
			},
			undefined,
			'posts',
			"Duplicate relation name 'user'",
		);
	});

	const people = {
		person: { id: 'integer', team_id: ref('teams', { as: 'shared' }) },
		article: { id: 'integer', owner_id: 'integer' },
		teams: { id: 'integer' },
	} as const;

	it('examines named scalar constraint relations before an inverse can be discarded', () => {
		expectBothOrders(
			people,
			{
				article: {
					foreignKeys: [
						ref('person', {
							name: 'article_owner',
							columns: ['owner_id'],
							as: 'author',
							inverse: 'shared',
						}),
					],
				},
			},
			'person',
			'shared',
			'team_id',
			'article_owner',
			'owner_id',
		);
	});

	it('refuses the outgoing alias of a named scalar constraint when it shares a column', () => {
		rejection(
			() =>
				schema(people, {
					article: {
						foreignKeys: [
							ref('person', {
								name: 'article_owner',
								columns: ['owner_id'],
								as: 'owner_id',
								inverse: 'authored',
							}),
						],
					},
				}),
			'article',
			'"article"."owner_id"',
			'article_owner',
			'column',
		);
	});

	it.each([false, true])(
		'orders invalid inverse aliases for navigable constraints with roles (composite: %s)',
		(composite) => {
			expectBothOrders(
				{
					zPosts: { id: 'integer', ownerId: 'integer', region: 'integer' },
					aUsers: {
						id: { type: 'integer', primaryKey: true },
						region: { type: 'integer', primaryKey: composite },
					},
				},
				{
					zPosts: {
						foreignKeys: [
							ref('aUsers', {
								name: 'owner_fk',
								columns: composite ? ['ownerId', 'region'] : ['ownerId'],
								references: composite ? ['id', 'region'] : ['id'],
								as: 'author',
								inverse: 'written',
								roles: { parent: 'p', children: 'c' },
							}),
						],
					},
				},
				'aUsers',
				'"aUsers"."written"',
				'owner_fk',
				'inverse',
				'roles',
			);
		},
	);

	it('refuses roles on composite and non-navigating scalar constraints', () => {
		const definition = {
			users: {
				id: { type: 'integer', primaryKey: true },
				region: { type: 'integer', primaryKey: true },
			},
			posts: { id: 'integer', owner: 'integer', region: 'integer' },
		} as const;
		const roles = { parent: 'p', children: 'c' };
		rejection(
			() =>
				schema(definition, {
					posts: {
						foreignKeys: [
							ref('users', {
								name: 'owner_region',
								columns: ['owner', 'region'],
								references: ['id', 'region'],
								roles,
							}),
						],
					},
				}),
			'posts',
			'owner_region',
			'roles',
		);
		rejection(
			() =>
				schema(people, {
					article: {
						foreignKeys: [ref('person', { columns: ['owner_id'], roles })],
					},
				}),
			'article',
			'owner_id',
			'roles',
		);
	});

	it('reports a forbidden constraint role without treating the constraint name as an alias', () => {
		const message = rejection(
			() =>
				schema(
					{ posts: { id: 'integer', externalId: 'integer' } },
					{
						posts: {
							foreignKeys: [
								ref('accounts', {
									name: 'audit.route',
									schema: 'auth',
									columns: ['externalId'],
									roles: { parent: 'up', children: 'down' },
								}),
							],
						},
					},
				),
			'posts',
			'"posts"."down"',
			'"audit.route"',
			'roles.children',
		);
		expect(message).not.toContain('declared name contains a dot');
	});

	it('names both targets when unnamed composite constraints claim the same alias', () => {
		const target = {
			id: { type: 'integer', primaryKey: true },
			tenant: { type: 'integer', primaryKey: true },
		} as const;
		const definition = {
			posts: { id: 'integer', contact: 'integer', tenant: 'integer' },
			customers: target,
			suppliers: target,
		} as const;
		const foreignKey = (name: string) =>
			ref(name, {
				columns: ['contact', 'tenant'],
				references: ['id', 'tenant'],
				as: 'shared',
			});
		const diagnostic = (order: string[]) =>
			rejection(
				() =>
					schema(definition, { posts: { foreignKeys: order.map(foreignKey) } }),
				'posts',
				'shared',
				'"customers"',
				'"suppliers"',
			);
		expect(diagnostic(['customers', 'suppliers'])).toBe(
			diagnostic(['suppliers', 'customers']),
		);
	});

	it('refuses an explicitly empty recursive role and resolves an omitted role under its default', () => {
		const hierarchy = (ancestors?: string) =>
			schema({
				nodes: {
					id: 'integer',
					parentId: ref('nodes', {
						roles: {
							parent: 'p',
							children: 'c',
							...(ancestors === undefined ? {} : { ancestors }),
						},
					}),
				},
			});
		rejection(() => hierarchy(''), 'nodes', '""', 'ancestors');
		expect(
			hierarchy().model.getRelation('nodes.ancestors')?.recursive,
		).toMatchObject({ direction: 'up', through: 'p' });
	});

	it('refuses a declared inverse that shares a derived inverse', () => {
		expectBothOrders(
			{
				users: { id: 'integer' },
				posts: {
					id: 'integer',
					authorId: ref('users', { inverse: 'editor_edits' }),
				},
				edits: { id: 'integer', editorId: ref('users') },
			},
			undefined,
			'users',
			'editor_edits',
			'authorId',
			'editorId',
		);
	});

	it('refuses a declared name that shares a source or target column', () => {
		const titles = { id: 'integer', title: 'text' } as const;
		rejection(
			() =>
				schema({
					titles,
					posts: { title: 'text', titleId: ref('titles', { as: 'title' }) },
				}),
			'posts',
			'title',
			'titleId',
			'column',
		);
		rejection(
			() =>
				schema({
					titles,
					posts: { titleId: ref('titles', { inverse: 'title' }) },
				}),
			'titles',
			'title',
			'titleId',
			'column',
		);
	});

	it.each([
		['as', ''],
		['as', 'b.c'],
		['as', '*'],
		['as', 'truncate'],
		['as', 'vacuum'],
		['as', 'storageSize'],
		['as', 'alterColumn'],
		['inverse', 'indexes'],
		['as', 'toString'],
		['inverse', 'constructor'],
		['inverse', ''],
	] as const)('refuses %s: %j', (option, name) => {
		rejection(
			() =>
				schema({
					parents: { id: 'integer' },
					children: {
						id: 'integer',
						parentId: ref('parents', { [option]: name }),
					},
				}),
			option === 'as' ? 'children' : 'parents',
			JSON.stringify(name),
			'parentId',
		);
	});

	const withForeignKey = (options: RefOptions) =>
		schema({
			parents: { id: 'integer' },
			children: { id: 'integer', parentId: ref('parents', options) },
		});
	const withRoles = (roles: { parent: string; children: string }) =>
		schema({
			nodes: { id: 'integer', parentId: ref('nodes', { roles }) },
		});
	const withManyToMany = (name: string) =>
		schema(
			{
				posts: { id: 'integer' },
				tags: { id: 'integer' },
				postTags: { postId: ref('posts'), tagId: ref('tags') },
			},
			undefined,
			{
				relations: {
					posts: {
						[name]: manyToMany('tags', {
							through: 'postTags',
							inverse: 'posts',
							sourceForeignKey: ['postId'],
							targetForeignKey: ['tagId'],
						}),
					},
				},
			},
		);
	it.each(
		['exportCsv', 'importCsv'].flatMap(
			(name) =>
				[
					['as', name, 'children', (as) => withForeignKey({ as })],
					[
						'inverse',
						name,
						'parents',
						(inverse) => withForeignKey({ inverse }),
					],
					[
						'the role parent',
						name,
						'nodes',
						(parent) => withRoles({ parent, children: 'down' }),
					],
					[
						'the role children',
						name,
						'nodes',
						(children) => withRoles({ parent: 'up', children }),
					],
					['the key of a many-to-many', name, 'posts', withManyToMany],
				] as [string, string, string, (name: string) => unknown][],
		),
	)('refuses %s: %j', (_form, name, table, build) => {
		expect(() => build('files')).not.toThrow();
		rejection(
			() => build(name),
			table,
			JSON.stringify(name),
			'the declared name is reserved',
		);
	});

	it.each(['as', 'inverse'] as const)(
		'refuses %s alongside roles',
		(option) => {
			rejection(
				() =>
					schema({
						nodes: {
							id: 'integer',
							parentId: ref('nodes', {
								roles: { parent: 'parent', children: 'children' },
								[option]: 'alias',
							}),
						},
					}),
				'nodes',
				'alias',
				'parentId',
				'roles',
			);
		},
	);

	it.each([
		['as', 'parent'],
		['inverse', 'children'],
	] as const)(
		'refuses %s even when it repeats the role name %s',
		(option, name) => {
			rejection(
				() =>
					schema({
						nodes: {
							id: 'integer',
							nodeId: ref('nodes', {
								[option]: name,
								roles: { parent: 'parent', children: 'children' },
							}),
						},
					}),
				'nodes',
				name,
				option,
				'roles',
			);
		},
	);

	it('preserves the empty spelling of a composite constraint inverse', () => {
		rejection(
			() =>
				schema(
					{
						target: {
							id: { type: 'integer', primaryKey: true },
							region: { type: 'integer', primaryKey: true },
						},
						source: { id: 'integer', region: 'integer', targetId: 'integer' },
					},
					{
						source: {
							foreignKeys: [
								ref('target', {
									columns: ['targetId', 'region'],
									references: ['id', 'region'],
									inverse: '',
								}),
							],
						},
					},
				),
			'target',
			'""',
			'targetId',
		);
	});

	it('keeps escaped provenance for each column in the diagnostic', () => {
		const first = "first'\nId";
		const second = 'second"\tId';
		rejection(
			() =>
				schema({
					users: { id: 'integer' },
					posts: {
						id: 'integer',
						[first]: ref('users', { as: 'shared' }),
						[second]: ref('users', { as: 'shared' }),
					},
				}),
			'posts',
			JSON.stringify(first),
			JSON.stringify(second),
		);
	});

	it.each([
		{ as: 'owner_id', inverse: 'shared' },
		{ as: 'owner_id', inverse: 'shared', name: 'auth_fk', schema: 'auth' },
	] satisfies RefOptions[])(
		'ignores aliases on non-navigating scalar constraints (%j)',
		(options) => {
			const result = schema(people, {
				article: {
					foreignKeys: [ref('person', { columns: ['owner_id'], ...options })],
				},
			});
			expect(result.model.getRelationsFrom('article')).toEqual([]);
			expect(result.model.getRelation('person.shared')?.target).toBe('teams');
		},
	);

	it('reaches all accepted aliases on both maps in each table order', () => {
		const definition = {
			constructor: { id: 'integer' },
			posts: {
				id: 'integer',
				authorId: ref('constructor', { as: 'author', inverse: 'written' }),
				editorId: ref('constructor', { as: 'editor', inverse: 'edited' }),
			},
		} as const satisfies SchemaDefinition;
		for (const input of [definition, reverse(definition)]) {
			const db = schema(input);
			const orm = createOrm({ schema: db, adapter: createMockAdapter() });
			for (const tables of [db.tables, orm.tables]) {
				const posts: object = Reflect.get(tables, 'posts') ?? {};
				const target: object = Reflect.get(tables, 'constructor');
				expect(Reflect.get(posts, 'author')[RELATION_META]).toEqual({
					target: 'constructor',
					type: 'belongsTo',
				});
				expect(Reflect.get(posts, 'editor')[RELATION_META]).toEqual({
					target: 'constructor',
					type: 'belongsTo',
				});
				expect(Reflect.get(target, 'written')[RELATION_META]).toEqual({
					target: 'posts',
					type: 'hasMany',
				});
				expect(Reflect.get(target, 'edited')[RELATION_META]).toEqual({
					target: 'posts',
					type: 'hasMany',
				});
				for (const [table, alias] of [
					[posts, 'author'],
					[posts, 'editor'],
					[target, 'written'],
					[target, 'edited'],
				] as const) {
					expect(Reflect.get(table, alias).id[RELATION_PATH]).toEqual([alias]);
				}
			}
		}
	});
});

describe('ModelIR integration', () => {
	it('should produce a valid ModelIR that works with helper methods', () => {
		// Arrange
		const def = {
			users: {
				id: { type: 'uuid' as const, primaryKey: true },
				email: { type: 'text' as const, unique: true },
			},
			posts: {
				id: { type: 'uuid' as const, primaryKey: true },
				authorId: ref('users'),
			},
			comments: {
				id: { type: 'uuid' as const, primaryKey: true },
				postId: ref('posts'),
				authorId: ref('users', { as: 'commenter' }),
			},
		};

		// Act
		const result = schema(def);

		// Assert - tables
		expect(result.model.tables.size).toBe(3);
		expect(result.model.getTable('users')).toBeDefined();
		expect(result.model.getTable('posts')).toBeDefined();
		expect(result.model.getTable('comments')).toBeDefined();

		// Assert - relations count
		// posts: author (belongsTo) + users.author_posts (hasMany)
		// comments: post (belongsTo) + posts.post_comments (hasMany)
		// comments: commenter (belongsTo) + users.commenter_comments (hasMany)
		expect(result.model.relations.size).toBe(6);

		// Assert - getRelationsFrom
		const userRelations = result.model.getRelationsFrom('users');
		expect(userRelations.length).toBe(2); // author_posts, commenter_comments

		// Assert - getRelationsTo
		const relationsToUsers = result.model.getRelationsTo('users');
		expect(relationsToUsers.length).toBe(2); // posts.author, comments.commenter
	});

	it.each([0, null, { sql: '42' }])(
		'refuses an authored default %j on an auto-increment column',
		(defaultValue) => {
			const declare = () =>
				schema({
					widgets: {
						id: { type: 'integer', primaryKey: true },
						counter: {
							type: 'integer',
							autoIncrement: true,
							default: defaultValue,
						},
					},
				});
			expect(declare).toThrow(SchemaValidationError);
			expect(declare).toThrow(
				'Column "widgets.counter" cannot combine autoIncrement with an authored default',
			);
		},
	);

	it('refuses an authored default on an auto-increment ref column', () => {
		expect(() =>
			schema({
				parents: { id: 'integer' },
				children: {
					id: ref('parents', { autoIncrement: true, default: 0 }),
				},
			}),
		).toThrow(
			'Column "children.id" cannot combine autoIncrement with an authored default',
		);
	});

	it('treats an undefined default and a false auto-increment flag as absent', () => {
		const declared = schema({
			widgets: {
				generated: { type: 'integer', autoIncrement: true, default: undefined },
				authored: { type: 'integer', autoIncrement: false, default: 42 },
			},
		});
		expect(declared.model.getTable('widgets')?.columns).toEqual([
			{
				name: 'generated',
				type: 'integer',
				nullable: false,
				autoIncrement: true,
			},
			{ name: 'authored', type: 'integer', nullable: false, default: 42 },
		]);
	});

	it('should handle FK column type inference from target PK', () => {
		// Arrange
		const def = {
			users: {
				id: { type: 'integer' as const, primaryKey: true, autoIncrement: true },
			},
			posts: {
				id: { type: 'uuid' as const, primaryKey: true },
				authorId: ref('users'),
			},
		};

		// Act
		const result = schema(def);
		const postsTable = result.model.getTable('posts');
		const authorIdCol = postsTable!.columns.find((c) => c.name === 'authorId');

		// Assert - FK should match target's PK type
		expect(authorIdCol!.type).toBe('integer');
	});

	it('uses the explicit type of a generated ref for local and incoming columns', () => {
		const declared = schema({
			parents: { id: 'integer' },
			children: {
				id: ref('parents', { type: 'bigint', autoIncrement: true }),
			},
			audits: {
				id: 'integer',
				childId: ref('children', { as: 'child', autoIncrement: false }),
				previousChildId: ref('children', {
					as: 'previousChild',
					references: ['id'],
				}),
			},
		});
		type DB = InferDB<typeof declared.definition>;
		expectTypeOf<DB['children']['id']>().toEqualTypeOf<bigint>();
		expectTypeOf<
			typeof declared.tables.children.id._type
		>().toEqualTypeOf<bigint>();
		expect(declared.model.getTable('children')?.columns).toEqual([
			{ name: 'id', type: 'bigint', nullable: false, autoIncrement: true },
		]);
		const audits = declared.model.getTable('audits');
		expect(audits?.columns).toEqual([
			{ name: 'id', type: 'integer', nullable: false },
			{ name: 'childId', type: 'bigint', nullable: false },
			{ name: 'previousChildId', type: 'bigint', nullable: false },
		]);
		expect(audits?.foreignKeys).toContainEqual({
			columns: ['childId'],
			references: { table: 'children', columns: ['id'] },
		});
	});

	it('infers a default bigint read from an implicit reference target (#350)', () => {
		const declared = schema({
			parents: { id: { type: 'bigint', primaryKey: true } },
			children: { id: 'integer', parentId: ref('parents', { unique: true }) },
			links: {
				id: 'integer',
				parentId: ref('children', {
					references: ['parentId'],
					as: 'linkedParent',
				}),
			},
		});
		type DB = InferDB<typeof declared.definition>;
		expectTypeOf<DB['children']['parentId']>().toEqualTypeOf<bigint>();
		expectTypeOf<DB['links']['parentId']>().toEqualTypeOf<bigint>();
		expectTypeOf<
			typeof declared.tables.children.parentId._type
		>().toEqualTypeOf<bigint>();
		expectTypeOf<
			typeof declared.tables.links.parentId._type
		>().toEqualTypeOf<bigint>();
		const orm = createOrm({ schema: declared, adapter: createMockAdapter() });
		const selected = orm.select('links').columns(['parentId']);
		type Selected = Awaited<ReturnType<typeof selected.all>>[number];
		expectTypeOf<Selected['parentId']>().toEqualTypeOf<bigint>();
	});

	it('keeps widened and deep reference reads conservative (#350)', () => {
		const columns: readonly string[] = ['amount'];
		const widened = schema({
			targets: {
				id: { type: 'bigint', primaryKey: true },
				amount: { type: 'decimal', unique: true },
			},
			pointers: {
				id: 'integer',
				targetId: ref('targets', { references: columns }),
			},
		});
		expect(widened.model.getTable('pointers')?.columns[1]?.type).toBe(
			'decimal',
		);
		type PointerRead = InferDB<
			typeof widened.definition
		>['pointers']['targetId'];
		expectTypeOf<PointerRead>().toEqualTypeOf<unknown>();
		const booleanColumns: readonly string[] = ['flag'];
		const booleanTarget = schema({
			flags: { flag: { type: 'boolean', unique: true } },
			flagPointers: { flagId: ref('flags', { references: booleanColumns }) },
		});
		type BooleanRead = InferDB<
			typeof booleanTarget.definition
		>['flagPointers']['flagId'];
		expectTypeOf<BooleanRead>().toEqualTypeOf<unknown>();
		const booleanOrm = createOrm({
			schema: booleanTarget,
			adapter: createMockAdapter(),
		});
		expectTypeOf<
			typeof booleanOrm.tables.flagPointers.flagId._sqlType
		>().toEqualTypeOf<unknown>();
		const deep = schema({
			level0: { key: { type: 'bigint', primaryKey: true } },
			level1: { key: ref('level0', { references: ['key'], unique: true }) },
			level2: { key: ref('level1', { references: ['key'], unique: true }) },
			level3: { key: ref('level2', { references: ['key'], unique: true }) },
			level4: { key: ref('level3', { references: ['key'], unique: true }) },
			level5: { key: ref('level4', { references: ['key'], unique: true }) },
			level6: { key: ref('level5', { references: ['key'], unique: true }) },
			level7: { key: ref('level6', { references: ['key'], unique: true }) },
			level8: { key: ref('level7', { references: ['key'], unique: true }) },
			level9: { key: ref('level8', { references: ['key'], unique: true }) },
			level10: { key: ref('level9', { references: ['key'], unique: true }) },
			level11: { key: ref('level10', { references: ['key'], unique: true }) },
			level12: { key: ref('level11', { references: ['key'], unique: true }) },
			level13: { key: ref('level12', { references: ['key'], unique: true }) },
		});
		expect(deep.model.getTable('level13')?.columns[0]?.type).toBe('bigint');
		type DeepRead = typeof deep.tables.level13.key._type;
		expectTypeOf<DeepRead>().toEqualTypeOf<unknown>();
		expectTypeOf<
			typeof deep.tables.level12.key._type
		>().toEqualTypeOf<bigint>();
	});
});

describe('createOrm() integration', () => {
	describe('when using unified Schema', () => {
		it('should accept Schema from schema() and create ORM instance', async () => {
			// Arrange
			const { createOrm } = await import('./orm.js');
			const mySchema = schema({
				users: {
					id: { type: 'uuid' as const, primaryKey: true },
					name: 'text' as const,
				},
				posts: {
					id: { type: 'uuid' as const, primaryKey: true },
					authorId: ref('users'),
				},
			});

			// Act - should not throw, should return OrmInstance
			const orm = stringMutationOrm(
				createOrm({ adapter: createMockAdapter(), schema: mySchema }),
			);

			// Assert - ORM should have select method
			expect(typeof orm.select).toBe('function');
			expect(typeof orm.insert).toBe('function');
			expect(typeof orm.update).toBe('function');
			expect(typeof orm.delete).toBe('function');
		});

		it('should use the ModelIR from Schema', async () => {
			// Arrange
			const { createOrm } = await import('./orm.js');
			const mySchema = schema({
				categories: {
					id: { type: 'uuid' as const, primaryKey: true },
					name: 'text' as const,
					parentId: ref('categories', {
						nullable: true,
						roles: { parent: 'parent', children: 'children' },
					}),
				},
			});

			// Act
			const orm = createOrm({ adapter: createMockAdapter(), schema: mySchema });
			const qb = orm.select('categories');

			// Assert - QueryBuilder should be functional
			expect(qb).toBeDefined();
			expect(typeof qb.where).toBe('function');
			expect(typeof qb.include).toBe('function');
		});
	});
});

// ============================================================================
// ARCH-006: Type Inference Tests (compile-time)
// ============================================================================

describe('Type Inference (ARCH-006)', () => {
	describe('InferDB type helper', () => {
		it('should infer correct types from schema definition', () => {
			// Arrange - Schema with various column types
			const typedSchema = schema({
				users: {
					id: { type: 'integer', primaryKey: true },
					email: 'string',
					bio: { type: 'text', nullable: true },
					active: 'boolean',
					createdAt: 'timestamp',
					metadata: 'json',
					balance: 'decimal',
					bigId: 'bigint',
				},
				posts: {
					id: 'uuid',
					title: 'string',
					authorId: ref('users', { as: 'author' }),
					editorId: ref('users', { as: 'editor', nullable: true }),
				},
			});

			// Compile-time type inference check using InferDB
			type DB = InferDB<typeof typedSchema.definition>;

			// Assert compile-time types for users table
			expectTypeOf<DB['users']['id']>().toEqualTypeOf<number>();
			expectTypeOf<DB['users']['email']>().toEqualTypeOf<string>();
			expectTypeOf<DB['users']['bio']>().toEqualTypeOf<string | null>();
			expectTypeOf<DB['users']['active']>().toEqualTypeOf<boolean>();
			expectTypeOf<DB['users']['createdAt']>().toEqualTypeOf<Date>();
			expectTypeOf<DB['users']['metadata']>().toEqualTypeOf<JsonValue>();
			expectTypeOf<DB['users']['balance']>().toEqualTypeOf<string>();
			expectTypeOf<DB['users']['bigId']>().toEqualTypeOf<bigint>();

			// Assert compile-time types for posts table (including FK)
			expectTypeOf<DB['posts']['id']>().toEqualTypeOf<string>(); // uuid → string
			expectTypeOf<DB['posts']['title']>().toEqualTypeOf<string>();
			expectTypeOf<DB['posts']['authorId']>().toEqualTypeOf<number | string>();
			expectTypeOf<DB['posts']['editorId']>().toEqualTypeOf<
				number | string | null
			>();

			// Runtime assertion
			const orm = createOrm({
				adapter: createMockAdapter(),
				schema: typedSchema,
			});
			expect(orm.select('users')).toBeDefined();
			expect(orm.select('posts')).toBeDefined();
		});

		it('should support all column types for inference', () => {
			// Arrange - Test all supported types
			const allTypesSchema = schema({
				test: {
					strCol: 'string',
					textCol: 'text',
					uuidCol: 'uuid',
					intCol: 'integer',
					numCol: 'number',
					decCol: 'decimal',
					bigCol: 'bigint',
					boolCol: 'boolean',
					dateCol: 'date',
					timeCol: 'time',
					datetimeCol: 'datetime',
					timestampCol: 'timestamp',
					jsonCol: 'json',
					jsonbCol: 'jsonb',
					// PostgreSQL range types
					dateRangeCol: 'daterange',
					tsRangeCol: 'tsrange',
					int4RangeCol: 'int4range',
					numRangeCol: 'numrange',
				},
			});

			// Compile-time type checks for all column types
			type TestRow = InferDB<typeof allTypesSchema.definition>['test'];

			// String types → string
			expectTypeOf<TestRow['strCol']>().toEqualTypeOf<string>();
			expectTypeOf<TestRow['textCol']>().toEqualTypeOf<string>();
			expectTypeOf<TestRow['uuidCol']>().toEqualTypeOf<string>();

			// Numeric types → number
			expectTypeOf<TestRow['intCol']>().toEqualTypeOf<number>();
			expectTypeOf<TestRow['numCol']>().toEqualTypeOf<number>();
			expectTypeOf<TestRow['decCol']>().toEqualTypeOf<string>();

			// BigInt → bigint
			expectTypeOf<TestRow['bigCol']>().toEqualTypeOf<bigint>();

			// Boolean → boolean
			expectTypeOf<TestRow['boolCol']>().toEqualTypeOf<boolean>();

			// Date types → Date; time → string
			expectTypeOf<TestRow['dateCol']>().toEqualTypeOf<Date>();
			expectTypeOf<TestRow['timeCol']>().toEqualTypeOf<string>();
			expectTypeOf<TestRow['datetimeCol']>().toEqualTypeOf<Date>();
			expectTypeOf<TestRow['timestampCol']>().toEqualTypeOf<Date>();

			// JSON types → JsonValue
			expectTypeOf<TestRow['jsonCol']>().toEqualTypeOf<JsonValue>();
			expectTypeOf<TestRow['jsonbCol']>().toEqualTypeOf<JsonValue>();

			// PostgreSQL range types → their text
			expectTypeOf<TestRow['dateRangeCol']>().toEqualTypeOf<string>();
			expectTypeOf<TestRow['tsRangeCol']>().toEqualTypeOf<string>();
			expectTypeOf<TestRow['int4RangeCol']>().toEqualTypeOf<string>();
			expectTypeOf<TestRow['numRangeCol']>().toEqualTypeOf<string>();

			// Runtime assertion
			const orm = createOrm({
				adapter: createMockAdapter(),
				schema: allTypesSchema,
			});
			expect(orm.select('test')).toBeDefined();
		});

		it('should handle nullable columns correctly', () => {
			// Arrange
			const nullableSchema = schema({
				items: {
					id: 'integer',
					required: 'string',
					optional: { type: 'string', nullable: true },
				},
			});

			// Compile-time type checks
			type ItemRow = InferDB<typeof nullableSchema.definition>['items'];

			// Required columns should NOT include null
			expectTypeOf<ItemRow['id']>().toEqualTypeOf<number>();
			expectTypeOf<ItemRow['required']>().toEqualTypeOf<string>();

			// Optional columns SHOULD include null
			expectTypeOf<ItemRow['optional']>().toEqualTypeOf<string | null>();

			// Runtime assertion
			const orm = createOrm({
				adapter: createMockAdapter(),
				schema: nullableSchema,
			});
			expect(orm.select('items')).toBeDefined();
		});

		it('should infer FK columns as number | string', () => {
			// Arrange - Multiple FKs to same table require 'as' option
			const fkSchema = schema({
				users: { id: 'integer' },
				posts: {
					id: 'integer',
					authorId: ref('users', { as: 'author' }),
					reviewerId: ref('users', { as: 'reviewer', nullable: true }),
				},
			});

			// Compile-time type checks
			type PostRow = InferDB<typeof fkSchema.definition>['posts'];

			// Regular FK → number | string
			expectTypeOf<PostRow['authorId']>().toEqualTypeOf<number | string>();

			// Nullable FK → number | string | null
			expectTypeOf<PostRow['reviewerId']>().toEqualTypeOf<
				number | string | null
			>();

			// Runtime assertion
			const orm = createOrm({ adapter: createMockAdapter(), schema: fkSchema });
			expect(orm.select('posts')).toBeDefined();
		});
	});

	describe('Typed coalesce() method', () => {
		it('should add coalesce expression with inferred type', () => {
			// Arrange
			const mySchema = schema({
				users: {
					id: 'integer',
					name: 'string',
					bio: { type: 'text', nullable: true },
					nickname: { type: 'string', nullable: true },
				},
			});
			const orm = createOrm({ adapter: createMockAdapter(), schema: mySchema });

			// Act - coalesce must include columns that are in columns() selection
			// or use coalesce before columns() / without columns()
			const query = orm
				.select('users')
				.columns(['id', 'name', 'bio', 'nickname'])
				.coalesce(['bio', 'nickname', 'name'], 'displayName');

			// Assert - query should be valid
			expect(query).toBeDefined();

			// Verify the intent was built correctly
			const plan = query.plan();
			expect(plan.intent.select?.type).toBe('expressions');

			if (plan.intent.select?.type === 'expressions') {
				const columns = plan.intent.select.columns;
				expect(columns).toHaveLength(5); // id, name, bio, nickname, coalesce

				// Last one should be the coalesce
				const coalesceCol = columns[4];
				expect(coalesceCol?.kind).toBe('coalesce');
				if (coalesceCol?.kind === 'coalesce') {
					expect(coalesceCol.fields).toEqual(['bio', 'nickname', 'name']);
					expect(coalesceCol.as).toBe('displayName');
				}
			}

			// Type check at compile time:
			// Result type is Pick<User, 'id'|'name'|'bio'|'nickname'> & { displayName: string }
		});

		it('should chain multiple coalesce calls', () => {
			// Arrange
			const mySchema = schema({
				products: {
					id: 'integer',
					titleFr: { type: 'string', nullable: true },
					titleEn: 'string',
					descFr: { type: 'text', nullable: true },
					descEn: { type: 'text', nullable: true },
				},
			});
			const orm = createOrm({ adapter: createMockAdapter(), schema: mySchema });

			// Act - coalesce without columns() to get all fields in TResult
			const query = orm
				.select('products')
				.coalesce(['titleFr', 'titleEn'], 'title')
				.coalesce(['descFr', 'descEn'], 'description');

			// Assert
			const plan = query.plan();
			expect(plan.intent.select?.type).toBe('expressions');

			if (plan.intent.select?.type === 'expressions') {
				const columns = plan.intent.select.columns;
				expect(columns).toHaveLength(2); // title coalesce, desc coalesce

				// Check both coalesces
				expect(columns[0]?.kind).toBe('coalesce');
				expect(columns[1]?.kind).toBe('coalesce');
			}

			// Type check at compile time:
			// Result type should be Products & { title: string; description: string }
		});

		it('should work without prior columns() call', () => {
			// Arrange
			const mySchema = schema({
				users: {
					id: 'integer',
					firstName: { type: 'string', nullable: true },
					lastName: 'string',
				},
			});
			const orm = createOrm({ adapter: createMockAdapter(), schema: mySchema });

			// Act - coalesce without columns() first (TResult = full User type)
			const query = orm
				.select('users')
				.coalesce(['firstName', 'lastName'], 'name');

			// Assert
			const plan = query.plan();
			expect(plan.intent.select?.type).toBe('expressions');

			if (plan.intent.select?.type === 'expressions') {
				// Should have just the coalesce
				expect(plan.intent.select.columns).toHaveLength(1);
				expect(plan.intent.select.columns[0]?.kind).toBe('coalesce');
			}

			// Type check: Result is User & { name: string }
		});

		it('should allow coalesce on selected columns only (type safety)', () => {
			// Arrange
			const mySchema = schema({
				users: {
					id: 'integer',
					email: 'string',
					phone: { type: 'string', nullable: true },
				},
			});
			const orm = createOrm({ adapter: createMockAdapter(), schema: mySchema });

			// Act - Select email and phone, coalesce them
			const query = orm
				.select('users')
				.columns(['email', 'phone'])
				.coalesce(['email', 'phone'], 'contact');

			// Assert
			expect(query).toBeDefined();
			const plan = query.plan();

			if (plan.intent.select?.type === 'expressions') {
				expect(plan.intent.select.columns).toHaveLength(3);
				const coalesceCol = plan.intent.select.columns[2];
				expect(coalesceCol?.kind).toBe('coalesce');
			}

			// Type: Pick<User, 'email' | 'phone'> & { contact: string }
			// Note: coalesce(['id', ...]) would be a compile error here
			// because 'id' is not in Pick<User, 'email' | 'phone'>
		});
	});
});

// ============================================================================
// DX-040: schema.tables tests (Block 2)
// ============================================================================

describe('schema.tables (DX-040)', () => {
	describe('basic table access', () => {
		it('should return typed table objects via Proxy', () => {
			// Arrange
			const s = schema({
				users: {
					id: 'integer',
					name: 'string',
					email: 'string',
				},
			});

			// Act & Assert
			expect(s.tables).toBeDefined();
			expect(s.tables.users).toBeDefined();
			expect('users' in s.tables).toBe(true);
		});

		it('should return undefined for non-existent tables', () => {
			// Arrange
			const s = schema({
				users: { id: 'integer' },
			});

			// Act & Assert
			// @ts-expect-error - testing runtime behavior for non-existent table
			expect(s.tables.nonExistent).toBeUndefined();
		});

		it('should support Object.keys on tables', () => {
			// Arrange
			const s = schema({
				users: { id: 'integer' },
				posts: { id: 'integer' },
			});

			// Act
			const keys = Object.keys(s.tables);

			// Assert
			expect(keys).toContain('users');
			expect(keys).toContain('posts');
			expect(keys).toHaveLength(2);
		});
	});

	describe('empty schema', () => {
		it('should return empty tables object', () => {
			// Arrange
			const s = schema({});

			// Act & Assert
			expect(s.tables).toBeDefined();
			expect(Object.keys(s.tables)).toHaveLength(0);
		});
	});
});

// Import symbols for runtime tests
import {
	BRAND,
	COLUMN_META,
	RELATION_META,
	RELATION_PATH,
	TABLE_META,
} from './table-ref.js';

describe('schema.tables runtime metadata (DX-040)', () => {
	describe('TableRef metadata', () => {
		it('should have TABLE_META and BRAND symbols', () => {
			// Arrange
			const s = schema({
				users: { id: 'integer', name: 'string' },
			});

			// Act
			const tableRef = s.tables.users;

			// Assert
			expect(tableRef[TABLE_META]).toBe('users');
			expect(tableRef[BRAND]).toBe('TableRef');
		});
	});

	describe('ColumnRef access', () => {
		it('should return ColumnRef for column access', () => {
			// Arrange
			const s = schema({
				users: { id: 'integer', name: 'string' },
			});

			// Act
			const idCol = s.tables.users.id;
			const nameCol = s.tables.users.name;

			// Assert
			expect(idCol[TABLE_META]).toBe('users');
			expect(idCol[COLUMN_META]).toBe('id');
			expect(idCol[BRAND]).toBe('ColumnRef');

			expect(nameCol[TABLE_META]).toBe('users');
			expect(nameCol[COLUMN_META]).toBe('name');
			expect(nameCol[BRAND]).toBe('ColumnRef');
		});

		it('should return undefined for non-existent columns', () => {
			// Arrange
			const s = schema({
				users: { id: 'integer' },
			});

			// Act & Assert
			// @ts-expect-error - testing runtime behavior for non-existent column
			expect(s.tables.users.nonExistent).toBeUndefined();
		});
	});

	describe('AllColumns wildcard', () => {
		it('should return AllColumns for wildcard access', () => {
			// Arrange
			const s = schema({
				users: { id: 'integer', name: 'string' },
			});

			// Act
			const allCols = s.tables.users['*'];

			// Assert
			expect(allCols[TABLE_META]).toBe('users');
			expect(allCols[BRAND]).toBe('AllColumns');
		});
	});

	describe('RelationRef access (belongsTo)', () => {
		it('should return RelationRef for ref() declared relations', () => {
			// Arrange
			const s = schema({
				users: { id: 'integer', name: 'string' },
				posts: {
					id: 'integer',
					title: 'string',
					authorId: ref('users'),
				},
			});

			// Act - belongsTo relation (FK in posts -> users)
			// The relation name is derived from 'authorId' -> 'author' (strips 'Id' suffix)
			const authorRelation =
				/* A derived relation is reachable at runtime. */ Reflect.get(
					s.tables.posts,
					'author',
				);

			// Assert
			expect(authorRelation).toBeDefined();
			expect(authorRelation[BRAND]).toBe('RelationRef');
			expect(authorRelation[RELATION_META]).toEqual({
				target: 'users',
				type: 'belongsTo',
			});
		});

		it('should provide column access through relation', () => {
			// Arrange
			const s = schema({
				users: { id: 'integer', name: 'string' },
				posts: {
					id: 'integer',
					authorId: ref('users', { as: 'author' }),
				},
			});

			// Act - Access column through relation
			const authorIdCol = s.tables.posts.author.id;

			// Assert
			expect(authorIdCol[TABLE_META]).toBe('users');
			expect(authorIdCol[COLUMN_META]).toBe('id');
			expect(authorIdCol[BRAND]).toBe('ColumnRef');
		});
	});

	describe('RelationRef access (hasMany inverse)', () => {
		it('should return RelationRef for inverse relations', () => {
			// Arrange
			const s = schema({
				users: { id: 'integer', name: 'string' },
				posts: {
					id: 'integer',
					authorId: ref('users', { inverse: 'posts' }),
				},
			});

			// Act - hasMany inverse relation (users -> posts)
			const postsRelation =
				/* A derived relation is reachable at runtime. */ Reflect.get(
					s.tables.users,
					'posts',
				);

			// Assert
			expect(postsRelation).toBeDefined();
			expect(postsRelation[BRAND]).toBe('RelationRef');
			expect(postsRelation[RELATION_META]).toEqual({
				target: 'posts',
				type: 'hasMany',
			});
		});
	});

	describe('custom relation names', () => {
		it('should use "as" option for relation name', () => {
			// Arrange
			const s = schema({
				users: { id: 'integer' },
				posts: {
					id: 'integer',
					createdById: ref('users', { as: 'creator' }),
				},
			});

			// Act - Relation uses 'as' name instead of column-derived name
			const creatorRelation = s.tables.posts.creator;

			// Assert
			expect(creatorRelation).toBeDefined();
			expect(creatorRelation![BRAND]).toBe('RelationRef');
			expect(creatorRelation![RELATION_META].target).toBe('users');
		});
	});

	describe('ColumnRef.as() method', () => {
		it('should return aliased column with _alias property', () => {
			// Arrange
			const s = schema({
				users: { id: 'integer' },
			});

			// Act
			const aliasedCol = s.tables.users.id.as('userId');

			// Assert
			expect(aliasedCol[TABLE_META]).toBe('users');
			expect(aliasedCol[COLUMN_META]).toBe('id');
			expect(aliasedCol._alias).toBe('userId');
		});

		it('should validate alias format', () => {
			// Arrange
			const s = schema({
				users: { id: 'integer' },
			});

			// Act & Assert - Invalid alias should throw
			expect(() => s.tables.users.id.as('123invalid')).toThrow(
				/Invalid alias.*must match/,
			);
			expect(() => s.tables.users.id.as('has-dash')).toThrow(
				/Invalid alias.*must match/,
			);
		});
	});

	describe('JS reserved words as column names', () => {
		it('should return ColumnRef for reserved word column names', () => {
			// Arrange - Use 'delete' as it's a JS keyword but not an object property
			const s = schema({
				users: {
					id: 'integer',
					delete: 'string', // JS reserved word as column name
				},
			});

			// Act - Access reserved word column via bracket notation
			const deleteCol = s.tables.users.delete;

			// Assert - Should still work and return ColumnRef
			expect(deleteCol[BRAND]).toBe('ColumnRef');
			expect(deleteCol[COLUMN_META]).toBe('delete');
		});
	});

	describe('Proxy enumeration', () => {
		it('should enumerate columns and relations in ownKeys', () => {
			// Arrange
			const s = schema({
				users: { id: 'integer', name: 'string' },
				posts: {
					id: 'integer',
					authorId: ref('users'),
				},
			});

			// Act
			const postsKeys = Object.keys(s.tables.posts);

			// Assert - Should include columns, relations, and '*'
			expect(postsKeys).toContain('id');
			expect(postsKeys).toContain('authorId');
			expect(postsKeys).toContain('author'); // relation
			expect(postsKeys).toContain('*');
		});

		it('should support "in" operator', () => {
			// Arrange
			const s = schema({
				users: { id: 'integer' },
			});

			// Act & Assert
			expect('id' in s.tables.users).toBe(true);
			expect('*' in s.tables.users).toBe(true);
			expect('nonExistent' in s.tables.users).toBe(false);
		});
	});

	describe('caching', () => {
		it('should return same TableRef instance on repeated access', () => {
			// Arrange
			const s = schema({
				users: { id: 'integer' },
			});

			// Act
			const ref1 = s.tables.users;
			const ref2 = s.tables.users;

			// Assert - Same instance due to caching
			expect(ref1).toBe(ref2);
		});
	});

	describe('composite primary keys', () => {
		it('should produce array PK when multiple columns have primaryKey: true', () => {
			const s = schema({
				orderItems: {
					orderId: { type: 'uuid', primaryKey: true },
					productId: { type: 'uuid', primaryKey: true },
					quantity: 'integer',
				},
			});

			const table = s.model.tables.get('orderItems');
			expect(table).toBeDefined();
			expect(table!.primaryKey).toEqual(['orderId', 'productId']);
		});

		it('should produce string PK when single column has primaryKey: true', () => {
			const s = schema({
				users: {
					id: { type: 'uuid', primaryKey: true },
					name: 'string',
				},
			});

			const table = s.model.tables.get('users');
			expect(table!.primaryKey).toBe('id');
		});
	});

	describe('composite foreign keys (table-level constraints)', () => {
		it('should add composite FK from schema constraints', () => {
			const s = schema(
				{
					orders: {
						orderId: { type: 'uuid', primaryKey: true },
						productId: { type: 'uuid', primaryKey: true },
						total: 'number',
					},
					shipments: {
						id: { type: 'uuid', primaryKey: true },
						orderId: 'uuid',
						productId: 'uuid',
					},
				},
				{
					shipments: {
						foreignKeys: [
							ref('orders', {
								columns: ['orderId', 'productId'],
								references: ['orderId', 'productId'],
							}),
						],
					},
				},
			);

			const table = s.model.tables.get('shipments');
			expect(table).toBeDefined();

			const compositeFk = table!.foreignKeys.find(
				(fk) => fk.columns.length === 2,
			);
			expect(compositeFk).toBeDefined();
			expect(compositeFk!.columns).toEqual(['orderId', 'productId']);
			expect(compositeFk!.references.table).toBe('orders');
			expect(compositeFk!.references.columns).toEqual(['orderId', 'productId']);
		});

		it('should support onDelete on composite FK', () => {
			const s = schema(
				{
					parents: {
						a: { type: 'uuid', primaryKey: true },
						b: { type: 'uuid', primaryKey: true },
					},
					children: {
						id: { type: 'uuid', primaryKey: true },
						a: 'uuid',
						b: 'uuid',
					},
				},
				{
					children: {
						foreignKeys: [
							ref('parents', {
								columns: ['a', 'b'],
								references: ['a', 'b'],
								onDelete: 'CASCADE',
							}),
						],
					},
				},
			);

			const table = s.model.tables.get('children');
			const fk = table!.foreignKeys.find((f) => f.columns.length === 2);
			expect(fk!.onDelete).toBe('CASCADE');
		});

		it('should honor as, inverse, and unique when synthesizing composite FK relations', () => {
			const s = schema(
				{
					orders: {
						orderId: { type: 'uuid', primaryKey: true },
						productId: { type: 'uuid', primaryKey: true },
						total: 'number',
					},
					orderLines: {
						id: { type: 'uuid', primaryKey: true },
						orderId: 'uuid',
						productId: 'uuid',
					},
					shipments: {
						id: { type: 'uuid', primaryKey: true },
						orderId: 'uuid',
						productId: 'uuid',
					},
				},
				{
					orderLines: {
						foreignKeys: [
							ref('orders', {
								columns: ['orderId', 'productId'],
								references: ['orderId', 'productId'],
								as: 'purchase',
								inverse: 'lines',
								unique: true,
							}),
						],
					},
					shipments: {
						foreignKeys: [
							ref('orders', {
								columns: ['orderId', 'productId'],
								references: ['orderId', 'productId'],
								as: 'purchaseOrder',
								inverse: 'shipments',
							}),
						],
					},
				},
			);

			expect(s.model.getRelation('orderLines.purchase')).toMatchObject({
				name: 'purchase',
				type: 'belongsTo',
				source: 'orderLines',
				target: 'orders',
				foreignKey: ['orderId', 'productId'],
				targetKey: ['orderId', 'productId'],
				cardinality: 'one',
			});

			expect(s.model.getRelation('orders.lines')).toMatchObject({
				name: 'lines',
				type: 'hasOne',
				source: 'orders',
				target: 'orderLines',
				foreignKey: ['orderId', 'productId'],
				sourceKey: ['orderId', 'productId'],
				cardinality: 'one',
			});

			expect(s.model.getRelation('shipments.purchaseOrder')).toMatchObject({
				name: 'purchaseOrder',
				type: 'belongsTo',
				source: 'shipments',
				target: 'orders',
				foreignKey: ['orderId', 'productId'],
				targetKey: ['orderId', 'productId'],
				cardinality: 'one',
			});

			expect(s.model.getRelation('orders.shipments')).toMatchObject({
				name: 'shipments',
				type: 'hasMany',
				source: 'orders',
				target: 'shipments',
				foreignKey: ['orderId', 'productId'],
				sourceKey: ['orderId', 'productId'],
				cardinality: 'many',
			});
		});

		it('should default references to [id] when not specified', () => {
			// Single-column FK with default references — validateFkTargets requires
			// matching source/target column counts (R6-3a), so this test uses a 1:1 FK
			// to specifically exercise the default-references-to-id behaviour.
			const s = schema(
				{
					targets: {
						id: { type: 'uuid', primaryKey: true },
					},
					sources: {
						id: { type: 'uuid', primaryKey: true },
						targetA: 'uuid',
					},
				},
				{
					sources: {
						foreignKeys: [
							ref('targets', {
								columns: ['targetA'],
							}),
						],
					},
				},
			);

			const table = s.model.tables.get('sources');
			const fk = table!.foreignKeys.find((f) => f.columns.length === 1);
			expect(fk!.references.columns).toEqual(['id']);
		});

		it('should throw if composite FK has no columns option', () => {
			expect(() =>
				schema(
					{
						targets: { id: { type: 'uuid', primaryKey: true } },
						sources: { id: { type: 'uuid', primaryKey: true } },
					},
					{
						sources: {
							foreignKeys: [ref('targets')],
						},
					},
				),
			).toThrow(/requires 'columns' option/);
		});
	});

	describe('foreign key attributes', () => {
		const parents = {
			a: { type: 'integer', primaryKey: true },
			b: { type: 'integer', primaryKey: true },
		} as const;
		const compositeKey = (options: RefOptions) =>
			schema(
				{ parents, children: { a: 'integer', b: 'integer' } },
				{
					children: {
						foreignKeys: [
							ref('parents', {
								columns: ['a', 'b'],
								references: ['a', 'b'],
								...options,
							}),
						],
					},
				},
			).model.tables.get('children')?.foreignKeys[0];
		const columnKey = (options: RefOptions) =>
			schema({
				parents: { id: 'integer' },
				children: { parentId: ref('parents', options) },
			}).model.tables.get('children')?.foreignKeys[0];

		it('carries each attribute from both forms of ref()', () => {
			const list = ['b'];
			const composite = compositeKey({
				match: 'FULL',
				onDelete: 'SET NULL',
				onDeleteColumns: list,
				deferrable: true,
				notValid: true,
			});
			list.push('a');
			expect(composite).toEqual({
				columns: ['a', 'b'],
				references: { table: 'parents', columns: ['a', 'b'] },
				match: 'FULL',
				onDelete: 'SET NULL',
				onDeleteColumns: ['b'],
				deferrable: true,
				notValid: true,
			});
			expect(
				columnKey({
					onDelete: 'SET DEFAULT',
					onDeleteColumns: ['parentId'],
					deferred: true,
					notEnforced: true,
				}),
			).toEqual({
				columns: ['parentId'],
				references: { table: 'parents', columns: ['id'] },
				onDelete: 'SET DEFAULT',
				onDeleteColumns: ['parentId'],
				deferred: true,
				notEnforced: true,
			});
		});

		it('leaves out an attribute at its default', () => {
			expect(
				compositeKey({
					deferrable: false,
					deferred: false,
					notEnforced: false,
					notValid: false,
				}),
			).toEqual({
				columns: ['a', 'b'],
				references: { table: 'parents', columns: ['a', 'b'] },
			});
		});

		it.each([
			['deferrable', "Foreign key 'deferrable' must be a boolean."],
			['deferred', "Foreign key 'deferred' must be a boolean."],
			['notEnforced', "Foreign key 'notEnforced' must be a boolean."],
			['notValid', "Foreign key 'notValid' must be a boolean."],
			[
				'match',
				"Foreign key 'match' must be 'FULL'; leave it out for MATCH SIMPLE.",
			],
			[
				'onDeleteColumns',
				"Foreign key 'onDeleteColumns' must be a list of column names.",
			],
		])('ref() refuses a wrong %s', (name, message) => {
			expect(() => ref('parents', { [name]: 'yes' } as RefOptions)).toThrow(
				new SchemaValidationError(message),
			);
		});

		it('ref() refuses a list that holds something else than names', () => {
			expect(() =>
				ref('parents', { onDeleteColumns: ['a', 1] } as unknown as RefOptions),
			).toThrow(
				new SchemaValidationError(
					"Foreign key 'onDeleteColumns' must be a list of column names.",
				),
			);
		});

		it.each<[string, RefOptions, string]>([
			[
				'deferred with deferrable: false',
				{ deferred: true, deferrable: false },
				"'deferred: true' needs a deferrable key; remove 'deferrable: false'.",
			],
			[
				'notEnforced with notValid',
				{ notEnforced: true, notValid: true },
				"'notEnforced' and 'notValid' cannot both be true; keep 'notEnforced' alone, because PostgreSQL never validates such a key.",
			],
			[
				'an empty list',
				{ onDelete: 'SET NULL', onDeleteColumns: [] },
				"'onDeleteColumns' is empty; name the columns to change, or leave it out to change every column of the key.",
			],
			[
				'a repeated column',
				{ onDelete: 'SET NULL', onDeleteColumns: ['b', 'b'] },
				'\'onDeleteColumns\' repeats "b"; name it once.',
			],
			[
				'a column outside the key',
				{ onDelete: 'SET NULL', onDeleteColumns: ['c'] },
				'\'onDeleteColumns\' names "c", which is not a column of the key; use only its columns.',
			],
			[
				'a list without an action',
				{ onDeleteColumns: ['b'] },
				"'onDeleteColumns' needs onDelete: 'SET NULL' or onDelete: 'SET DEFAULT'.",
			],
			[
				'a list with another action',
				{ onDelete: 'CASCADE', onDeleteColumns: ['b'] },
				"'onDeleteColumns' needs onDelete: 'SET NULL' or onDelete: 'SET DEFAULT'.",
			],
		])('schema() refuses %s', (_title, options, message) => {
			expect(() => compositeKey(options)).toThrow(
				new SchemaValidationError(
					`Foreign key (a, b) on table "children": ${message}`,
					'children',
				),
			);
		});

		it('schema() refuses the same on a column', () => {
			expect(() => columnKey({ onDeleteColumns: ['parentId'] })).toThrow(
				new SchemaValidationError(
					"Foreign key (parentId) on table \"children\": 'onDeleteColumns' needs onDelete: 'SET NULL' or onDelete: 'SET DEFAULT'.",
					'children',
					'parentId',
				),
			);
		});
	});

	describe('composite indexes (table-level constraints)', () => {
		it('should add composite index from schema constraints', () => {
			const s = schema(
				{
					users: {
						id: { type: 'uuid', primaryKey: true },
						email: 'string',
						tenantId: 'string',
					},
				},
				{
					users: {
						indexes: [
							{
								columns: ['email', 'tenantId'],
								unique: true,
								name: 'uk_users_email_tenant',
							},
						],
					},
				},
			);

			const table = s.model.tables.get('users');
			expect(table).toBeDefined();

			const idx = table!.indexes.find(
				(i) => i.name === 'uk_users_email_tenant',
			);
			expect(idx).toBeDefined();
			expect(idx!.columns).toEqual(['email', 'tenantId']);
			expect(idx!.unique).toBe(true);
		});

		it('should auto-generate index name when not provided', () => {
			const s = schema(
				{
					events: {
						id: { type: 'uuid', primaryKey: true },
						userId: 'uuid',
						createdAt: 'timestamp',
					},
				},
				{
					events: {
						indexes: [{ columns: ['userId', 'createdAt'] }],
					},
				},
			);

			const table = s.model.tables.get('events');
			const idx = table!.indexes.find((i) => i.columns.length === 2);
			expect(idx).toBeDefined();
			expect(idx!.name).toBe('idx_events_userId_createdAt');
			expect(idx!.unique).toBe(false);
		});

		it('should merge column-level and table-level indexes', () => {
			const s = schema(
				{
					users: {
						id: { type: 'uuid', primaryKey: true },
						email: { type: 'string', index: true },
						tenantId: 'string',
					},
				},
				{
					users: {
						indexes: [
							{
								columns: ['email', 'tenantId'],
								unique: true,
							},
						],
					},
				},
			);

			const table = s.model.tables.get('users');
			expect(table!.indexes).toHaveLength(2);

			// Column-level single index
			const singleIdx = table!.indexes.find((i) => i.columns.length === 1);
			expect(singleIdx).toBeDefined();
			expect(singleIdx!.columns).toEqual(['email']);

			// Table-level composite index
			const compositeIdx = table!.indexes.find((i) => i.columns.length === 2);
			expect(compositeIdx).toBeDefined();
			expect(compositeIdx!.columns).toEqual(['email', 'tenantId']);
			expect(compositeIdx!.unique).toBe(true);
		});

		it('should preserve include columns and NULLS NOT DISTINCT in table-level indexes', () => {
			const s = schema(
				{
					users: {
						id: { type: 'uuid', primaryKey: true },
						email: 'string',
						displayName: 'string',
					},
				},
				{
					users: {
						indexes: [
							{
								columns: ['email'],
								unique: true,
								name: 'uq_users_email_covering',
								include: ['displayName'],
								nullsNotDistinct: true,
							},
						],
					},
				},
			);

			const table = s.model.tables.get('users');
			const idx = table!.indexes.find(
				(i) => i.name === 'uq_users_email_covering',
			);
			expect(idx).toMatchObject({
				columns: ['email'],
				unique: true,
				include: ['displayName'],
				nullsNotDistinct: true,
			});
		});

		it('should reject NULLS NOT DISTINCT on non-unique indexes', () => {
			expect(() =>
				schema(
					{
						users: {
							id: { type: 'uuid', primaryKey: true },
							email: 'string',
						},
					},
					{
						users: {
							indexes: [
								{
									columns: ['email'],
									nullsNotDistinct: true,
								},
							],
						},
					},
				),
			).toThrow(SchemaValidationError);
		});
	});

	describe('UNIQUE constraints over several columns', () => {
		const columns = {
			id: { type: 'integer', primaryKey: true },
			area: 'integer',
			code: 'integer',
			badge: 'integer',
		} as const;
		const declare = (
			...uniqueConstraints: NonNullable<SchemaTableOptions['uniqueConstraints']>
		) =>
			schema(
				{ employees: columns },
				{ employees: { uniqueConstraints } },
			).model.getTable('employees')?.uniqueConstraints;

		it('keeps the name, the column order and the options that are set', () => {
			expect(
				declare(
					{ name: 'My "pair', columns: ['code', 'area'] },
					{
						name: 'full',
						columns: ['area', 'code'],
						include: ['badge', 'id'],
						nullsNotDistinct: true,
						deferrable: true,
						initiallyDeferred: true,
					},
				),
			).toEqual([
				{ name: 'My "pair', columns: ['code', 'area'] },
				{
					name: 'full',
					columns: ['area', 'code'],
					include: ['badge', 'id'],
					nullsNotDistinct: true,
					deferrable: true,
					initiallyDeferred: true,
				},
			]);
		});

		it('writes a false or empty option as absent, and no field without a constraint', () => {
			expect(
				declare({
					name: 'pair',
					columns: ['area', 'code'],
					include: [],
					nullsNotDistinct: false,
					deferrable: false,
					initiallyDeferred: false,
				}),
			).toStrictEqual([{ name: 'pair', columns: ['area', 'code'] }]);
			expect(
				'uniqueConstraints' in
					(schema(
						{ employees: columns },
						{ employees: { uniqueConstraints: [] } },
					).model.getTable('employees') ?? {}),
			).toBe(false);
		});

		it('reads initiallyDeferred alone as deferrable', () => {
			expect(
				declare({
					name: 'pair',
					columns: ['area', 'code'],
					initiallyDeferred: true,
				}),
			).toStrictEqual([
				{
					name: 'pair',
					columns: ['area', 'code'],
					deferrable: true,
					initiallyDeferred: true,
				},
			]);
		});

		it.each<
			[string, NonNullable<SchemaTableOptions['uniqueConstraints']>, string]
		>([
			[
				'a single column',
				[{ name: 'pair', columns: ['area'] }],
				`UNIQUE constraint "pair" on "employees" needs at least two columns; for one column, use the column option 'unique: true'`,
			],
			[
				'an unknown key column',
				[{ name: 'pair', columns: ['area', 'nope'] }],
				`UNIQUE constraint "pair" on "employees" names unknown column "nope" in 'columns'`,
			],
			[
				'an unknown included column',
				[{ name: 'pair', columns: ['area', 'code'], include: ['nope'] }],
				`UNIQUE constraint "pair" on "employees" names unknown column "nope" in 'include'`,
			],
			[
				'a repeated column',
				[{ name: 'pair', columns: ['area', 'code', 'area'] }],
				`UNIQUE constraint "pair" on "employees" repeats column "area" in 'columns'`,
			],
			[
				'a repeated name',
				[
					{ name: 'pair', columns: ['area', 'code'] },
					{ name: 'pair', columns: ['code', 'badge'] },
				],
				`UNIQUE constraint "pair" on "employees" is declared twice`,
			],
			[
				'an empty name',
				[{ name: '', columns: ['area', 'code'] }],
				`UNIQUE constraint "" on "employees" needs a name`,
			],
			[
				'initiallyDeferred beside deferrable: false',
				[
					{
						name: 'pair',
						columns: ['area', 'code'],
						deferrable: false,
						initiallyDeferred: true,
					},
				],
				`UNIQUE constraint "pair" on "employees" cannot combine 'initiallyDeferred: true' with 'deferrable: false'`,
			],
		])('refuses %s', (_case, constraints, message) => {
			let error: unknown;
			try {
				declare(...constraints);
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(SchemaValidationError);
			expect((error as Error).message).toBe(message);
		});
	});

	describe('dbType escape hatch', () => {
		it('propagates dbType to originalDbType in ColumnIR', () => {
			const db = schema({
				embeddings: {
					id: { type: 'integer', autoIncrement: true, primaryKey: true },
					vector: { type: 'text', dbType: 'vector(768)' },
				},
			});
			const table = db.model.getTable('embeddings')!;
			const vectorCol = table.columns.find((c) => c.name === 'vector')!;
			expect(vectorCol.originalDbType).toBe('vector(768)');
			expect(vectorCol.type).toBe('text');
		});

		it('does not set originalDbType when dbType is absent', () => {
			const db = schema({
				users: {
					id: { type: 'integer', autoIncrement: true, primaryKey: true },
					name: 'text',
				},
			});
			const table = db.model.getTable('users')!;
			const nameCol = table.columns.find((c) => c.name === 'name')!;
			expect(nameCol.originalDbType).toBeUndefined();
		});

		it('preserves dbType alongside other column options', () => {
			const db = schema({
				data: {
					id: { type: 'integer', autoIncrement: true, primaryKey: true },
					value: {
						type: 'decimal',
						dbType: 'numeric(10,2)',
						nullable: true,
						default: 0,
					},
				},
			});
			const table = db.model.getTable('data')!;
			const valueCol = table.columns.find((c) => c.name === 'value')!;
			expect(valueCol.originalDbType).toBe('numeric(10,2)');
			expect(valueCol.nullable).toBe(true);
			expect(valueCol.default).toBe(0);
		});

		it('ignores empty string dbType', () => {
			const db = schema({
				data: {
					id: { type: 'integer', autoIncrement: true, primaryKey: true },
					value: { type: 'text', dbType: '' },
				},
			});
			const col = db.model
				.getTable('data')!
				.columns.find((c) => c.name === 'value')!;
			expect(col.originalDbType).toBeUndefined();
		});

		it('ignores whitespace-only dbType', () => {
			const db = schema({
				data: {
					id: { type: 'integer', autoIncrement: true, primaryKey: true },
					value: { type: 'text', dbType: '   ' },
				},
			});
			const col = db.model
				.getTable('data')!
				.columns.find((c) => c.name === 'value')!;
			expect(col.originalDbType).toBeUndefined();
		});

		it('trims whitespace from dbType', () => {
			const db = schema({
				data: {
					id: { type: 'integer', autoIncrement: true, primaryKey: true },
					value: { type: 'decimal', dbType: ' numeric(10,2) ' },
				},
			});
			const col = db.model
				.getTable('data')!
				.columns.find((c) => c.name === 'value')!;
			expect(col.originalDbType).toBe('numeric(10,2)');
		});
	});
});

describe('declared extensions', () => {
	const euro = '€'.repeat(21); // 63 bytes in 21 characters
	const invalid: readonly (readonly [string, readonly unknown[], RegExp])[] = [
		[
			'a bare name',
			['hstore'],
			/^Extension "hstore" needs a schema: a non-empty string without a NUL character\. .*\{ name: "hstore", schema: 'public' \}$/,
		],
		[
			'a missing entry',
			[null],
			/^Extension without a name needs a non-empty name\. /,
		],
		[
			'an empty name',
			[{ name: '', schema: 'public' }],
			/^Extension "" needs a non-empty name\. /,
		],
		['an empty schema', [{ name: 'hstore', schema: '' }], /needs a schema/],
		[
			'a schema that is not a string',
			[{ name: 'hstore', schema: 7 }],
			/needs a schema/,
		],
		[
			'a schema holding NUL',
			[{ name: 'hstore', schema: 'a\0b' }],
			/needs a schema/,
		],
		[
			'one name in two schemas',
			[
				{ name: 'hstore', schema: 'managed' },
				{ name: 'hstore', schema: 'tenant' },
			],
			/is declared in two schemas, "managed" and "tenant"\. /,
		],
		[
			'a schema of 64 bytes',
			[{ name: 'hstore', schema: 'a'.repeat(64) }],
			/longer than 63 bytes/,
		],
		[
			'a schema of 64 bytes in 22 characters',
			[{ name: 'hstore', schema: `${euro}a` }],
			/longer than 63 bytes/,
		],
	];

	const withExtensions = (extensions: readonly unknown[]) =>
		schema({}, undefined, undefined, { extensions: extensions as never });

	it.each(invalid)(
		'refuses %s and shows the form to write',
		(_, extensions, message) => {
			expect(() => withExtensions(extensions)).toThrow(SchemaValidationError);
			expect(() => withExtensions(extensions)).toThrow(message);
			expect(() => withExtensions(extensions)).toThrow(
				/\. Declare it with the schema it is installed in: \{ name: "hstore", schema: 'public' \}$/,
			);
		},
	);

	it('accepts a schema of 63 bytes and keeps it as written', () => {
		expect(
			withExtensions([
				{ name: 'hstore', schema: 'a'.repeat(63) },
				{ name: 'cube', schema: euro },
				{ name: 'vector', schema: 'Shared "Ext"' },
			]).model.extensions,
		).toEqual([
			{ name: 'hstore', schema: 'a'.repeat(63) },
			{ name: 'cube', schema: euro },
			{ name: 'vector', schema: 'Shared "Ext"' },
		]);
	});

	it('keeps one frozen copy per extension and leaves the input to its caller', () => {
		const declared = { name: 'hstore', schema: 'managed' };
		const extras = {
			extensions: [declared, { name: 'hstore', schema: 'managed' }],
		};
		const list = extras.extensions;
		const db = schema({}, undefined, undefined, extras);
		expect(extras.extensions).toBe(list);
		expect(list).toEqual([
			{ name: 'hstore', schema: 'managed' },
			{ name: 'hstore', schema: 'managed' },
		]);
		declared.schema = 'tenant';
		extras.extensions.push({ name: 'cube', schema: 'public' });

		expect(db.model.extensions).toEqual([
			{ name: 'hstore', schema: 'managed' },
		]);
		expect(Object.isFrozen(db.model.extensions)).toBe(true);
		expect(Object.isFrozen(db.model.extensions?.[0])).toBe(true);
		expect(db.extras).toBe(extras);
	});

	it('gives a model without the list for an empty declaration', () => {
		expect(withExtensions([]).model.extensions).toBeUndefined();
	});
});

describe('ref() with the default and the type of the database', () => {
	const target = { id: 'integer', code: 'string' } as const;

	it('gives them to the column, as a plain column does', () => {
		const { model } = schema({
			targets: target,
			sources: {
				plain: { type: 'integer', dbType: 'smallint', default: 0 },
				targetId: ref('targets', {
					as: 'target',
					type: 'integer',
					dbType: ' smallint ',
					default: 0,
				}),
				inferredId: ref('targets', { as: 'inferred', dbType: 'smallint' }),
				bareId: ref('targets', { as: 'bare' }),
			},
		});
		expect(model.getTable('sources')?.columns).toEqual([
			{
				name: 'plain',
				type: 'integer',
				nullable: false,
				originalDbType: 'smallint',
				default: 0,
			},
			{
				name: 'targetId',
				type: 'integer',
				nullable: false,
				originalDbType: 'smallint',
				default: 0,
			},
			{
				name: 'inferredId',
				type: 'integer',
				nullable: false,
				originalDbType: 'smallint',
			},
			{ name: 'bareId', type: 'integer', nullable: false },
		]);
	});

	it('refuses the combinations that a plain column refuses', () => {
		expect(() =>
			schema({
				targets: target,
				sources: {
					targetId: ref('targets', {
						type: 'integer',
						autoIncrement: true,
						default: 1,
					}),
				},
			}),
		).toThrow(
			'Column "sources.targetId" cannot combine autoIncrement with an authored default',
		);
		expect(() =>
			schema({
				targets: target,
				sources: {
					targetId: ref('targets', {
						type: 'decimal',
						dbType: 'real',
						js: 'number',
					}),
				},
			}),
		).toThrow('`js` read type is unavailable for floating storage');
	});

	it('refuses them on a table-level key and names the option', () => {
		const withKey = (options: RefOptions) =>
			schema(
				{ targets: target, sources: { targetId: 'integer' } },
				{
					sources: {
						foreignKeys: [
							ref('targets', { columns: ['targetId'], ...options }),
						],
					},
				},
			);
		expect(() => withKey({})).not.toThrow();
		expect(() => withKey({ default: 0 })).toThrow(
			"Table-level foreignKeys cannot use 'default'; declare it on the column instead.",
		);
		expect(() => withKey({ dbType: 'smallint' })).toThrow(
			"Table-level foreignKeys cannot use 'dbType'; declare it on the column instead.",
		);
		expect(() => withKey({ dbType: { enum: 'mood' } })).toThrow(
			"Table-level foreignKeys cannot use 'dbType'; declare it on the column instead.",
		);
	});

	it('uses an enum and a sequence of the schema, on a column and on a ref()', () => {
		const declare = (name: string) =>
			schema(
				{
					targets: { id: { type: 'string', primaryKey: true } },
					sources: {
						one: { type: 'string', dbType: { enum: name } },
						many: { type: 'string', dbType: { enum: name, array: true } },
						num: { type: 'bigint', default: { sequence: 'badgeNo' } },
						key: ref('targets', {
							dbType: { enum: name },
							default: { sequence: 'badgeNo' },
						}),
					},
				},
				undefined,
				undefined,
				{ enums: { [name]: ['a'] }, sequences: { badgeNo: {} } },
			).model.getTable('sources')?.columns;
		const own = (originalDbType: string) => ({
			type: 'string',
			nullable: false,
			originalDbType,
			originalDbTypeSchemaScope: 'target',
		});
		const number = { default: { sequence: 'badgeNo' } };
		expect(declare('my "mood"')).toEqual([
			{ name: 'one', ...own('"my ""mood"""') },
			{ name: 'many', ...own('"my ""mood"""[]') },
			{ name: 'num', type: 'bigint', nullable: false, ...number },
			{ name: 'key', ...own('"my ""mood"""'), ...number },
		]);
	});

	it.each(['column', 'ref()'])(
		'refuses an enum or a sequence that nothing declares: %s',
		(place) => {
			const declare = (options: RefOptions, extras?: SchemaExtras) =>
				schema(
					{
						targets: target,
						sources: {
							own:
								place === 'column'
									? { type: 'integer' as const, ...options }
									: ref('targets', { type: 'integer', ...options }),
						},
					} as never,
					undefined,
					undefined,
					extras,
				);
			const others = { enums: { other: ['a'] }, sequences: { other: {} } };
			for (const extras of [undefined, others]) {
				for (const name of ['mood', 'toString'])
					expect(() => declare({ dbType: { enum: name } }, extras)).toThrow(
						`Column "sources.own" uses enum "${name}", which enums of the fourth argument of schema() does not declare`,
					);
				expect(() =>
					declare({ default: { sequence: 'badge' } }, extras),
				).toThrow(
					'Column "sources.own" uses sequence "badge", which sequences of the fourth argument of schema() does not declare',
				);
			}
			expect(() =>
				declare(
					{ dbType: { enum: 'other' }, default: { sequence: 'other' } },
					others,
				),
			).not.toThrow();
		},
	);

	it('types reads and writes from dbType, and is unchanged without it', () => {
		const db = schema({
			targets: { id: 'integer', amount: 'decimal' },
			sources: {
				plain: { type: 'decimal', dbType: 'real' },
				key: ref('targets', { as: 'a', type: 'decimal', dbType: 'real' }),
				inferred: ref('targets', { as: 'b', dbType: 'real' }),
				exact: ref('targets', { as: 'c', type: 'decimal' }),
			},
		});
		type Row = InferDB<typeof db.definition>['sources'];
		type Input = InferDBInput<typeof db.definition>['sources'];
		expectTypeOf<Row['plain']>().toEqualTypeOf<number>();
		expectTypeOf<Row['key']>().toEqualTypeOf<number>();
		expectTypeOf<Row['inferred']>().toEqualTypeOf<number>();
		expectTypeOf<Row['exact']>().toEqualTypeOf<string>();
		expectTypeOf<Input['plain']>().toEqualTypeOf<number>();
		expectTypeOf<Input['key']>().toEqualTypeOf<number>();
		expectTypeOf<Input['inferred']>().toEqualTypeOf<number>();
		expectTypeOf<Input['exact']>().toEqualTypeOf<string | number>();
	});

	it('accepts the writes of every dbType chosen at run time', () => {
		const chosen = Date.now() > 0;
		const dbType: 'smallint' | undefined = chosen ? 'smallint' : undefined;
		const db = schema({
			targets: { id: 'integer' },
			sources: {
				without: ref('targets', { as: 'a' }),
				options: ref(
					'targets',
					chosen ? { as: 'b', dbType: 'smallint' } : { as: 'b' },
				),
				value: ref('targets', { as: 'c', ...(dbType && { dbType }) }),
				always: ref('targets', { as: 'd', dbType: 'smallint' }),
			},
		});
		type Input = InferDBInput<typeof db.definition>['sources'];
		expectTypeOf<Input['without']>().toEqualTypeOf<string | number>();
		expectTypeOf<Input['options']>().toEqualTypeOf<string | number>();
		expectTypeOf<Input['value']>().toEqualTypeOf<string | number>();
		expectTypeOf<Input['always']>().toEqualTypeOf<number>();
	});

	it('types a ref with a dbType as a plain column of the same type', () => {
		const either = (Date.now() > 0 ? 'decimal' : 'boolean') as
			| 'decimal'
			| 'boolean';
		const db = schema({
			codes: { id: { type: 'string', dbType: 'varchar(10)' } },
			flags: { id: 'boolean' },
			pairs: {
				code: { type: 'string', dbType: 'varchar(10)' },
				codeRef: ref('codes', { as: 'a', dbType: 'varchar(10)' }),
				mood: { type: 'string', dbType: 'hr.mood' },
				moodRef: ref('codes', { as: 'b', dbType: 'hr.mood' }),
				either: { type: either, dbType: 'app.my_domain' },
				eitherRef: ref('codes', {
					as: 'c',
					type: either,
					dbType: 'app.my_domain',
				}),
				two: {
					type: 'integer',
					dbType: 'int2' as 'int2' | 'int8',
				},
				twoRef: ref('codes', {
					as: 'd',
					type: 'integer',
					dbType: 'int2' as 'int2' | 'int8',
				}),
				json: { type: 'jsonb', dbType: 'app.document' },
				jsonRef: ref('codes', {
					as: 'e',
					type: 'jsonb',
					dbType: 'app.document',
				}),
			},
		});
		type Row = InferDB<typeof db.definition>['pairs'];
		type Input = InferDBInput<typeof db.definition>['pairs'];
		expectTypeOf<Row['codeRef']>().toEqualTypeOf<string>();
		expectTypeOf<Row['codeRef']>().toEqualTypeOf<Row['code']>();
		expectTypeOf<Row['moodRef']>().toEqualTypeOf<Row['mood']>();
		expectTypeOf<Row['eitherRef']>().toEqualTypeOf<Row['either']>();
		expectTypeOf<Row['twoRef']>().toEqualTypeOf<Row['two']>();
		expectTypeOf<Row['jsonRef']>().toEqualTypeOf<Row['json']>();
		expectTypeOf<Input['codeRef']>().toEqualTypeOf<Input['code']>();
		expectTypeOf<Input['moodRef']>().toEqualTypeOf<Input['mood']>();
		expectTypeOf<Input['eitherRef']>().toEqualTypeOf<Input['either']>();
		expectTypeOf<Input['twoRef']>().toEqualTypeOf<Input['two']>();
	});

	it('adds the values of a dbType that an option may give', () => {
		const chosen = Date.now() > 0;
		const dbType: 'int8' | undefined = chosen ? 'int8' : undefined;
		const db = schema({
			targets: { id: 'integer' },
			sources: {
				without: ref('targets', { as: 'a', type: 'integer' }),
				options: ref(
					'targets',
					chosen
						? { as: 'b', type: 'integer', dbType: 'int8' }
						: { as: 'b', type: 'integer' },
				),
				value: ref('targets', {
					as: 'c',
					type: 'integer',
					...(dbType && { dbType }),
				}),
			},
		});
		type Row = InferDB<typeof db.definition>['sources'];
		type Input = InferDBInput<typeof db.definition>['sources'];
		expectTypeOf<Row['without']>().toEqualTypeOf<number>();
		expectTypeOf<Row['options']>().toEqualTypeOf<number | bigint>();
		expectTypeOf<Row['value']>().toEqualTypeOf<number | bigint>();
		expectTypeOf<Input['without']>().toEqualTypeOf<number>();
		expectTypeOf<Input['options']>().toEqualTypeOf<number | bigint>();
		expectTypeOf<Input['value']>().toEqualTypeOf<number | bigint>();
		const { sources } = db.tables;
		// @ts-expect-error an integer is not compared with a bigint
		eq(sources.without, 1n);
		eq(sources.options, 1n);
		eq(sources.value, 1n);
	});

	it('compares with the values of every dbType chosen at run time', () => {
		const db = schema({
			flags: { id: 'boolean' },
			entries: {
				without: ref('flags', { as: 'a' }),
				chosen: ref(
					'flags',
					Date.now() > 0 ? { as: 'b', dbType: 'boolean' } : { as: 'b' },
				),
				always: ref('flags', { as: 'c', dbType: 'boolean' }),
			},
		});
		const { entries } = db.tables;
		eq(entries.without, 'true');
		eq(entries.chosen, 'true');
		eq(entries.chosen, true);
		eq(entries.always, true);
		// @ts-expect-error a plain boolean column takes no text either
		eq(entries.always, 'true');
		type Row = InferDB<typeof db.definition>['entries'];
		expectTypeOf<Row['chosen']>().toEqualTypeOf<boolean>();
	});

	it('reads and writes such a ref through the ORM', async () => {
		const db = schema({
			targets: { id: 'integer' },
			sources: {
				id: 'integer',
				rate: ref('targets', { as: 'a', type: 'decimal', dbType: 'real' }),
			},
		});
		const orm = createOrm({ adapter: createMockAdapter(), schema: db });
		const rows = () => orm.select('sources').columns(['rate']).all();
		expectTypeOf<
			Awaited<ReturnType<typeof rows>>[number]['rate']
		>().toEqualTypeOf<number>();
		orm.insert('sources').values({ id: 1, rate: 1.5 });
		// @ts-expect-error a real is written as a number
		orm.insert('sources').values({ id: 1, rate: '1.5' });
	});
});

describe('schema() with enums', () => {
	const withEnums = (enums: unknown) =>
		schema({ posts: { id: 'integer' } }, undefined, undefined, {
			enums: enums as Record<string, readonly string[]>,
		});

	it('gives them to the model, with names and order as written', () => {
		expect([
			...(withEnums({
				user_mood: ['sad', 'ok', 'happy'],
				'Work Mood': ['b', 'a', ''],
			}).model.enums ?? []),
		]).toEqual([
			['user_mood', { name: 'user_mood', values: ['sad', 'ok', 'happy'] }],
			['Work Mood', { name: 'Work Mood', values: ['b', 'a', ''] }],
		]);
		expect(schema({ posts: { id: 'integer' } }).model.enums).toBeUndefined();
	});

	it('refuses what is not an enum', () => {
		expect(() => withEnums({ '': ['a'] })).toThrow('enums has an empty name');
		expect(() => withEnums({ mood: [] })).toThrow(
			'enums["mood"] must be a list of one or more labels',
		);
		expect(() => withEnums({ mood: 'sad' })).toThrow(
			'enums["mood"] must be a list of one or more labels',
		);
		expect(() => withEnums({ mood: ['a', 1] })).toThrow(
			'enums["mood"] has a label that is not text: 1',
		);
		expect(() => withEnums({ mood: ['a', 'b', 'a'] })).toThrow(
			'enums["mood"] has the label "a" twice',
		);
	});
});

describe('schema() with row-level security in its table options', () => {
	it.each([
		['policies', { policies: [] }],
		['rlsEnabled', { rlsEnabled: false }],
		['rowSecurity', { rowSecurity: { policies: [] } }],
	])('refuses %s and names the place to write it', (key, options) => {
		expect(() =>
			schema({ employees: { id: 'integer' } }, {
				employees: options,
			} as SchemaConstraints),
		).toThrow(
			new SchemaValidationError(
				`Table "employees" has the option ${key}, which schema() does not read. Row-level security is declared with the adapter of the database: withRowSecurity() of @dbsp/adapter-pgsql.`,
				'employees',
			),
		);
	});

	it('accepts the three options with the value undefined', () => {
		expect(
			schema({ employees: { id: 'integer' } }, {
				employees: {
					policies: undefined,
					rlsEnabled: undefined,
					rowSecurity: undefined,
				},
			} as SchemaConstraints).model.getTable('employees')?.columns,
		).toMatchObject([{ name: 'id', type: 'integer' }]);
	});
});
