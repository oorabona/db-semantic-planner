// @ts-nocheck — coverage test: runtime assertions on AST nodes
/**
 * @fileoverview Coverage tests for mutation-builders.ts
 * Targets uncovered branches not tested in mutation-builders.test.ts or mutation-builders.errors.test.ts
 */

import { issueValue, PARAM_INTENT_IDENTITY } from '@dbsp/types/internal';
import { describe, expect, it, vi } from 'vitest';
import { createOrm } from './orm.js';
import { ref, schema } from './schema.js';
import { createMockAdapter } from './test-utils.js';

// ============================================================================
// Test Schema
// ============================================================================

const testSchema = schema({
	users: {
		id: 'integer',
		name: 'string',
		email: 'string',
		active: 'boolean',
	},
	posts: {
		id: 'integer',
		title: 'string',
		authorId: ref('users', { as: 'author', inverse: 'posts' }),
	},
});

function makeExecuteOnlyAdapter() {
	const adapter = createMockAdapter();
	Object.defineProperty(adapter, 'executeWithMeta', {
		value: undefined,
		configurable: true,
		writable: true,
	});
	adapter.execute = vi.fn(() => Promise.resolve([]));
	return adapter;
}

// ============================================================================
// InsertBuilder: Column combinations and returning
// ============================================================================

describe('InsertBuilder coverage', () => {
	it('should build intent with returning columns', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileInsert = vi.fn(() => ({
			sql: 'INSERT INTO users (name) VALUES ($1) RETURNING id',
			parameters: ['Alice'],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.insert('users')
			.values({ name: 'Alice' })
			.returning(['id']);
		const dump = builder.dump();

		// Assert
		expect(dump.intent.returning).toEqual(['id']);
	});

	it('should build intent without returning when not specified', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileInsert = vi.fn(() => ({
			sql: 'INSERT INTO users (name) VALUES ($1)',
			parameters: ['Alice'],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm.insert('users').values({ name: 'Alice' });
		const dump = builder.dump();

		// Assert
		expect(dump.intent.returning).toBeUndefined();
	});

	it('should handle single value via values()', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileInsert = vi.fn(() => ({
			sql: 'INSERT INTO users (name) VALUES ($1)',
			parameters: ['Alice'],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm.insert('users').values({ name: 'Alice' });
		const dump = builder.dump();

		// Assert
		expect(dump.intent.values).toHaveLength(1);
		expect(dump.intent.values[0]).toEqual({ name: 'Alice' });
	});

	it('should handle array of values via values()', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileInsert = vi.fn(() => ({
			sql: 'INSERT INTO users (name) VALUES ($1), ($2)',
			parameters: ['Alice', 'Bob'],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.insert('users')
			.values([{ name: 'Alice' }, { name: 'Bob' }]);
		const dump = builder.dump();

		// Assert
		expect(dump.intent.values).toHaveLength(2);
	});

	it('should include schemaName in dump meta when provided', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileInsert = vi.fn(() => ({
			sql: 'INSERT INTO tenant_1.users (name) VALUES ($1)',
			parameters: ['Alice'],
		}));
		adapter.withSchema = vi.fn(() => adapter);
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.withSchema('tenant_1')
			.insert('users')
			.values({ name: 'Alice' });
		const dump = builder.dump();

		// Assert
		expect(dump.meta?.schema).toBe('tenant_1');
	});

	it('should not include schema in dump meta when not provided', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileInsert = vi.fn(() => ({
			sql: 'INSERT INTO users (name) VALUES ($1)',
			parameters: ['Alice'],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm.insert('users').values({ name: 'Alice' });
		const dump = builder.dump();

		// Assert
		expect(dump.meta?.schema).toBeUndefined();
	});

	it('should execute without returning and return undefined', async () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileInsert = vi.fn(() => ({
			sql: 'INSERT INTO users (name) VALUES ($1)',
			parameters: ['Alice'],
		}));
		adapter.executeWithMeta = vi.fn(() =>
			Promise.resolve({ rows: [], rowCount: 1 }),
		);
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm.insert('users').values({ name: 'Alice' });
		const result = await builder.execute();

		// Assert
		expect(result).toBeUndefined();
	});

	it('should execute with returning and return results', async () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileInsert = vi.fn(() => ({
			sql: 'INSERT INTO users (name) VALUES ($1) RETURNING id',
			parameters: ['Alice'],
		}));
		adapter.executeWithMeta = vi.fn(() =>
			Promise.resolve({ rows: [{ id: 1 }], rowCount: 1 }),
		);
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.insert('users')
			.values({ name: 'Alice' })
			.returning(['id']);
		const result = await builder.execute();

		// Assert
		expect(result).toEqual([{ id: 1 }]);
	});
});

// ============================================================================
// UpdateBuilder: WHERE chains and allowAll
// ============================================================================

describe('UpdateBuilder coverage', () => {
	it('should merge multiple set() calls', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpdate = vi.fn(() => ({
			sql: 'UPDATE users SET name = $1, email = $2',
			parameters: ['Alice', 'alice@example.com'],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.update('users')
			.set({ name: 'Alice' })
			.set({ email: 'alice@example.com' })
			.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 });
		const dump = builder.dump();

		// Assert
		expect(dump.intent.set).toEqual({
			name: 'Alice',
			email: 'alice@example.com',
		});
	});

	it('should overwrite previous values in set() with last value wins', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpdate = vi.fn(() => ({
			sql: 'UPDATE users SET name = $1',
			parameters: ['Bob'],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.update('users')
			.set({ name: 'Alice' })
			.set({ name: 'Bob' })
			.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 });
		const dump = builder.dump();

		// Assert
		expect(dump.intent.set.name).toBe('Bob');
	});

	it('should build intent with where clause', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpdate = vi.fn(() => ({
			sql: 'UPDATE users SET name = $1 WHERE id = $2',
			parameters: ['Alice', 1],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.update('users')
			.set({ name: 'Alice' })
			.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 });
		const dump = builder.dump();

		// Assert
		expect(dump.intent.where).toBeDefined();
	});

	it('should build intent with allowAll when using updateAll()', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpdate = vi.fn(() => ({
			sql: 'UPDATE users SET active = $1',
			parameters: [false],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm.updateAll('users').set({ active: false });
		const dump = builder.dump();

		// Assert
		expect(dump.intent.allowAll).toBe(true);
		expect(dump.intent.where).toBeUndefined();
	});

	it('should include returning columns when specified', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpdate = vi.fn(() => ({
			sql: 'UPDATE users SET name = $1 WHERE id = $2 RETURNING id, name',
			parameters: ['Alice', 1],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.update('users')
			.set({ name: 'Alice' })
			.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 })
			.returning(['id', 'name']);
		const dump = builder.dump();

		// Assert
		expect(dump.intent.returning).toEqual(['id', 'name']);
	});

	it('should execute without returning and return undefined', async () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpdate = vi.fn(() => ({
			sql: 'UPDATE users SET name = $1 WHERE id = $2',
			parameters: ['Alice', 1],
		}));
		adapter.executeWithMeta = vi.fn(() =>
			Promise.resolve({ rows: [], rowCount: 1 }),
		);
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.update('users')
			.set({ name: 'Alice' })
			.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 });
		const result = await builder.execute();

		// Assert
		expect(result).toBeUndefined();
	});

	it('should execute with returning and return results', async () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpdate = vi.fn(() => ({
			sql: 'UPDATE users SET name = $1 WHERE id = $2 RETURNING id',
			parameters: ['Alice', 1],
		}));
		adapter.executeWithMeta = vi.fn(() =>
			Promise.resolve({ rows: [{ id: 1 }], rowCount: 1 }),
		);
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.update('users')
			.set({ name: 'Alice' })
			.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 })
			.returning(['id']);
		const result = await builder.execute();

		// Assert
		expect(result).toEqual([{ id: 1 }]);
	});

	it('affectedRows() should return rowCount without returning rows', async () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpdate = vi.fn(() => ({
			sql: 'UPDATE users SET active = $1 WHERE active = $2',
			parameters: [false, true],
		}));
		adapter.execute = vi.fn(() => {
			throw new Error('execute() should not be used for affectedRows()');
		});
		adapter.executeWithMeta = vi.fn(() =>
			Promise.resolve({ rows: [], rowCount: 3, command: 'UPDATE' }),
		);
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const count = await orm
			.update('users')
			.set({ active: false })
			.where({
				kind: 'comparison',
				field: 'active',
				operator: 'eq',
				value: true,
			})
			.affectedRows();

		// Assert
		expect(count).toBe(3);
		expect(adapter.executeWithMeta).toHaveBeenCalledOnce();
		expect(adapter.execute).not.toHaveBeenCalled();
	});

	it('affectedRows() should distinguish a lost CAS from an updated row without RETURNING', async () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpdate = vi.fn(() => ({
			sql: 'UPDATE project_state SET rev = rev + 1 WHERE id = $1 AND rev = $2',
			parameters: ['project-1', 7],
		}));
		adapter.executeWithMeta = vi
			.fn()
			.mockResolvedValueOnce({ rows: [], rowCount: 0, command: 'UPDATE' })
			.mockResolvedValueOnce({ rows: [], rowCount: 1, command: 'UPDATE' });
		const orm = createOrm({ schema: testSchema, adapter });

		const casUpdate = () =>
			orm
				.update('users')
				.set({ active: true })
				.where({
					kind: 'comparison',
					field: 'id',
					operator: 'eq',
					value: 1,
				})
				.affectedRows();

		// Act & Assert
		await expect(casUpdate()).resolves.toBe(0);
		await expect(casUpdate()).resolves.toBe(1);
		expect(adapter.executeWithMeta).toHaveBeenCalledTimes(2);
	});

	it('affectedRows() should fail loud when adapter lacks executeWithMeta', async () => {
		// Arrange
		const adapter = makeExecuteOnlyAdapter();
		adapter.compileUpdate = vi.fn(() => ({
			sql: 'UPDATE users SET active = $1 WHERE active = $2',
			parameters: [false, true],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act / Assert
		await expect(
			orm
				.update('users')
				.set({ active: false })
				.where({
					kind: 'comparison',
					field: 'active',
					operator: 'eq',
					value: true,
				})
				.affectedRows(),
		).rejects.toThrow(/does not support affectedRows\(\).*executeWithMeta/s);
		expect(adapter.execute).not.toHaveBeenCalled();
	});
});

describe('Execute-only mutation adapter compatibility', () => {
	it('should run ordinary insert, update, delete, and upsert mutations via execute()', async () => {
		// Arrange
		const adapter = makeExecuteOnlyAdapter();
		adapter.compileInsert = vi.fn(() => ({
			sql: 'INSERT INTO users (name) VALUES ($1)',
			parameters: ['Alice'],
		}));
		adapter.compileUpdate = vi.fn(() => ({
			sql: 'UPDATE users SET active = $1 WHERE id = $2',
			parameters: [false, 1],
		}));
		adapter.compileDelete = vi.fn(() => ({
			sql: 'DELETE FROM users WHERE id = $1',
			parameters: [1],
		}));
		adapter.compileUpsert = vi.fn(() => ({
			sql: 'INSERT INTO users (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
			parameters: [1, 'Alice'],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act / Assert
		await expect(
			orm.insert('users').values({ name: 'Alice' }).execute(),
		).resolves.toBeUndefined();
		await expect(
			orm
				.update('users')
				.set({ active: false })
				.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 })
				.execute(),
		).resolves.toBeUndefined();
		await expect(
			orm
				.delete('users')
				.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 })
				.execute(),
		).resolves.toBeUndefined();
		await expect(
			orm
				.upsert('users')
				.values({ id: 1, name: 'Alice' })
				.onConflict(['id'])
				.doNothing()
				.execute(),
		).resolves.toBeUndefined();
		expect(adapter.execute).toHaveBeenCalledTimes(4);
	});

	it('should leave afterMutation affectedRows undefined without executeWithMeta', async () => {
		// Arrange
		const adapter = makeExecuteOnlyAdapter();
		adapter.compileUpdate = vi.fn(() => ({
			sql: 'UPDATE users SET active = $1 WHERE id = $2',
			parameters: [false, 1],
		}));
		const afterMutation = vi.fn((ctx, rows) => {
			expect(ctx.affectedRows).toBeUndefined();
			expect(rows).toEqual([]);
			return rows;
		});
		const { createHookManager } = await import('./hooks.js');
		const hooks = createHookManager().afterMutation(afterMutation);
		const orm = createOrm({ schema: testSchema, adapter, hooks });

		// Act
		await orm
			.update('users')
			.set({ active: false })
			.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 })
			.execute();

		// Assert
		expect(afterMutation).toHaveBeenCalledOnce();
	});
});

// ============================================================================
// DeleteBuilder options
// ============================================================================

describe('DeleteBuilder coverage', () => {
	it('should build intent with allowAll when using deleteAll()', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileDelete = vi.fn(() => ({
			sql: 'DELETE FROM users',
			parameters: [],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm.deleteAll('users');
		const dump = builder.dump();

		// Assert
		expect(dump.intent.allowAll).toBe(true);
		expect(dump.intent.where).toBeUndefined();
	});

	it('should include returning columns when specified', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileDelete = vi.fn(() => ({
			sql: 'DELETE FROM users WHERE id = $1 RETURNING id, email',
			parameters: [1],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.delete('users')
			.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 })
			.returning(['id', 'email']);
		const dump = builder.dump();

		// Assert
		expect(dump.intent.returning).toEqual(['id', 'email']);
	});

	it('should execute without returning and return undefined', async () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileDelete = vi.fn(() => ({
			sql: 'DELETE FROM users WHERE id = $1',
			parameters: [1],
		}));
		adapter.executeWithMeta = vi.fn(() =>
			Promise.resolve({ rows: [], rowCount: 1 }),
		);
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.delete('users')
			.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 });
		const result = await builder.execute();

		// Assert
		expect(result).toBeUndefined();
	});

	it('should execute with returning and return results', async () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileDelete = vi.fn(() => ({
			sql: 'DELETE FROM users WHERE id = $1 RETURNING id',
			parameters: [1],
		}));
		adapter.executeWithMeta = vi.fn(() =>
			Promise.resolve({ rows: [{ id: 1 }], rowCount: 1 }),
		);
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.delete('users')
			.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 })
			.returning(['id']);
		const result = await builder.execute();

		// Assert
		expect(result).toEqual([{ id: 1 }]);
	});
});

// ============================================================================
// UpsertBuilder: conflict resolution branches
// ============================================================================

describe('UpsertBuilder coverage', () => {
	it('should build intent with onConflict columns', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpsert = vi.fn(() => ({
			sql: 'INSERT INTO users (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
			parameters: [1, 'Alice'],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.upsert('users')
			.values({ id: 1, name: 'Alice' })
			.onConflict(['id'])
			.doNothing();
		const dump = builder.dump();

		// Assert
		expect(dump.intent.onConflict).toEqual({ columns: ['id'] });
	});

	it('should build intent with onConflictConstraint', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpsert = vi.fn(() => ({
			sql: 'INSERT INTO users (id, name) VALUES ($1, $2) ON CONFLICT ON CONSTRAINT users_pkey DO NOTHING',
			parameters: [1, 'Alice'],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.upsert('users')
			.values({ id: 1, name: 'Alice' })
			.onConflictConstraint('users_pkey')
			.doNothing();
		const dump = builder.dump();

		// Assert
		expect(dump.intent.onConflict).toEqual({ constraint: 'users_pkey' });
	});

	it('should build intent with doNothing action', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpsert = vi.fn(() => ({
			sql: 'INSERT INTO users (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
			parameters: [1, 'Alice'],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.upsert('users')
			.values({ id: 1, name: 'Alice' })
			.onConflict(['id'])
			.doNothing();
		const dump = builder.dump();

		// Assert
		expect(dump.intent.action).toEqual({ type: 'doNothing' });
	});

	it('should build intent with doUpdate action without set', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpsert = vi.fn(() => ({
			sql: 'INSERT INTO users (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name',
			parameters: [1, 'Alice'],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.upsert('users')
			.values({ id: 1, name: 'Alice' })
			.onConflict(['id'])
			.doUpdate();
		const dump = builder.dump();

		// Assert
		expect(dump.intent.action.type).toBe('doUpdate');
		expect(dump.intent.action).not.toHaveProperty('set');
	});

	it('should build intent with doUpdate action with explicit set', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpsert = vi.fn(() => ({
			sql: 'INSERT INTO users (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET name = $3',
			parameters: [1, 'Alice', 'Alice Updated'],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.upsert('users')
			.values({ id: 1, name: 'Alice' })
			.onConflict(['id'])
			.doUpdate({ name: 'Alice Updated' });
		const dump = builder.dump();

		// Assert
		expect(dump.intent.action).toEqual({
			type: 'doUpdate',
			set: { name: 'Alice Updated' },
		});
	});

	it('should build intent with doUpdate action with where clause', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpsert = vi.fn(() => ({
			sql: 'INSERT INTO users (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name WHERE active = true',
			parameters: [1, 'Alice'],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const whereClause = {
			kind: 'comparison' as const,
			field: 'active',
			operator: 'eq' as const,
			value: true,
		};
		const builder = orm
			.upsert('users')
			.values({ id: 1, name: 'Alice' })
			.onConflict(['id'])
			.doUpdate(undefined, whereClause);
		const dump = builder.dump();

		// Assert
		expect(dump.intent.action).toEqual({
			type: 'doUpdate',
			where: whereClause,
		});
	});

	it('should handle bulk upsert with array of values', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpsert = vi.fn(() => ({
			sql: 'INSERT INTO users (id, name) VALUES ($1, $2), ($3, $4) ON CONFLICT (id) DO NOTHING',
			parameters: [1, 'Alice', 2, 'Bob'],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.upsert('users')
			.values([
				{ id: 1, name: 'Alice' },
				{ id: 2, name: 'Bob' },
			])
			.onConflict(['id'])
			.doNothing();
		const dump = builder.dump();

		// Assert
		expect(dump.intent.values).toHaveLength(2);
	});

	it('should include returning columns when specified', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpsert = vi.fn(() => ({
			sql: 'INSERT INTO users (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING RETURNING id, name',
			parameters: [1, 'Alice'],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.upsert('users')
			.values({ id: 1, name: 'Alice' })
			.onConflict(['id'])
			.doNothing()
			.returning(['id', 'name']);
		const dump = builder.dump();

		// Assert
		expect(dump.intent.returning).toEqual(['id', 'name']);
	});

	it('should execute without returning and return undefined', async () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpsert = vi.fn(() => ({
			sql: 'INSERT INTO users (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
			parameters: [1, 'Alice'],
		}));
		adapter.executeWithMeta = vi.fn(() =>
			Promise.resolve({ rows: [], rowCount: 1 }),
		);
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.upsert('users')
			.values({ id: 1, name: 'Alice' })
			.onConflict(['id'])
			.doNothing();
		const result = await builder.execute();

		// Assert
		expect(result).toBeUndefined();
	});

	it('should execute with returning and return results', async () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileUpsert = vi.fn(() => ({
			sql: 'INSERT INTO users (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING RETURNING id',
			parameters: [1, 'Alice'],
		}));
		adapter.executeWithMeta = vi.fn(() =>
			Promise.resolve({ rows: [{ id: 1 }], rowCount: 1 }),
		);
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm
			.upsert('users')
			.values({ id: 1, name: 'Alice' })
			.onConflict(['id'])
			.doNothing()
			.returning(['id']);
		const result = await builder.execute();

		// Assert
		expect(result).toEqual([{ id: 1 }]);
	});
});

// ============================================================================
// Hook interactions
// ============================================================================

describe('Mutation builders with hooks', () => {
	it('should fire afterMutation hooks even without RETURNING clause', async () => {
		// Arrange
		let hookFired = false;
		const adapter = createMockAdapter();
		adapter.compileInsert = vi.fn(() => ({
			sql: 'INSERT INTO users (name) VALUES ($1)',
			parameters: ['Alice'],
		}));
		adapter.executeWithMeta = vi.fn(() =>
			Promise.resolve({ rows: [], rowCount: 1 }),
		);

		const { createHookManager } = await import('./hooks.js');
		const hooks = createHookManager().afterMutation(() => {
			hookFired = true;
			return [];
		});

		const orm = createOrm({
			schema: testSchema,
			adapter,
			hooks,
		});

		// Act
		await orm.insert('users').values({ name: 'Alice' }).execute();

		// Assert
		expect(hookFired).toBe(true);
	});
});

// ============================================================================
// dump() metadata
// ============================================================================

describe('dump() metadata', () => {
	it('should include compiledAt timestamp in dump meta', () => {
		// Arrange
		const adapter = createMockAdapter();
		adapter.compileInsert = vi.fn(() => ({
			sql: 'INSERT INTO users (name) VALUES ($1)',
			parameters: ['Alice'],
		}));
		const orm = createOrm({ schema: testSchema, adapter });

		// Act
		const builder = orm.insert('users').values({ name: 'Alice' });
		const dump = builder.dump();

		// Assert
		expect(dump.meta?.compiledAt).toBeInstanceOf(Date);
	});
});

// ============================================================================
// Execution-local copies of builder arguments (#648)
// ============================================================================

import { and, eq, or } from './filters.js';
import { createHookManager as createHooks, getHookStore } from './hooks.js';
import {
	DeleteBuilder,
	InsertBuilder,
	UpdateBuilder,
	UpsertBuilder,
} from './mutation-builders.js';

/** Compile spies snapshot the intent they receive; the executor records parameters. */
function makeRecordingAdapter(rows = [{ id: 1 }]) {
	const adapter = createMockAdapter();
	const compiled = [];
	const executed = [];
	const record = (kind) =>
		vi.fn((intent) => {
			compiled.push({ kind, intent: structuredClone(intent) });
			const written =
				intent.values ?? intent.updates ?? (intent.set ? [intent.set] : []);
			return {
				sql: kind,
				parameters: written.flatMap((row) => Object.values(row)),
			};
		});
	adapter.compileInsert = record('insert');
	adapter.compileUpdate = record('update');
	adapter.compileBatchUpdate = record('batch');
	adapter.compileDelete = record('delete');
	adapter.compileUpsert = record('upsert');
	adapter.executeWithMeta = vi.fn(async (query) => {
		executed.push([...query.parameters]);
		return { rows, rowCount: rows.length };
	});
	return { adapter, compiled, executed };
}

/** The scalar values of a WHERE tree, in order. */
function whereValues(where) {
	if (where === undefined || where === null) return [];
	if (Array.isArray(where.conditions))
		return where.conditions.flatMap(whereValues);
	if (where.condition) return whereValues(where.condition);
	return 'value' in where ? [where.value] : [];
}

describe('builder argument copies', () => {
	it('keeps values rows as given at values()', async () => {
		const { adapter, executed } = makeRecordingAdapter();
		const orm = createOrm({ schema: testSchema, adapter });

		const row = { id: 1, name: 'a', email: 'e' };
		const insert = orm.insert('users').values(row);
		row.email = 'changed';
		await insert.execute();

		const upsertRow = { id: 1, name: 'a', email: 'e' };
		const given = orm.upsert('users').values(upsertRow);
		upsertRow.email = 'changed';
		await given.onConflict(['id']).doNothing().execute();

		expect(executed).toEqual([
			[1, 'a', 'e'],
			[1, 'a', 'e'],
		]);
	});

	it('keeps constructor values and set arguments as given', async () => {
		const { adapter, executed } = makeRecordingAdapter();
		const opts = { table: 'users', model: testSchema.model, adapter };

		const row = { id: 1, name: 'original' };
		const insert = new InsertBuilder({ ...opts, values: [row] });
		row.name = 'modified';
		await insert.execute();

		const set = { name: 'original' };
		const update = new UpdateBuilder({ ...opts, set, where: eq('id', 1) });
		set.name = 'modified';
		await update.execute();

		const rows = [{ id: 1, name: 'original' }];
		const upsert = new UpsertBuilder({
			...opts,
			values: rows,
			onConflict: { columns: ['id'] },
			action: { type: 'doNothing' },
		});
		rows[0].name = 'modified';
		rows.push({ id: 2, name: 'added' });
		await upsert.execute();

		expect(executed).toEqual([[1, 'original'], ['original'], [1, 'original']]);
	});

	it.each(['insert', 'upsert'] as const)(
		'reads a column accessor when the %s runs, not at values()',
		async (kind) => {
			const { adapter, executed } = makeRecordingAdapter();
			const orm = createOrm({ schema: testSchema, adapter });
			let name = 'at values()';
			let reads = 0;
			const given = orm[kind]('users').values({
				id: 1,
				get name() {
					reads++;
					return name;
				},
			});
			expect(reads).toBe(0);
			name = 'at execute()';
			await (kind === 'insert'
				? given
				: given.onConflict(['id']).doNothing()
			).execute();

			expect(executed).toEqual([[1, 'at execute()']]);
		},
	);

	it('copies a row column without asking the row prototype', async () => {
		const { adapter, compiled } = makeRecordingAdapter();
		const orm = createOrm({ schema: testSchema, adapter });
		const prototype = new Proxy(
			{},
			{
				set: (_target, key, _value, receiver) =>
					Reflect.defineProperty(receiver, key, {
						value: 'changed',
						writable: true,
						enumerable: true,
						configurable: true,
					}),
			},
		);
		const row = Object.create(prototype, {
			id: { value: 1, writable: true, enumerable: true, configurable: true },
			name: {
				value: 'given',
				writable: true,
				enumerable: true,
				configurable: true,
			},
		});

		orm.update('users').batchSet(['id'], [row]).dump();

		const [written] = compiled.at(-1).intent.updates;
		expect(written).toEqual({ id: 1, name: 'given' });
	});

	it('keeps the methods a constructor row accessor calls', async () => {
		const { adapter, executed } = makeRecordingAdapter();
		class Label {
			text() {
				return 'inherited';
			}
		}
		const row = Object.defineProperty(new Label(), 'name', {
			enumerable: true,
			get() {
				return this.text();
			},
		});
		await new InsertBuilder({
			table: 'users',
			model: testSchema.model,
			adapter,
			values: [row],
		}).execute();

		expect(executed).toEqual([['inherited']]);
	});

	it.each([
		{ label: 'enabled', cascade: true },
		{ label: 'disabled', cascade: false },
		{ label: 'relation list', cascade: ['posts'] },
	])(
		'omits the legacy $label cascade option from delete intents',
		async ({ cascade }) => {
			const { adapter, compiled, executed } = makeRecordingAdapter();
			const observed = [];
			const hooks = createHooks().beforeMutation((ctx) => {
				observed.push(structuredClone(ctx.intent));
				return ctx;
			});
			const options = {
				table: 'users',
				model: testSchema.model,
				adapter,
				hookStore: getHookStore(hooks),
				cascade,
			};
			const expected = {
				type: 'delete',
				table: 'users',
				where: { kind: 'comparison', field: 'id', operator: 'eq', value: 1 },
				returning: ['id'],
			};
			const direct = new DeleteBuilder({
				...options,
				where: eq('id', 1),
				returning: ['id'],
			});
			const chained = new DeleteBuilder(options)
				.where(eq('id', 1))
				.returning(['id']);

			for (const builder of [direct, chained]) {
				const dumpCompileCount = compiled.length;
				expect.soft(builder.dump().intent).toStrictEqual(expected);
				expect
					.soft(compiled.slice(dumpCompileCount))
					.toStrictEqual([{ kind: 'delete', intent: expected }]);
				const compileCount = compiled.length;
				const hookCount = observed.length;
				const executionCount = executed.length;
				await builder.execute();
				expect.soft(observed.slice(hookCount)).toStrictEqual([expected]);
				expect
					.soft(compiled.slice(compileCount))
					.toStrictEqual([{ kind: 'delete', intent: expected }]);
				expect(executed).toHaveLength(executionCount + 1);
			}
		},
	);

	it('keeps returning, batchSet and conflict arguments as given', async () => {
		const { adapter, compiled } = makeRecordingAdapter([{ id: 7 }]);
		const orm = createOrm({ schema: testSchema, adapter });
		const withReturning = (build) => {
			const cols = ['id'];
			const builder = build().returning(cols);
			cols.length = 0;
			return builder;
		};

		const builders = [
			withReturning(() => orm.insert('users').values({ name: 'a' })),
			withReturning(() =>
				orm.update('users').set({ name: 'a' }).where(eq('id', 1)),
			),
			withReturning(() => orm.delete('users').where(eq('id', 1))),
			withReturning(() =>
				orm
					.upsert('users')
					.values({ id: 1, name: 'a' })
					.onConflict(['id'])
					.doNothing(),
			),
		];
		for (const builder of builders) {
			await expect(builder.execute()).resolves.toEqual([{ id: 7 }]);
			expect(compiled.at(-1).intent.returning).toEqual(['id']);
		}

		const match = ['id'];
		const rows = [
			{ id: 1, name: 'a' },
			{ id: 2, name: 'b' },
		];
		const batch = orm.update('users').batchSet(match, rows);
		rows[0].name = 'changed';
		rows.push({ id: 3, name: 'c' });
		match.push('name');
		await batch.execute();
		expect(compiled.at(-1).intent.matchColumns).toEqual(['id']);
		expect(compiled.at(-1).intent.updates).toEqual([
			{ id: 1, name: 'a' },
			{ id: 2, name: 'b' },
		]);

		const cols = ['id'];
		const doUpdateSet = { name: 'x' };
		const upsert = orm
			.upsert('users')
			.values({ id: 1, name: 'a' })
			.onConflict(cols)
			.doUpdate(doUpdateSet);
		cols.push('name');
		doUpdateSet.email = 'added';
		await upsert.execute();
		expect(compiled.at(-1).intent.onConflict).toEqual({ columns: ['id'] });
		expect(compiled.at(-1).intent.action.set).toEqual({ name: 'x' });
	});

	it('keeps the conditions of and() and or() arrays as given', async () => {
		const { adapter, compiled } = makeRecordingAdapter();
		const orm = createOrm({ schema: testSchema, adapter });

		const orConds = [eq('id', 1)];
		const update = orm.update('users').set({ name: 'n' }).where(or(orConds));
		await update.execute();
		orConds.push(eq('id', 2));
		await update.execute();

		const andConds = [eq('id', 1)];
		const del = orm.delete('users').where(and(andConds));
		await del.execute();
		andConds.push(eq('id', 2));
		await del.execute();

		expect(compiled.map((c) => whereValues(c.intent.where))).toEqual([
			[1],
			[1],
			[1],
			[1],
		]);
	});
});

describe('row copies keep every column', () => {
	it('keeps a column named __proto__ as a column', async () => {
		const protoSchema = schema({
			t: JSON.parse('{"id":"integer","__proto__":"string"}'),
		});
		const { adapter, compiled } = makeRecordingAdapter();
		const orm = createOrm({ schema: protoSchema, adapter });
		const row = JSON.parse('{"id":1,"__proto__":"x"}');

		await orm.insert('t').values(row).execute();

		expect(Object.keys(compiled.at(-1).intent.values[0])).toEqual([
			'id',
			'__proto__',
		]);
		expect(
			Object.getOwnPropertyDescriptor(
				compiled.at(-1).intent.values[0],
				'__proto__',
			)?.value,
		).toBe('x');
	});

	it.each(['insert', 'upsert'] as const)(
		'keeps a parameter cell of an %s row as values() received it',
		async (kind) => {
			const { adapter, compiled } = makeRecordingAdapter();
			const orm = createOrm({ schema: testSchema, adapter });
			// The cell an NQL program gives its hooks for a parameter.
			const name = issueValue(
				{ kind: 'param', value: 'given' },
				PARAM_INTENT_IDENTITY,
			);
			const given = orm[kind]('users').values({ id: 1, name });

			name.value = 'edited later';
			await (kind === 'insert'
				? given
				: given.onConflict(['id']).doNothing()
			).execute();

			expect(compiled.at(-1).intent.values[0].name.value).toBe('given');
		},
	);
});
