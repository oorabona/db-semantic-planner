import { describe, expect, it } from 'vitest';
import type { QueryIntent } from '../../intent-ast.js';
import { InvalidOperationError } from '../errors.js';
import {
	eq,
	existsSubquery,
	inSubquery,
	notExistsSubquery,
} from '../filters.js';
import { createOrm } from '../orm.js';
import { schema } from '../schema.js';
import { SubqueryExpression, subquery } from '../subquery-builder.js';
import { createMockAdapter } from '../test-utils.js';

const NOT_A_SUBQUERY =
	'this builder is not a subquery; use orm.select(...), subquery(table) or a SubqueryExpression';
const EXPECTED_SUBQUERY =
	'expected a projection-free orm.select(...), subquery(table) or SubqueryExpression';
const sessionsIntent: QueryIntent = {
	type: 'select',
	from: 'sessions',
	select: { type: 'fields', fields: ['id'] },
};

describe('existsSubquery', () => {
	it('creates WhereExistsSubqueryIntent from SubqueryBuilder', () => {
		const sub = subquery('audit_log').select('id').where(eq('entityId', 42));
		const result = existsSubquery(sub);

		expect(result.kind).toBe('existsSubquery');
		expect(result.subquery).toBeDefined();
		expect(result.subquery.from).toBe('audit_log');
	});

	it('preserves WHERE condition from subquery', () => {
		const sub = subquery('bans').select('id').where(eq('userId', 1));
		const result = existsSubquery(sub);

		expect(result.subquery.where).toBeDefined();
		expect(result.subquery.where).toEqual({
			kind: 'comparison',
			field: 'userId',
			operator: 'eq',
			value: 1,
		});
	});

	it('takes a SubqueryExpression as its body, unchanged (ADR 0011 delivery 5)', () => {
		const sq = new SubqueryExpression(sessionsIntent);
		expect(existsSubquery(sq).subquery).toBe(sessionsIntent);
	});

	it('takes a subquery() body without a projection (#1734)', () => {
		const body = subquery('bans').where(eq('userId', 1));
		const intent = {
			type: 'select',
			from: 'bans',
			where: { kind: 'comparison', field: 'userId', operator: 'eq', value: 1 },
		};
		expect(existsSubquery(body)).toStrictEqual({
			kind: 'existsSubquery',
			subquery: intent,
		});
		expect(notExistsSubquery(body)).toStrictEqual({
			kind: 'notExistsSubquery',
			subquery: intent,
		});
	});

	it('R2 refuses a mutation builder by name (ADR 0011 delivery 5)', () => {
		const orm = createOrm({
			schema: schema({ posts: { id: 'integer', title: 'text' } }),
			adapter: createMockAdapter(),
		});
		expect(() =>
			existsSubquery(orm.update('posts').set({ title: 'x' }) as never),
		).toThrow(new InvalidOperationError('existsSubquery', NOT_A_SUBQUERY));
	});

	it('R2 inSubquery refuses any other value with the accepted forms', () => {
		expect(() => inSubquery('id', {} as never)).toThrow(
			new InvalidOperationError(
				'inSubquery',
				'expected orm.select(...), subquery(table) or a SubqueryExpression',
			),
		);
	});

	it('refuses unissued builder-shaped objects as plain data', () => {
		expect(() =>
			existsSubquery({ buildIntent: () => sessionsIntent } as never),
		).toThrow(new InvalidOperationError('existsSubquery', EXPECTED_SUBQUERY));
		expect(() =>
			existsSubquery({
				buildIntent: () => sessionsIntent,
				build: () => sessionsIntent,
			} as never),
		).toThrow(new InvalidOperationError('existsSubquery', EXPECTED_SUBQUERY));
	});
});

describe('notExistsSubquery', () => {
	it('creates WhereNotExistsSubqueryIntent from SubqueryBuilder', () => {
		const sub = subquery('bans').select('id').where(eq('userId', 99));
		const result = notExistsSubquery(sub);

		expect(result.kind).toBe('notExistsSubquery');
		expect(result.subquery).toBeDefined();
		expect(result.subquery.from).toBe('bans');
	});

	it('preserves WHERE condition from subquery', () => {
		const sub = subquery('blocks').select('id').where(eq('targetId', 7));
		const result = notExistsSubquery(sub);

		expect(result.subquery.where).toEqual({
			kind: 'comparison',
			field: 'targetId',
			operator: 'eq',
			value: 7,
		});
	});

	it('takes a SubqueryExpression as its body, unchanged (ADR 0011 delivery 5)', () => {
		const sq = new SubqueryExpression(sessionsIntent);
		expect(notExistsSubquery(sq).subquery).toBe(sessionsIntent);
	});

	it('refuses an unissued builder-shaped object as plain data', () => {
		expect(() =>
			notExistsSubquery({ buildIntent: () => sessionsIntent } as never),
		).toThrow(
			new InvalidOperationError('notExistsSubquery', EXPECTED_SUBQUERY),
		);
	});
});

describe('existsSubquery / notExistsSubquery — structural contract', () => {
	it('existsSubquery result is structurally equal to hand-crafted WhereExistsSubqueryIntent', () => {
		const sub = subquery('posts').select('id').where(eq('published', true));
		const result = existsSubquery(sub);

		expect(result).toEqual({
			kind: 'existsSubquery',
			subquery: {
				type: 'select',
				from: 'posts',
				select: { type: 'fields', fields: ['id'] },
				where: {
					kind: 'comparison',
					field: 'published',
					operator: 'eq',
					value: true,
				},
			},
		});
	});

	it('notExistsSubquery result is structurally equal to hand-crafted WhereNotExistsSubqueryIntent', () => {
		const sub = subquery('comments').select('id').where(eq('spam', true));
		const result = notExistsSubquery(sub);

		expect(result).toEqual({
			kind: 'notExistsSubquery',
			subquery: {
				type: 'select',
				from: 'comments',
				select: { type: 'fields', fields: ['id'] },
				where: {
					kind: 'comparison',
					field: 'spam',
					operator: 'eq',
					value: true,
				},
			},
		});
	});
});
