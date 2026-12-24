/**
 * Tests for DX-040-SURFACE: Typed ORM Public API
 *
 * SC-01: orm.tables returns typed table refs
 * SC-02: Table ref has column accessors
 * SC-03: from() produces valid SQL (with WHERE)
 * SC-04: from() with columns()
 * SC-05: from() with include (string)
 * SC-06: from() preserves set operations (union)
 */

import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type {
	WhereComparisonIntent,
	WhereExpressionIntent,
} from '../../intent-ast.js';
import { normalizeSQL } from '../../sql-utils.js';
import { avg, count, max, min, sum } from '../aggregates.js';
import { caseWhen } from '../case-when-builder.js';
import {
	ref as expressionRef,
	fn,
	literal,
	op,
	param,
	star,
} from '../expressions.js';
import {
	coalesce,
	col,
	distinct,
	eq,
	gt,
	raw,
	rowNumber,
	sql,
	wSum,
} from '../filters.js';
import { createOrm } from '../orm.js';
import type { QueryBuilder } from '../query-builder-types.js';
import {
	type InferredRangeValue,
	type JsonValue,
	ref,
	schema,
} from '../schema.js';
import { outerRef, subquery } from '../subquery-builder.js';
import type {
	ColumnRef,
	InferColumnValue,
	InferTableRow,
} from '../table-ref.js';
import type { AliasedExprColumn } from '../types.js';

const db = schema({
	users: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		email: 'string',
		active: 'boolean',
		createdAt: { type: 'timestamp', default: 'now()' },
	},
	posts: {
		id: { type: 'integer', primaryKey: true },
		title: 'string',
		published: 'boolean',
		authorId: ref('users'),
	},
});

const adapter = createPgCompileOnlyAdapter();
const orm = createOrm({ schema: db, adapter });

it('types SQL statements and omits the legacy method on all ORM handles', () => {
	const statement = orm.sql<{ id: number }>('SELECT $1::integer AS id', [
		17,
	] as const);
	expectTypeOf(statement.all).returns.toEqualTypeOf<
		Promise<{ id: number }[]>
	>();
	expectTypeOf(statement.execute).returns.toEqualTypeOf<Promise<void>>();
	expectTypeOf(statement.dump().params).toEqualTypeOf<readonly unknown[]>();
	expect(statement.dump()).toEqual({
		sql: 'SELECT $1::integer AS id',
		params: [17],
	});

	type ScopedOrm = ReturnType<typeof orm.withSchema>;
	type TransactionOrm = Parameters<Parameters<typeof orm.transaction>[0]>[0];
	type PinnedOrm = Parameters<
		Parameters<typeof orm.withPinnedConnection>[0]
	>[0];
	expectTypeOf<ScopedOrm>().toHaveProperty('sql');
	expectTypeOf<TransactionOrm>().toHaveProperty('sql');
	expectTypeOf<PinnedOrm>().toHaveProperty('sql');
	expectTypeOf<'raw'>().not.toExtend<keyof typeof orm>();
	expectTypeOf<'raw'>().not.toExtend<keyof ScopedOrm>();
	expectTypeOf<'raw'>().not.toExtend<keyof TransactionOrm>();
	expectTypeOf<'raw'>().not.toExtend<keyof PinnedOrm>();
});

function skipRuntimeTypeCanaries(): boolean {
	return (import.meta as { vitest?: unknown }).vitest === undefined;
}

describe('InferColumnValue', () => {
	const typed = schema({
		items: {
			id: { type: 'integer', primaryKey: true },
			name: 'string',
			note: { type: 'string', nullable: true },
			meta: 'jsonb',
			span: 'int4range',
		},
	});
	const typedOrm = createOrm({ schema: typed, adapter });

	it('infers the value type of plain, nullable, json and range columns', () => {
		const items = typed.tables.items;
		expectTypeOf<InferColumnValue<typeof items.name>>().toEqualTypeOf<string>();
		expectTypeOf<InferColumnValue<typeof items.id>>().toEqualTypeOf<number>();
		expectTypeOf<InferColumnValue<typeof items.note>>().toEqualTypeOf<
			string | null
		>();
		expectTypeOf<InferColumnValue<typeof items.meta>>().toEqualTypeOf<
			InferTableRow<typeof items>['meta']
		>();
		expectTypeOf<InferColumnValue<typeof items.span>>().toEqualTypeOf<
			InferTableRow<typeof items>['span']
		>();
	});

	it('infers the same types through orm.tables', () => {
		const items = typedOrm.tables.items;
		expectTypeOf<InferColumnValue<typeof items.name>>().toEqualTypeOf<string>();
		expectTypeOf<InferColumnValue<typeof items.note>>().toEqualTypeOf<
			string | null
		>();
		expectTypeOf<
			InferColumnValue<typeof items.meta>
		>().toEqualTypeOf<JsonValue>();
		expectTypeOf<InferColumnValue<typeof items.span>>().toEqualTypeOf<
			InferredRangeValue<number>
		>();
	});

	it('is never for a non-ColumnRef', () => {
		expectTypeOf<InferColumnValue<string>>().toBeNever();
		expectTypeOf<InferColumnValue<{ _type: string }>>().toBeNever();
	});
});

describe('DX-040-SURFACE: orm.tables', () => {
	it('SC-01: orm.tables returns table ref objects', () => {
		const { users, posts } = orm.tables;
		expect(users).toBeDefined();
		expect(posts).toBeDefined();
	});

	it('SC-01: orm.tables shares tables with schema.tables', () => {
		expect(orm.tables.users).toBeDefined();
		expect(db.tables.users).toBeDefined();
	});
});

describe('DX-040-SURFACE: column accessors', () => {
	it('SC-02: users table ref has column accessors', () => {
		const { users } = orm.tables;
		expect(users.id).toBeDefined();
		expect(users.name).toBeDefined();
		expect(users.email).toBeDefined();
		expect(users.active).toBeDefined();
	});

	it('SC-02: posts table ref has column accessors', () => {
		const { posts } = orm.tables;
		expect(posts.id).toBeDefined();
		expect(posts.title).toBeDefined();
		expect(posts.authorId).toBeDefined();
	});
});

describe('DX-040-SURFACE: orm.from() SQL output', () => {
	it('SC-03: from() with where(eq id) produces exact SQL and params', () => {
		const { users } = orm.tables;
		const dump = orm.from(users).where(eq(users.id, 1)).dump();
		expect(normalizeSQL(dump.sql)).toBe(
			'select users.* from users where users.id = $1',
		);
		expect(dump.params).toEqual([1]);
	});

	it('SC-03: from() WHERE uses column name from ColumnRef', () => {
		const { users } = orm.tables;
		const dump = orm.from(users).where(eq(users.active, true)).dump();
		expect(normalizeSQL(dump.sql)).toBe(
			'select users.* from users where users.active = $1',
		);
		expect(dump.params).toEqual([true]);
	});

	it('SC-03: from() produces identical SQL to select() for same table', () => {
		const { users } = orm.tables;
		const fromDump = orm.from(users).dump();
		// select() remains the ordinary string-based public API
		const selectDump = orm.select('users').dump();
		expect(fromDump.sql).toBe(selectDump.sql);
	});

	it('SC-03: from() with no WHERE produces bare SELECT', () => {
		const { users } = orm.tables;
		const dump = orm.from(users).dump();
		expect(normalizeSQL(dump.sql)).toBe('select users.* from users');
		expect(dump.params).toEqual([]);
	});
});

describe('DX-040-SURFACE: orm.from() with columns()', () => {
	it('SC-04: columns() selects specific columns with exact SQL', () => {
		const { users } = orm.tables;
		const dump = orm.from(users).columns(['id', 'name']).dump();
		expect(normalizeSQL(dump.sql)).toBe(
			'select users.id, users.name from users',
		);
		expect(dump.params).toEqual([]);
	});
});

describe('DX-040-SURFACE: orm.from() with include()', () => {
	it('SC-05: from() with include produces SQL with subquery for relation', () => {
		const { posts } = orm.tables;
		const dump = orm.from(posts).include('author').dump();
		// author is a belongsTo (authorId -> users.id): scalar subquery via json_agg
		expect(normalizeSQL(dump.sql)).toBe(
			"select posts.*, coalesce((select json_agg(jsonb_build_object('id', __t__.id, 'name', __t__.name, 'email', __t__.email, 'active', __t__.active, 'createdat', cast(row(cast(pg_typeof(coalesce(__t__.\"createdat\", null)) as oid), __t__.\"createdat\") as text)) order by __t__.id asc nulls last) from users as __t__ where __t__.id = posts.\"authorid\"), '[]'::json) as author_json from posts",
		);
		expect(dump.params).toEqual([]);
	});
});

describe('DX-040-SURFACE: orm.from() with union()', () => {
	it('SC-06: from() union produces UNION SQL with correct params', () => {
		const { users } = orm.tables;
		const q1 = orm.from(users).where(eq(users.active, true));
		const q2 = orm.from(users).where(eq(users.active, false));
		const dump = q1.union(q2).dump();
		expect(normalizeSQL(dump.sql)).toBe(
			'select users.* from users where users.active = $1 union select users.* from users where users.active = $2',
		);
		expect(dump.params).toEqual([true, false]);
	});
});

describe('DX-040-SURFACE: typed mutations via TableRef', () => {
	it('SC-07: orm.into() produces exact INSERT SQL', () => {
		const { users } = orm.tables;
		const dump = orm
			.into(users)
			.values({ name: 'Alice', email: 'alice@example.com', active: true })
			.dump();
		expect(normalizeSQL(dump.sql)).toBe(
			'insert into users (name, email, active) values ($1, $2, $3)',
		);
		expect(dump.params).toEqual(['Alice', 'alice@example.com', true]);
	});

	it('SC-08: orm.modify() produces exact UPDATE SQL', () => {
		const { users } = orm.tables;
		const dump = orm
			.modify(users)
			.set({ active: false })
			.where(eq(users.id, 1))
			.dump();
		expect(normalizeSQL(dump.sql)).toBe(
			'update users set active = $1 where users.id = $2',
		);
		expect(dump.params).toEqual([false, 1]);
	});

	it('SC-09: orm.removeFrom() produces exact DELETE SQL', () => {
		const { users } = orm.tables;
		const dump = orm.removeFrom(users).where(eq(users.id, 1)).dump();
		expect(normalizeSQL(dump.sql)).toBe(
			'delete from users where users.id = $1',
		);
		expect(dump.params).toEqual([1]);
	});

	it('SC-10: orm.upsertInto() produces exact INSERT ... ON CONFLICT SQL', () => {
		const { users } = orm.tables;
		const dump = orm
			.upsertInto(users)
			.values({ name: 'Alice', email: 'alice@example.com', active: true })
			.onConflict(['email'])
			.doNothing()
			.dump();
		expect(normalizeSQL(dump.sql)).toBe(
			'insert into users (name, email, active) values ($1, $2, $3) on conflict (email) do nothing',
		);
		expect(dump.params).toEqual(['Alice', 'alice@example.com', true]);
	});

	it('SC-11: orm.from() still works after typed mutations are added (regression)', () => {
		const { users } = orm.tables;
		const dump = orm.from(users).where(eq(users.active, true)).dump();
		expect(normalizeSQL(dump.sql)).toBe(
			'select users.* from users where users.active = $1',
		);
		expect(dump.params).toEqual([true]);
	});

	it('SC-12: string-based select() is on public OrmInstance type', () => {
		// select() remains on public OrmInstance as the string-based table API
		orm.select('users');
	});

	it('SC-13: string-keyed insert() is on public OrmInstance type', () => {
		orm.insert('users');
	});

	it('SC-14: string-keyed update() is on public OrmInstance type', () => {
		orm.update('users');
	});

	it('SC-15: string-keyed delete() is on public OrmInstance type', () => {
		orm.delete('users');
	});

	it('SC-16: string-keyed upsert() is on public OrmInstance type', () => {
		orm.upsert('users');
	});

	it('SC-17: guide string mutations preserve their SQL', () => {
		const insert = orm
			.insert('users')
			.values({ name: 'Alice', email: 'alice@example.com' })
			.returning(['id', 'name', 'createdAt'])
			.dump();
		const update = orm
			.update('users')
			.set({ active: false })
			.where(eq('email', 'alice@example.com'))
			.dump();
		const remove = orm.delete('posts').where(eq('published', false)).dump();
		const upsert = orm
			.upsert('users')
			.values({ name: 'Alice', email: 'alice@example.com', active: true })
			.onConflict(['email'])
			.doUpdate()
			.dump();

		expect(normalizeSQL(insert.sql)).toBe(
			'insert into users (name, email) values ($1, $2) returning users.id as id, users.name as name, users."createdat" as "createdat"',
		);
		expect(normalizeSQL(update.sql)).toBe(
			'update users set active = $1 where users.email = $2',
		);
		expect(normalizeSQL(remove.sql)).toBe(
			'delete from posts where posts.published = $1',
		);
		expect(normalizeSQL(upsert.sql)).toBe(
			'insert into users (name, email, active) values ($1, $2, $3) on conflict (email) do update set name = excluded.name, active = excluded.active',
		);
	});

	it('SC-18: set() and doUpdate() accept and dump raw SQL expressions', () => {
		const update = orm
			.update('users')
			.set({ createdAt: sql('now()') })
			.where(eq('id', 1))
			.dump();
		const upsert = orm
			.upsert('users')
			.values({ id: 1, name: 'Alice', email: 'alice@example.com' })
			.onConflict(['id'])
			.doUpdate({ createdAt: sql('now()') })
			.dump();

		expect(normalizeSQL(update.sql)).toContain('"createdat" = now()');
		expect(normalizeSQL(upsert.sql)).toContain('"createdat" = now()');
	});

	it('SC-19: string-keyed mutations reject unknown tables and invalid row contracts', () => {
		if (skipRuntimeTypeCanaries()) {
			// @ts-expect-error -- only schema table names are accepted
			orm.insert('missing');
			// @ts-expect-error -- only schema table names are accepted
			orm.update('missing');
			// @ts-expect-error -- only schema table names are accepted
			orm.delete('missing');
			// @ts-expect-error -- only schema table names are accepted
			orm.upsert('missing');
			// @ts-expect-error -- values keys are constrained to users columns
			orm.insert('users').values({ unknown: true });
			// @ts-expect-error -- values use the column value type
			orm.insert('users').values({ active: 'true' });
			// @ts-expect-error -- set keys are constrained to users columns
			orm.update('users').set({ unknown: true });
			// @ts-expect-error -- set values use the column value type
			orm.update('users').set({ active: 'true' });
			// @ts-expect-error -- batch values keys are constrained to users columns
			orm.update('users').batchSet('id', [{ unknown: true }]);
			// @ts-expect-error -- batch values use the column value type
			orm.update('users').batchSet('id', [{ active: 'true' }]);
			// @ts-expect-error -- returned columns are constrained to users columns
			orm.insert('users').returning(['unknown']);
			// @ts-expect-error -- conflict keys are constrained to users columns
			orm.upsert('users').onConflict(['unknown']);
			// @ts-expect-error -- upsert values keys are constrained to users columns
			orm.upsert('users').values({ unknown: true });
			// @ts-expect-error -- upsert values use the column value type
			orm.upsert('users').values({ active: 'true' });
			// @ts-expect-error -- conflict update keys are constrained to users columns
			orm.upsert('users').doUpdate({ unknown: true });
			// @ts-expect-error -- conflict update values use the column value type
			orm.upsert('users').doUpdate({ active: 'true' });

			const extraUpdateKey = { active: false, isAdmin: true };
			// @ts-expect-error -- exact mutation payloads reject extra variable keys
			orm.update('users').set(extraUpdateKey);
			const extraInsertKey = { name: 'Alice', isAdmin: true };
			// @ts-expect-error -- exact mutation payloads reject extra variable keys
			orm.insert('users').values(extraInsertKey);
			const extraInsertRows = [{ name: 'Alice', isAdmin: true }];
			// @ts-expect-error -- exact mutation payloads reject extra keys in array rows
			orm.insert('users').values(extraInsertRows);
			const extraBatchKey = [{ active: false, isAdmin: true }];
			// @ts-expect-error -- exact mutation payloads reject extra keys in array rows
			orm.update('users').batchSet('id', extraBatchKey);
			// @ts-expect-error -- batch rows remain scalar-only; raw SQL has no batch semantics
			orm.update('users').batchSet('id', [{ createdAt: sql('now()') }]);
			const extraUpsertKey = { active: false, isAdmin: true };
			// @ts-expect-error -- exact mutation payloads reject extra variable keys
			orm.upsert('users').doUpdate(extraUpsertKey);
			const extraUpsertRows = [{ name: 'Alice', isAdmin: true }];
			// @ts-expect-error -- exact mutation payloads reject extra keys in array rows
			orm.upsert('users').values(extraUpsertRows);
		}
	});

	it('SC-20: union table mutations only accept shared column keys', () => {
		if (skipRuntimeTypeCanaries()) {
			const table: 'users' | 'posts' = Math.random() > 0.5 ? 'users' : 'posts';
			// @ts-expect-error -- email is not a column shared by every union member
			orm.insert(table).returning(['email']);
			// @ts-expect-error -- email is not a column shared by every union member
			orm.update(table).returning(['email']);
			// @ts-expect-error -- email is not a column shared by every union member
			orm.delete(table).returning(['email']);
			// @ts-expect-error -- email is not a column shared by every union member
			orm.upsert(table).returning(['email']);
			// @ts-expect-error -- email is not a column shared by every union member
			orm.upsert(table).onConflict(['email']);
			// @ts-expect-error -- email is not a column shared by every union member
			orm.update(table).batchSet('email', [{ id: 1 }]);
		}
	});

	it('SC-21: TableRef mutations reject invalid row contracts', () => {
		if (skipRuntimeTypeCanaries()) {
			const { users } = orm.tables;
			// @ts-expect-error -- values keys are constrained to users columns
			orm.into(users).values({ unknown: true });
			// @ts-expect-error -- values use the column value type
			orm.into(users).values({ active: 'true' });
			// @ts-expect-error -- set keys are constrained to users columns
			orm.modify(users).set({ unknown: true });
			// @ts-expect-error -- set values use the column value type
			orm.modify(users).set({ active: 'true' });
			// @ts-expect-error -- batch values keys are constrained to users columns
			orm.modify(users).batchSet('id', [{ unknown: true }]);
			// @ts-expect-error -- batch values use the column value type
			orm.modify(users).batchSet('id', [{ active: 'true' }]);
			// @ts-expect-error -- returned columns are constrained to users columns
			orm.into(users).returning(['unknown']);
			// @ts-expect-error -- conflict keys are constrained to users columns
			orm.upsertInto(users).onConflict(['unknown']);
			// @ts-expect-error -- upsert values keys are constrained to users columns
			orm.upsertInto(users).values({ unknown: true });
			// @ts-expect-error -- upsert values use the column value type
			orm.upsertInto(users).values({ active: 'true' });
			// @ts-expect-error -- conflict update keys are constrained to users columns
			orm.upsertInto(users).doUpdate({ unknown: true });
			// @ts-expect-error -- conflict update values use the column value type
			orm.upsertInto(users).doUpdate({ active: 'true' });
		}
	});

	it('SC-22: mutation where() accepts PredicateRef', () => {
		const predicate = op('=', expressionRef('active'), true);
		const builder = orm.update('users').set({ active: false }).where(predicate);

		expect(builder).toBeDefined();
	});
});

describe('DX-040-SURFACE: Type-level safety', () => {
	it('from() all() return type is Promise<array>', () => {
		const { users } = orm.tables;
		const query = orm.from(users);
		// Test type of the method reference, not the call (no DB execution)
		expectTypeOf(query.all).returns.resolves.toBeArray();
	});

	it('from() with where() all() return type is preserved', () => {
		const { users } = orm.tables;
		const query = orm.from(users).where(eq(users.active, true));
		expectTypeOf(query.all).returns.resolves.toBeArray();
	});

	it('eq() with ColumnRef rejects wrong value type (number column, string passed)', () => {
		const { users } = orm.tables;
		// Valid: number column with number value
		eq(users.id, 1);

		// @ts-expect-error — id is number (integer), not string
		eq(users.id, 'not a number');
	});

	it('AC9 new calls typecheck: expression operands are accepted by the filter helpers (ADR 0011)', () => {
		const { posts } = orm.tables;
		gt(subquery('posts').count(), 1);
		gt(subquery('posts').count().asExpr('n'), 1);
		eq(fn('upper', expressionRef('title')), 'X');
		eq(posts.title, posts.title);
		eq(posts.title, fn('upper', expressionRef('title')));
		eq(posts.id, outerRef('id'));
		orm.from(posts).where({ title: posts.title });
		orm.from(posts).where({ id: { $gt: fn('abs', expressionRef('id')) } });
	});

	it('mutation values accept expression leaves (ADR 0011 delivery 4)', () => {
		const { users } = orm.tables;
		const built = [
			orm.update('users').set({ id: op('+', expressionRef('id'), 1) }),
			orm.update('users').set({ id: users.id }),
			orm.update('users').set({ id: subquery('posts').count() }),
			orm.update('users').set({ id: param(5) }),
			orm.insert('users').values({ id: op('+', literal(1), 1) }),
			orm.insert('users').values({ createdAt: sql('now()') }),
			orm.upsert('users').values({ id: param(2) }),
			orm
				.upsert('users')
				.values({ id: 1 })
				.onConflict(['id'])
				.doUpdate({
					id: caseWhen(eq('id', 1), literal(2)).else(literal(3)),
				}),
			orm
				.update('users')
				.batchSet('id', [{ id: 1, name: 'a' }])
				.set({ active: op('=', expressionRef('id'), 1) }),
		];
		expect(built).toHaveLength(9);
		// @ts-expect-error — an outerRef() has no enclosing query in a mutation value
		orm.update('users').set({ id: outerRef('id') });
		// @ts-expect-error — an outerRef() has no enclosing query in a mutation value
		orm.insert('users').values({ id: outerRef('id') });
		// @ts-expect-error — a ColumnRef reads a column, which a VALUES row cannot
		orm.insert('users').values({ id: users.id });
		// @ts-expect-error — a schema ref() reads a column, which a VALUES row cannot
		orm.insert('users').values({ id: ref('posts.id') });
		orm.update('users').batchSet('id', [
			// @ts-expect-error — batch row cells are scalars of the column type
			{ id: 1, name: op('+', expressionRef('id'), 1) },
		]);
	});

	it('AC9 exact return types: a column left gives a comparison, an expression left an expression intent', () => {
		expectTypeOf(eq('title', 1)).toEqualTypeOf<WhereComparisonIntent>();
		expectTypeOf(
			eq(fn('upper', expressionRef('title')), 'X'),
		).toEqualTypeOf<WhereExpressionIntent>();
	});

	it('eq() with boolean ColumnRef rejects non-boolean value', () => {
		const { users } = orm.tables;
		// Valid
		eq(users.active, true);

		// @ts-expect-error — active is boolean, not string
		eq(users.active, 'yes');
	});

	it('OrmInstance exposes string-based select()', () => {
		// select() remains on public OrmInstance as the string-based table API
		orm.select('users');
	});

	it('SC-17: from(users).all() infers exact row type without cast', () => {
		const { users } = orm.tables;
		const query = orm.from(users);
		// Must resolve to the full users row without any cast.
		// without any `as unknown as T` cast
		expectTypeOf(query.all).returns.resolves.toEqualTypeOf<
			{
				id: number;
				name: string;
				email: string;
				active: boolean;
				createdAt: Date;
			}[]
		>();
	});

	it('SC-18: from(users).columns([...]).all() infers Pick type without cast', () => {
		const { users } = orm.tables;
		const query = orm.from(users).columns(['id', 'name']);
		expectTypeOf(query.all).returns.resolves.toEqualTypeOf<
			Pick<
				{
					id: number;
					name: string;
					email: string;
					active: boolean;
					createdAt: Date;
				},
				'id' | 'name'
			>[]
		>();
	});

	it('AC9 new calls typecheck: a ColumnRef, a SubqueryExpression and a spec-list ColumnRef are accepted', () => {
		const { posts } = orm.tables;
		const built = [
			orm.select('posts').orderBy(posts.title),
			orm.select('posts').orderBy(subquery('posts').count()),
			orm.select('posts').groupBy([posts.published]),
			orm.select('posts').distinctOn(posts.published),
			orm.select('posts').count(posts.id),
			orm.select('posts').sum(posts.id),
			orm.select('posts').columns([posts.title]),
			orm.select('posts').orderBy([{ column: posts.id, direction: 'desc' }]),
		];
		expect(built.map((q) => typeof q.dump().sql)).toEqual(
			Array(8).fill('string'),
		);
		expect(wSum(posts.id).as('total').intent.kind).toBe('window');
		expect(distinct(posts.published)).toEqual({
			field: 'posts.published',
			distinct: true,
		});
	});

	it('AC9 type exclusions: a null list element, an unknown direction and an unaliased subquery column are type errors', () => {
		if (skipRuntimeTypeCanaries()) {
			// @ts-expect-error -- an orderBy list element is a { column } spec
			orm.select('posts').orderBy([null]);
			// @ts-expect-error -- direction is 'asc' or 'desc'
			orm.select('posts').orderBy([{ column: 'id', direction: 'sideways' }]);
			// @ts-expect-error -- a subquery column needs .asExpr(alias)
			orm.select('posts').columns([subquery('posts').count()]);
			rowNumber().orderBy(orm.tables.posts.id);
		}
	});
});

describe('withCte().as(): the typed scope of a callback (#1190)', () => {
	it('reads earlier CTE names and model tables, and rejects unknown and later names', () => {
		const chain = orm
			.withCte('raw')
			.as(orm.select('posts').columns(['id', 'authorId']))
			.withCte('deduped')
			.as((db) => {
				expectTypeOf(db.select('raw')).toEqualTypeOf<QueryBuilder<unknown>>();
				if (skipRuntimeTypeCanaries()) {
					// @ts-expect-error -- 'deduped' is declared after this body
					db.select('deduped');
					// @ts-expect-error -- neither a table nor a CTE of the chain
					db.select('nope');
				}
				return db.select('raw').columns(['authorId']);
			});
		const typed = chain.query<{ authorId: number }>((db) =>
			db.select('deduped'),
		);
		expectTypeOf(typed.all).returns.toEqualTypeOf<
			Promise<{ authorId: number }[]>
		>();
		expect(typed.dump().sql).toBe(
			'WITH raw AS (SELECT posts.id, posts."authorId" FROM posts), deduped AS (SELECT raw."authorId" FROM raw) SELECT deduped.* FROM deduped',
		);
	});

	it('gives a table its row type, a CTE unknown, and a shadowed or dynamic name unknown', () => {
		orm
			.withCte('raw')
			.as(orm.select('posts').columns(['id']))
			.query((db) => {
				expectTypeOf(db.select('raw')).toEqualTypeOf<QueryBuilder<unknown>>();
				return db.select('raw');
			});
		const usersRow = orm.select('users');
		orm
			.withCte('raw')
			.as(orm.select('posts').columns(['id']))
			.query((db) => {
				expectTypeOf(db.select('users')).toEqualTypeOf<typeof usersRow>();
				return db.select('users');
			});
		orm
			.withCte('users')
			.fromUnnest({ id: [1] }, { id: 'int4' })
			.query((db) => {
				expectTypeOf(db.select('users')).toEqualTypeOf<QueryBuilder<unknown>>();
				return db.select('users');
			});
		orm
			.withCte('work')
			.fromUnnest({ id: [1] }, { id: 'int4' })
			.query((db) => {
				const name: string = 'work';
				expectTypeOf(db.select(name)).toEqualTypeOf<QueryBuilder<unknown>>();
				if (skipRuntimeTypeCanaries()) {
					// @ts-expect-error -- a CTE's row type is not chosen by the caller
					db.select<'work', { id: number }>('work');
				}
				return db.select('work');
			});
		const dynamic: string = 'x';
		orm
			.withCte(dynamic)
			.fromUnnest({ id: [1] }, { id: 'int4' })
			.query((db) => {
				expectTypeOf(db.select('users')).toEqualTypeOf<QueryBuilder<unknown>>();
				return db.select('users');
			});
		const either = 'a' as 'a' | 'b';
		orm
			.withCte(either)
			.fromUnnest({ id: [1] }, { id: 'int4' })
			.query((db) => {
				expectTypeOf(db.select('users')).toEqualTypeOf<QueryBuilder<unknown>>();
				return db.select('users');
			});
		const fromCallback = orm
			.withCte('raw')
			.as(orm.select('posts'))
			.query((db) => db.select('raw'));
		expectTypeOf(fromCallback.all).returns.toEqualTypeOf<Promise<unknown[]>>();
		const fromBuilder = orm
			.withCte('raw')
			.as(orm.select('posts'))
			.query(usersRow);
		expectTypeOf(fromBuilder.all).returns.toEqualTypeOf<
			ReturnType<typeof usersRow.all>
		>();
	});
});

describe('row type of columns()', () => {
	const rowsSchema = schema({
		customers: { id: 'integer', name: 'text' },
		orders: {
			id: 'integer',
			customerId: ref('customers', { as: 'customer', type: 'integer' }),
			total: 'integer',
			note: { type: 'text', nullable: true },
		},
		labels: {
			id: 'integer',
			label: 'text',
			note: { type: 'text', nullable: true },
			memo: { type: 'text', nullable: true },
		},
	});
	const rowsOrm = createOrm({ schema: rowsSchema, adapter });
	const orders = rowsOrm.select('orders');
	const { customers, orders: ordersTable } = rowsOrm.tables;
	const total = fn('sum', 'total');
	type Row<Q extends { all: () => Promise<readonly unknown[]> }> = {
		-readonly [K in keyof Awaited<ReturnType<Q['all']>>[number]]: Awaited<
			ReturnType<Q['all']>
		>[number][K];
	};
	type FullRow = {
		id: number;
		customerId: number;
		total: number;
		note: string | null;
	};

	it('has the selected columns and the alias of each expression', () => {
		const query = orders.columns(['note', total.as('sum')]).groupBy(['note']);
		expect(query.dump().sql).toBe(
			'SELECT orders.note, sum(total) AS sum FROM orders GROUP BY orders.note',
		);
		type SumRow = Row<typeof query>;
		expectTypeOf<SumRow>().toEqualTypeOf<{
			note: string | null;
			sum: unknown;
		}>();
		// @ts-expect-error the row has no column that was not selected
		type _Total = SumRow['total'];
	});

	it('keeps the alias from every builder of an aliased expression', () => {
		const query = orders.columns([
			total.as('first').as('renamed'),
			total.as('filtered').filter(eq('id', 1)),
			op('>', 'total', 10).as('large'),
			caseWhen(eq('id', 1), literal('x')).as('case'),
			caseWhen(eq('id', 1), literal('x')).else(literal('y')).as('caseElse'),
			rowNumber().orderBy('id').as('rank'),
			coalesce(['note'], 'text'),
			raw('1', 'one'),
			col('total', 'amount'),
			rowsOrm.select('customers').count().asExpr('built'),
			subquery('customers').count().asExpr('detached'),
			subquery('customers').select('id').asExpr('detachedColumn'),
		]);
		expectTypeOf<Row<typeof query>>().toEqualTypeOf<{
			renamed: unknown;
			filtered: unknown;
			large: unknown;
			case: unknown;
			caseElse: unknown;
			rank: unknown;
			text: unknown;
			one: unknown;
			amount: unknown;
			built: unknown;
			detached: unknown;
			detachedColumn: unknown;
		}>();
	});

	it('types a column reference by its column or alias', () => {
		const query = orders.columns([ordersTable.id, ordersTable.note.as('memo')]);
		expectTypeOf<Row<typeof query>>().toEqualTypeOf<{
			id: number;
			memo: string | null;
		}>();
	});

	it('lets a column of another table be null, whatever its name', () => {
		const joined = orders.join('customer', { type: 'left' });
		const query = joined.columns([
			ordersTable.total,
			customers.id,
			customers.id.as('joinedId'),
			customers.name.as('customer'),
		]);
		expectTypeOf<Row<typeof query>>().toEqualTypeOf<{
			total: number;
			id: number | null;
			joinedId: number | null;
			customer: string | null;
		}>();
	});

	it('lets a column be null when the table read is not certain', () => {
		const table = 'orders' as 'orders' | 'customers';
		const query = rowsOrm.select(table).columns([ordersTable.id.as('value')]);
		expectTypeOf<Row<typeof query>>().toEqualTypeOf<{
			value: number | null;
		}>();
		const byRef = rowsOrm
			.select(table)
			.columns([ref('orders.id'), literal(1).as('one')]);
		expectTypeOf<Row<typeof byRef>>().toEqualTypeOf<{ one: unknown }>();
		const picked = table === 'orders' ? ordersTable.id : customers.id;
		const either = orders
			.join('customer', { type: 'left' })
			.columns([picked as ColumnRef<'orders' | 'customers', 'id', number>]);
		expectTypeOf<Row<typeof either>>().toEqualTypeOf<{ id: number | null }>();
		const widened = orders
			.join('customer', { type: 'left' })
			.columns([picked as ColumnRef<string, 'id', number>]);
		expectTypeOf<Row<typeof widened>>().toEqualTypeOf<{ id: number | null }>();
		const joinedRef = orders
			.join('customer', { type: 'left' })
			.columns(['total', ref('customers.id')]);
		expectTypeOf<Row<typeof joinedRef>>().toEqualTypeOf<{ total: number }>();
		const fromRef = rowsOrm
			.from(ordersTable)
			.columns([ordersTable.id, customers.id.as('joinedId')]);
		expectTypeOf<Row<typeof fromRef>>().toEqualTypeOf<{
			id: number;
			joinedId: number | null;
		}>();
	});

	it('makes the keys of an entry chosen among several optional', () => {
		const flag = true as boolean;
		const alias = 'a' as 'a' | 'b';
		const byAlias = orders.columns([
			ordersTable.id.as(alias),
			literal(1).as('one'),
		]);
		expectTypeOf<Row<typeof byAlias>>().toEqualTypeOf<{
			a?: number;
			b?: number;
			one: unknown;
		}>();
		const byExpression = orders.columns([literal(1).as(alias)]);
		expectTypeOf<Row<typeof byExpression>>().toEqualTypeOf<{
			a?: unknown;
			b?: unknown;
		}>();
		const byReference = orders.columns([
			flag ? ordersTable.id : ordersTable.note,
		]);
		expectTypeOf<Row<typeof byReference>>().toEqualTypeOf<{
			id?: number;
			note?: string | null;
		}>();
		const byName = orders.columns(['id', flag ? 'total' : 'note']);
		expectTypeOf<Row<typeof byName>>().toEqualTypeOf<{
			id: number;
			total?: number;
			note?: string | null;
		}>();
	});

	it('makes every column optional for a name the type does not know', () => {
		const name: string = 'id';
		const query = orders.columns([name, literal(1).as('one')]);
		expectTypeOf<Row<typeof query>>().toEqualTypeOf<{
			id?: number;
			customerId?: number;
			total?: number;
			note?: string | null;
			one: unknown;
		}>();
	});

	it('adds no key for an alias the type does not know', () => {
		const alias: string = 'a';
		const pattern = 'value_a' as `value_${string}`;
		const query = orders.columns([
			ordersTable.id.as(alias),
			ordersTable.total.as(pattern),
			ordersTable.note.as('memo'),
		]);
		expectTypeOf<Row<typeof query>>().toEqualTypeOf<{
			memo: string | null;
		}>();
	});

	it('makes a key optional when the other choice adds none', () => {
		const flag = true as boolean;
		const unnamed = orders.columns([flag ? ordersTable.id : literal(1)]);
		expectTypeOf<Row<typeof unnamed>>().toEqualTypeOf<{ id?: number }>();
		const empty = orders.columns([ordersTable.id.as(flag ? 'memo' : '')]);
		expectTypeOf<Row<typeof empty>>().toEqualTypeOf<{ memo?: number }>();
		const reference = orders.columns([
			ref(flag ? 'orders.id' : 'orders.customer_id'),
		]);
		expectTypeOf<Row<typeof reference>>().toEqualTypeOf<{ id?: number }>();
		const star = orders.columns(['*', literal(1).as(flag ? 'a' : 'b')]);
		expectTypeOf<Row<typeof star>>().toEqualTypeOf<{
			id: number;
			customerId: number;
			total: number;
			note: string | null;
			a?: unknown;
			b?: unknown;
		}>();
	});

	it('gives a key every value that the choices can put there', () => {
		const flag = false as boolean;
		const joined = orders.join('customer', { type: 'left' });
		const bare = joined.columns([flag ? 'id' : customers.id]);
		expect(bare.dump().sql).toBe(
			'SELECT customer.id FROM orders LEFT JOIN customers AS customer ON orders."customerId" = customer.id',
		);
		expectTypeOf<Row<typeof bare>>().toEqualTypeOf<{ id: number | null }>();
		const aliased = joined.columns([flag ? 'id' : customers.id.as('id')]);
		expectTypeOf<Row<typeof aliased>>().toEqualTypeOf<{ id: number | null }>();
		const literalId = orders.columns([
			flag ? 'id' : literal('external').as('id'),
		]);
		expect(literalId.dump().sql).toBe("SELECT 'external' AS id FROM orders");
		expectTypeOf<Row<typeof literalId>>().toEqualTypeOf<{ id: unknown }>();
	});

	it('does not take the alias * for every column', () => {
		const flag = false as boolean;
		const beside = orders.columns([flag ? 'id' : 'note', literal(1).as('*')]);
		expect(beside.dump().sql).toBe('SELECT orders.note, 1 AS "*" FROM orders');
		expectTypeOf<Row<typeof beside>>().toEqualTypeOf<{
			id?: number;
			note?: string | null;
			'*': unknown;
		}>();
		const chosen = orders.columns([flag ? '*' : literal(1).as('*')]);
		expect(chosen.dump().sql).toBe('SELECT 1 AS "*" FROM orders');
		expectTypeOf<Row<typeof chosen>>().toEqualTypeOf<{
			id?: number;
			customerId?: number;
			total?: number;
			note?: string | null;
			'*'?: unknown;
		}>();
	});

	it('adds no key for a ref() that may name a column of another table', () => {
		const flag = false as boolean;
		const query = orders
			.join('customer', { type: 'left' })
			.columns(['total', ref(flag ? 'orders.id' : 'customers.id')]);
		expect(query.dump().sql).toBe(
			'SELECT orders.total, customer.id FROM orders LEFT JOIN customers AS customer ON orders."customerId" = customer.id',
		);
		expectTypeOf<Row<typeof query>>().toEqualTypeOf<{ total: number }>();
	});

	it('names a ref() entry by the column of the table it reads', () => {
		const query = orders.columns([ref('orders.id'), literal(3).as('three')]);
		expect(query.dump().sql).toBe('SELECT orders.id, 3 AS three FROM orders');
		expectTypeOf<Row<typeof query>>().toEqualTypeOf<{
			id: number;
			three: unknown;
		}>();
		// A physical name is returned under the declared one, unknown here.
		const physical = () => orders.columns(['id', ref('orders.customer_id')]);
		expectTypeOf<Row<ReturnType<typeof physical>>>().toEqualTypeOf<{
			id: number;
		}>();
	});

	it('trusts the row type given to select()', () => {
		const query = rowsOrm.select<'orders', { id: string }>('orders');
		const projected = query.columns([]).columns(['id']);
		expectTypeOf<Row<typeof projected>>().toEqualTypeOf<{ id: string }>();
	});

	it('types the filter of a projection by the table', () => {
		const projected = orders.columns(['id', literal(1).as('one')]);
		// @ts-expect-error 'one' is an alias, not a column of the table
		const _alias = () => projected.where({ one: 1 });
		// @ts-expect-error total is a number
		const _value = () => projected.where({ total: 'many' });
	});

	it('keeps the table through every later call', () => {
		const from = orders.columns(['id']);
		const calls = () => ({
			where: from.where({ id: 1 }),
			coalesce: from.coalesce(['note'], 'text'),
			include: from.include('customer'),
			count: from.count(),
			countField: from.count('id'),
			countDistinct: from.count(distinct('id')),
			sum: from.sum('total'),
			avg: from.avg('total'),
			min: from.min('total'),
			max: from.max('total'),
			groupBy: from.groupBy(['id']),
			having: from.having(eq('id', 1)),
			distinct: from.distinct(),
			distinctOn: from.distinctOn('id'),
			orderBy: from.orderBy('id'),
			orderByRecord: from.orderBy({ id: 'asc' }),
			orderBySpecs: from.orderBy([{ column: 'id', direction: 'asc' }]),
			orderByReference: from.orderBy(ordersTable.id),
			orderByExpression: from.orderBy(fn('abs', 'total')),
			orderBySpec: from.orderBy(raw('1', 'one')),
			limit: from.limit(1),
			offset: from.offset(1),
			lock: from.lock('forUpdate'),
			forUpdate: from.forUpdate(),
			forShare: from.forShare(),
			forNoKeyUpdate: from.forNoKeyUpdate(),
			forKeyShare: from.forKeyShare(),
			skipLocked: from.forUpdate().skipLocked(),
			noWait: from.forUpdate().noWait(),
			joinRelation: from.join('customer'),
			joinBatch: from.join(
				rowsOrm.batchValues([[1]], ['id'], ['int4'], { alias: 'batch' }),
				{ on: eq('batch.id', 1) },
			),
			joinTable: from.join('customers', { on: eq('customers.id', 1) }),
			withRelationHint: from.withRelationHint('customers', 'customer'),
			withPlanOptions: from.withPlanOptions({}),
			withoutDefaultFilters: from.withoutDefaultFilters(),
		});
		type Calls = ReturnType<typeof calls>;
		type SourceOf<Q> =
			Q extends QueryBuilder<infer _Row, infer _Input, infer TSource>
				? TSource
				: never;
		expectTypeOf<{
			[K in keyof Calls]: SourceOf<Calls[K]>;
		}>().toEqualTypeOf<Record<keyof Calls, SourceOf<typeof orders>>>();
		expectTypeOf<SourceOf<typeof orders>['table']>().toEqualTypeOf<'orders'>();
	});

	it('types coalesce() as nullable unless one field cannot be null', () => {
		const flag = true as boolean;
		const joined = rowsOrm.select('labels').columns(['id']);
		type Coalesced<Q extends { all: () => Promise<readonly unknown[]> }> =
			Row<Q> extends { value: infer TValue } ? TValue : never;
		const nullable = joined.coalesce(['note', 'memo'], 'value');
		expectTypeOf<Row<typeof nullable>>().toEqualTypeOf<{
			id: number;
			value: string | null;
		}>();
		const certain = joined.coalesce(['note', 'label'], 'value');
		expect(certain.dump().sql).toBe(
			'SELECT labels.id, COALESCE(labels.note, labels.label) AS value FROM labels',
		);
		expectTypeOf<Coalesced<typeof certain>>().toEqualTypeOf<string>();
		const chosen = joined.coalesce([flag ? 'label' : 'note'], 'value');
		expectTypeOf<Coalesced<typeof chosen>>().toEqualTypeOf<string | null>();
		const fields: ('label' | 'note')[] = ['note'];
		const listed = joined.coalesce(fields, 'value');
		expectTypeOf<Coalesced<typeof listed>>().toEqualTypeOf<string | null>();
		const labels: 'label'[] = ['label'];
		const sure = joined.coalesce(labels, 'value');
		expectTypeOf<Coalesced<typeof sure>>().toEqualTypeOf<string>();
		const lists = (): readonly ['label'] | readonly ['note'] =>
			flag ? ['label'] : ['note'];
		const eitherList = joined.coalesce(lists(), 'value');
		expectTypeOf<Coalesced<typeof eitherList>>().toEqualTypeOf<string | null>();
		const sureLists = (): readonly ['label'] | readonly ['note', 'label'] =>
			flag ? ['label'] : ['note', 'label'];
		const bothSure = joined.coalesce(sureLists(), 'value');
		expectTypeOf<Coalesced<typeof bothSure>>().toEqualTypeOf<string>();
		const batch = rowsOrm.batchValues(
			[[1], [null]],
			['id', 'note'],
			['integer', 'text'],
		);
		const untyped = rowsOrm
			.from(batch)
			.columns(['id', 'note'])
			.coalesce(Array.of('note'), 'value');
		expectTypeOf<null>().toMatchTypeOf<Coalesced<typeof untyped>>();
	});

	it('adds the alias of coalesce() only when it is known', () => {
		const from = orders.columns(['id']);
		const chosen = from.coalesce(['total'], 'a' as 'a' | 'b');
		expectTypeOf<Row<typeof chosen>>().toEqualTypeOf<{
			id: number;
			a?: number;
			b?: number;
		}>();
		const alias: string = 'a';
		const open = from.coalesce(['total'], alias);
		expectTypeOf<Row<typeof open>>().toEqualTypeOf<{ id: number }>();
	});

	it('adds the alias of an expression whose read type is set', () => {
		const count = fn('count', star());
		const query = orders.columns([
			'id',
			count.as('byDefault'),
			count.as('asNumber', { js: 'number' }),
			wSum('total').orderBy('id').as('running', { js: 'string' }),
		]);
		expectTypeOf<Row<typeof query>>().toEqualTypeOf<{
			id: number;
			byDefault: unknown;
			asNumber: unknown;
			running: unknown;
		}>();
	});

	it('keeps the value type of an expression through filter()', () => {
		const count = fn('count', distinct('id')).as('n');
		const typed = count as typeof count & AliasedExprColumn<'n', number>;
		const query = orders.columns([typed.filter(eq('total', 1))]);
		expectTypeOf<Row<typeof query>>().toEqualTypeOf<{ n: number }>();
	});

	it('reads every later clause from the table, not from the projection', () => {
		const projected = orders.columns(['id', literal(1).as('one')]);
		const filtered = projected.where({ total: 42 });
		expect(filtered.dump().sql).toBe(
			'SELECT orders.id, 1 AS one FROM orders WHERE orders.total = $1',
		);
		expectTypeOf<Row<typeof filtered>>().toEqualTypeOf<{
			id: number;
			one: unknown;
		}>();

		const replaced = projected.columns(['total']);
		expect(replaced.dump().sql).toBe('SELECT orders.total FROM orders');
		expectTypeOf<Row<typeof replaced>>().toEqualTypeOf<{ total: number }>();
		const reset = projected.columns([]);
		expectTypeOf<Row<typeof reset>>().toEqualTypeOf<FullRow>();

		const added = projected.coalesce(['total'], 'amount');
		expect(added.dump().sql).toBe(
			'SELECT orders.id, 1 AS one, COALESCE(orders.total) AS amount FROM orders',
		);
		expectTypeOf<Row<typeof added>>().toEqualTypeOf<{
			id: number;
			one: unknown;
			amount: number;
		}>();
	});

	it('adds no key for an expression without an alias', () => {
		const nameless = orders.columns(['id', literal(1).as('')]);
		expectTypeOf<Row<typeof nameless>>().toEqualTypeOf<{ id: number }>();
		const query = orders.columns(['id', fn('abs', 'total')]);
		expectTypeOf<Row<typeof query>>().toEqualTypeOf<{ id: number }>();
	});

	it('keeps every column for a star or an empty list, and refuses an unknown name', () => {
		type WithSum = {
			[K in keyof FullRow | 'sum']: K extends keyof FullRow
				? FullRow[K]
				: unknown;
		};
		const star = orders.columns(['*', total.as('sum')]);
		expectTypeOf<Row<typeof star>>().toEqualTypeOf<WithSum>();
		const unknownName = () => orders.columns(['other', total.as('sum')]);
		expectTypeOf<
			Row<ReturnType<typeof unknownName>>
		>().toEqualTypeOf<WithSum>();
		expect(() => unknownName().dump()).toThrow(
			"Declared column 'orders.other' is absent from the physical model.",
		);
		const empty = orders.columns([]);
		expectTypeOf<Row<typeof empty>>().toEqualTypeOf<FullRow>();
	});

	it('makes the columns of a list of unknown length optional', () => {
		const names: string[] = ['id'];
		const listed = orders.columns(names);
		expect(listed.dump().sql).toBe('SELECT orders.id FROM orders');
		expectTypeOf<Row<typeof listed>>().toEqualTypeOf<Partial<FullRow>>();
		const mixed = [ordersTable.id, literal(1).as('one')];
		const either = orders.columns(mixed);
		expectTypeOf<Row<typeof either>>().toEqualTypeOf<{
			id?: number;
			one?: unknown;
		}>();
		const known: ('id' | 'note')[] = ['id'];
		const some = orders.columns(known);
		expectTypeOf<Row<typeof some>>().toEqualTypeOf<{
			id?: number;
			note?: string | null;
		}>();
	});

	it('gives every set operation the row of its first query', () => {
		const first = orders.columns(['id', 'note']);
		const same = orders.columns(['id', 'note']);
		const renamed = orders.columns(['id', ordersTable.note.as('memo')]);
		type Same = { id: number; note: string | null };
		type Renamed = { id: unknown; note: unknown };
		const ids = orders.columns(['id']);
		const otherTable = ids.union(rowsOrm.select('customers').columns(['id']));
		expectTypeOf<Row<typeof otherTable>>().toEqualTypeOf<{ id: number }>();
		const joined = orders.join('customer', { type: 'left' });
		const nullable = ids.union(joined.columns([customers.id]));
		expectTypeOf<Row<typeof nullable>>().toEqualTypeOf<{ id: unknown }>();
		const reused = nullable.union(ids);
		expectTypeOf<Row<typeof reused>>().toEqualTypeOf<{ id: unknown }>();

		const chain = first.union(same);
		const kept = {
			union: first.union(same),
			unionAll: first.unionAll(same),
			intersect: first.intersect(same),
			intersectAll: first.intersectAll(same),
			except: first.except(same),
			exceptAll: first.exceptAll(same),
			chainUnion: chain.union(same),
			chainUnionAll: chain.unionAll(same),
			chainIntersect: chain.intersect(same),
			chainIntersectAll: chain.intersectAll(same),
			chainExcept: chain.except(same),
			chainExceptAll: chain.exceptAll(same),
		};
		expectTypeOf<{
			[K in keyof typeof kept]: Row<(typeof kept)[K]>;
		}>().toEqualTypeOf<Record<keyof typeof kept, Same>>();
		const widened = {
			union: first.union(renamed),
			unionAll: first.unionAll(renamed),
			intersect: first.intersect(renamed),
			intersectAll: first.intersectAll(renamed),
			except: first.except(renamed),
			exceptAll: first.exceptAll(renamed),
			chainUnion: chain.union(renamed),
			chainUnionAll: chain.unionAll(renamed),
			chainIntersect: chain.intersect(renamed),
			chainIntersectAll: chain.intersectAll(renamed),
			chainExcept: chain.except(renamed),
			chainExceptAll: chain.exceptAll(renamed),
		};
		expectTypeOf<{
			[K in keyof typeof widened]: Row<(typeof widened)[K]>;
		}>().toEqualTypeOf<Record<keyof typeof widened, Renamed>>();
	});

	it('gives withCte().query() the row of the projection', () => {
		const chain = () =>
			rowsOrm.withCte('recent').fromUnnest({ id: [1] }, { id: 'int4' });
		const mixed = chain().query(orders.columns(['id', literal(1).as('one')]));
		expectTypeOf<Row<typeof mixed>>().toEqualTypeOf<{
			id: number;
			one: unknown;
		}>();
		const aliasOnly = chain().query(orders.columns([literal(1).as('one')]));
		expectTypeOf<Row<typeof aliasOnly>>().toEqualTypeOf<{ one: unknown }>();
		const explicit = chain().query<{ id: number }>(orders.columns(['id']));
		expectTypeOf<Row<typeof explicit>>().toEqualTypeOf<{ id: number }>();
		const reused = chain().query(
			orders.columns([ordersTable.total.as('note')]),
		);
		expectTypeOf<Row<typeof reused>>().toEqualTypeOf<{ note: number }>();
	});

	it('types count() as bigint and the other aggregates unknown without js (#1920)', () => {
		const query = orders
			.columns([
				'note',
				count().as('n'),
				count('note').filter(eq('id', 1)).as('notes'),
				count(distinct('total')).as('totals').filter(eq('id', 1)),
				count().as('asNumber', { js: 'number' }),
				sum('total').as('s'),
				sum(ordersTable.total).as('sNumber', { js: 'number' }),
				avg(distinct('total')).as('a', { js: 'string' }),
				min('total').as('lo'),
				max(ordersTable.total).as('hi', { js: 'bigint' }),
				count(),
			])
			.groupBy(['note']);
		expect(query.dump().sql).toBe(
			'SELECT orders.note, count(*) AS n, count(orders.note) FILTER (WHERE orders.id = $1) AS notes, count(DISTINCT orders.total) FILTER (WHERE orders.id = $2) AS totals, count(*) AS "asNumber", sum(orders.total) AS s, sum(orders.total) AS "sNumber", avg(DISTINCT orders.total) AS a, min(orders.total) AS lo, max(orders.total) AS hi, count(*) FROM orders GROUP BY orders.note',
		);
		expectTypeOf<Row<typeof query>>().toEqualTypeOf<{
			note: string | null;
			n: bigint;
			notes: bigint;
			totals: bigint;
			asNumber: number;
			s: unknown;
			sNumber: number | null;
			a: string | null;
			lo: unknown;
			hi: bigint | null;
		}>();
		expect(() =>
			// @ts-expect-error count(*) is written count()
			count(star()),
		).toThrow('Invalid count: count(*) is written count()');
		expect(() =>
			// @ts-expect-error min() and max() take no distinct()
			min(distinct('total')),
		).toThrow();
	});

	it('types the helpers with each js value not covered above, in both chaining orders (#1920)', () => {
		const query = orders.columns([
			count().as('c'),
			count().as('cBigint', { js: 'bigint' }),
			count().as('cString', { js: 'string' }),
			sum('total').as('sBigint', { js: 'bigint' }),
			sum('total').as('sString', { js: 'string' }),
			avg('total').as('a'),
			avg('total').as('aBigint', { js: 'bigint' }),
			avg('total').as('aNumber', { js: 'number' }),
			min('total').as('loBigint', { js: 'bigint' }),
			min('total').as('loNumber', { js: 'number' }),
			min('total').as('loString', { js: 'string' }),
			max('total').as('hi'),
			max('total').as('hiNumber', { js: 'number' }),
			max('total').as('hiString', { js: 'string' }),
			sum('total').filter(eq('id', 1)).as('filteredFirst', { js: 'number' }),
			sum('total').as('namedFirst', { js: 'number' }).filter(eq('id', 1)),
		]);
		expectTypeOf<Row<typeof query>>().toEqualTypeOf<{
			c: bigint;
			cBigint: bigint;
			cString: string;
			sBigint: bigint | null;
			sString: string | null;
			a: unknown;
			aBigint: bigint | null;
			aNumber: number | null;
			loBigint: bigint | null;
			loNumber: number | null;
			loString: string | null;
			hi: unknown;
			hiNumber: number | null;
			hiString: string | null;
			filteredFirst: number | null;
			namedFirst: number | null;
		}>();
		// @ts-expect-error max() takes no distinct()
		expect(() => max(distinct('total'))).toThrow(
			'Invalid max: a plain object is not a column; use a column name or a ColumnRef',
		);
	});

	it('types a js option that may be absent as either read (#1920)', () => {
		const optional: { readonly js?: 'number' } = {};
		const flag = Math.random() > 2;
		const query = orders.columns([
			count().as('optional', optional),
			count().as('conditional', flag ? { js: 'number' } : undefined),
			count().as('empty', {}),
			sum('id').as('emptySum', {}),
		]);
		expectTypeOf<Row<typeof query>>().toEqualTypeOf<{
			optional: bigint | number;
			conditional: bigint | number;
			empty: bigint;
			emptySum: unknown;
		}>();
	});

	it('leaves a query without a row type unknown', () => {
		const untyped = null as unknown as QueryBuilder<unknown>;
		const project = () => untyped.columns(['id', total.as('sum')]);
		expectTypeOf(project).returns.toEqualTypeOf<QueryBuilder<unknown>>();
	});
});
