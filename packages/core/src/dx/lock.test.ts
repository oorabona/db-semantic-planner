/**
 * E15 — Row-level locking (DX QueryBuilder)
 *
 * Tests lock methods on QueryBuilderImpl:
 * - 4 lock strengths, 3 wait policies
 * - Chaining (skipLocked, noWait)
 * - GROUP BY incompatibility
 * - Clone preservation
 * - Transaction warning
 */

import { projectionlessCompiledQuery } from '@dbsp/types/adapter-sdk';
import { describe, expect, it, vi } from 'vitest';
import { POSTGRESQL_CAPABILITIES } from '../dialects/index.js';
import { InvalidOperationError } from './errors.js';
import { resetLogger, setLogger } from './logger.js';
import { createOrm } from './orm.js';
import { QueryBuilderImpl } from './query-builder.js';
import type { QueryBuilderContext } from './query-builder-context.js';
import { ref, schema, schemaToModelIR } from './schema.js';
import { createMockAdapter } from './test-utils.js';

// ============================================================================
// Test Schema
// ============================================================================

const testSchema = schema({
	jobs: {
		id: 'uuid',
		status: 'string',
		payload: 'string',
	},
	orders: {
		id: 'uuid',
		total: 'integer',
		customer: ref('customers'),
	},
	customers: {
		id: 'uuid',
		name: 'string',
	},
});
const model = schemaToModelIR(testSchema.definition);

const orm = createOrm({ schema: testSchema, adapter: createMockAdapter() });

/** Build a QueryBuilderImpl with explicit inTransaction flag. */
function makeBuilder(inTx: boolean) {
	const ctx: QueryBuilderContext = {
		model,
		dialectCapabilities: POSTGRESQL_CAPABILITIES,
		inTransaction: inTx,
	};
	return new QueryBuilderImpl(ctx, 'jobs', {});
}

// ============================================================================
// Lock strength methods → intent.lock on PlanReport
// ============================================================================

describe('E15 — Lock methods', () => {
	it('forUpdate() sets lock on plan intent', () => {
		const plan = orm.select('jobs').forUpdate().plan();
		expect(plan.intent?.lock).toEqual({
			strength: 'forUpdate',
			waitPolicy: 'block',
		});
	});

	it('forShare() sets lock on plan intent', () => {
		const plan = orm.select('jobs').forShare().plan();
		expect(plan.intent?.lock).toEqual({
			strength: 'forShare',
			waitPolicy: 'block',
		});
	});

	it('forNoKeyUpdate() sets lock on plan intent', () => {
		const plan = orm.select('jobs').forNoKeyUpdate().plan();
		expect(plan.intent?.lock).toEqual({
			strength: 'forNoKeyUpdate',
			waitPolicy: 'block',
		});
	});

	it('forKeyShare() sets lock on plan intent', () => {
		const plan = orm.select('jobs').forKeyShare().plan();
		expect(plan.intent?.lock).toEqual({
			strength: 'forKeyShare',
			waitPolicy: 'block',
		});
	});

	// ========================================================================
	// lock() convenience method
	// ========================================================================

	it('lock() with explicit strength and policy', () => {
		const plan = orm.select('jobs').lock('forUpdate', 'skipLocked').plan();
		expect(plan.intent?.lock).toEqual({
			strength: 'forUpdate',
			waitPolicy: 'skipLocked',
		});
	});

	it('lock() defaults waitPolicy to block', () => {
		const plan = orm.select('jobs').lock('forShare').plan();
		expect(plan.intent?.lock).toEqual({
			strength: 'forShare',
			waitPolicy: 'block',
		});
	});

	// ========================================================================
	// skipLocked / noWait chaining
	// ========================================================================

	it('forUpdate().skipLocked() sets skipLocked policy', () => {
		const plan = orm.select('jobs').forUpdate().skipLocked().plan();
		expect(plan.intent?.lock).toEqual({
			strength: 'forUpdate',
			waitPolicy: 'skipLocked',
		});
	});

	it('forShare().noWait() sets noWait policy', () => {
		const plan = orm.select('jobs').forShare().noWait().plan();
		expect(plan.intent?.lock).toEqual({
			strength: 'forShare',
			waitPolicy: 'noWait',
		});
	});

	// ========================================================================
	// skipLocked / noWait without preceding lock → Error
	// ========================================================================

	it('skipLocked() throws without preceding lock', () => {
		expect(() => orm.select('jobs').skipLocked()).toThrow(
			'skipLocked() requires a preceding lock method',
		);
	});

	it('noWait() throws without preceding lock', () => {
		expect(() => orm.select('jobs').noWait()).toThrow(
			'noWait() requires a preceding lock method',
		);
	});

	// ========================================================================
	// GROUP BY + lock → InvalidOperationError (INV-E15-03)
	// ========================================================================

	it('throws InvalidOperationError when lock + GROUP BY', () => {
		expect(() =>
			orm.select('jobs').forUpdate().groupBy(['status']).plan(),
		).toThrow(InvalidOperationError);
	});

	it('error message mentions GROUP BY', () => {
		try {
			orm.select('jobs').forUpdate().groupBy(['status']).plan();
			expect.unreachable('Should have thrown');
		} catch (error) {
			expect(error).toBeInstanceOf(InvalidOperationError);
			expect((error as InvalidOperationError).message).toContain('GROUP BY');
		}
	});

	// ========================================================================
	// No lock when not set
	// ========================================================================

	it('no lock on intent when no lock method called', () => {
		const plan = orm.select('jobs').plan();
		expect(plan.intent?.lock).toBeUndefined();
	});

	// ========================================================================
	// Clone preserves lockIntent
	// ========================================================================

	it('chaining preserves lock through other methods', () => {
		const plan = orm
			.select('jobs')
			.forUpdate()
			.skipLocked()
			.where({ status: 'pending' })
			.limit(1)
			.plan();
		expect(plan.intent?.lock).toEqual({
			strength: 'forUpdate',
			waitPolicy: 'skipLocked',
		});
	});

	// ========================================================================
	// Transaction warning (E15 DX)
	// ========================================================================

	it('warns when lock used outside transaction', () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			makeBuilder(false).forUpdate().plan();
			expect(warnSpy).toHaveBeenCalledWith(
				'[dbsp] This read takes a lock. The lock of this read ends with the read, or when its stream closes.',
			);
		} finally {
			warnSpy.mockRestore();
		}
	});

	it('warns once when a stream with a lock starts, not when it is made', async () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const base = createMockAdapter();
			const rows = createOrm({
				schema: testSchema,
				adapter: {
					...base,
					capabilities: { ...base.capabilities, supportsStreaming: true },
					compile: () =>
						projectionlessCompiledQuery(
							{ sql: 'SELECT 1', parameters: [] },
							'lock stream test',
						) as never,
					createDump: (plan, query) => ({
						plan,
						sql: query.sql,
						params: [],
					}),
					stream: async function* () {
						yield { id: 1 } as never;
					},
				},
			})
				.select('jobs')
				.forUpdate()
				.stream();
			expect(warnSpy).not.toHaveBeenCalled();
			const read: unknown[] = [];
			for await (const row of rows) read.push(row);
			expect(read).toEqual([{ id: 1 }]);
			expect(warnSpy.mock.calls).toEqual([
				[
					'[dbsp] This read takes a lock. The lock of this read ends with the read, or when its stream closes.',
				],
			]);
		} finally {
			warnSpy.mockRestore();
		}
	});

	it('does not warn when the adapter is already in a transaction', () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			for (const [inTransaction, warnings] of [
				[true, 0],
				[false, 1],
			] as const) {
				createOrm({
					schema: testSchema,
					adapter: { ...createMockAdapter(), inTransaction },
				})
					.select('jobs')
					.forUpdate()
					.plan();
				expect(warnSpy).toHaveBeenCalledTimes(warnings);
			}
		} finally {
			warnSpy.mockRestore();
		}
	});

	it('routes an outside-transaction lock warning through the runtime logger', () => {
		const logger = { warn: vi.fn() };
		const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		setLogger(logger);
		try {
			makeBuilder(false).forUpdate().plan();
			expect(logger.warn).toHaveBeenCalledWith(
				'[dbsp] This read takes a lock. The lock of this read ends with the read, or when its stream closes.',
			);
			expect(consoleWarn).not.toHaveBeenCalled();
		} finally {
			resetLogger();
			consoleWarn.mockRestore();
		}
	});

	it('does not warn when lock used inside transaction', () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		makeBuilder(true).forUpdate().plan();
		expect(warnSpy).not.toHaveBeenCalled();
		warnSpy.mockRestore();
	});

	it('does not warn when no lock', () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		makeBuilder(false).plan();
		expect(warnSpy).not.toHaveBeenCalled();
		warnSpy.mockRestore();
	});

	// ========================================================================
	// Job queue pattern (full chain)
	// ========================================================================

	it('job queue pattern: where + limit + forUpdate + skipLocked', () => {
		const plan = orm
			.select('jobs')
			.where({ status: 'pending' })
			.limit(1)
			.forUpdate()
			.skipLocked()
			.plan();

		expect(plan.intent?.lock).toEqual({
			strength: 'forUpdate',
			waitPolicy: 'skipLocked',
		});
		expect(plan.intent?.limit).toBe(1);
		expect(plan.intent?.where).toBeDefined();
	});
});
