/**
 * Unit tests for table-scoped DDL methods (DDL-TABLE-001)
 *
 * Tests the wrapTablesProxyWithDDL helper and DDL adapter delegation.
 * After F-001 refactor: core delegates SQL generation to adapter.generate*() methods.
 * Exact SQL strings are tested in ddl-table-ops.test.ts (adapter tests).
 *
 * Pure unit tests — no database connection required.
 */

import { describe, expect, it, vi } from 'vitest';
import type {
	Adapter,
	AlterColumnOptions,
	CreateIndexOptions,
	TruncateOptions,
	VacuumOptions,
} from '../adapter.js';
import { InvalidOperationError } from './errors.js';
import { eq } from './filters.js';
import { createHookManager } from './hooks.js';
import { createOrm } from './orm.js';
import { createOrmInstance, wrapTablesProxyWithDDL } from './orm-instance.js';
import { ref, schema } from './schema.js';
import type { CsvOptions, TableDDL, TableIndexes } from './table-ddl-types.js';
import { COLUMN_META, RELATION_META } from './table-ref.js';
import { createMockAdapter } from './test-utils.js';

/** The model of the calling ORM, which every helper hands to the adapter. */
const MODEL = { tables: {} } as never;

// -----------------------------------------------------------------------
// Minimal mock adapter with executeDDL + generate* spies
// -----------------------------------------------------------------------
function makeDDLAdapter() {
	const executeDDL = vi.fn().mockResolvedValue(undefined);
	const executeRaw = vi.fn().mockResolvedValue([]);
	// generate* mocks return recognisable sentinel strings so tests can assert
	// both that the right method was called with the right args and that
	// executeDDL received the generated SQL.
	const generateTruncate = vi.fn(
		(table: string, schemaName: string, options?: TruncateOptions) => {
			const parts = [`${schemaName}.${table}`];
			if (options?.restartIdentity) parts.push('RESTART IDENTITY');
			if (options?.cascade) parts.push('CASCADE');
			return `TRUNCATE ${parts[0]}${parts.length > 1 ? ` ${parts.slice(1).join(' ')}` : ''}`;
		},
	);
	const generateVacuum = vi.fn(
		(table: string, schemaName: string, options?: VacuumOptions) => {
			const mods: string[] = [];
			if (options?.full) mods.push('FULL');
			if (options?.analyze) mods.push('ANALYZE');
			const mod = mods.length > 0 ? ` ${mods.join(' ')}` : '';
			return `VACUUM${mod} ${schemaName}.${table}`;
		},
	);
	const generateAlterColumn = vi.fn(
		(
			table: string,
			schemaName: string,
			column: string,
			options: AlterColumnOptions,
		) => {
			const tbl = `${schemaName}.${table}`;
			const clauses: string[] = [];
			if (options.type !== undefined)
				clauses.push(`ALTER COLUMN ${column} TYPE ${options.type}`);
			if (options.setNotNull === true)
				clauses.push(`ALTER COLUMN ${column} SET NOT NULL`);
			if (options.setNotNull === false)
				clauses.push(`ALTER COLUMN ${column} DROP NOT NULL`);
			if (options.dropDefault === true)
				clauses.push(`ALTER COLUMN ${column} DROP DEFAULT`);
			if (options.setDefault !== undefined)
				clauses.push(
					`ALTER COLUMN ${column} SET DEFAULT ${options.setDefault}`,
				);
			if (clauses.length === 0)
				throw new Error('At least one alteration option must be specified');
			return `ALTER TABLE ${tbl} ${clauses.join(', ')}`;
		},
	);
	const generateCreateIndex = vi
		.fn()
		.mockReturnValue('adapter index statement');
	const dropIndex = vi.fn().mockResolvedValue(undefined);
	const fakeIndexRows = [
		{
			id: '1',
			name: 'idx_a',
			definition: 'CREATE INDEX ...',
			unique: false,
			method: 'btree',
		},
	];
	const listIndexes = vi.fn().mockResolvedValue(fakeIndexRows);
	const indexExists = vi.fn().mockResolvedValue(true);
	const storageSize = vi.fn().mockResolvedValue(4096);

	const adapter: Adapter = {
		...createMockAdapter(),
		executeDDL,
		executeRaw,
		generateTruncate,
		generateVacuum,
		generateAlterColumn,
		generateCreateIndex,
		dropIndex,
		listIndexes,
		indexExists,
		storageSize,
		inTransaction: false,
		dbCasing: 'snake_case' as const,
	};
	return {
		adapter,
		executeDDL,
		executeRaw,
		generateTruncate,
		generateVacuum,
		generateAlterColumn,
		generateCreateIndex,
		dropIndex,
		listIndexes,
		indexExists,
		storageSize,
	};
}

// -----------------------------------------------------------------------
// wrapTablesProxyWithDDL — basic proxy behaviour
// -----------------------------------------------------------------------

describe('wrapTablesProxyWithDDL', () => {
	it('returns undefined for unknown table', () => {
		const { adapter } = makeDDLAdapter();
		const proxy = wrapTablesProxyWithDDL(
			{},
			adapter,
			undefined,
			MODEL,
		) as Record<string, unknown>;
		expect(proxy.nonexistent).toBeUndefined();
	});

	it('adds truncate/vacuum/alterColumn/indexes to each table', () => {
		const { adapter } = makeDDLAdapter();
		const base: Record<string, object> = { users: {} };
		const proxy = wrapTablesProxyWithDDL(base, adapter, undefined, MODEL) as {
			users: Record<string, unknown>;
		};
		const users = proxy.users;
		expect(typeof users.truncate).toBe('function');
		expect(typeof users.vacuum).toBe('function');
		expect(typeof users.alterColumn).toBe('function');
		expect(typeof users.indexes).toBe('object');
	});

	it('returns same augmented object on repeated access (cache)', () => {
		const { adapter } = makeDDLAdapter();
		const base: Record<string, object> = { users: {} };
		const proxy = wrapTablesProxyWithDDL(
			base,
			adapter,
			undefined,
			MODEL,
		) as Record<string, unknown>;
		expect(proxy.users).toBe(proxy.users);
	});

	it('passes through Symbol properties from target', () => {
		const { adapter } = makeDDLAdapter();
		const sym = Symbol('test');
		const base = { [sym]: 42 } as unknown as object;
		const proxy = wrapTablesProxyWithDDL(
			base,
			adapter,
			undefined,
			MODEL,
		) as Record<symbol, unknown>;
		expect(proxy[sym]).toBe(42);
	});
});

// -----------------------------------------------------------------------
// truncate
// -----------------------------------------------------------------------

describe('orm.tables.X.truncate()', () => {
	type TableProxy = {
		users: { truncate(options?: TruncateOptions): Promise<void> };
	};

	it('delegates to adapter.generateTruncate and calls executeDDL with result', async () => {
		const { adapter, executeDDL, generateTruncate } = makeDDLAdapter();
		const proxy = wrapTablesProxyWithDDL(
			{ users: {} },
			adapter,
			undefined,
			MODEL,
		) as TableProxy;
		await proxy.users.truncate();
		expect(generateTruncate).toHaveBeenCalledWith(
			'users',
			'public',
			undefined,
			MODEL,
		);
		expect(executeDDL).toHaveBeenCalledWith(
			expect.stringContaining('TRUNCATE'),
		);
	});

	it('passes options to adapter.generateTruncate', async () => {
		const { adapter, generateTruncate } = makeDDLAdapter();
		const proxy = wrapTablesProxyWithDDL(
			{ users: {} },
			adapter,
			undefined,
			MODEL,
		) as TableProxy;
		await proxy.users.truncate({
			cascade: true,
			restartIdentity: true,
		});
		expect(generateTruncate).toHaveBeenCalledWith(
			'users',
			'public',
			{
				cascade: true,
				restartIdentity: true,
			},
			MODEL,
		);
	});

	it('passes schema to adapter.generateTruncate', async () => {
		const { adapter, generateTruncate } = makeDDLAdapter();
		(adapter as Adapter & { getSchemaName(): string }).getSchemaName = () =>
			'adapter_schema';
		const proxy = wrapTablesProxyWithDDL(
			{ users: {} },
			adapter,
			'tenant_42',
			MODEL,
		) as TableProxy;
		await proxy.users.truncate();
		expect(generateTruncate).toHaveBeenCalledWith(
			'users',
			'tenant_42',
			undefined,
			MODEL,
		);
	});

	it('uses the adapter schema when the ORM is not schema-scoped', async () => {
		const { adapter, generateTruncate } = makeDDLAdapter();
		(adapter as Adapter & { getSchemaName(): string }).getSchemaName = () =>
			'adapter schema';
		const validateIdentifier = vi.spyOn(adapter, 'validateIdentifier');
		const proxy = wrapTablesProxyWithDDL(
			{ users: {} },
			adapter,
			undefined,
			MODEL,
		) as TableProxy;
		await proxy.users.truncate();
		expect(validateIdentifier).toHaveBeenCalledExactlyOnceWith(
			'adapter schema',
			'schema',
		);
		expect(generateTruncate).toHaveBeenCalledWith(
			'users',
			'adapter schema',
			undefined,
			MODEL,
		);
		const refusal = new Error('Rejected adapter schema');
		validateIdentifier.mockImplementation(() => {
			throw refusal;
		});
		await expect(proxy.users.truncate()).rejects.toBe(refusal);
		expect(generateTruncate).toHaveBeenCalledOnce();
	});

	it('throws when adapter has no executeDDL', async () => {
		const proxy = wrapTablesProxyWithDDL(
			{ users: {} },
			undefined,
			undefined,
			MODEL,
		) as TableProxy;
		await expect(proxy.users.truncate()).rejects.toThrow(
			'executeDDL() requires an adapter',
		);
	});
});

// -----------------------------------------------------------------------
// vacuum
// -----------------------------------------------------------------------

describe('orm.tables.X.vacuum()', () => {
	type TableProxy = {
		logs: { vacuum(options?: VacuumOptions): Promise<void> };
	};

	it('delegates to adapter.generateVacuum and calls executeDDL', async () => {
		const { adapter, executeDDL, generateVacuum } = makeDDLAdapter();
		const proxy = wrapTablesProxyWithDDL(
			{ logs: {} },
			adapter,
			undefined,
			MODEL,
		) as TableProxy;
		await proxy.logs.vacuum();
		expect(generateVacuum).toHaveBeenCalledWith(
			'logs',
			'public',
			undefined,
			MODEL,
		);
		expect(executeDDL).toHaveBeenCalledWith(expect.stringContaining('VACUUM'));
	});

	it('passes options to adapter.generateVacuum', async () => {
		const { adapter, generateVacuum } = makeDDLAdapter();
		const proxy = wrapTablesProxyWithDDL(
			{ logs: {} },
			adapter,
			undefined,
			MODEL,
		) as TableProxy;
		await proxy.logs.vacuum({
			full: true,
			analyze: true,
		});
		expect(generateVacuum).toHaveBeenCalledWith(
			'logs',
			'public',
			{
				full: true,
				analyze: true,
			},
			MODEL,
		);
	});

	it('throws when inTransaction=true', async () => {
		const { adapter } = makeDDLAdapter();
		Object.defineProperty(adapter, 'inTransaction', { value: true });
		const proxy = wrapTablesProxyWithDDL(
			{ logs: {} },
			adapter,
			undefined,
			MODEL,
		) as TableProxy;
		await expect(proxy.logs.vacuum()).rejects.toThrow(
			'VACUUM cannot run inside a transaction block',
		);
	});
});

// -----------------------------------------------------------------------
// alterColumn
// -----------------------------------------------------------------------

describe('orm.tables.X.alterColumn()', () => {
	type TableProxy = {
		users: {
			alterColumn(column: string, options: AlterColumnOptions): Promise<void>;
		};
	};

	it('delegates to adapter.generateAlterColumn and calls executeDDL', async () => {
		const { adapter, executeDDL, generateAlterColumn } = makeDDLAdapter();
		const proxy = wrapTablesProxyWithDDL(
			{ users: {} },
			adapter,
			undefined,
			MODEL,
		) as TableProxy;
		await proxy.users.alterColumn('email', {
			type: 'VARCHAR(255)',
		});
		expect(generateAlterColumn).toHaveBeenCalledWith(
			'users',
			'public',
			'email',
			{ type: 'VARCHAR(255)' },
			MODEL,
		);
		expect(executeDDL).toHaveBeenCalledWith(
			expect.stringContaining('ALTER TABLE'),
		);
	});

	it('passes schema to adapter.generateAlterColumn', async () => {
		const { adapter, generateAlterColumn } = makeDDLAdapter();
		const proxy = wrapTablesProxyWithDDL(
			{ users: {} },
			adapter,
			'myschema',
			MODEL,
		) as TableProxy;
		await proxy.users.alterColumn('email', {
			setNotNull: true,
		});
		expect(generateAlterColumn).toHaveBeenCalledWith(
			'users',
			'myschema',
			'email',
			{ setNotNull: true },
			MODEL,
		);
	});

	it('throws when no alteration option specified', async () => {
		const { adapter } = makeDDLAdapter();
		const proxy = wrapTablesProxyWithDDL(
			{ users: {} },
			adapter,
			undefined,
			MODEL,
		) as TableProxy;
		await expect(proxy.users.alterColumn('email', {})).rejects.toThrow(
			'At least one alteration option must be specified',
		);
	});

	it('refuses an invalid alter-column name before requiring an adapter', async () => {
		const proxy = wrapTablesProxyWithDDL(
			{ users: {} },
			undefined,
			undefined,
			MODEL,
		) as TableProxy;
		await expect(
			proxy.users.alterColumn('bad name', { setNotNull: true }),
		).rejects.toThrow(/column name contains invalid characters/);
	});
});

// -----------------------------------------------------------------------
// indexes.create
// -----------------------------------------------------------------------

describe('orm.tables.X.indexes.create()', () => {
	type IndexProxy = {
		users: { indexes: { create(options: CreateIndexOptions): Promise<void> } };
	};

	it('delegates to adapter.generateCreateIndex and calls executeDDL', async () => {
		const { adapter, executeDDL, generateCreateIndex } = makeDDLAdapter();
		const idxProxy = wrapTablesProxyWithDDL(
			{ users: {} },
			adapter,
			undefined,
			MODEL,
		) as IndexProxy;
		await idxProxy.users.indexes.create({
			name: 'idx_users_email',
			columns: ['email'],
		});
		expect(generateCreateIndex).toHaveBeenCalledWith(
			'users',
			'public',
			{
				name: 'idx_users_email',
				columns: ['email'],
			},
			'execute',
			MODEL,
		);
		expect(executeDDL).toHaveBeenCalledWith('adapter index statement');
	});

	it('lets the runtime helper request IF NOT EXISTS', async () => {
		const { adapter, executeDDL, generateCreateIndex } = makeDDLAdapter();
		const idxProxy = wrapTablesProxyWithDDL(
			{ users: {} },
			adapter,
			undefined,
			MODEL,
		) as IndexProxy;

		await idxProxy.users.indexes.create({
			name: 'idx_users_email',
			columns: ['email'],
			ifNotExists: true,
		});

		expect(generateCreateIndex).toHaveBeenCalledWith(
			'users',
			'public',
			{
				name: 'idx_users_email',
				columns: ['email'],
				ifNotExists: true,
			},
			'execute',
			MODEL,
		);
		expect(executeDDL).toHaveBeenCalledWith('adapter index statement');
	});

	it('forwards the options and execution purpose without inspecting dialect options', async () => {
		const { adapter, executeDDL, generateCreateIndex } = makeDDLAdapter();
		const idxProxy = wrapTablesProxyWithDDL(
			{ users: {} },
			adapter,
			undefined,
			MODEL,
		) as IndexProxy;

		const readDialectOptions = vi.fn(() => ({ nullsNotDistinct: true }));
		const options = {
			name: 'uk_users_email',
			columns: ['email'],
			unique: true,
			get dialectOptions() {
				return readDialectOptions();
			},
		};
		await idxProxy.users.indexes.create(options);
		expect(readDialectOptions).not.toHaveBeenCalled();
		const [table, schema, received, purpose] =
			generateCreateIndex.mock.calls[0] ?? [];
		expect([table, schema, purpose]).toEqual(['users', 'public', 'execute']);
		expect(received).toBe(options);
		expect(executeDDL).toHaveBeenCalledWith('adapter index statement');
	});

	it('passes schema to adapter.generateCreateIndex', async () => {
		const { adapter, generateCreateIndex } = makeDDLAdapter();
		const idxProxy = wrapTablesProxyWithDDL(
			{ users: {} },
			adapter,
			'tenant_8',
			MODEL,
		) as IndexProxy;
		await idxProxy.users.indexes.create({
			name: 'idx_x',
			columns: ['id'],
		});
		expect(generateCreateIndex).toHaveBeenCalledWith(
			'users',
			'tenant_8',
			{
				name: 'idx_x',
				columns: ['id'],
			},
			'execute',
			MODEL,
		);
	});

	it('preserves the generator refusal before DDL execution', async () => {
		const { adapter, executeDDL, generateCreateIndex } = makeDDLAdapter();
		const refusal = new Error('Adapter refused index execution');
		generateCreateIndex.mockImplementation(() => {
			throw refusal;
		});
		const idxProxy = wrapTablesProxyWithDDL(
			{ users: {} },
			adapter,
			undefined,
			MODEL,
		) as IndexProxy;

		const options = {
			name: 'idx_x',
			columns: ['id'],
			dialectOptions: { concurrently: true },
		};
		await expect(idxProxy.users.indexes.create(options)).rejects.toBe(refusal);
		expect(generateCreateIndex).toHaveBeenCalledExactlyOnceWith(
			'users',
			'public',
			options,
			'execute',
			MODEL,
		);
		expect(executeDDL).not.toHaveBeenCalled();
	});
});

// -----------------------------------------------------------------------
// indexes.drop
// -----------------------------------------------------------------------

describe('orm.tables.X.indexes.drop()', () => {
	type IndexProxy = Pick<TableIndexes, 'drop'>;
	function getIndexes(
		adapter: Adapter<unknown>,
		schemaName?: string,
	): IndexProxy {
		const proxy = wrapTablesProxyWithDDL(
			{ users: {} },
			adapter,
			schemaName,
			MODEL,
		) as { users: { indexes: IndexProxy } };
		return proxy.users.indexes;
	}

	it('hands the name, the schema and the table to the adapter', async () => {
		const { adapter, dropIndex, executeDDL } = makeDDLAdapter();
		await getIndexes(adapter).drop('idx_users_email');
		expect(dropIndex).toHaveBeenCalledExactlyOnceWith(
			'idx_users_email',
			'public',
			undefined,
			'users',
			MODEL,
		);
		expect(executeDDL).not.toHaveBeenCalled();
	});

	it('hands an entry of list() to the adapter unchanged', async () => {
		const { adapter, dropIndex } = makeDDLAdapter();
		const entry = {
			id: '1',
			name: 'idx_a',
			definition: 'CREATE INDEX ...',
			unique: false,
			method: 'btree',
		};
		await getIndexes(adapter, 'tenant_7').drop(entry);
		expect(dropIndex).toHaveBeenCalledExactlyOnceWith(
			entry,
			'tenant_7',
			undefined,
			'users',
			MODEL,
		);
	});

	it('passes the options without a legacy schema option', async () => {
		const { adapter, dropIndex } = makeDDLAdapter();
		const options = {
			schema: 'displaced_schema',
			concurrently: true,
			ifExists: true,
			cascade: true,
		};
		await getIndexes(adapter, 'tenant_7').drop('idx_users_email', options);
		expect(dropIndex).toHaveBeenCalledExactlyOnceWith(
			'idx_users_email',
			'tenant_7',
			{ concurrently: true, ifExists: true, cascade: true },
			'users',
			MODEL,
		);
	});

	it('refuses an adapter without dropIndex()', async () => {
		const { adapter, executeDDL } = makeDDLAdapter();
		Reflect.deleteProperty(adapter, 'dropIndex');
		Reflect.deleteProperty(adapter, 'inTransaction');
		await expect(
			getIndexes(adapter).drop('idx_users_email', { concurrently: true }),
		).rejects.toThrow('that implements dropIndex()');
		Reflect.deleteProperty(adapter, 'executeDDL');
		await expect(getIndexes(adapter).drop('idx_users_email')).rejects.toThrow(
			'indexes.drop() requires an adapter that implements dropIndex()',
		);
		expect(executeDDL).not.toHaveBeenCalled();
	});

	it('needs dropIndex() only', async () => {
		const { adapter, dropIndex } = makeDDLAdapter();
		Reflect.deleteProperty(adapter, 'executeDDL');
		await getIndexes(adapter).drop('idx_users_email');
		expect(dropIndex).toHaveBeenCalledOnce();
	});

	it('throws when CONCURRENTLY inside transaction', async () => {
		const { adapter, dropIndex } = makeDDLAdapter();
		Object.defineProperty(adapter, 'inTransaction', { value: true });
		await expect(
			getIndexes(adapter).drop('idx_users_email', { concurrently: true }),
		).rejects.toThrow(
			'DROP INDEX CONCURRENTLY cannot run inside a transaction',
		);
		expect(dropIndex).not.toHaveBeenCalled();
	});

	it('refuses CONCURRENTLY when adapter omits inTransaction', async () => {
		const { adapter, dropIndex } = makeDDLAdapter();
		Reflect.deleteProperty(adapter, 'inTransaction');

		await expect(
			getIndexes(adapter).drop('idx_users_email', { concurrently: true }),
		).rejects.toThrow('inTransaction: boolean');
		expect(dropIndex).not.toHaveBeenCalled();
	});
});

// -----------------------------------------------------------------------
// indexes.list
// -----------------------------------------------------------------------

describe('orm.tables.X.indexes.list()', () => {
	type IndexProxy = {
		list(options?: { namePattern?: string }): Promise<unknown>;
		exists(name: string): Promise<boolean>;
	};
	function getIndexes(
		adapter: Adapter<unknown> | undefined,
		schemaName?: string,
	): IndexProxy {
		const proxy = wrapTablesProxyWithDDL(
			{ users: {} },
			adapter,
			schemaName,
			MODEL,
		) as { users: { indexes: IndexProxy } };
		return proxy.users.indexes;
	}

	it('delegates to adapter.listIndexes', async () => {
		const { adapter, listIndexes } = makeDDLAdapter();
		const result = await getIndexes(adapter).list();
		expect(listIndexes).toHaveBeenCalledWith(
			'users',
			'public',
			undefined,
			MODEL,
		);
		expect(result).toEqual([
			{
				id: '1',
				name: 'idx_a',
				definition: 'CREATE INDEX ...',
				unique: false,
				method: 'btree',
			},
		]);
	});

	it('passes schema to adapter.listIndexes', async () => {
		const { adapter, listIndexes } = makeDDLAdapter();
		await getIndexes(adapter, 'tenant_42').list();
		expect(listIndexes).toHaveBeenCalledWith(
			'users',
			'tenant_42',
			undefined,
			MODEL,
		);
	});

	it('passes namePattern option to adapter.listIndexes', async () => {
		const { adapter, listIndexes } = makeDDLAdapter();
		await getIndexes(adapter).list({ namePattern: 'idx_vec%' });
		expect(listIndexes).toHaveBeenCalledWith(
			'users',
			'public',
			{
				namePattern: 'idx_vec%',
			},
			MODEL,
		);
	});

	it('passes schema and namePattern together', async () => {
		const { adapter, listIndexes } = makeDDLAdapter();
		await getIndexes(adapter, 'myschema').list({ namePattern: 'idx_%' });
		expect(listIndexes).toHaveBeenCalledWith(
			'users',
			'myschema',
			{
				namePattern: 'idx_%',
			},
			MODEL,
		);
	});

	it('throws when no adapter', async () => {
		await expect(getIndexes(undefined).list()).rejects.toThrow(
			'indexes.list() requires an adapter',
		);
	});
});

// -----------------------------------------------------------------------
// indexes.exists
// -----------------------------------------------------------------------

describe('orm.tables.X.indexes.exists()', () => {
	type IndexProxy = { exists(name: string): Promise<boolean> };
	function getIndexes(
		adapter: Adapter<unknown> | undefined,
		schemaName?: string,
	): IndexProxy {
		const proxy = wrapTablesProxyWithDDL(
			{ users: {} },
			adapter,
			schemaName,
			MODEL,
		) as { users: { indexes: IndexProxy } };
		return proxy.users.indexes;
	}

	it('delegates to adapter.indexExists with correct args', async () => {
		const { adapter, indexExists } = makeDDLAdapter();
		const result = await getIndexes(adapter).exists('idx_users_email');
		expect(indexExists).toHaveBeenCalledWith(
			'idx_users_email',
			'users',
			'public',
			MODEL,
		);
		expect(result).toBe(true);
	});

	it('passes schema to adapter.indexExists', async () => {
		const { adapter, indexExists } = makeDDLAdapter();
		await getIndexes(adapter, 'tenant_42').exists('idx_foo');
		expect(indexExists).toHaveBeenCalledWith(
			'idx_foo',
			'users',
			'tenant_42',
			MODEL,
		);
	});

	it('throws when no adapter', async () => {
		await expect(getIndexes(undefined).exists('idx_foo')).rejects.toThrow(
			'indexes.exists() requires an adapter',
		);
	});

	it('throws when adapter does not implement indexExists', async () => {
		const { adapter } = makeDDLAdapter();
		Reflect.deleteProperty(adapter, 'indexExists');
		await expect(getIndexes(adapter).exists('idx_foo')).rejects.toThrow(
			'indexes.exists() requires an adapter that implements indexExists()',
		);
	});
});

// -----------------------------------------------------------------------
// orm.ddl.dropIndex (F-005)
// -----------------------------------------------------------------------

describe('orm.ddl.dropIndex()', () => {
	it('hands the name and the schema to the adapter', async () => {
		const { adapter, executeDDL, dropIndex } = makeDDLAdapter();
		const orm = createOrmInstance(MODEL, {}, adapter, undefined);
		await orm.ddl.dropIndex('idx_foo', { ifExists: true });
		expect(dropIndex).toHaveBeenCalledWith(
			'idx_foo',
			'public',
			{
				ifExists: true,
			},
			undefined,
			MODEL,
		);
		expect(executeDDL).not.toHaveBeenCalled();
	});

	it('refuses an adapter without dropIndex()', async () => {
		const { adapter, executeDDL } = makeDDLAdapter();
		Reflect.deleteProperty(adapter, 'dropIndex');
		const orm = createOrmInstance(MODEL, {}, adapter, undefined);
		Reflect.deleteProperty(adapter, 'inTransaction');
		await expect(
			orm.ddl.dropIndex('idx_foo', { concurrently: true }),
		).rejects.toThrow('that implements dropIndex()');
		Reflect.deleteProperty(adapter, 'executeDDL');
		await expect(orm.ddl.dropIndex('idx_foo')).rejects.toThrow(
			'ddl.dropIndex() requires an adapter that implements dropIndex()',
		);
		expect(executeDDL).not.toHaveBeenCalled();
	});

	it('needs dropIndex() only', async () => {
		const { adapter, dropIndex } = makeDDLAdapter();
		Reflect.deleteProperty(adapter, 'executeDDL');
		const orm = createOrmInstance(MODEL, {}, adapter, undefined);
		await orm.ddl.dropIndex('idx_foo');
		expect(dropIndex).toHaveBeenCalledOnce();
	});

	it('names dropIndex() when there is no adapter', async () => {
		const orm = createOrmInstance(MODEL, {}, undefined, undefined);
		await expect(orm.ddl.dropIndex('idx_foo')).rejects.toThrow(
			'ddl.dropIndex() requires an adapter that implements dropIndex()',
		);
	});

	// The table-scoped `.indexes.drop()` refuses this. The global shortcut is the
	// same statement reaching the same database, and it must refuse it too — going
	// there to be told so aborts the transaction the caller was in.
	it('refuses DROP INDEX CONCURRENTLY inside a transaction', async () => {
		const { adapter, executeDDL, dropIndex } = makeDDLAdapter();
		Object.defineProperty(adapter, 'inTransaction', { value: true });
		const orm = createOrmInstance(MODEL, {}, adapter, undefined);

		await expect(
			orm.ddl.dropIndex('idx_foo', { concurrently: true }),
		).rejects.toThrow(
			'DROP INDEX CONCURRENTLY cannot run inside a transaction',
		);
		expect(dropIndex).not.toHaveBeenCalled();
		expect(executeDDL).not.toHaveBeenCalled();
	});

	it('refuses DROP INDEX CONCURRENTLY when adapter omits inTransaction', async () => {
		const { adapter, executeDDL, dropIndex } = makeDDLAdapter();
		Reflect.deleteProperty(adapter, 'inTransaction');
		const orm = createOrmInstance(MODEL, {}, adapter, undefined);

		await expect(
			orm.ddl.dropIndex('idx_foo', { concurrently: true }),
		).rejects.toThrow('inTransaction: boolean');
		expect(dropIndex).not.toHaveBeenCalled();
		expect(executeDDL).not.toHaveBeenCalled();
	});

	// withSchema('tenant') must reach the adapter. Passing only the caller's options
	// leaves PostgreSQL to resolve the bare name through search_path — which, in a
	// multi-tenant database, can drop an index belonging to a different tenant.
	it('passes the ORM schema scope to the adapter', async () => {
		const { adapter, dropIndex } = makeDDLAdapter();
		const orm = createOrmInstance(MODEL, {}, adapter, 'tenant_7');

		await orm.ddl.dropIndex('idx_foo', { ifExists: true });

		expect(dropIndex).toHaveBeenCalledWith(
			'idx_foo',
			'tenant_7',
			{
				ifExists: true,
			},
			undefined,
			MODEL,
		);
	});

	it('ignores a legacy schema option at runtime and keeps ORM scope', async () => {
		const { adapter, dropIndex } = makeDDLAdapter();
		const orm = createOrmInstance(MODEL, {}, adapter, 'tenant_7');

		await orm.ddl.dropIndex('idx_foo', { schema: 'other' } as never);

		expect(dropIndex).toHaveBeenCalledWith(
			'idx_foo',
			'tenant_7',
			undefined,
			undefined,
			MODEL,
		);
	});
});

// -----------------------------------------------------------------------
// storageSize
// -----------------------------------------------------------------------

describe('orm.tables.X.storageSize()', () => {
	type TableDDLProxy = { storageSize(): Promise<number> };
	function getTable(
		adapter: Adapter<unknown> | undefined,
		schemaName?: string,
	): TableDDLProxy {
		const proxy = wrapTablesProxyWithDDL(
			{ users: {} },
			adapter,
			schemaName,
			MODEL,
		) as { users: TableDDLProxy };
		return proxy.users;
	}

	it('delegates to adapter.storageSize with correct args', async () => {
		const { adapter, storageSize } = makeDDLAdapter();
		const result = await getTable(adapter).storageSize();
		expect(storageSize).toHaveBeenCalledWith('users', 'public', MODEL);
		expect(result).toBe(4096);
	});

	it('passes schema to adapter.storageSize', async () => {
		const { adapter, storageSize } = makeDDLAdapter();
		await getTable(adapter, 'tenant_42').storageSize();
		expect(storageSize).toHaveBeenCalledWith('users', 'tenant_42', MODEL);
	});

	it('throws when no adapter', async () => {
		await expect(getTable(undefined).storageSize()).rejects.toThrow(
			'storageSize() requires an adapter',
		);
	});

	it('throws when adapter does not implement storageSize', async () => {
		const { adapter } = makeDDLAdapter();
		Reflect.deleteProperty(adapter, 'storageSize');
		await expect(getTable(adapter).storageSize()).rejects.toThrow(
			'storageSize() requires an adapter that implements storageSize()',
		);
	});
});

describe('ports that write under a live check', () => {
	it('receive the model, and the generators are not used', async () => {
		const { adapter, generateTruncate, generateAlterColumn } = makeDDLAdapter();
		const truncateTable = vi.fn().mockResolvedValue(undefined);
		const alterTableColumn = vi.fn().mockResolvedValue(undefined);
		Object.assign(adapter, { truncateTable, alterTableColumn });
		const { users } = wrapTablesProxyWithDDL(
			{ users: {} },
			adapter,
			undefined,
			MODEL,
		) as { users: TableDDL };
		await users.truncate({ restartIdentity: true });
		await users.alterColumn('email', { setNotNull: true });
		expect(truncateTable).toHaveBeenCalledExactlyOnceWith(
			'users',
			'public',
			{ restartIdentity: true },
			MODEL,
		);
		expect(alterTableColumn).toHaveBeenCalledExactlyOnceWith(
			'users',
			'public',
			'email',
			{ setNotNull: true },
			MODEL,
		);
		expect(generateTruncate).not.toHaveBeenCalled();
		expect(generateAlterColumn).not.toHaveBeenCalled();
	});
});

// -----------------------------------------------------------------------
// exportCsv / importCsv
// -----------------------------------------------------------------------

describe('orm.tables.X.exportCsv() and importCsv()', () => {
	const db = schema({ users: { id: 'integer', body: 'text' } });
	const SOURCE = [new TextEncoder().encode('id\n1\n')];
	const DEFAULTS = { delimiter: ',', quote: '"', nullText: '', header: true };

	function makeTransferAdapter() {
		const file = {
			rowCount: undefined,
			async *[Symbol.asyncIterator]() {
				yield new TextEncoder().encode('id\n1\n');
			},
		};
		const exportCsv = vi.fn().mockReturnValue(file);
		const importCsv = vi.fn().mockResolvedValue(3);
		const adapter: Adapter = {
			...createMockAdapter(),
			exportCsv,
			importCsv,
			withSchema: () => adapter,
		};
		return { adapter, file, exportCsv, importCsv };
	}

	/** The text of an export, read to its end. */
	async function textOf(file: AsyncIterable<Uint8Array>) {
		let text = '';
		for await (const chunk of file) text += new TextDecoder().decode(chunk);
		return text;
	}

	/** What `exportCsv()` throws at the call, and what `importCsv()` rejects with. */
	async function refusals(
		call: {
			exportCsv(): unknown;
			importCsv(): Promise<number>;
		},
		...mentions: string[]
	) {
		let thrown: unknown;
		try {
			call.exportCsv();
		} catch (error) {
			thrown = error;
		}
		// A synchronous throw of importCsv() fails here, outside its promise.
		const promise = call.importCsv();
		const rejected = await promise.then(
			() => undefined,
			(error: unknown) => error,
		);
		for (const [error, name] of [
			[thrown, 'exportCsv'],
			[rejected, 'importCsv'],
		] as const) {
			expect(error).toBeInstanceOf(InvalidOperationError);
			for (const mention of [`Invalid ${name}:`, ...mentions])
				expect((error as Error).message).toContain(mention);
		}
	}

	it('hands the table, the schema, the format and the model to the adapter', async () => {
		const { adapter, file, exportCsv, importCsv } = makeTransferAdapter();
		const orm = createOrm({ schema: db, adapter });
		const options = { delimiter: ';', quote: "'", nullText: 'NULL' };

		expect(orm.tables.users.exportCsv()).toBe(file);
		expect(await orm.tables.users.importCsv(SOURCE, options)).toBe(3);
		const { users } = orm.withSchema('tenant_42').tables;
		users.exportCsv(options);
		await users.importCsv(SOURCE, { header: false });

		const format = { ...options, header: true };
		expect(exportCsv.mock.calls).toEqual([
			['users', 'public', DEFAULTS, db.model],
			['users', 'tenant_42', format, db.model],
		]);
		expect(importCsv.mock.calls).toEqual([
			['users', 'public', SOURCE, format, db.model],
			['users', 'tenant_42', SOURCE, { ...DEFAULTS, header: false }, db.model],
		]);
		expect(exportCsv.mock.calls[0]?.[3]).toBe(db.model);
		expect(importCsv.mock.calls[0]?.[2]).toBe(SOURCE);
		expect(importCsv.mock.calls[0]?.[4]).toBe(db.model);
	});

	it('uses the schema of the adapter when the ORM has none', async () => {
		const { adapter, exportCsv, importCsv } = makeTransferAdapter();
		const orm = createOrm({
			schema: db,
			adapter: { ...adapter, getSchemaName: () => 'app' } as Adapter,
		});
		orm.tables.users.exportCsv();
		await orm.tables.users.importCsv(SOURCE);
		expect(exportCsv.mock.calls[0]?.[1]).toBe('app');
		expect(importCsv.mock.calls[0]?.[1]).toBe('app');
	});

	it('needs an adapter that transfers', async () => {
		const orm = createOrm({ schema: db, adapter: createMockAdapter() });
		await refusals(
			{
				exportCsv: () => orm.tables.users.exportCsv(),
				importCsv: () => orm.tables.users.importCsv(SOURCE),
			},
			'requires an adapter that implements',
		);
	});

	it('refuses an export under a default filter', async () => {
		const { adapter, file, exportCsv, importCsv } = makeTransferAdapter();
		const orm = createOrm({
			schema: schema(
				{ users: { id: 'integer' }, notes: { id: 'integer' } },
				undefined,
				{ defaultFilters: { users: eq('id', 1) } },
			),
			adapter,
		});
		for (const scoped of [orm, orm.withSchema('tenant_42')]) {
			expect(() => scoped.tables.users.exportCsv()).toThrow(
				/^Invalid exportCsv: the table 'users' .*orm\.withoutDefaultFilters\(\)/,
			);
		}
		expect(exportCsv).not.toHaveBeenCalled();

		// The filter concerns this table, its export and this ORM only.
		expect(orm.tables.notes.exportCsv()).toBe(file);
		expect(orm.withoutDefaultFilters().tables.users.exportCsv()).toBe(file);
		expect(await orm.tables.users.importCsv(SOURCE)).toBe(3);
		expect(importCsv).toHaveBeenCalledTimes(1);
	});

	it('refuses a table without columns', async () => {
		const { adapter, exportCsv, importCsv } = makeTransferAdapter();
		const { empty } = createOrm({
			schema: schema({ empty: {} }),
			adapter,
		}).tables;
		await refusals(
			{
				exportCsv: () => empty.exportCsv(),
				importCsv: () => empty.importCsv(SOURCE),
			},
			"the table 'empty'",
		);
		expect(exportCsv).not.toHaveBeenCalled();
		expect(importCsv).not.toHaveBeenCalled();
	});

	it.each<[keyof CsvOptions, unknown, CsvOptions?]>([
		...['', ';;', 'é', '\n', '\r', '\0', '.', '\\', '"'].map(
			(value) => ['delimiter', value] as [keyof CsvOptions, unknown],
		),
		['delimiter', "'", { quote: "'" }],
		['delimiter', [';']],
		['delimiter', 1],
		['delimiter', null],
		...['', "''", 'é', '\n', '\r', '\0', '\\'].map(
			(value) => ['quote', value] as [keyof CsvOptions, unknown],
		),
		['quote', ["'"]],
		['quote', 1],
		['quote', null],
		...['a,b', 'a"b', '\n', '\r', '\0', 'é', '\\.'].map(
			(value) => ['nullText', value] as [keyof CsvOptions, unknown],
		),
		['nullText', 'a;b', { delimiter: ';' }],
		['nullText', "a'b", { quote: "'" }],
		['nullText', ['NULL']],
		['nullText', 0],
		['nullText', null],
		...['no', '', 0, 1, null].map(
			(value) => ['header', value] as [keyof CsvOptions, unknown],
		),
	])(
		'refuses a format that it cannot write: %s %j',
		async (option, value, others) => {
			const { adapter, exportCsv, importCsv } = makeTransferAdapter();
			const { users } = createOrm({ schema: db, adapter }).tables;
			const options = { ...others, [option]: value } as CsvOptions;
			await refusals(
				{
					exportCsv: () => users.exportCsv(options),
					importCsv: () => users.importCsv(SOURCE, options),
				},
				`the option ${option} `,
			);
			expect(exportCsv).not.toHaveBeenCalled();
			expect(importCsv).not.toHaveBeenCalled();
		},
	);

	it.each([[null], [';'], [1], [[]]])(
		'refuses a format that it cannot write: options %j',
		async (options) => {
			const { adapter } = makeTransferAdapter();
			const { users } = createOrm({ schema: db, adapter }).tables;
			await refusals(
				{
					exportCsv: () => users.exportCsv(options as never),
					importCsv: () => users.importCsv(SOURCE, options as never),
				},
				'the options must be',
			);
		},
	);

	it.each<[string, () => object]>([
		['a name', () => ({ header: true, delimeter: ';' })],
		['a symbol', () => ({ header: true, [Symbol('delimeter')]: ';' })],
		[
			'a name that is not enumerable',
			() =>
				Object.defineProperty({ header: true }, 'delimeter', { value: ';' }),
		],
	])('refuses an option that it does not know: %s', async (_, make) => {
		const { adapter, exportCsv, importCsv } = makeTransferAdapter();
		const { users } = createOrm({ schema: db, adapter }).tables;
		const options = make() as CsvOptions;
		await refusals(
			{
				exportCsv: () => users.exportCsv(options),
				importCsv: () => users.importCsv(SOURCE, options),
			},
			'delimeter',
		);
		expect(exportCsv).not.toHaveBeenCalled();
		expect(importCsv).not.toHaveBeenCalled();
	});

	it('reads the options once, and keeps them when they change later', async () => {
		const { adapter, exportCsv, importCsv } = makeTransferAdapter();
		const { users } = createOrm({ schema: db, adapter }).tables;
		const options = {
			delimiter: ';',
			quote: "'",
			nullText: 'N',
			header: false,
		};
		const expected = { ...options };
		const reads: (string | symbol)[] = [];
		const given = new Proxy(options, {
			get(target, key) {
				reads.push(key);
				return Reflect.get(target, key);
			},
		});
		const once = ['delimiter', 'header', 'nullText', 'quote'];
		const file = users.exportCsv(given);
		expect(reads.splice(0).sort()).toEqual(once);
		const imported = users.importCsv(SOURCE, given);
		expect(reads.splice(0).sort()).toEqual(once);
		Object.assign(options, {
			delimiter: 'é',
			quote: '|',
			nullText: '-',
			header: true,
		});
		await imported;
		// Read after the change, which must not reach the adapter at that time.
		expect(await textOf(file)).toBe('id\n1\n');
		expect(exportCsv.mock.calls.map((call) => call[2])).toEqual([expected]);
		expect(importCsv.mock.calls.map((call) => call[3])).toEqual([expected]);
		expect(reads).toEqual([]);
	});

	it.each(['exportCsv', 'importCsv'] as const)(
		'hides a column and a derived relation named %s on orm.tables only',
		(name) => {
			const hidden = schema({
				owners: { id: 'integer' },
				reports: { id: 'integer', [name]: 'boolean' },
				files: { id: 'integer', [`${name}Id`]: ref('owners') },
			});
			expect(hidden.model.getRelation(`files.${name}`)?.target).toBe('owners');
			const { reports, files } = hidden.tables as Record<string, any>;
			expect(reports[name][COLUMN_META]).toBe(name);
			expect(files[name][RELATION_META].target).toBe('owners');

			const { adapter } = makeTransferAdapter();
			const { tables } = createOrm({ schema: hidden, adapter });
			expect(tables.reports[name]).toBeTypeOf('function');
			expect(tables.files[name]).toBeTypeOf('function');
		},
	);

	it('calls no hook', async () => {
		const { adapter, exportCsv, importCsv } = makeTransferAdapter();
		const compiled = { sql: 'SELECT 1', parameters: [] };
		Object.assign(adapter, {
			compile: () => compiled,
			compileInsert: () => compiled,
			execute: async () => [],
			executeWithMeta: async () => ({ rows: [], rowCount: 0 }),
		});
		const called: string[] = [];
		const record =
			(name: string) =>
			<T>(context: T, result?: unknown) => {
				called.push(name);
				return (name.startsWith('after') ? result : context) as T;
			};
		const hooks = createHookManager()
			.beforeQuery(record('beforeQuery') as never)
			.afterQuery(record('afterQuery') as never)
			.beforeMutation(record('beforeMutation') as never)
			.afterMutation(record('afterMutation') as never);
		const orm = createOrm({ schema: db, adapter, hooks });

		expect(await textOf(orm.tables.users.exportCsv())).toBe('id\n1\n');
		await orm.tables.users.importCsv(SOURCE);
		expect(exportCsv).toHaveBeenCalledTimes(1);
		expect(importCsv).toHaveBeenCalledTimes(1);
		expect(called).toEqual([]);

		await orm.select('users').execute();
		expect(called).toEqual(['beforeQuery', 'afterQuery']);
		called.length = 0;
		await orm.insert('users').values({ id: 1, body: 'a' }).execute();
		expect(called).toEqual(['beforeMutation', 'afterMutation']);
	});
});
