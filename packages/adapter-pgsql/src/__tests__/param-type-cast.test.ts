/**
 * PostgreSQL infers comparison inputs from their columns, including unmarked
 * custom type declarations.
 */

import { type ColumnRef, createOrm, eq, inArray, not } from '@dbsp/core';
import type { ModelIR, TableIR } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import {
	createPgCompileOnlyAdapter,
	type PgAdapterOptions,
} from '../pgsql-adapter.js';

type ColumnDef = {
	name: string;
	type: string;
	nullable?: boolean;
	originalDbType?: string;
	originalDbTypeSchema?: string;
	originalDbTypeSchemaScope?: 'target' | 'absolute';
};

function buildModel(tableName: string, columns: ColumnDef[]): ModelIR {
	const tableColumns = columns.map((c) => ({
		name: c.name,
		type: c.type,
		nullable: c.nullable ?? false,
		...(c.originalDbType !== undefined && { originalDbType: c.originalDbType }),
		...(c.originalDbTypeSchema !== undefined && {
			originalDbTypeSchema: c.originalDbTypeSchema,
		}),
		...(c.originalDbTypeSchemaScope !== undefined && {
			originalDbTypeSchemaScope: c.originalDbTypeSchemaScope,
		}),
	}));
	const table = {
		name: tableName,
		columns: tableColumns,
		relations: [],
		primaryKey: 'id',
		foreignKeys: [],
		indexes: [],
		rlsEnabled: false,
		policies: [],
	} as unknown as TableIR;
	const tables = new Map([[tableName, table]]);
	return {
		tables,
		relations: new Map(),
		getTable: (name: string) => tables.get(name),
		getRelation: () => undefined,
		getRelationsFrom: () => [],
		getRelationsTo: () => [],
		isAmbiguous: () => ({ ambiguous: false }),
	} as unknown as ModelIR;
}

function ormFor(
	tableName: string,
	columns: ColumnDef[],
	adapterOptions: Pick<PgAdapterOptions, 'schemaName' | 'dbCasing'> = {},
) {
	const model = buildModel(tableName, columns);
	return createOrm({
		model,
		adapter: createPgCompileOnlyAdapter({ model, ...adapterOptions }),
		suppressDxWarnings: true,
	});
}

function compileSelect(
	tableName: string,
	columns: ColumnDef[],
	whereColumn: string,
	whereValue: unknown,
	adapterOptions: Pick<PgAdapterOptions, 'schemaName' | 'dbCasing'> = {},
): { sql: string; params: readonly unknown[] } {
	const { sql, params } = ormFor(tableName, columns, adapterOptions)
		.select(tableName)
		.where(eq(whereColumn, whereValue as never))
		.dump();
	return { sql, params };
}

describe('comparison parameter type authority', () => {
	it('infers the integer comparison from the column', () => {
		const result = compileSelect(
			'items',
			[
				{
					name: 'id',
					type: 'number',
					nullable: false,
					originalDbType: 'integer',
				},
			],
			'id',
			42,
		);
		expect(result).toEqual({
			sql: 'SELECT items.* FROM items WHERE items.id = $1',
			params: [42],
		});
	});

	it('infers the type from a nullable integer column', () => {
		const result = compileSelect(
			'orders',
			[
				{
					name: 'user_id',
					type: 'number',
					nullable: true,
					originalDbType: 'integer',
				},
			],
			'user_id',
			99,
		);
		expect(result).toEqual({
			sql: 'SELECT orders.* FROM orders WHERE orders.user_id = $1',
			params: [99],
		});
	});

	it('infers the type from a UUID column', () => {
		const result = compileSelect(
			'sessions',
			[
				{
					name: 'user_id',
					type: 'uuid',
					nullable: true,
					originalDbType: 'uuid',
				},
			],
			'user_id',
			'abc-123',
		);
		expect(result).toEqual({
			sql: 'SELECT sessions.* FROM sessions WHERE sessions.user_id = $1',
			params: ['abc-123'],
		});
	});

	it('infers the type from a timestamptz column', () => {
		const date = new Date('2024-01-01');
		const result = compileSelect(
			'events',
			[
				{
					name: 'created_at',
					type: 'datetime',
					nullable: true,
					originalDbType: 'timestamptz',
				},
			],
			'created_at',
			date,
		);
		expect(result).toEqual({
			sql: 'SELECT events.* FROM events WHERE events.created_at = $1',
			params: [date],
		});
	});

	it('infers the type from a boolean column', () => {
		const result = compileSelect(
			'users',
			[
				{
					name: 'active',
					type: 'boolean',
					nullable: true,
					originalDbType: 'bool',
				},
			],
			'active',
			true,
		);
		expect(result).toEqual({
			sql: 'SELECT users.* FROM users WHERE users.active = $1',
			params: [true],
		});
	});

	it('does NOT cast FieldRef comparisons (column-to-column)', () => {
		const orm = ormFor('employees', [
			{ name: 'manager_id', type: 'number', originalDbType: 'integer' },
			{ name: 'id', type: 'number', originalDbType: 'integer' },
		]);
		// This fixture deliberately builds the table and PG types from a runtime model.
		const employees = orm.tables.employees as
			| (NonNullable<typeof orm.tables.employees> & {
					id: ColumnRef<'employees', 'id', number>;
			  })
			| undefined;
		const { sql, params } = orm
			.select('employees')
			.where(eq('manager_id', employees?.id as never))
			.dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT employees.* FROM employees WHERE employees.manager_id = employees.id',
			params: [],
		});
	});

	it('routes faithful originalDbType through cast-safe WHERE targets', () => {
		const cases = [
			{
				column: {
					name: 'name',
					type: 'string',
					nullable: true,
					originalDbType: 'varchar(120)',
				},
				value: 'widget',
			},
			{
				column: {
					name: 'price',
					type: 'decimal',
					nullable: true,
					originalDbType: 'numeric(10,2)',
				},
				value: 12.34,
			},
			{
				column: {
					name: 'created_at',
					type: 'datetime',
					nullable: true,
					originalDbType: 'timestamp(3) with time zone',
				},
				value: '2024-01-01T00:00:00.000Z',
			},
			{
				column: {
					name: 'count',
					type: 'integer',
					nullable: true,
					originalDbType: 'integer',
				},
				value: 7,
			},
		];

		expect(
			cases.map(({ column, value }) =>
				compileSelect('products', [column], column.name, value),
			),
		).toEqual([
			{
				sql: 'SELECT products.* FROM products WHERE products.name = $1',
				params: ['widget'],
			},
			{
				sql: 'SELECT products.* FROM products WHERE products.price = $1',
				params: [12.34],
			},
			{
				sql: 'SELECT products.* FROM products WHERE products.created_at = $1',
				params: ['2024-01-01T00:00:00.000Z'],
			},
			{
				sql: 'SELECT products.* FROM products WHERE products.count = $1',
				params: [7],
			},
		]);
	});

	it('infers the parameter type from a target-scoped custom column', () => {
		const result = compileSelect(
			'events',
			[
				{
					name: 'state',
					type: 'string',
					nullable: false,
					originalDbType: 'status',
					originalDbTypeSchema: 'tenant_one',
					originalDbTypeSchemaScope: 'target',
				},
			],
			'state',
			'active',
			{ schemaName: 'tenantOne', dbCasing: 'snake_case' },
		);

		expect(result).toEqual({
			sql: 'SELECT events.* FROM "tenantOne".events WHERE events.state = CASE WHEN false THEN events.state ELSE $1 END',
			params: ['active'],
		});
	});
});

describe('native list parameter type authority', () => {
	it('infers the integer IN list type', () => {
		const { sql, params } = ormFor('items', [
			{ name: 'status', type: 'number', originalDbType: 'integer' },
		])
			.select('items')
			.where(inArray('status', [1, 2, 3]))
			.dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT items.* FROM items WHERE items.status = ANY ($1)',
			params: [[1, 2, 3]],
		});
	});

	it('infers the UUID IN list type', () => {
		const { sql, params } = ormFor('users', [
			{ name: 'role_id', type: 'uuid', originalDbType: 'uuid' },
		])
			.select('users')
			.where(inArray('role_id', ['aaa', 'bbb']))
			.dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT users.* FROM users WHERE users.role_id = ANY ($1)',
			params: [['aaa', 'bbb']],
		});
	});

	it('infers the integer NOT IN list type', () => {
		const { sql, params } = ormFor('orders', [
			{ name: 'state', type: 'number', originalDbType: 'integer' },
		])
			.select('orders')
			.where(not(inArray('state', [0, 9])))
			.dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT orders.* FROM orders WHERE NOT (orders.state = ANY ($1))',
			params: [[0, 9]],
		});
	});
});

describe('comparisons against introspected database types', () => {
	it('lets PostgreSQL infer a vector parameter type', () => {
		const result = compileSelect(
			'embeddings',
			[
				{
					name: 'vec',
					type: 'string',
					nullable: false,
					originalDbType: 'vector',
				},
			],
			'vec',
			'[0.1,0.2,0.3]',
		);
		expect(result).toEqual({
			sql: 'SELECT embeddings.* FROM embeddings WHERE embeddings.vec = CASE WHEN false THEN embeddings.vec ELSE $1 END',
			params: ['[0.1,0.2,0.3]'],
		});
	});

	it('infers the type from the introspected jsonb column', () => {
		const result = compileSelect(
			'events',
			[
				{
					name: 'payload',
					type: 'json',
					nullable: true,
					originalDbType: 'jsonb',
				},
			],
			'payload',
			'{"key":"val"}',
		);
		expect(result).toEqual({
			sql: 'SELECT events.* FROM events WHERE events.payload = $1',
			params: ['{"key":"val"}'],
		});
	});
});
