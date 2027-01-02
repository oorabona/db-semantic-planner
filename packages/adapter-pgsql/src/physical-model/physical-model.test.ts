import { createOrm, ref, schema } from '@dbsp/core';
import {
	declarationSetFromModel,
	recordForeignKeyName,
} from '@dbsp/core/internal';
import type { ModelIR, TableIR } from '@dbsp/types';
import { describe, expect, it, vi } from 'vitest';
import {
	compareSchemata,
	createPgCompileOnlyAdapter,
	generateDDL,
	generateDownSQL,
	generateMigrationSQL,
} from '../index.js';
import type { PgTableIR } from '../row-security.js';
import {
	createPgPhysicalModel,
	PgPhysicalModelInputError,
	PgPhysicalNameCollisionError,
} from './index.js';
import { pgObservedConstraints } from './observed-constraints.js';

function model(tables: readonly PgTableIR[]): ModelIR {
	const tableMap = new Map(tables.map((table) => [table.name, table]));
	return {
		tables: tableMap,
		relations: new Map(),
		getTable: (name) => tableMap.get(name),
		getRelation: () => undefined,
		getRelationsFrom: () => [],
		getRelationsTo: () => [],
		isAmbiguous: () => ({ ambiguous: false, options: [] }),
	};
}

const orderItems: PgTableIR = {
	name: 'orderItems',
	columns: [
		{ name: 'id', type: 'integer', nullable: false, identity: 'always' },
		{ name: 'customerId', type: 'integer', nullable: false, unique: true },
		{ name: 'ownerId', type: 'integer', nullable: false },
		{
			name: 'createdAt',
			type: 'datetime',
			nullable: false,
			default: { sql: 'now()' },
		},
	],
	primaryKey: 'id',
	foreignKeys: [
		{
			columns: ['ownerId'],
			references: { table: 'customerAccounts', columns: ['id'] },
		},
	],
	indexes: [
		{ columns: ['createdAt'] },
		{
			name: 'orderItemsCreatedIdx',
			columns: ['createdAt'],
			include: ['customerId'],
			opclass: { createdAt: 'timestamp_ops' },
			where: 'created_at IS NOT NULL',
		},
	],
	checkConstraints: [{ name: 'positiveId', expression: 'id > 0' }],
	comment: 'preserve this comment',
	rowSecurity: {
		policies: [
			{
				name: 'tenantIsolation',
				using: "tenant_id = current_setting('app.tenant')",
			},
		],
	},
	partition: { strategy: 'RANGE', columns: ['createdAt'] },
};

describe('createPgPhysicalModel', () => {
	const withExtensions = (
		extensions: string[] | undefined,
		mode: 'logical' | 'physical',
	) =>
		createPgPhysicalModel({
			mode,
			schema: 'app',
			model: {
				...model([]),
				...(extensions === undefined
					? {}
					: {
							extensions: extensions.map((name) => ({
								name,
								schema: 'public',
							})),
						}),
			},
		});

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
	const physicalExtensions = (extensions: readonly unknown[]) =>
		createPgPhysicalModel({
			mode: 'logical',
			schema: 'app',
			dbCasing: 'snake_case',
			model: { ...model([]), extensions: extensions as never },
		});

	it.each(invalid)(
		'refuses a hand-built model with %s',
		(_, extensions, message) => {
			expect(() => physicalExtensions(extensions)).toThrow(message);
			expect(() => physicalExtensions(extensions)).toThrow(
				/\. Declare it with the schema it is installed in: \{ name: "hstore", schema: 'public' \}$/,
			);
		},
	);

	it('keeps one frozen copy per extension, its schema as written', () => {
		const declared = { name: 'hstore', schema: 'extHome' };
		const extensions = [
			declared,
			{ name: 'hstore', schema: 'extHome' },
			{ name: 'cube', schema: euro },
		];
		const physical = physicalExtensions(extensions);
		for (const extension of extensions) extension.schema = 'tenant';
		extensions.pop();

		expect(physical.model.extensions).toEqual([
			{ name: 'hstore', schema: 'extHome' },
			{ name: 'cube', schema: euro },
		]);
		expect(Object.isFrozen(physical.model.extensions)).toBe(true);
		expect(physical.model.extensions?.every(Object.isFrozen)).toBe(true);
		expect(generateDDL(physical)).toEqual([
			'CREATE EXTENSION IF NOT EXISTS "hstore" WITH SCHEMA "extHome";',
			`CREATE EXTENSION IF NOT EXISTS "cube" WITH SCHEMA "${euro}";`,
		]);
	});

	it.each([undefined, []])(
		'follows ignoreUnmanagedExtensions when the list is %j',
		(declared) => {
			const kinds = (ignoreUnmanagedExtensions: boolean) =>
				compareSchemata(
					withExtensions(declared, 'logical'),
					withExtensions(['hstore'], 'physical'),
					{ ignoreUnmanagedExtensions },
				).changes.map(({ kind }) => kind);
			expect(kinds(true)).toEqual([]);
			expect(kinds(false)).toEqual(['drop_extension']);
		},
	);

	it('leaves a plpgsql-only declaration unmanaged', () => {
		const declared = withExtensions(['plpgsql'], 'logical');
		expect(declared.model.extensions).toBeUndefined();
		expect(generateDDL(declared)).toEqual([]);
		expect(
			withExtensions(undefined, 'logical').model.extensions,
		).toBeUndefined();
		expect(withExtensions([], 'logical').model.extensions).toEqual([]);
	});

	it('ignores live plpgsql while adding and removing other extensions', () => {
		const diff = compareSchemata(
			withExtensions(['plpgsql', 'plpgsql_check'], 'logical'),
			withExtensions(['plpgsql', 'hstore'], 'physical'),
			{ ignoreUnmanagedExtensions: false },
		);
		expect(diff.changes).toEqual([
			{
				kind: 'create_extension',
				table: '',
				destructive: false,
				details: 'Create extension "plpgsql_check"',
				meta: { extension: 'plpgsql_check', schema: 'public' },
			},
			{
				kind: 'drop_extension',
				table: '',
				destructive: true,
				details: 'Drop extension "hstore"',
				meta: { extension: 'hstore', schema: 'public' },
			},
		]);
		expect(generateMigrationSQL(diff)).toEqual([
			'DROP EXTENSION "hstore";',
			'CREATE EXTENSION IF NOT EXISTS "plpgsql_check" WITH SCHEMA "public";',
		]);
		expect(
			generateMigrationSQL(
				compareSchemata(
					withExtensions([], 'logical'),
					withExtensions(['plpgsql', 'plpgsql_check'], 'physical'),
					{ ignoreUnmanagedExtensions: false },
				),
			),
		).toEqual(['DROP EXTENSION "plpgsql_check";']);
	});

	it('ignores declared plpgsql while adding other managed extensions', () => {
		expect(
			generateMigrationSQL(
				compareSchemata(
					withExtensions(['plpgsql', 'pgcrypto'], 'logical'),
					withExtensions(['hstore'], 'physical'),
					{ ignoreUnmanagedExtensions: true },
				),
			),
		).toEqual([
			'CREATE EXTENSION IF NOT EXISTS "pgcrypto" WITH SCHEMA "public";',
		]);
	});

	it('supplies physical names to core declaration binding', () => {
		const physical = createPgPhysicalModel({
			mode: 'logical',
			schema: 'app',
			dbCasing: 'snake_case',
			model: model([
				{
					name: 'userProfiles',
					columns: [{ name: 'ownerId', type: 'integer', nullable: false }],
					primaryKey: 'ownerId',
					foreignKeys: [],
					indexes: [{ name: 'userProfilesOwnerIndex', columns: ['ownerId'] }],
					checkConstraints: [
						{ name: 'userProfilesOwnerCheck', expression: 'owner_id > 0' },
					],
				},
			]),
		});
		const declarations = declarationSetFromModel(physical.model, {
			engine: 'postgresql',
			database: 'app',
			schema: physical.schema,
		});

		expect(
			declarations.declarations.map((declaration) => ({
				kind: declaration.address.kind,
				name: declaration.address.name,
				parent: declaration.address.parent?.name,
			})),
		).toEqual(
			expect.arrayContaining([
				{ kind: 'table', name: 'user_profiles', parent: undefined },
				{ kind: 'column', name: 'owner_id', parent: 'user_profiles' },
				{
					kind: 'index',
					name: 'user_profiles_owner_index',
					parent: 'user_profiles',
				},
				{
					kind: 'constraint',
					name: 'pk_user_profiles',
					parent: 'user_profiles',
				},
				{
					kind: 'constraint',
					name: 'user_profiles_owner_check',
					parent: 'user_profiles',
				},
			]),
		);
	});

	it('is the sole naming authority for DDL, comparison, and migration SQL', () => {
		const logical = model([
			{
				name: 'owners',
				columns: [{ name: 'id', type: 'integer', nullable: false }],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
			},
			{
				name: 'userProfile',
				columns: [
					{ name: 'ownerId', type: 'integer', nullable: false, unique: true },
				],
				primaryKey: 'ownerId',
				foreignKeys: [
					{
						columns: ['ownerId'],
						references: { table: 'owners', columns: ['id'] },
					},
				],
				indexes: [{ name: 'profileOwnerIndex', columns: ['ownerId'] }],
			},
		]);
		const desired = createPgPhysicalModel({
			mode: 'logical',
			model: logical,
			schema: 'app',
			dbCasing: 'snake_case',
		});
		const database = createPgPhysicalModel({
			mode: 'physical',
			model: model([]),
			schema: 'app',
		});
		const ddl = generateDDL(desired).join('\n');
		const diff = compareSchemata(desired, database);
		const migration = generateMigrationSQL(diff).join('\n');
		for (const name of [
			'pk_user_profile',
			'fk_user_profile_owner_id',
			'profile_owner_index',
		]) {
			expect(ddl).toContain(`"${name}"`);
			expect(migration).toContain(`"${name}"`);
		}
		expect(diff.changes.some((change) => change.table === 'user_profile')).toBe(
			true,
		);
	});

	it('carries 63-byte primary-key, foreign-key, and automatic-index names to every consumer', () => {
		const tableName = 'a'.repeat(61);
		const logical = model([
			{
				name: 'owners',
				columns: [{ name: 'id', type: 'integer', nullable: false }],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
			},
			{
				name: tableName,
				columns: [
					{ name: 'id', type: 'integer', nullable: false },
					{ name: 'ownerId', type: 'integer', nullable: false },
				],
				primaryKey: 'id',
				foreignKeys: [
					{
						columns: ['ownerId'],
						references: { table: 'owners', columns: ['id'] },
					},
				],
				indexes: [],
			},
		]);
		const desired = createPgPhysicalModel({
			mode: 'logical',
			model: logical,
			schema: 'app',
		});
		const database = createPgPhysicalModel({
			mode: 'physical',
			model: model([]),
			schema: 'app',
		});
		const pk = `pk_${'a'.repeat(60)}`;
		const fk = `fk_${'a'.repeat(60)}`;
		const index = `idx_${'a'.repeat(59)}`;
		expect(Buffer.byteLength(pk, 'utf8')).toBe(63);
		expect(Buffer.byteLength(fk, 'utf8')).toBe(63);
		expect(Buffer.byteLength(index, 'utf8')).toBe(63);
		for (const name of [pk, fk, index]) {
			expect(generateDDL(desired).join('\n')).toContain(`"${name}"`);
			expect(
				generateMigrationSQL(compareSchemata(desired, database)).join('\n'),
			).toContain(`"${name}"`);
		}
		const declarations = declarationSetFromModel(desired.model, {
			engine: 'postgresql',
			database: 'app',
			schema: 'app',
		});
		expect(declarations.declarations.map((item) => item.address.name)).toEqual(
			expect.arrayContaining([pk, fk, index]),
		);
	});

	it('refuses physical comparison across schemas', () => {
		const source = model([]);
		const desired = createPgPhysicalModel({
			mode: 'physical',
			model: source,
			schema: 'one',
		});
		const database = createPgPhysicalModel({
			mode: 'physical',
			model: source,
			schema: 'two',
		});
		expect(() => compareSchemata(desired, database)).toThrow(
			'different schemas',
		);
	});

	it('uses the target schema for logical enum admission despite an embedded enum schema', () => {
		try {
			createPgPhysicalModel({
				mode: 'logical',
				schema: 'app',
				model: {
					...model([
						{ name: 'status', columns: [], foreignKeys: [], indexes: [] },
					]),
					enums: new Map([
						[
							'status',
							{ name: 'status', schema: 'legacy', values: ['active'] },
						],
					]),
				},
			});
			expect.unreachable();
		} catch (error) {
			expect(error).toBeInstanceOf(PgPhysicalNameCollisionError);
			expect((error as PgPhysicalNameCollisionError).namespace).toBe('pg_type');
		}
	});

	it('uses the target schema for logical sequence admission despite an embedded sequence schema', () => {
		try {
			createPgPhysicalModel({
				mode: 'logical',
				schema: 'app',
				model: {
					...model([
						{ name: 'collision', columns: [], foreignKeys: [], indexes: [] },
					]),
					sequences: new Map([
						['collision', { name: 'collision', schema: 'legacy' }],
					]),
				},
			});
			expect.unreachable();
		} catch (error) {
			expect(error).toBeInstanceOf(PgPhysicalNameCollisionError);
			expect((error as PgPhysicalNameCollisionError).namespace).toBe(
				'pg_class',
			);
		}
	});

	it('accepts catalog physical names without predicting primary-key or CHECK names', () => {
		expect(() =>
			createPgPhysicalModel({
				mode: 'physical',
				schema: 'app',
				model: model([
					{
						name: 'widgets',
						columns: [{ name: 'id', type: 'integer', nullable: false }],
						primaryKey: 'id',
						primaryKeyName: 'widgets_primary_key',
						foreignKeys: [],
						indexes: [],
						checkConstraints: [{ name: 'pk_widgets', expression: 'id > 0' }],
					},
				]),
			}),
		).not.toThrow();
	});

	it('does not claim PostgreSQL-generated array type names in physical mode', () => {
		const source = {
			...model([{ name: 'status', columns: [], foreignKeys: [], indexes: [] }]),
			enums: new Map([['_status', { name: '_status', values: ['active'] }]]),
		};
		expect(() =>
			createPgPhysicalModel({ mode: 'physical', model: source, schema: 'app' }),
		).not.toThrow();
		expect(() =>
			createPgPhysicalModel({ mode: 'logical', model: source, schema: 'app' }),
		).toThrow(PgPhysicalNameCollisionError);
	});

	it('exposes an immutable snapshot through its model collections', () => {
		const physical = createPgPhysicalModel({
			mode: 'logical',
			schema: 'app',
			model: {
				...model([
					{
						name: 'widgets',
						columns: [
							{
								name: 'id',
								type: 'integer',
								nullable: false,
								default: { sql: '1' },
							},
						],
						primaryKey: 'id',
						foreignKeys: [],
						indexes: [
							{
								name: 'widgets_fillfactor',
								columns: ['id'],
								with: { fillfactor: '70' },
							},
						],
						checkConstraints: [
							{ name: 'widgets_positive', expression: 'id > 0' },
						],
						rowSecurity: {
							policies: [{ name: 'widgets_read', roles: ['app_user'] }],
						},
					} satisfies PgTableIR,
				]),
				externalTables: new Set(['outside']),
			},
		});
		const table = physical.model.getTable('widgets')!;
		expect(Object.getPrototypeOf(physical.model.tables)).toBe(Object.prototype);
		expect(Object.getPrototypeOf(physical.model.externalTables)).toBe(
			Object.prototype,
		);
		expect(physical.model.tables).not.toBeInstanceOf(Map);
		expect(physical.model.externalTables).not.toBeInstanceOf(Set);
		expect(physical.model.tables.valueOf()).toBe(physical.model.tables);
		expect(physical.model.externalTables!.valueOf()).toBe(
			physical.model.externalTables,
		);
		expect(() =>
			(physical.model.tables as Map<string, TableIR>).set('other', table),
		).toThrow(TypeError);
		expect(() =>
			(physical.model.externalTables as Set<string>).add('other'),
		).toThrow(TypeError);
		expect(() =>
			Map.prototype.set.call(physical.model.tables, 'other', table),
		).toThrow(TypeError);
		expect(() =>
			Set.prototype.add.call(physical.model.externalTables, 'other'),
		).toThrow(TypeError);
		for (const method of ['getOrInsert', 'getOrInsertComputed']) {
			const native = Reflect.get(Map.prototype, method) as
				| ((...args: unknown[]) => unknown)
				| undefined;
			if (native === undefined) continue;
			expect(Reflect.get(physical.model.tables, method)).toBeUndefined();
			expect(() =>
				native.call(
					physical.model.tables,
					'other',
					method === 'getOrInsert' ? table : () => table,
				),
			).toThrow(TypeError);
		}
		expect([...physical.model.tables.keys()]).toEqual(['widgets']);
		expect([...physical.model.externalTables!]).toEqual(['outside']);
		const union = Reflect.get(physical.model.externalTables!, 'union') as
			| ((other: ReadonlySet<string>) => Set<string>)
			| undefined;
		expect(typeof union).toBe(typeof Reflect.get(Set.prototype, 'union'));
		if (union !== undefined)
			expect(union(new Set(['other']))).toEqual(new Set(['outside', 'other']));
		expect([...physical.model.externalTables!]).toEqual(['outside']);
		const mapEach = vi.fn(
			(_: TableIR, __: string, collection: ReadonlyMap<string, TableIR>) => {
				expect(collection).toBe(physical.model.tables);
				expect(() => (collection as Map<string, TableIR>).clear()).toThrow(
					TypeError,
				);
			},
		);
		physical.model.tables.forEach(mapEach);
		expect(mapEach).toHaveBeenCalledExactlyOnceWith(
			table,
			'widgets',
			physical.model.tables,
		);
		const setEach = vi.fn(
			(_: string, __: string, collection: ReadonlySet<string>) => {
				expect(collection).toBe(physical.model.externalTables);
				expect(() => (collection as Set<string>).clear()).toThrow(TypeError);
			},
		);
		physical.model.externalTables?.forEach(setEach);
		expect(setEach).toHaveBeenCalledExactlyOnceWith(
			'outside',
			'outside',
			physical.model.externalTables,
		);
		expect(physical.model.tables.get('widgets')).toBe(table);
		expect([...(physical.model.externalTables ?? [])]).toEqual(['outside']);
		expect(physical.model.getTable('widgets')).toBe(table);
		expect(Object.isFrozen(table)).toBe(true);
		expect(Object.isFrozen(table.columns[0]!)).toBe(true);
		expect(Object.isFrozen(table.checkConstraints?.[0]!)).toBe(true);
		expect(() => {
			(table.columns[0]!.default as { sql: string }).sql = '2';
		}).toThrow();
		expect(() => {
			(table.indexes[0]!.with as Record<string, string>).fillfactor = '80';
		}).toThrow();
		expect(() => {
			(table.rowSecurity?.policies[0]?.roles as string[])[0] = 'other_user';
		}).toThrow();
		expect(Object.isFrozen(table.columns[0]!.default!)).toBe(true);
		expect(Object.isFrozen(table.indexes[0]!.with!)).toBe(true);
		expect(Object.isFrozen(table.rowSecurity?.policies[0]?.roles!)).toBe(true);
	});

	it('physicalizes identifiers once while retaining metadata and expression text', () => {
		const source = model([
			orderItems,
			{
				name: 'customerAccounts',
				columns: [{ name: 'id', type: 'integer', nullable: false }],
				primaryKey: 'id',
				foreignKeys: [],
				indexes: [],
			},
		]);
		const physical = createPgPhysicalModel({
			mode: 'logical',
			model: source,
			schema: 'app',
			dbCasing: 'snake_case',
			fkAutoIndex: true,
		});
		const table = physical.model.getTable('order_items')!;
		expect(table.columns.map((column) => column.name)).toEqual([
			'id',
			'customer_id',
			'owner_id',
			'created_at',
		]);
		expect(table.foreignKeys[0]?.references).toEqual({
			table: 'customer_accounts',
			columns: ['id'],
		});
		expect(table.indexes.map((index) => index.name)).toEqual([
			'idx_order_items_created_at',
			'order_items_created_idx',
		]);
		expect(table.indexes[1]?.opclass).toEqual({ created_at: 'timestamp_ops' });
		expect(table.checkConstraints?.[0]?.expression).toBe('id > 0');
		expect(table.rowSecurity?.policies[0]?.using).toBe(
			"tenant_id = current_setting('app.tenant')",
		);
		expect(table.comment).toBe('preserve this comment');
		expect(table.rowSecurity?.policies[0]?.name).toBe('tenantIsolation');
		expect(
			physical.inventory.get({
				kind: 'constraint',
				schema: 'app',
				table: 'orderItems',
				name: 'pk_orderItems',
			}),
		).toBe('pk_order_items');
		expect(
			physical.inventory.get({
				kind: 'index',
				schema: 'app',
				table: 'orderItems',
				name: 'idx_orderItems_ownerId',
			}),
		).toBe('idx_order_items_owner_id');
		// PostgreSQL gives the name of this sequence, which can be another one.
		expect(
			physical.inventory.entries.filter(
				({ logical }) => logical.kind === 'sequence',
			),
		).toEqual([]);
	});

	it('leaves physical input unchanged and refuses incompatible options before model work', () => {
		const source = model([
			{
				name: 'users',
				columns: [{ name: 'userName', type: 'string', nullable: false }],
				foreignKeys: [],
				indexes: [],
			},
		]);
		const physical = createPgPhysicalModel({
			mode: 'physical',
			model: source,
			schema: 'app',
		});
		expect(physical.model.getTable('users')?.columns[0]?.name).toBe('userName');
		expect(() =>
			createPgPhysicalModel({
				mode: 'physical',
				model: source,
				schema: 'app',
				naming: {
					toDatabase: (value: string) => value,
					toModel: (value: string) => value,
				},
			} as never),
		).toThrow(PgPhysicalModelInputError);
		expect(() =>
			createPgPhysicalModel({
				mode: 'logical',
				model: source,
				schema: 'app',
				dbCasing: 'snake_case',
				naming: {
					toDatabase: (value) => value,
					toModel: (value) => value,
				},
			}),
		).toThrow(PgPhysicalModelInputError);
	});

	it('allocates a suffix when an authored index claims the automatic stem', () => {
		const source = model([
			{
				...orderItems,
				indexes: [{ name: 'idx_order_items_owner_id', columns: ['createdAt'] }],
			},
			{
				name: 'customerAccounts',
				columns: [{ name: 'id', type: 'integer', nullable: false }],
				foreignKeys: [],
				indexes: [],
			},
		]);
		const physical = createPgPhysicalModel({
			mode: 'logical',
			model: source,
			schema: 'app',
			dbCasing: 'snake_case',
		});
		expect(physical.automaticIndexes.map(({ index }) => index.name)).toEqual([
			'idx_order_items_owner_id_fk',
		]);
	});

	it.each([
		['alone', { where: 'owner_id IS NOT NULL' }, []],
		['quoted', { where: '"owner_id" IS NOT NULL' }, []],
		[
			'with a second column',
			{ columns: ['ownerId', 'createdAt'], where: 'owner_id IS NOT NULL' },
			[],
		],
		[
			'by the model name',
			{ where: '"ownerId" IS NOT NULL' },
			['idx_order_items_owner_id'],
		],
		[
			'with a second condition',
			{ where: 'owner_id IS NOT NULL AND id > 0' },
			['idx_order_items_owner_id'],
		],
		[
			'in an equivalent form',
			{ where: 'NOT (owner_id IS NULL)' },
			['idx_order_items_owner_id'],
		],
		[
			'with an expression',
			{ expressions: ['(id + 1)'], where: 'owner_id IS NOT NULL' },
			['idx_order_items_owner_id'],
		],
	] as const)(
		'allocates beside an index on the present keys %s',
		(_case, index, expected) => {
			const physical = createPgPhysicalModel({
				mode: 'logical',
				model: model([
					{
						...orderItems,
						indexes: [{ name: 'ownedItems', columns: ['ownerId'], ...index }],
					},
					{
						name: 'customerAccounts',
						columns: [{ name: 'id', type: 'integer', nullable: false }],
						foreignKeys: [],
						indexes: [],
					},
				]),
				schema: 'app',
				dbCasing: 'snake_case',
			});
			expect(physical.automaticIndexes.map(({ index }) => index.name)).toEqual(
				expected,
			);
			expect(
				generateDDL(physical).filter((sql) =>
					sql.startsWith('CREATE INDEX "idx_order_items_owner_id"'),
				),
			).toHaveLength(expected.length);
		},
	);

	it('keeps the automatic index of a reference to a composite key', () => {
		const source = schema(
			{
				parts: {
					id: {
						type: 'string',
						dbType: 'app.pair',
						dbTypeKind: 'composite',
						primaryKey: true,
					},
				},
				uses: {
					id: { type: 'integer', primaryKey: true },
					part: ref('parts', { dbType: 'app.pair', nullable: true }),
				},
			},
			{
				uses: {
					indexes: [
						{ name: 'present', columns: ['part'], where: 'part IS NOT NULL' },
					],
				},
			},
		).model;
		expect(
			createPgPhysicalModel({
				mode: 'logical',
				model: source,
				schema: 'app',
			}).automaticIndexes.map(({ index }) => index.name),
		).toEqual(['idx_uses_part']);
	});

	it.each([
		[
			'two mapped tables',
			model([
				{ name: 'userProfile', columns: [], foreignKeys: [], indexes: [] },
				{ name: 'user_profile', columns: [], foreignKeys: [], indexes: [] },
			]),
			'pg_class',
		],
		[
			'two mapped columns',
			model([
				{
					name: 'users',
					columns: [
						{ name: 'userName', type: 'string', nullable: false },
						{ name: 'user_name', type: 'string', nullable: false },
					],
					foreignKeys: [],
					indexes: [],
				},
			]),
			'column',
		],
	])('refuses %s in the expected namespace', (_subject, source, namespace) => {
		try {
			createPgPhysicalModel({
				mode: 'logical',
				model: source,
				schema: 'app',
				dbCasing: 'snake_case',
			});
			expect.unreachable();
		} catch (error) {
			expect(error).toBeInstanceOf(PgPhysicalNameCollisionError);
			expect((error as PgPhysicalNameCollisionError).namespace).toBe(namespace);
		}
	});

	it('refuses to create two primary keys whose truncated names are equal', () => {
		const physical = createPgPhysicalModel({
			mode: 'logical',
			model: model([
				{
					name: `${'a'.repeat(61)}x`,
					columns: [{ name: 'id', type: 'integer', nullable: false }],
					primaryKey: 'id',
					foreignKeys: [],
					indexes: [],
				},
				{
					name: `${'a'.repeat(61)}y`,
					columns: [{ name: 'id', type: 'integer', nullable: false }],
					primaryKey: 'id',
					foreignKeys: [],
					indexes: [],
				},
			]),
			schema: 'app',
		});
		expect(() => generateDDL(physical)).toThrow(PgPhysicalNameCollisionError);
	});

	const nullable =
		'generator planning refuses autoIncrement: int4 emits SMALLSERIAL/SERIAL/BIGSERIAL, which PostgreSQL makes NOT NULL while the column is nullable. Remove nullable: true from the column "n", or write its integer type without autoIncrement and without a serial word';

	describe.each([
		{ type: 'integer', dbType: 'serial' },
		{ type: 'integer', dbType: 'int4', autoIncrement: true },
	] as const)('a generated column declared %j', (n) => {
		const id = { type: 'integer', primaryKey: true } as const;
		const items =
			'CREATE TABLE "app"."items" (\n  "id" INTEGER NOT NULL,\n  "n" SERIAL,\n  CONSTRAINT "pk_items" PRIMARY KEY ("id")\n);';
		const ddl = (declared: { readonly model: ModelIR }) =>
			generateDDL(
				createPgPhysicalModel({
					mode: 'logical',
					model: declared.model,
					schema: 'app',
				}),
			);

		it('leaves the name of its sequence to a table', () => {
			expect(ddl(schema({ items_n_seq: { id }, items: { id, n } }))).toEqual([
				'CREATE TABLE "app"."items_n_seq" (\n  "id" INTEGER NOT NULL,\n  CONSTRAINT "pk_items_n_seq" PRIMARY KEY ("id")\n);',
				items,
			]);
		});

		it('leaves the name of its sequence to a sequence', () => {
			expect(
				ddl(
					schema({ items: { id, n } }, undefined, undefined, {
						sequences: { items_n_seq: {} },
					}),
				),
			).toEqual(['CREATE SEQUENCE "app"."items_n_seq";', items]);
		});

		it('writes an index of that name after the table, where PostgreSQL refuses it', () => {
			expect(
				ddl(
					schema(
						{ items: { id, n } },
						{ items: { indexes: [{ name: 'items_n_seq', columns: ['n'] }] } },
					),
				),
			).toEqual([items, 'CREATE INDEX "items_n_seq" ON "app"."items" ("n");']);
		});

		it('can have the name that another column gives to its sequence', () => {
			expect(
				ddl(schema({ a_b: { id, c: n }, a: { id, b_c: n } })),
			).toHaveLength(2);
		});

		it('is refused with nullable: true, and a query still accepts it', () => {
			const declared = schema({ items: { id, n: { ...n, nullable: true } } });
			// Here, and not when the DDL is written: a comparison needs no DDL.
			expect(() =>
				createPgPhysicalModel({
					mode: 'logical',
					model: declared.model,
					schema: 'app',
				}),
			).toThrow(nullable);
			expect(
				createOrm({ schema: declared, adapter: createPgCompileOnlyAdapter() })
					.select('items')
					.dump().sql,
			).toBe('SELECT items.* FROM items');
		});
	});

	it('claims collisions caused by row types and enum arrays', () => {
		const withEnums = (
			enums: ReadonlyMap<
				string,
				{ readonly name: string; readonly values: readonly string[] }
			>,
		): ModelIR => ({
			...model([{ name: 'status', columns: [], foreignKeys: [], indexes: [] }]),
			enums,
		});
		expect(() =>
			createPgPhysicalModel({
				mode: 'logical',
				model: withEnums(new Map([['status', { name: 'status', values: [] }]])),
				schema: 'app',
			}),
		).toThrow(PgPhysicalNameCollisionError);
		expect(() =>
			createPgPhysicalModel({
				mode: 'logical',
				model: {
					...model([]),
					enums: new Map([
						['status', { name: 'status', values: [] }],
						['_status', { name: '_status', values: [] }],
					]),
				},
				schema: 'app',
			}),
		).toThrow(PgPhysicalNameCollisionError);
	});

	it('refuses a renderer-invalid identifier containing é after physicalization', () => {
		const longName = 'café';
		expect(() =>
			createPgPhysicalModel({
				mode: 'logical',
				model: model([
					{ name: longName, columns: [], foreignKeys: [], indexes: [] },
				]),
				schema: 'app',
			}),
		).toThrow('Invalid alias identifier');
	});

	it('validates a logical target schema even when the model has no claims', () => {
		const empty = model([]);
		expect(() =>
			createPgPhysicalModel({
				mode: 'logical',
				model: empty,
				schema: 'bad;drop',
			}),
		).toThrow('Invalid schema identifier');
		expect(() =>
			createPgPhysicalModel({
				mode: 'physical',
				model: empty,
				schema: 'bad;drop',
			}),
		).not.toThrow();
	});

	it('keeps PostgreSQL-accepted quoted identifiers in physical mode', () => {
		const source = model([
			{ name: 'café', columns: [], foreignKeys: [], indexes: [] },
			{
				name: 'audit\nchildren',
				columns: [],
				foreignKeys: [],
				indexes: [],
			},
		]);
		expect(() =>
			createPgPhysicalModel({ mode: 'physical', model: source, schema: 'app' }),
		).not.toThrow();
	});

	it.each([
		['a'.repeat(40), 'b'.repeat(40), `${'a'.repeat(29)}_${'b'.repeat(29)}_key`],
		['a'.repeat(60), 'b'.repeat(20), `${'a'.repeat(38)}_${'b'.repeat(20)}_key`],
		['a'.repeat(20), 'b'.repeat(60), `${'a'.repeat(20)}_${'b'.repeat(38)}_key`],
	])(
		'matches PostgreSQL makeObjectName for long %s / %s names',
		(tableName, columnName, expected) => {
			const physical = createPgPhysicalModel({
				mode: 'logical',
				model: model([
					{
						name: tableName,
						columns: [
							{
								name: columnName,
								type: 'integer',
								nullable: false,
								unique: true,
							},
						],
						foreignKeys: [],
						indexes: [],
					},
				]),
				schema: 'app',
			});
			expect(
				physical.inventory.get({
					kind: 'constraint',
					schema: 'app',
					table: tableName,
					name: `${tableName}_${columnName}_key`,
				}),
			).toBe(expected);
		},
	);
});

describe('foreign key attributes of a hand-built model', () => {
	const column = (name: string) => ({
		name,
		type: 'integer' as const,
		nullable: true,
	});
	const withKey = (attributes: object, dbCasing?: 'snake_case') =>
		createPgPhysicalModel({
			mode: 'logical',
			schema: 'app',
			...(dbCasing === undefined ? {} : { dbCasing }),
			model: model([
				{
					name: 'parents',
					columns: [column('id'), column('areaCode')],
					foreignKeys: [],
					indexes: [],
				},
				{
					name: 'children',
					columns: [column('parentId'), column('areaCode')],
					foreignKeys: [
						{
							columns: ['parentId', 'areaCode'],
							references: { table: 'parents', columns: ['id', 'areaCode'] },
							...attributes,
						},
					],
					indexes: [],
				},
			]),
		});
	const keyOf = (physical: ReturnType<typeof withKey>) =>
		physical.model.getTable('children')?.foreignKeys[0];

	it.each<[string, object, string]>([
		[
			'deferred with deferrable false',
			{ deferred: true, deferrable: false },
			"'deferred: true' needs a deferrable key; remove 'deferrable: false'.",
		],
		[
			'a list that is not strings',
			{ onDelete: 'SET NULL', onDeleteColumns: [1] },
			"Foreign key 'onDeleteColumns' must be a list of column names.",
		],
		[
			'an empty list',
			{ onDelete: 'SET NULL', onDeleteColumns: [] },
			"'onDeleteColumns' is empty; name the columns to change, or leave it out to change every column of the key.",
		],
		[
			'a repeated column',
			{ onDelete: 'SET NULL', onDeleteColumns: ['parentId', 'parentId'] },
			'\'onDeleteColumns\' repeats "parentId"; name it once.',
		],
		[
			'a column outside the key',
			{ onDelete: 'SET NULL', onDeleteColumns: ['id'] },
			'\'onDeleteColumns\' names "id", which is not a column of the key; use only its columns.',
		],
		[
			'a list without SET NULL or SET DEFAULT',
			{ onDelete: 'CASCADE', onDeleteColumns: ['parentId'] },
			"'onDeleteColumns' needs onDelete: 'SET NULL' or onDelete: 'SET DEFAULT'.",
		],
		[
			'a list without an action',
			{ onDeleteColumns: ['parentId'] },
			"'onDeleteColumns' needs onDelete: 'SET NULL' or onDelete: 'SET DEFAULT'.",
		],
		[
			'a name instead of a list',
			{ onDelete: 'SET NULL', onDeleteColumns: 'parentId' },
			"Foreign key 'onDeleteColumns' must be a list of column names.",
		],
		[
			'a list with a missing item',
			{ onDelete: 'SET NULL', onDeleteColumns: new Array(1) },
			"Foreign key 'onDeleteColumns' must be a list of column names.",
		],
		...(['deferred', 'notEnforced', 'notValid'] as const).map(
			(flag): [string, object, string] => [
				`${flag} that is not a boolean`,
				{ [flag]: 'yes' },
				`Foreign key '${flag}' must be a boolean.`,
			],
		),
		[
			'notEnforced with notValid',
			{ notEnforced: true, notValid: true },
			"'notEnforced' and 'notValid' cannot both be true; keep 'notEnforced' alone, because PostgreSQL never validates such a key.",
		],
		[
			'another match value',
			{ match: 'PARTIAL' },
			"Foreign key 'match' must be 'FULL'; leave it out for MATCH SIMPLE.",
		],
		[
			'a flag that is not a boolean',
			{ deferrable: 'yes' },
			"Foreign key 'deferrable' must be a boolean.",
		],
	])('refuses %s', (_label, attributes, problem) => {
		expect(() => withKey(attributes)).toThrow(
			new Error(
				`Foreign key (parentId, areaCode) on table "children": ${problem}`,
			),
		);
	});

	it('maps the listed columns into a list of its own', () => {
		const onDeleteColumns = ['areaCode'];
		const physical = withKey(
			{
				match: 'FULL',
				onDelete: 'SET NULL',
				onDeleteColumns,
				deferrable: true,
				notValid: true,
			},
			'snake_case',
		);
		onDeleteColumns.push('parentId');
		expect(keyOf(physical)).toMatchObject({
			columns: ['parent_id', 'area_code'],
			match: 'FULL',
			onDeleteColumns: ['area_code'],
			deferrable: true,
			notValid: true,
		});
		expect(
			generateDDL(physical).filter((statement) =>
				statement.includes('FOREIGN KEY'),
			),
		).toEqual([
			'ALTER TABLE "app"."children" ADD CONSTRAINT "fk_children_parent_id_area_code" FOREIGN KEY ("parent_id", "area_code") REFERENCES "app"."parents" ("id", "area_code") MATCH FULL ON DELETE SET NULL ("area_code") DEFERRABLE NOT VALID;',
		]);
	});

	it('keeps a stated deferrable false', () => {
		expect(keyOf(withKey({ deferrable: false }))?.deferrable).toBe(false);
	});

	it('refuses to replace a named key that was not read from a database', () => {
		const compare = () => {
			const desired = withKey({ onDelete: 'CASCADE' });
			for (const table of desired.model.tables.values())
				for (const fk of table.foreignKeys)
					recordForeignKeyName(fk, {
						name: 'declared_fk',
						source: 'declaration',
					});
			return compareSchemata(desired, withKey({}));
		};
		expect(compare).toThrow(
			'Named foreign key replacement is not supported on children: "fk_children_parentId_areaCode"',
		);
	});

	it.each<[string, (tables: readonly TableIR[]) => readonly TableIR[], string]>(
		[
			[
				'a table',
				(tables) => [
					...tables,
					{
						name: 'extra',
						columns: [column('id')],
						foreignKeys: [],
						indexes: [],
					},
				],
				'table extra',
			],
			[
				'a column',
				(tables) =>
					tables.map((table) =>
						table.name === 'parents'
							? { ...table, columns: [...table.columns, column('extra')] }
							: table,
					),
				'column parents.extra',
			],
		],
	)(
		'refuses to remove %s beside a declared key name',
		(_label, extend, object) => {
			const desired = withKey({});
			for (const table of desired.model.tables.values())
				for (const fk of table.foreignKeys)
					recordForeignKeyName(fk, {
						name: 'declared_fk',
						source: 'declaration',
					});
			const live = createPgPhysicalModel({
				mode: 'logical',
				schema: 'app',
				model: model(extend([...withKey({}).model.tables.values()])),
			});
			expect(() => compareSchemata(desired, live)).toThrow(
				`Named foreign key plan cannot remove ${object}`,
			);
		},
	);

	it('refuses to render a temporal key', () => {
		const desired = withKey({ period: true });
		expect(() => generateDDL(desired)).toThrow(
			'generateDDL cannot recreate a temporal foreign key (PERIOD): "fk_children_parentId_areaCode" on table "children"',
		);
		const live = createPgPhysicalModel({
			mode: 'logical',
			schema: 'app',
			model: model(
				[...desired.model.tables.values()].map((table) => ({
					...table,
					foreignKeys: [],
				})),
			),
		});
		expect(() =>
			generateMigrationSQL(compareSchemata(desired, live), {
				includeDestructive: true,
			}),
		).toThrow('it uses PERIOD, which dbsp cannot render');
		const replaced = compareSchemata(withKey({}), desired);
		expect(() =>
			generateMigrationSQL(replaced, { includeDestructive: true }),
		).toThrow(
			'Cannot change foreign key fk_children_parentId_areaCode on children: it uses PERIOD, which dbsp cannot render',
		);
		expect(() => generateDownSQL(replaced)).toThrow(
			'it uses PERIOD, which dbsp cannot render',
		);
	});

	describe('a declared name of a primary key (#1742)', () => {
		const named = (name: string, area: string = 'area') =>
			createPgPhysicalModel({
				mode: 'logical',
				schema: 'app',
				dbCasing: 'snake_case',
				model: schema(
					{ staffBadges: { id: 'integer', [area]: 'integer' } },
					{ staffBadges: { primaryKey: { name } } },
				).model,
			});

		it('writes the name as it is and resolves it', () => {
			for (const [name, quoted] of [
				['staffKey', '"staffKey"'],
				['Key of "staff"', '"Key of ""staff"""'],
				['€'.repeat(21), '"€€€€€€€€€€€€€€€€€€€€€"'],
			] as const) {
				const physical = named(name);
				expect(physical.model.getTable('staff_badges')?.primaryKeyName).toBe(
					name,
				);
				expect(
					physical.inventory.get({
						kind: 'constraint',
						schema: 'app',
						table: 'staffBadges',
						name,
					}),
				).toBe(name);
				expect(generateDDL(physical)).toEqual([
					`CREATE TABLE "app"."staff_badges" (\n  "id" INTEGER NOT NULL,\n  "area" INTEGER NOT NULL,\n  CONSTRAINT ${quoted} PRIMARY KEY ("id")\n);`,
				]);
			}
		});

		it.each([
			[`${'é'.repeat(40)}`, 'has a name longer than 63 bytes'],
			['a'.repeat(64), 'has a name longer than 63 bytes'],
			['a\0b', 'has a name that PostgreSQL cannot store'],
		])('refuses the name %j', (name, reason) => {
			expect(() => named(name)).toThrow(
				`PRIMARY KEY constraint ${JSON.stringify(name)} on table "staffBadges" ${reason}`,
			);
		});

		it('refuses two keys with one name, which would be the name of two indexes', () => {
			expect(() =>
				createPgPhysicalModel({
					mode: 'logical',
					schema: 'app',
					model: schema(
						{ areas: { id: 'integer' }, badges: { id: 'integer' } },
						{
							areas: { primaryKey: { name: 'k' } },
							badges: { primaryKey: { name: 'k' } },
						},
					).model,
				}),
			).toThrow(PgPhysicalNameCollisionError);
		});

		it('refuses a key with the name of a UNIQUE constraint of another table', () => {
			const physical = createPgPhysicalModel({
				mode: 'logical',
				schema: 'app',
				model: schema(
					{
						areas: { id: 'integer' },
						badges: { area: 'integer', code: 'integer' },
					},
					{
						areas: { primaryKey: { name: 'k' } },
						badges: {
							uniqueConstraints: [{ name: 'k', columns: ['area', 'code'] }],
						},
					},
				).model,
			});
			expect(() => generateDDL(physical)).toThrow(
				'UNIQUE constraint "k" on table "badges" has the name of another table or index in the generated DDL',
			);
		});
	});
});

describe('the options of the keys of an introspected model (#2165)', () => {
	const physical = (source: ModelIR) =>
		createPgPhysicalModel({
			mode: 'logical',
			schema: 'app',
			dbCasing: 'snake_case',
			model: source,
		});

	it('follow the names of the tables and columns to their physical names', () => {
		const table = (names: readonly [string, string, string]): TableIR => ({
			name: names[0],
			columns: [
				{ name: names[1], type: 'integer', nullable: false, unique: true },
				{ name: names[2], type: 'integer', nullable: false },
			],
			foreignKeys: [],
			indexes: [],
		});
		const observed = Object.assign(
			model([table(['orderItems', 'partNo', 'listPrice'])]),
			{
				[pgObservedConstraints]: {
					unique: [],
					keyOptions: [
						{
							table: 'orderItems',
							name: 'part_key',
							column: 'partNo',
							options: 'INCLUDE, DEFERRABLE',
							include: ['listPrice'],
						},
					],
				},
			},
		);
		expect(
			compareSchemata(
				physical(model([table(['orderItems', 'partNo', 'listPrice'])])),
				physical(observed),
			).changes,
		).toEqual([
			{
				kind: 'key_option_mismatch',
				table: 'order_items',
				destructive: false,
				details:
					'The database has INCLUDE ("list_price"), DEFERRABLE on the UNIQUE constraint "part_key" of "order_items", which the schema does not declare',
				meta: {
					keyOptions: {
						table: 'order_items',
						name: 'part_key',
						column: 'part_no',
						options: 'INCLUDE, DEFERRABLE',
						include: ['list_price'],
					},
				},
			},
		]);
	});

	const employees: TableIR = {
		name: 'employees',
		columns: [
			{ name: 'id', type: 'integer', nullable: false },
			{ name: 'code', type: 'integer', nullable: true, unique: true },
			{ name: 'badge', type: 'integer', nullable: true, unique: true },
		],
		primaryKey: 'id',
		foreignKeys: [],
		indexes: [],
		uniqueConstraints: [{ name: 'pair', columns: ['code', 'badge'] }],
	};
	const key = (
		name: string,
		column: string | undefined,
		options = 'DEFERRABLE',
		include: readonly string[] = [],
	) => ({
		table: 'employees',
		name,
		...(column !== undefined && { column }),
		options,
		include,
	});
	const withKeys = (
		keyOptions: readonly ReturnType<typeof key>[],
		table = employees,
	) =>
		Object.assign(model([table]), {
			[pgObservedConstraints]: { unique: [], keyOptions },
		});
	const compared = (desired: ModelIR, live: ModelIR) =>
		compareSchemata(physical(desired), physical(live)).changes.map(
			({ details }) => details,
		);
	const live = (text: string) =>
		`The database has ${text}, which the schema does not declare`;
	const wanted = (text: string) =>
		`The schema has ${text}, which the database does not have`;

	it.each([
		['the same keys', [key('a', 'code')], [key('a', 'code')], []],
		['a renamed key', [key('a', 'code')], [key('b', 'code')], []],
		[
			'a second key with the options of the first',
			[key('b', 'code')],
			[key('a', 'code'), key('b', 'code')],
			[live('DEFERRABLE on the UNIQUE constraint "a" of "employees"')],
		],
		[
			'the same options on another column',
			[key('a', 'code')],
			[key('a', 'badge')],
			[
				live('DEFERRABLE on the UNIQUE constraint "a" of "employees"'),
				wanted('DEFERRABLE on the UNIQUE constraint "a" of "employees"'),
			],
		],
		[
			'another order of the columns of INCLUDE',
			[key('p', undefined, 'INCLUDE', ['code', 'badge'])],
			[key('p', undefined, 'INCLUDE', ['badge', 'code'])],
			[
				live('INCLUDE ("badge", "code") on the primary key "p" of "employees"'),
				wanted(
					'INCLUDE ("code", "badge") on the primary key "p" of "employees"',
				),
			],
		],
		[
			'a primary key with options in the schema only',
			[key('p', undefined)],
			[],
			[wanted('DEFERRABLE on the primary key "p" of "employees"')],
		],
	] as const)('compares %s', (_, desired, database, expected) => {
		expect(compared(withKeys(desired), withKeys(database))).toEqual(expected);
	});

	it('says nothing about a primary key that neither model shows', () => {
		const { primaryKey: _, ...hidden } = employees;
		expect(
			compared(model([hidden]), withKeys([key('p', undefined)], hidden)),
		).toEqual([]);
	});

	it('reports the options when the model does not show a column of INCLUDE', () => {
		expect(
			compared(
				model([employees]),
				withKeys([key('a', 'code', 'INCLUDE, DEFERRABLE', ['hidden'])]),
			),
		).toEqual([
			live(
				'INCLUDE ("hidden"), DEFERRABLE on the UNIQUE constraint "a" of "employees"',
			),
		]);
	});
});
