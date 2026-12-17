import { schema } from '@dbsp/core';
import { describe, expect, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

describe('mutation logical metadata with physical identifiers', () => {
	const model = schema({
		eventLogs: {
			eventId: { type: 'uuid', primaryKey: true },
			displayName: 'text',
			eventRange: 'daterange',
		},
	}).model;
	const adapter = createPgCompileOnlyAdapter({
		model,
		dbCasing: 'snake_case',
	});
	const eventId = '00000000-0000-0000-0000-000000000001';

	it('uses a declared UUID type for array transport and context for scalar assignments', () => {
		const cases = [
			[
				'insert values',
				adapter.compileInsert({
					type: 'insert',
					table: 'eventLogs',
					values: [{ eventRange: '[2026-01-01,2026-02-01)' }],
				}),
			],
			[
				'insert unnest',
				adapter.compileInsert(
					{ type: 'insert', table: 'eventLogs', values: [{ eventId }] },
					{ batchThreshold: 0 },
				).sql,
			],
			[
				'scalar update',
				adapter.compileUpdate({
					type: 'update',
					table: 'eventLogs',
					set: { eventRange: '[2026-01-01,2026-02-01)' },
					allowAll: true,
				}),
			],
			[
				'unnest update',
				adapter.compileBatchUpdate({
					type: 'batchUpdate',
					table: 'eventLogs',
					matchColumns: ['eventId'],
					updates: [{ eventId, displayName: 'event' }],
				}),
			],
			[
				'batch scalar set',
				adapter.compileBatchUpdate({
					type: 'batchUpdate',
					table: 'eventLogs',
					matchColumns: ['eventId'],
					updates: [{ eventId }],
					scalarSet: { eventRange: '[2026-01-01,2026-02-01)' },
				}),
			],
			[
				'upsert unnest',
				adapter.compileUpsert(
					{
						type: 'upsert',
						table: 'eventLogs',
						values: [{ eventId }],
						onConflict: { columns: ['eventId'] },
						action: { type: 'doNothing' },
					},
					{ batchThreshold: 0 },
				).sql,
			],
		] as const;

		for (const [name, result] of cases) {
			const sql = typeof result === 'string' ? result : result.sql;
			const fragment =
				name === 'insert values'
					? '(event_range) VALUES ($1)'
					: name === 'scalar update'
						? 'SET event_range = $1'
						: name === 'batch scalar set'
							? 'event_range = $2'
							: 'CAST($1 AS pg_catalog.uuid[])';
			expect(sql, name).toContain(fragment);
		}
	});
});
