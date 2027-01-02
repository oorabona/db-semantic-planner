import { any, inArray, plan as planQuery, schema } from '@dbsp/core';
import type { QueryIntent } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import { compileSelect } from '../adapter-compiler-select.js';
import { defaultFkDerivation } from '../assert-field.js';
import { POSTGRES_COMPILER_DIALECT } from '../compiler-dialect.js';
import { createDeclaredNameResolver } from '../declared-name-resolver.js';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';
import { createPgPhysicalModel } from '../physical-model/index.js';

const db = schema({
	audit_log: {
		id: { type: 'integer', primaryKey: true },
		details: 'jsonb',
	},
	room_bookings: {
		id: { type: 'integer', primaryKey: true },
		booking_period: 'daterange',
	},
	users: { id: { type: 'integer', primaryKey: true } },
	jobs: { id: { type: 'integer', primaryKey: true } },
} as const);
const adapter = createPgCompileOnlyAdapter({ model: db.model });

function compileResult(intent: QueryIntent) {
	const { sql, parameters } = adapter.compile(planQuery(intent, db.model));
	return { sql, params: parameters };
}

const jsonIntent: QueryIntent = {
	type: 'select',
	from: 'audit_log',
	where: {
		kind: 'jsonContains',
		field: 'details',
		reversed: false,
		value: { ip: '10.0.0.1' },
	},
};

const rangeIntent: QueryIntent = {
	type: 'select',
	from: 'room_bookings',
	where: {
		kind: 'range',
		field: 'booking_period',
		operator: 'overlaps',
		value: '[2024-01-16,2024-01-20)',
	},
};

const anyIntent: QueryIntent = {
	type: 'select',
	from: 'users',
	where: any('id', [1, 2, 3]),
};

const inListIntent: QueryIntent = {
	type: 'select',
	from: 'users',
	where: inArray('id', [1, 2, 3]),
};

const lockWaitIntent: QueryIntent = {
	type: 'select',
	from: 'jobs',
	lock: { strength: 'forUpdate', waitPolicy: 'skipLocked' },
};

describe('NQL text surface of the PostgreSQL compiler', () => {
	it('refuses the containment or extraction that a compiler dialect declines', () => {
		const declaredNames = createDeclaredNameResolver(
			createPgPhysicalModel({
				mode: 'logical',
				model: db.model,
				schema: 'public',
				dbCasing: 'preserve',
			}),
		);
		const compile = (intent: QueryIntent, declines: boolean) =>
			compileSelect(planQuery(intent, db.model), undefined, {
				model: db.model,
				declaredNames,
				schemaName: undefined,
				defaultPk: 'id',
				deriveFk: defaultFkDerivation,
				compilerDialect: {
					...POSTGRES_COMPILER_DIALECT,
					...(declines && { compileJsonOperator: () => undefined }),
				},
			});
		expect(() => compile(jsonIntent, true)).toThrow(
			'JSON operators are not supported by this adapter',
		);
		const result = compile(jsonIntent, false);
		expect(result.sql).toBe(
			'SELECT audit_log.* FROM audit_log WHERE audit_log.details @> $1',
		);
		expect(result.parameters).toStrictEqual([{ ip: '10.0.0.1' }]);
		const path: QueryIntent = {
			type: 'select',
			from: 'audit_log',
			where: {
				kind: 'like',
				field: 'details',
				pattern: '10.%',
				jsonPath: ['net', 'ip'],
			},
		};
		expect(() => compile(path, true)).toThrow(
			'JSON operators are not supported by this adapter',
		);
		const extraction = compile(path, false);
		expect(extraction.sql).toBe(
			'SELECT audit_log.* FROM audit_log WHERE (audit_log.details -> $1) ->> $2 LIKE $3',
		);
		expect(extraction.parameters).toStrictEqual(['net', 'ip', '10.%']);
	});

	it('matches like along a JSON path (#2000)', () => {
		const likeIntent: QueryIntent = {
			type: 'select',
			from: 'audit_log',
			where: {
				kind: 'like',
				field: 'details',
				pattern: '10.%',
				jsonPath: ['net', 'ip'],
			},
		};
		expect(compileResult(likeIntent)).toEqual({
			sql: 'SELECT audit_log.* FROM audit_log WHERE (audit_log.details -> $1) ->> $2 LIKE $3',
			params: ['net', 'ip', '10.%'],
		});
	});

	it('writes JSON, range, array and lock forms', () => {
		expect(compileResult(jsonIntent)).toEqual({
			sql: 'SELECT audit_log.* FROM audit_log WHERE audit_log.details @> $1',
			params: [{ ip: '10.0.0.1' }],
		});
		expect(compileResult(rangeIntent)).toEqual({
			sql: 'SELECT room_bookings.* FROM room_bookings WHERE room_bookings.booking_period && $1',
			params: ['[2024-01-16,2024-01-20)'],
		});
		expect(compileResult(anyIntent)).toEqual({
			sql: 'SELECT users.* FROM users WHERE users.id = ANY ($1)',
			params: [[1, 2, 3]],
		});
		expect(compileResult(inListIntent)).toEqual({
			sql: 'SELECT users.* FROM users WHERE users.id = ANY ($1)',
			params: [[1, 2, 3]],
		});
		expect(compileResult(lockWaitIntent)).toEqual({
			sql: 'SELECT jobs.* FROM jobs FOR UPDATE SKIP LOCKED',
			params: [],
		});
	});
});
