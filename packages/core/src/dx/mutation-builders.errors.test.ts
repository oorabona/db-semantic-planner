/**
 * @fileoverview Error path tests for mutation builders.
 *
 * Covers:
 * - InsertBuilder: no values → InvalidOperationError
 * - UpdateBuilder: no set fields, no where without allowAll → UnsafeOperationError
 * - DeleteBuilder: no where without allowAll → UnsafeOperationError
 * - UpsertBuilder: no values, no conflict target, no conflict action
 * - MutationBuilderBase: requireAdapter without adapter → ExecutionError
 * - Hook error chains: beforeMutation throws → onError fires
 */

import { NotYetSupportedError } from '@dbsp/types';
import { projectionlessCompiledQuery } from '@dbsp/types/adapter-sdk';
import { describe, expect, it, vi } from 'vitest';
import { caseWhen } from './case-when-builder.js';
import {
	ExecutionError,
	InvalidOperationError,
	UnsafeOperationError,
} from './errors.js';
import { literal } from './expressions.js';
import { eq } from './filters.js';
import { createHookManager, type ErrorHookContext } from './hooks.js';
import {
	DeleteBuilder,
	InsertBuilder,
	type Updateable,
	UpdateBuilder,
	UpsertBuilder,
} from './mutation-builders.js';
import { createOrm } from './orm.js';
import type { OrmInstanceInternal } from './orm-instance-types.js';
import { ref, schema } from './schema.js';
import { createMockAdapter } from './test-utils.js';

// ============================================================================
// Test Schema
// ============================================================================

const testSchema = schema({
	users: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		email: 'string',
		active: 'boolean',
	},
	posts: {
		id: { type: 'integer', primaryKey: true },
		title: 'string',
		authorId: ref('users', { as: 'author', inverse: 'posts' }),
	},
});

// Cast to OrmInstanceInternal to access string-based mutation methods used in error tests.
// These are @internal APIs — external consumers use the typed entry points (into/modify/etc).
const orm = createOrm({
	adapter: createMockAdapter(),
	schema: testSchema,
}) as unknown as OrmInstanceInternal;

describe('returning matchInput adapter requirements', () => {
	function setup(
		supportsMatchInput: boolean | 'another demand',
		withMeta: boolean,
		hooks = createHookManager(),
	) {
		const base = createMockAdapter();
		const { executeWithMeta: _base, ...adapter } = base;
		const executeWithMeta = vi.fn(async () => ({ rows: [], rowCount: 0 }));
		const execute = vi.fn(async () => []);
		const compileInsert = vi.fn(() =>
			projectionlessCompiledQuery(
				{
					sql: 'SELECT 1 AS id',
					parameters: [],
					...(supportsMatchInput && {
						answers: [
							supportsMatchInput === true ? 'matchInput' : 'setOperationTail',
						],
					}),
				},
				'mutation builder capability test',
			),
		);
		const db = createOrm({
			schema: testSchema,
			hooks,
			adapter: {
				...adapter,
				compileInsert,
				compileUpsert: compileInsert,
				execute,
				...(withMeta && { executeWithMeta }),
			},
		});
		const rows = [{ name: 'Alice', email: 'a@example.com', active: true }];
		const options = { matchInput: true } as const;
		return {
			compileInsert,
			execute,
			executeWithMeta,
			plain: db.insert('users').values(rows),
			insert: db.insert('users').values(rows).returning(['id'], options),
			upsert: db
				.upsert('users')
				.values(rows)
				.onConflict(['email'])
				.doNothing()
				.returning(['id'], options),
		};
	}

	it('refuses affectedRows by name', async () => {
		const { insert, upsert, compileInsert } = setup(true, true);
		await expect(insert.affectedRows()).rejects.toThrow(
			'Invalid insert: returning({ matchInput }) needs execute(); affectedRows() is unavailable',
		);
		await expect(upsert.affectedRows()).rejects.toThrow(
			'Invalid upsert: returning({ matchInput }) needs execute(); affectedRows() is unavailable',
		);
		expect(compileInsert).not.toHaveBeenCalled();
	});

	it.each([false, 'another demand'] as const)(
		'refuses a compiled statement that does not answer, before it runs (%s)',
		async (answers) => {
			const { insert, upsert, compileInsert, execute, executeWithMeta } = setup(
				answers,
				true,
			);
			for (const [operation, write] of [
				['insert', insert],
				['upsert', upsert],
			] as const) {
				const refusal = new InvalidOperationError(
					operation,
					'returning({ matchInput }) is not supported by this adapter; its compiled statement does not say that it does it',
				);
				compileInsert.mockClear();
				expect(() => write.dump()).toThrow(refusal);
				expect(compileInsert).toHaveBeenCalledTimes(1);
				await expect(write.execute()).rejects.toThrow(refusal);
				expect(compileInsert).toHaveBeenCalledTimes(2);
			}
			expect(execute).not.toHaveBeenCalled();
			expect(executeWithMeta).not.toHaveBeenCalled();
		},
	);

	it('reads the demand before the adapter can change the intent', async () => {
		const { insert, compileInsert, executeWithMeta } = setup(false, true);
		compileInsert.mockImplementation(((intent: { matchInput?: true }) => {
			delete intent.matchInput;
			return projectionlessCompiledQuery(
				{ sql: 'SELECT 1', parameters: [] },
				'an adapter that drops the demand',
			);
		}) as never);
		await expect(insert.execute()).rejects.toThrow('matchInput');
		expect(executeWithMeta).not.toHaveBeenCalled();
	});

	it('can dump but refuses execution without metadata', async () => {
		const { insert, upsert, execute } = setup(true, false);
		const reason =
			'returning({ matchInput }) needs an adapter that implements executeWithMeta()';
		expect(insert.dump().sql).toBe('SELECT 1 AS id');
		await expect(insert.execute()).rejects.toThrow(`Invalid insert: ${reason}`);
		expect(upsert.dump().sql).toBe('SELECT 1 AS id');
		await expect(upsert.execute()).rejects.toThrow(`Invalid upsert: ${reason}`);
		expect(execute).not.toHaveBeenCalled();
	});

	it('reports a refusal made after compiling as prepare, without SQL', async () => {
		const before = vi.fn(() => undefined);
		const onError = vi.fn((_ctx: ErrorHookContext) => undefined);
		const { insert, compileInsert, execute } = setup(
			true,
			false,
			createHookManager().beforeMutation(before).onError(onError),
		);

		const refusal = await insert.execute().catch((error: unknown) => error);

		expect(refusal).toMatchObject({
			message: expect.stringContaining(
				'Invalid insert: returning({ matchInput }) needs an adapter that implements executeWithMeta()',
			),
		});
		expect(before).toHaveBeenCalledOnce();
		expect(compileInsert).toHaveBeenCalledOnce();
		expect(onError).toHaveBeenCalledOnce();
		expect(compileInsert).toHaveBeenCalledAfter(before);
		expect(onError).toHaveBeenCalledAfter(compileInsert);
		const receipt = onError.mock.calls[0]?.[0];
		expect(receipt?.phase).toBe('prepare');
		expect(receipt).not.toHaveProperty('sql');
		expect(receipt?.error).toBe(refusal);
		expect(execute).not.toHaveBeenCalled();
	});

	it('refuses affectedRows() before any hook', async () => {
		const called = vi.fn();
		const hooks = createHookManager()
			.beforeMutation(() => {
				called();
				return undefined;
			})
			.observeAfterMutation(called)
			.afterMutation((_ctx, rows) => {
				called();
				return rows;
			})
			.onError(() => {
				called();
				return undefined;
			});
		await expect(
			setup(true, true, hooks).insert.affectedRows(),
		).rejects.toThrow('needs execute(); affectedRows() is unavailable');
		await expect(
			setup(true, false, hooks).plain.affectedRows(),
		).rejects.toThrow('it does not implement executeWithMeta');
		expect(called).not.toHaveBeenCalled();
	});
});

/**
 * Helper to build base options without adapter (for requireAdapter tests).
 */
function baseOptsNoAdapter() {
	return {
		table: 'users',
		model: testSchema.model,
		adapter: undefined,
		schemaName: undefined,
		hookStore: undefined,
		onHookError: undefined,
		inTransaction: undefined,
	};
}

// ============================================================================
// InsertBuilder — error paths
// ============================================================================

describe('InsertBuilder — error paths', () => {
	it('should throw InvalidOperationError when dump() called without values', () => {
		expect(() => orm.insert('users').dump()).toThrow(InvalidOperationError);
	});

	it('should mention "No values provided" in the error message', () => {
		expect(() => orm.insert('users').dump()).toThrow(
			/No values provided for insert/,
		);
	});

	it('should throw InvalidOperationError when values is an empty array', () => {
		expect(() => orm.insert('users').values([]).dump()).toThrow(
			InvalidOperationError,
		);
	});

	it('rejects an empty insert row before it can compile zero-column VALUES', () => {
		expect(() => orm.insert('users').values({})).toThrow(InvalidOperationError);
		expect(() => orm.insert('users').values({})).toThrow(
			/insert values\(\) requires every row to contain at least one column/,
		);
	});

	it('rejects null, primitive, and nested-array insert rows with InvalidOperationError', () => {
		expect(() => orm.insert('users').values([null] as never)).toThrow(
			InvalidOperationError,
		);
		expect(() => orm.insert('users').values('x' as never)).toThrow(
			InvalidOperationError,
		);
		expect(() => orm.insert('users').values([[]] as never)).toThrow(
			InvalidOperationError,
		);
	});

	it('accepts class instances as insert rows', () => {
		class UserInput {
			name = 'Alice';
		}

		expect(() =>
			orm.insert('users').values(new UserInput() as never),
		).not.toThrow();
	});

	it('should throw ExecutionError on dump() without adapter', () => {
		const builder = new InsertBuilder({
			...baseOptsNoAdapter(),
			values: [{ name: 'Alice' }],
		});
		expect(() => builder.dump()).toThrow(ExecutionError);
	});

	it('rejects widened payload columns outside the model before they reach SQL', () => {
		type User = {
			id: number;
			name: string;
			email: string;
			active: boolean;
		};
		const externalPayload: unknown = { active: false, isAdmin: true };
		const widened = externalPayload as Updateable<User>;

		expect(() => orm.update('users').set(widened)).toThrow(
			InvalidOperationError,
		);
		expect(() => orm.update('users').set(widened)).toThrow(/isAdmin/);
	});

	it('rejects unmodeled columns from every mutation payload entry point', () => {
		const payload = { name: 'Alice', isAdmin: true } as never;
		expect(() => orm.insert('users').values(payload)).toThrow(
			InvalidOperationError,
		);
		expect(() => orm.upsert('users').values(payload)).toThrow(
			InvalidOperationError,
		);
		expect(() => orm.update('users').set(payload)).toThrow(
			InvalidOperationError,
		);
		expect(() => orm.update('users').batchSet('id', [payload])).toThrow(
			InvalidOperationError,
		);
		expect(() => orm.upsert('users').doUpdate(payload)).toThrow(
			InvalidOperationError,
		);
	});

	it('validates direct-model ORM payloads when the compiler resolves the table', () => {
		const directModelOrm = createOrm({
			model: testSchema.model,
			adapter: createMockAdapter(),
		}) as unknown as OrmInstanceInternal;

		expect(() =>
			directModelOrm.update('users').set({ name: 'Alice' }),
		).not.toThrow();
		expect(() =>
			directModelOrm
				.update('users')
				.set({ name: 'Alice', isAdmin: true } as never),
		).toThrow(InvalidOperationError);
		expect(() =>
			directModelOrm
				.update('users')
				.set({ name: 'Alice', isAdmin: true } as never),
		).toThrow(
			"Invalid update: update payload contains columns not present in model for table 'users': isAdmin",
		);
	});

	it('skips payload-column validation when the ORM model cannot resolve the table', () => {
		const modelLessOrm = createOrm({
			model: { getTable: () => undefined } as any,
			adapter: createMockAdapter(),
		}) as unknown as OrmInstanceInternal;

		expect(() =>
			modelLessOrm.update('users').set({ id: 1, name: 'Alice' }),
		).not.toThrow();
		expect(() =>
			modelLessOrm.update('users').set({ isAdmin: true } as never),
		).not.toThrow();
	});

	it('should throw ExecutionError on execute() without adapter', async () => {
		const builder = new InsertBuilder({
			...baseOptsNoAdapter(),
			values: [{ name: 'Alice' }],
		});
		await expect(builder.execute()).rejects.toThrow(ExecutionError);
	});

	it('should include "Adapter not configured" in the error reason', () => {
		const builder = new InsertBuilder({
			...baseOptsNoAdapter(),
			values: [{ name: 'Alice' }],
		});
		try {
			builder.dump();
			expect.unreachable('Should have thrown');
		} catch (error) {
			expect(error).toBeInstanceOf(ExecutionError);
			expect((error as ExecutionError).reason).toBe('Adapter not configured');
		}
	});
});

// ============================================================================
// UpdateBuilder — error paths
// ============================================================================

describe('UpdateBuilder — error paths', () => {
	it('should throw InvalidOperationError when set() is empty', () => {
		expect(() =>
			orm
				.update('users')
				.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 })
				.dump(),
		).toThrow(InvalidOperationError);
	});

	it('should mention "No fields to update" in error', () => {
		expect(() =>
			orm
				.update('users')
				.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 })
				.dump(),
		).toThrow(/No fields to update/);
	});

	it('should throw UnsafeOperationError when no where and no allowAll', () => {
		expect(() => orm.update('users').set({ name: 'Bob' }).dump()).toThrow(
			UnsafeOperationError,
		);
	});

	it('should mention "WHERE clause required" in unsafe update error', () => {
		expect(() => orm.update('users').set({ name: 'Bob' }).dump()).toThrow(
			/WHERE clause required/,
		);
	});

	it('should not throw when where clause is provided', () => {
		// This will throw from the mock adapter (compile not implemented),
		// but should not throw InvalidOperationError or UnsafeOperationError
		expect(() =>
			orm
				.update('users')
				.set({ name: 'Bob' })
				.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 })
				.dump(),
		).toThrow('Not implemented in mock adapter');
	});

	it('should not throw when allowAll is used via updateAll()', () => {
		// updateAll sets allowAll = true
		expect(() => orm.updateAll('users').set({ active: false }).dump()).toThrow(
			'Not implemented in mock adapter',
		);
	});

	it('should throw ExecutionError on dump() without adapter', () => {
		const builder = new UpdateBuilder({
			...baseOptsNoAdapter(),
			set: { name: 'Bob' },
			where: { kind: 'comparison', field: 'id', operator: 'eq', value: 1 },
		});
		expect(() => builder.dump()).toThrow(ExecutionError);
	});
});

// ============================================================================
// DeleteBuilder — error paths
// ============================================================================

describe('DeleteBuilder — error paths', () => {
	it('should throw UnsafeOperationError when no where and no allowAll', () => {
		expect(() => orm.delete('users').dump()).toThrow(UnsafeOperationError);
	});

	it('should mention "WHERE clause required" in unsafe delete error', () => {
		expect(() => orm.delete('users').dump()).toThrow(/WHERE clause required/);
	});

	it('should suggest deleteAll() in error message', () => {
		expect(() => orm.delete('users').dump()).toThrow(/deleteAll/);
	});

	it('should not throw when where clause is provided', () => {
		expect(() =>
			orm
				.delete('users')
				.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 })
				.dump(),
		).toThrow('Not implemented in mock adapter');
	});

	it('should not throw when allowAll is used via deleteAll()', () => {
		expect(() => orm.deleteAll('users').dump()).toThrow(
			'Not implemented in mock adapter',
		);
	});

	it('should throw ExecutionError on dump() without adapter', () => {
		const builder = new DeleteBuilder({
			...baseOptsNoAdapter(),
			where: { kind: 'comparison', field: 'id', operator: 'eq', value: 1 },
		});
		expect(() => builder.dump()).toThrow(ExecutionError);
	});
});

// ============================================================================
// UpsertBuilder — error paths
// ============================================================================

describe('UpsertBuilder — error paths', () => {
	it('refuses doUpdate with an empty object', () => {
		const builder = orm
			.upsert('users')
			.values({ id: 1, name: 'Alice' })
			.onConflict(['id']);
		let error: unknown;
		try {
			builder.doUpdate({});
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(InvalidOperationError);
		expect((error as Error).message).toBe(
			'Invalid upsert: doUpdate() requires at least one assignment: name a column to update, or use doNothing()',
		);
	});

	it('should throw InvalidOperationError when no values provided', () => {
		expect(() =>
			orm.upsert('users').onConflict(['id']).doNothing().dump(),
		).toThrow(InvalidOperationError);
	});

	it('should mention "No values provided for upsert"', () => {
		expect(() =>
			orm.upsert('users').onConflict(['id']).doNothing().dump(),
		).toThrow(/No values provided for upsert/);
	});

	it('should throw InvalidOperationError when no conflict target', () => {
		expect(() =>
			orm.upsert('users').values({ name: 'Alice' }).doNothing().dump(),
		).toThrow(InvalidOperationError);
	});

	it('should mention "No conflict target specified"', () => {
		expect(() =>
			orm.upsert('users').values({ name: 'Alice' }).doNothing().dump(),
		).toThrow(/No conflict target specified/);
	});

	it('should throw InvalidOperationError when no conflict action', () => {
		expect(() =>
			orm.upsert('users').values({ name: 'Alice' }).onConflict(['id']).dump(),
		).toThrow(InvalidOperationError);
	});

	it('should mention "No conflict action specified"', () => {
		expect(() =>
			orm.upsert('users').values({ name: 'Alice' }).onConflict(['id']).dump(),
		).toThrow(/No conflict action specified/);
	});

	it('should suggest doUpdate() or doNothing() in conflict action error', () => {
		expect(() =>
			orm.upsert('users').values({ name: 'Alice' }).onConflict(['id']).dump(),
		).toThrow(/doUpdate.*doNothing/);
	});

	it('should throw InvalidOperationError with empty values array', () => {
		expect(() =>
			orm.upsert('users').values([]).onConflict(['id']).doNothing().dump(),
		).toThrow(/No values provided for upsert/);
	});

	it('rejects an empty upsert row before it can compile zero-column VALUES', () => {
		expect(() => orm.upsert('users').values({})).toThrow(InvalidOperationError);
		expect(() => orm.upsert('users').values({})).toThrow(
			/upsert values\(\) requires every row to contain at least one column/,
		);
	});

	it('rejects null and primitive upsert rows with InvalidOperationError', () => {
		expect(() => orm.upsert('users').values([null] as never)).toThrow(
			InvalidOperationError,
		);
		expect(() => orm.upsert('users').values('x' as never)).toThrow(
			InvalidOperationError,
		);
	});

	it.each([null, 0, false, ''])(
		'doUpdate rejects explicit invalid payload %j instead of selecting auto-update',
		(set) => {
			expect(() => orm.upsert('users').doUpdate(set as never)).toThrow(
				InvalidOperationError,
			);
		},
	);

	it('should throw ExecutionError on dump() without adapter', () => {
		const builder = new UpsertBuilder({
			...baseOptsNoAdapter(),
			values: [{ name: 'Alice' }],
			onConflict: { columns: ['id'] },
			action: { type: 'doNothing' },
		});
		expect(() => builder.dump()).toThrow(ExecutionError);
	});
});

// ============================================================================
// Mutation values — the value rule's refusals (ADR 0011 delivery 4)
// ============================================================================

describe('mutation values (ADR 0011 delivery 4)', () => {
	it('mutation values refuse what the value rule refuses', () => {
		const unfinished = () => caseWhen(eq('id', 1), literal(2)) as never;
		const unfinishedMessage = (helper: string) =>
			`Invalid ${helper}: caseWhen() is unfinished; complete it with .else(value) before using it as a value`;
		expect(() => orm.update('users').set({ name: unfinished() })).toThrow(
			unfinishedMessage('update'),
		);
		expect(() =>
			orm.insert('users').values({ id: 1, name: unfinished() }),
		).toThrow(unfinishedMessage('insert'));
		expect(() =>
			orm
				.upsert('users')
				.values({ id: 1 })
				.onConflict(['id'])
				.doUpdate({ name: unfinished() }),
		).toThrow(unfinishedMessage('upsert'));
		expect(() =>
			orm
				.update('users')
				.batchSet('id', [{ id: 1, name: 'a' }])
				.set({ email: unfinished() }),
		).toThrow(unfinishedMessage('update'));

		// A select or subquery(table) builder compiles as a scalar subquery (ADR
		// 0011 delivery 5); every other builder is refused by name.
		const union = () =>
			orm
				.select('users')
				.columns(['id'])
				.union(orm.select('users').columns(['id'])) as never;
		const notASubquery = (helper: string) =>
			`Invalid ${helper}: this builder is not a subquery; use orm.select(...), subquery(table) or a SubqueryExpression`;
		expect(() => orm.update('users').set({ name: union() })).toThrow(
			notASubquery('update'),
		);
		expect(() => orm.insert('users').values({ id: 1, name: union() })).toThrow(
			notASubquery('insert'),
		);
		expect(() =>
			orm
				.upsert('users')
				.values({ id: 1 })
				.onConflict(['id'])
				.doUpdate({ name: union() }),
		).toThrow(notASubquery('upsert'));
		const relation = () =>
			orm.update('posts').set({ title: orm.tables.posts?.author.id as never });
		expect(relation).toThrow(NotYetSupportedError);
		expect(relation).toThrow(
			'a relation-reached ColumnRef in a mutation value is not supported yet (#1052).',
		);
	});
});

// ============================================================================
// Hook error chains — mutation builders
// ============================================================================

describe('Mutation hook error chains', () => {
	it('should propagate error from beforeMutation hook via onError', async () => {
		const hookError = new Error('beforeMutation hook failed');
		const transformedError = new Error('Transformed by onError');

		const hookManager = createHookManager()
			.beforeMutation(() => {
				throw hookError;
			})
			.onError(() => transformedError);

		const ormWithHooks = createOrm({
			adapter: createMockAdapter(),
			schema: testSchema,
			hooks: hookManager,
		});

		// Insert needs adapter.execute, which mock throws "Not implemented"
		// But the hook fires before execute, so the hook error should propagate
		const builder = (ormWithHooks as unknown as OrmInstanceInternal)
			.insert('users')
			.values({ name: 'Alice', email: 'alice@test.com', active: true });

		await expect(builder.execute()).rejects.toThrow('Transformed by onError');
	});

	it('should propagate original error when no onError hooks registered', async () => {
		const hookManager = createHookManager().beforeMutation(() => {
			throw new Error('hook failed');
		});

		const ormWithHooks = createOrm({
			adapter: createMockAdapter(),
			schema: testSchema,
			hooks: hookManager,
		});

		const builder = (ormWithHooks as unknown as OrmInstanceInternal)
			.insert('users')
			.values({ name: 'Alice', email: 'alice@test.com', active: true });

		await expect(builder.execute()).rejects.toThrow('hook failed');
	});
});

describe('batchSet duplicateMatchCheck (#1178)', () => {
	const spyOrm = (supported: boolean | 'another demand') => {
		const mock = createMockAdapter();
		const compileBatchUpdate = vi.fn(
			() =>
				({
					sql: 'UPDATE',
					parameters: [],
					...(supported && {
						answers: [
							supported === true ? 'duplicateMatchCheck' : 'matchInput',
						],
					}),
				}) as never,
		);
		const execute = vi.fn();
		const executeWithMeta = vi.fn();
		const adapter = {
			...mock,
			compileBatchUpdate,
			execute,
			executeWithMeta,
		};
		return {
			compileBatchUpdate,
			execute,
			executeWithMeta,
			orm: createOrm({
				adapter,
				schema: testSchema,
			}) as unknown as OrmInstanceInternal,
		};
	};
	const rows = [{ id: 1, name: 'a' }];

	it.each([false, 'another demand'] as const)(
		'refuses duplicateMatchCheck that the compiled statement does not answer, before it runs (%s)',
		async (answers) => {
			const { orm, compileBatchUpdate, execute, executeWithMeta } =
				spyOrm(answers);
			const checked = orm
				.update('users')
				.batchSet('id', rows, { duplicateMatchCheck: true });
			const refusal = new InvalidOperationError(
				'update',
				'batchSet duplicateMatchCheck is not supported by this adapter; its compiled statement does not say that it does it',
			);
			expect(() => checked.dump()).toThrow(refusal);
			expect(compileBatchUpdate).toHaveBeenCalledTimes(1);
			await expect(checked.execute()).rejects.toThrow(refusal);
			expect(compileBatchUpdate).toHaveBeenCalledTimes(2);
			await expect(checked.affectedRows()).rejects.toThrow(refusal);
			expect(compileBatchUpdate).toHaveBeenCalledTimes(3);
			expect(execute).not.toHaveBeenCalled();
			expect(executeWithMeta).not.toHaveBeenCalled();

			orm.update('users').batchSet('id', rows).dump();
			expect(compileBatchUpdate).toHaveBeenCalledTimes(4);
		},
	);

	it('carries duplicateMatchCheck in the intent only when it is true', () => {
		const { orm: supported, compileBatchUpdate } = spyOrm(true);
		const intentOf = (options?: { duplicateMatchCheck: boolean }) => {
			compileBatchUpdate.mockClear();
			supported
				.update('users')
				.batchSet('id', rows, options)
				.set({ email: 'x' })
				.where(eq('active', true))
				.returning(['id'])
				.dump();
			return (compileBatchUpdate.mock.calls[0] as unknown[])[0] as Record<
				string,
				unknown
			>;
		};

		expect(intentOf({ duplicateMatchCheck: true }).duplicateMatchCheck).toBe(
			true,
		);
		expect(
			'duplicateMatchCheck' in intentOf({ duplicateMatchCheck: false }),
		).toBe(false);
		expect('duplicateMatchCheck' in intentOf()).toBe(false);
	});
});
