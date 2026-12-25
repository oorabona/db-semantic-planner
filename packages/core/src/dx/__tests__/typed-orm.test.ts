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
	SubqueryRefIntent,
	WhereComparisonIntent,
	WhereExpressionIntent,
	WhereIntent,
} from '../../intent-ast.js';
import { normalizeSQL } from '../../sql-utils.js';
import { avg, count, max, min, sum } from '../aggregates.js';
import { caseWhen } from '../case-when-builder.js';
import {
	aggOrderBy,
	array,
	arrayAgg,
	boolFn,
	cast,
	ref as expressionRef,
	fn,
	literal,
	namedArg,
	op,
	param,
	star,
	unary,
} from '../expressions.js';
import type { SubqueryArgument } from '../filters.js';
import {
	and,
	any,
	coalesce,
	col,
	distinct,
	eq,
	existsSubquery,
	gt,
	gte,
	inArray,
	inSubquery,
	isDistinctFrom,
	isNotNull,
	isNull,
	lag,
	like,
	lt,
	lte,
	neq,
	not,
	notExistsSubquery,
	or,
	raw,
	rowNumber,
	sql,
	wSum,
} from '../filters.js';
import { textScore } from '../full-text-search.js';
import { createOrm } from '../orm.js';
import type { OrmInstance } from '../orm-instance-types.js';
import type { AnyQueryBuilder, QueryBuilder } from '../query-builder-types.js';
import { rangeContainedBy, rangeContains, rangeOverlaps } from '../range.js';
import {
	type InferredRangeValue,
	type JsonValue,
	ref,
	schema,
} from '../schema.js';
import type { getSchemaFromDb } from '../schema-from-db.js';
import { outerRef, subquery } from '../subquery-builder.js';
import type {
	ColumnRef,
	InferColumnValue,
	InferTableRow,
} from '../table-ref.js';
import { columnName } from '../table-ref-factory.js';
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

	it('AC9 return types: a column left gives a comparison, an expression left an expression intent', () => {
		expectTypeOf(eq('title', 1)).toExtend<WhereComparisonIntent>();
		expectTypeOf(
			eq(fn('upper', expressionRef('title')), 'X'),
		).toExtend<WhereExpressionIntent>();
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

type BuilderTypes<T> =
	T extends QueryBuilder<infer R, infer I, infer Src>
		? [R, I, Src['row']]
		: never;
/** The rows a builder carries: the result, the filter's input and the table read. */
const builderTypes = <T>(_builder: T): BuilderTypes<T> =>
	undefined as unknown as BuilderTypes<T>;

describe('withCte().as(): the typed scope of a callback (#1190)', () => {
	it('reads earlier CTE names and model tables, and rejects unknown and later names', () => {
		const chain = orm
			.withCte('raw')
			.as(orm.select('posts').columns(['id', 'authorId']))
			.withCte('deduped')
			.as((db) => {
				expectTypeOf(builderTypes(db.select('raw'))).toEqualTypeOf<
					[unknown, unknown, unknown]
				>();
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
				expectTypeOf(builderTypes(db.select('raw'))).toEqualTypeOf<
					[unknown, unknown, unknown]
				>();
				return db.select('raw');
			});
		const usersRow = orm.select('users');
		orm
			.withCte('raw')
			.as(orm.select('posts').columns(['id']))
			.query((db) => {
				expectTypeOf(builderTypes(db.select('users'))).toEqualTypeOf<
					BuilderTypes<typeof usersRow>
				>();
				return db.select('users');
			});
		orm
			.withCte('users')
			.fromUnnest({ id: [1] }, { id: 'int4' })
			.query((db) => {
				expectTypeOf(builderTypes(db.select('users'))).toEqualTypeOf<
					[unknown, unknown, unknown]
				>();
				return db.select('users');
			});
		orm
			.withCte('work')
			.fromUnnest({ id: [1] }, { id: 'int4' })
			.query((db) => {
				const name: string = 'work';
				expectTypeOf(builderTypes(db.select(name))).toEqualTypeOf<
					[unknown, unknown, unknown]
				>();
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
				expectTypeOf(builderTypes(db.select('users'))).toEqualTypeOf<
					[unknown, unknown, unknown]
				>();
				return db.select('users');
			});
		const either = 'a' as 'a' | 'b';
		orm
			.withCte(either)
			.fromUnnest({ id: [1] }, { id: 'int4' })
			.query((db) => {
				expectTypeOf(builderTypes(db.select('users'))).toEqualTypeOf<
					[unknown, unknown, unknown]
				>();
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
		// @ts-expect-error a name of the type string is not checked
		const refused = () => orders.columns([name]);
		expect(refused().dump().sql).toBe('SELECT orders.id FROM orders');
		const query = orders.columns([
			ordersTable[name as keyof FullRow],
			literal(1).as('one'),
		]);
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
				? Pick<TSource, 'table' | 'row' | 'names'>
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
		// Compiled, never run.
		void (() => {
			// @ts-expect-error not a name
			rowsOrm.from(batch).groupBy([true]);
			// @ts-expect-error not a name
			rowsOrm.from(batch).sum(true);
		});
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
		// @ts-expect-error 'other' is not a column of the table
		const unknownName = () => orders.columns(['other', total.as('sum')]);
		expect(() => unknownName().dump()).toThrow(
			"Table 'orders' has no column 'other'.",
		);
		const empty = orders.columns([]);
		expectTypeOf<Row<typeof empty>>().toEqualTypeOf<FullRow>();
	});

	it('makes the columns of a list of unknown length optional', () => {
		const names: (keyof FullRow)[] = ['id'];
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
		expectTypeOf(project)
			.returns.toHaveProperty('all')
			.returns.toEqualTypeOf<Promise<unknown[]>>();
	});
});

describe('column names of a typed query (#1729)', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const staff = schema({
		employees: {
			id,
			name: 'text',
			nickname: { type: 'text', nullable: true },
			salary: 'decimal',
			period: 'int4range',
			departmentId: ref('departments', {
				as: 'department',
				inverse: 'employees',
			}),
		},
		departments: { id, title: 'text' },
		badges: {
			id,
			label: 'text',
			employeeId: ref('employees', { as: 'employee', inverse: 'badges' }),
		},
	});
	const db = createOrm({ schema: staff, adapter });
	const q = db.select('employees');
	const d = q.join('departments', {
		as: 'd',
		on: eq('employees.departmentId', expressionRef('d.id')),
	});
	const name = null as unknown as string;
	const cond = null as unknown as boolean;
	const one = literal(1);
	/** The calls of `calls` are compiled, never run: most would be refused. */
	const compiled = (calls: () => unknown) => expectTypeOf(calls).toBeFunction();
	type RowOf<Q> = Q extends { all(): Promise<(infer R)[]> } ? Flat<R> : never;
	type Flat<T> = { [K in keyof T]: T[K] };

	it('checks an unqualified name in every clause', () => {
		compiled(() => {
			q.where(eq('id', 1));
			// @ts-expect-error not a column
			q.where(eq('nope', 1));
			db.update('employees').set({ name: 'a' }).where(eq('id', 1));
			// @ts-expect-error not a column
			db.update('employees').set({ name: 'a' }).where(eq('nope', 1));
			db.delete('employees').where(eq('id', 1));
			// @ts-expect-error not a column
			db.delete('employees').where(eq('nope', 1));
			q.join('badges', { as: 'b', on: eq('id', expressionRef('b.id')) });
			// @ts-expect-error not a column
			q.join('badges', { as: 'b', on: eq('nope', expressionRef('b.id')) });
			q.groupBy(['id']);
			// @ts-expect-error not a column
			q.groupBy(['nope']);
			q.distinctOn('id');
			// @ts-expect-error not a column
			q.distinctOn('nope');
			q.columns(['id', '*']);
			// @ts-expect-error not a column
			q.columns(['nope']);
			q.orderBy('id')
				.orderBy({ id: 'desc' })
				.orderBy([{ column: 'id' }]);
			// @ts-expect-error not a column
			q.orderBy('nope');
			// @ts-expect-error not a column
			q.orderBy({ nope: 'desc' });
			// @ts-expect-error not a column
			q.orderBy([{ column: 'nope' }]);
			q.orderBy(1);
			q.coalesce(['name', 'nickname'], 'shown');
			// @ts-expect-error not a column
			q.coalesce(['name', 'nope'], 'shown');
			q.columns([coalesce(['name', 'nickname'], 'shown')]);
			// @ts-expect-error not a column
			q.columns([coalesce(['name', 'nope'], 'shown')]);
			q.columns([col('id', 'n')]);
			// @ts-expect-error not a column
			q.columns([col('nope', 'n')]);
		});
	});

	it('checks an unqualified name in every aggregate', () => {
		compiled(() => {
			q.sum('id').avg('id').min('id').max('id').count('id');
			q.count({ field: 'id' });
			q.count('*');
			// @ts-expect-error not a column
			q.sum('nope');
			// @ts-expect-error not a column
			q.avg('nope');
			// @ts-expect-error not a column
			q.min('nope');
			// @ts-expect-error not a column
			q.max('nope');
			// @ts-expect-error not a column
			q.count('nope');
			// @ts-expect-error not a column
			q.count({ field: 'nope' });
			// @ts-expect-error a star is for count
			q.sum('*');
		});
	});

	it('checks the names a condition holds', () => {
		compiled(() => {
			q.where(and(neq('id', 1), gt('id', 1), gte('id', 1), lt('id', 1)));
			q.where(or(any('id', [1]), inArray('id', [1]), not(eq('id', 1))));
			q.where(and(like('name', 'a%'), isNull('id'), isNotNull('id')));
			q.where(rangeOverlaps('period', { lower: 1, upper: 2 }));
			q.where(rangeContains('period', { lower: 1, upper: 2 }));
			q.where(rangeContainedBy('period', { lower: 1, upper: 2 }));
			q.where(lte('id', 1));
			// @ts-expect-error not a column
			q.where(gte('nope', 1));
			// @ts-expect-error not a column
			q.where(lt('nope', 1));
			// @ts-expect-error not a column, though PostgreSQL never reads it
			q.where(inArray('nope', []));
			// @ts-expect-error not a column
			q.where(neq('nope', 1));
			// @ts-expect-error not a column
			q.where(gt('nope', 1));
			// @ts-expect-error not a column
			q.where(lte('nope', 1));
			// @ts-expect-error not a column
			q.where(any('nope', [1]));
			// @ts-expect-error not a column
			q.where(inArray('nope', [1]));
			// @ts-expect-error not a column
			q.where(like('nope', 'a%'));
			// @ts-expect-error not a column
			q.where(isNull('nope'));
			// @ts-expect-error not a column
			q.where(isNotNull('nope'));
			// @ts-expect-error not a column
			q.where(not(eq('nope', 1)));
			// @ts-expect-error not a column
			q.where(and(eq('id', 1), or(eq('id', 2), eq('nope', 1))));
			// @ts-expect-error not a column
			q.where(rangeOverlaps('nope', { lower: 1, upper: 2 }));
			// @ts-expect-error not a column
			q.where(rangeContains('nope', { lower: 1, upper: 2 }));
			// @ts-expect-error not a column
			q.where(rangeContainedBy('nope', { lower: 1, upper: 2 }));
			// @ts-expect-error not a column, as an operand
			q.where(eq('id', expressionRef('nope')));
		});
	});

	it('checks the names an expression holds, however deep', () => {
		compiled(() => {
			q.columns([fn('abs', expressionRef('id')).as('x')]);
			// @ts-expect-error not a column
			q.columns([fn('abs', expressionRef('nope')).as('x')]);
			q.where(boolFn('f', expressionRef('id')));
			// @ts-expect-error not a column
			q.where(boolFn('f', expressionRef('nope')));
			q.columns([op('+', expressionRef('id'), one).as('x')]);
			// @ts-expect-error not a column
			q.columns([op('+', expressionRef('nope'), one).as('x')]);
			q.columns([unary('-', 'id').as('x')]);
			// @ts-expect-error not a column
			q.columns([unary('-', 'nope').as('x')]);
			q.columns([cast('id', 'text').as('x')]);
			// @ts-expect-error not a column
			q.columns([cast('nope', 'text').as('x')]);
			q.columns([textScore('id').as('x')]);
			// @ts-expect-error not a column
			q.columns([textScore('nope').as('x')]);
			q.columns([caseWhen(eq('id', 1), 'name').else('nickname').as('x')]);
			// @ts-expect-error not a column, in the condition
			q.columns([caseWhen(eq('nope', 1), one).else(one).as('x')]);
			// @ts-expect-error not a column, in the result
			q.columns([caseWhen(eq('id', 1), 'nope').else(one).as('x')]);
			// @ts-expect-error not a column, in the else
			q.columns([caseWhen(eq('id', 1), one).else('nope').as('x')]);
			q.columns([fn('array_agg', 'id', aggOrderBy('id')).as('x')]);
			// @ts-expect-error not a column
			q.columns([fn('array_agg', 'id', aggOrderBy('nope')).as('x')]);
			q.columns([arrayAgg('id').as('x')]);
			// @ts-expect-error not a column
			q.columns([arrayAgg('nope').as('x')]);
			q.columns([array('id').as('x')]);
			// @ts-expect-error not a column
			q.columns([array('id', 'nope').as('x')]);
			q.columns([fn('count', distinct('id')).as('x')]);
			// @ts-expect-error not a column
			q.columns([fn('count', distinct('nope')).as('x')]);
			q.columns([fn('f', namedArg('a', 'id')).as('x')]);
			// @ts-expect-error not a column
			q.columns([fn('f', namedArg('a', 'nope')).as('x')]);
			q.columns([rowNumber().partitionBy('id').orderBy('id').as('x')]);
			// @ts-expect-error not a column
			q.columns([rowNumber().partitionBy('nope').as('x')]);
			// @ts-expect-error not a column
			q.columns([rowNumber().orderBy('nope').as('x')]);
			// @ts-expect-error not a column
			q.columns([wSum('nope').as('x')]);
			// @ts-expect-error not a column
			q.columns([lag('nope').orderBy('id').as('x')]);
		});
	});

	it('checks .filter() on both sides of .as()', () => {
		const n = fn('count', star());
		compiled(() => {
			q.columns([n.filter(eq('id', 1)).as('n')]);
			q.columns([n.as('n').filter(eq('id', 1))]);
			// @ts-expect-error not a column
			q.columns([n.filter(eq('nope', 1)).as('n')]);
			// @ts-expect-error not a column
			q.columns([n.as('n').filter(eq('nope', 1))]);
		});
	});

	it('takes the name of a range as a whole row, and a dotted name where a clause has one', () => {
		compiled(() => {
			q.columns([fn('to_jsonb', expressionRef('employees')).as('x')]);
			d.columns([fn('to_jsonb', expressionRef('d')).as('x')]);
			// @ts-expect-error a qualified column is exprRef('employees.id')
			q.columns(['employees.id']);
			// @ts-expect-error coalesce takes the columns of the table read
			q.coalesce(['employees.name', 'nickname'], 'shown');
			// @ts-expect-error so does the helper
			q.columns([coalesce(['employees.name', 'nickname'], 'shown')]);
			// @ts-expect-error so does col
			q.columns([col('employees.id', 'n')]);
		});
	});

	it('checks the body of a subquery once a query takes it', () => {
		compiled(() => {
			const body = subquery('departments');
			q.where(inSubquery('departmentId', body.select('id')));
			// @ts-expect-error not a column of the outer table
			q.where(inSubquery('nope', body.select('id')));
			// @ts-expect-error not a column of the body
			q.where(inSubquery('departmentId', body.select('nope')));
			q.where(eq('departmentId', body.select('id')));
			// @ts-expect-error not a column of the body
			q.where(eq('departmentId', body.select('nope')));
			q.where(eq('departmentId', body.select('*').max('id')));
			// @ts-expect-error not a column of the body
			q.where(eq('departmentId', body.max('nope')));
			const id = db.tables.employees.departmentId;
			q.where(eq(id, body.select('id')));
			// @ts-expect-error not a column of the body
			q.where(eq(id, body.select('nope')));
			// @ts-expect-error not a column of the outer table
			q.where(eq(id, body.where(eq('id', outerRef('nope'))).select('id')));
			// @ts-expect-error not a column
			q.where(eq(id, expressionRef('nope')));
			// @ts-expect-error id is a number
			q.where(eq(db.tables.employees.id, 'a'));
			q.where(existsSubquery(body.where(eq('title', 'a'))));
			// @ts-expect-error not a column of the body
			q.where(existsSubquery(body.where(eq('nope', 'a'))));
			q.where(notExistsSubquery(body.where(eq('title', 'a'))));
			// @ts-expect-error not a column of the body
			q.where(notExistsSubquery(body.where(eq('nope', 'a'))));
			const built = db.select('departments');
			q.where(existsSubquery(built.where(eq('title', 'a'))));
			// @ts-expect-error not a column of the body
			q.where(existsSubquery(built.where(eq('nope', 'a'))));
		});
	});

	it('accepts a body over a union of tables with the names each one has', () => {
		const t = null as unknown as 'departments' | 'badges';
		compiled(() => {
			q.where(inSubquery('id', subquery(t).select('id')));
			// @ts-expect-error badges has no title
			q.where(inSubquery('id', subquery(t).select('title')));
		});
	});

	it('checks the names of every comparison, and keeps its four type parameters', () => {
		const { id: ref } = db.tables.employees;
		const wrong = subquery('departments').select('zz');
		compiled(() => {
			for (const c of [eq, neq, gt, gte, lt, lte, isDistinctFrom]) {
				q.where(c('id', 1)).where(c(ref, 1));
				q.where(c<'employees', 'id', number, unknown>(ref, 1));
				// @ts-expect-error not a column
				q.where(c('nope', 1));
				// @ts-expect-error not a column of the body
				q.where(c(ref, wrong));
			}
		});
	});

	it('does not take a condition for an object filter, whatever the columns are called', () => {
		const id = { type: 'integer', primaryKey: true } as const;
		const adapter = createPgCompileOnlyAdapter();
		// Each column is named like a field of a condition or of an expression.
		const named = createOrm({
			schema: schema({
				kinds: { id, kind: 'text' },
				fields: { id, field: 'text' },
				operators: { id, operator: 'json' },
				nots: { id, not: 'boolean' },
				intents: { id, intent: 'json' },
				insensitives: { id, caseInsensitive: 'text' },
				pathTables: { id, pathTable: 'text' },
				pathRefs: { id, pathRef: 'text' },
				jsonModes: { id, jsonMode: 'text' },
				aliases: { id, __alias: 'text' },
				others: { id, name: 'text' },
			}),
			adapter,
		});
		const kinds = named.select('kinds');
		const fields = named.select('fields');
		compiled(() => {
			// @ts-expect-error not a column of kinds
			kinds.where(eq('nope', 1));
			// @ts-expect-error not a column of kinds
			kinds.where(and(eq('id', 1), eq('nope', 1)));
			// @ts-expect-error not a column of kinds
			kinds.where(eq('kinds.nope', 1));
			// @ts-expect-error not a column of the subquery's table
			kinds.where(existsSubquery(subquery('others').where(eq('nope', 1))));
			// @ts-expect-error not a column of kinds
			kinds.where(op('=', expressionRef('nope'), param(1)));
			// @ts-expect-error not a column of fields
			fields.where(eq('nope', 1));
			// @ts-expect-error not a column of fields
			fields.where(like('nope', 'x'));
			// @ts-expect-error not a column of operators
			named.select('operators').where(isNull('nope'));
			// @ts-expect-error not a column of nots
			named.select('nots').where(inArray('nope', [1]));
			// @ts-expect-error not a column of intents
			named.select('intents').where(op('=', expressionRef('nope'), param(1)));
			// @ts-expect-error an expression is not a condition
			named.select('intents').where(fn('now'));
			// @ts-expect-error not a column of insensitives
			named.select('insensitives').where(like('nope', 'x%', true));
			// @ts-expect-error not a column of pathTables
			named.select('pathTables').where(eq('nope', 1));
			// @ts-expect-error not a column of pathRefs
			named.select('pathRefs').where(eq('nope', 1));
			// @ts-expect-error not a column of jsonModes
			named.select('jsonModes').where(eq('nope', 1));
			// @ts-expect-error an expression with an alias is not a condition
			named.select('aliases').where(fn('now').as('at'));
			// @ts-expect-error a column of neither table
			named.select(cond ? 'kinds' : 'others').where(eq('nope', 1));
			// @ts-expect-error not a column of kinds
			kinds.where({ nope: 1 });
			named.select('nots').where({ not: true });
			named.select('operators').where({ operator: { name: 'set' } });
			kinds.where(and(eq('kind', 'x'), eq('id', 1)));
			kinds.where(op('=', expressionRef('id'), param(1)));
		});
		const filter = { kind: 'x' };
		expect(kinds.where(filter).dump().sql).toBe(
			'SELECT kinds.* FROM kinds WHERE kinds.kind = $1',
		);
		expect(kinds.where({ kind: { $like: 'x%' }, id: 1 }).dump()).toMatchObject({
			sql: 'SELECT kinds.* FROM kinds WHERE kinds.kind LIKE $1 AND kinds.id = $2',
			params: ['x%', 1],
		});
		expect(kinds.where(eq('kind', 'x')).dump().sql).toBe(
			'SELECT kinds.* FROM kinds WHERE kinds.kind = $1',
		);
		// The value is that of a condition, the object is a filter.
		expect(kinds.where({ kind: 'comparison', id: 1 }).dump()).toMatchObject({
			sql: 'SELECT kinds.* FROM kinds WHERE kinds.kind = $1 AND kinds.id = $2',
			params: ['comparison', 1],
		});
		const written: WhereIntent = eq('kind', 'x');
		const list: WhereIntent[] = [eq('id', 1), eq('id', 2)];
		compiled(() => {
			kinds.where(written);
			kinds.where(or(...list));
			kinds.where(cond ? eq('id', 1) : eq('kind', 'x'));
			kinds.where(eq(named.tables.kinds.kind, 'x'));
			kinds
				.join('others', { as: 'o', on: eq('o.id', expressionRef('kinds.id')) })
				.where(and(eq('o.name', 'x'), eq('kinds.kind', 'x')));
		});
		expect(fields.where({ field: 'x' }).dump().sql).toBe(
			'SELECT fields.* FROM fields WHERE fields.field = $1',
		);
	});

	it('takes a helper that receives a column name', () => {
		const isOne = <const C extends string>(column: C) => eq(column, 1);
		const upper = <const C extends string>(column: C) =>
			fn('upper', expressionRef(column)).as('upper_name');
		const ofOuter = (outer: SubqueryRefIntent) =>
			subquery('employees').select('id').where(eq('id', outer));
		const flag = Math.random() > 2;
		compiled(() => {
			q.where(isOne('id'));
			q.columns([upper('name')]);
			q.columns(['id', ...(flag ? (['name'] as const) : [])]);
			q.where(inSubquery('id', ofOuter(outerRef('employees.id'))));
			let any: AnyQueryBuilder = q;
			any = any.columns(['id']);
			any = flag ? q : d;
			any.join('departments', { as: 'x', on: eq('x.id', 1) }).columns(['id']);
			// @ts-expect-error not a column of employees
			q.where(isOne('nope'));
			// @ts-expect-error not a column of employees
			q.columns([upper('nope')]);
		});
	});

	it('refuses an object whose only key is an undefined kind', () => {
		compiled(() => {
			// @ts-expect-error not a column
			q.where({ kind: undefined });
		});
	});

	it('checks the condition of doUpdate against the target', () => {
		compiled(() => {
			const up = db
				.upsert('departments')
				.values({ title: 'a' })
				.onConflict(['id']);
			up.doUpdate({ title: 'b' }, eq('title', 'a'));
			up.doUpdate({ title: 'b' }, eq('departments.title', 'a'));
			// The check when the SQL is built refuses it.
			up.doUpdate({ title: 'b' }, eq('departments.nope', 'a'));
			// @ts-expect-error an object without a kind is not a condition
			up.doUpdate({ title: 'b' }, {});
			// @ts-expect-error not a column of the target
			up.doUpdate({ title: 'b' }, eq('nope', 'a'));
		});
	});

	it('accepts the names of the outputs in having and orderBy', () => {
		compiled(() => {
			const st = q.sum('id', 'st.t');
			st.having(gt('st.t', 1)).orderBy('st.t');
			const n = q.count({ as: 'n' });
			n.having(gt('n', 1n)).orderBy('n');
			n.orderBy({ n: 'asc' }).orderBy([{ column: 'n' }]);
			// @ts-expect-error neither a column nor an output
			n.having(gt('m', 1n));
			// @ts-expect-error neither a column nor an output
			n.orderBy('m');
			// @ts-expect-error the call that gives the alias comes first
			q.orderBy('n').count({ as: 'n' });
			// @ts-expect-error the call that gives the alias comes first
			q.having(gt('n', 1n)).count({ as: 'n' });
			q.columns([fn('abs', expressionRef('id')).as('x')]).orderBy('x');
			d.sum('id', 'd.title').having(gt('d.title', 1));
			// @ts-expect-error d is a range of this query and has no such column
			d.sum('id', 'd.x').having(gt('d.x', 1));
			d.sum('id', 'd.x').orderBy('d.x');
		});
	});

	it('checks a qualified name when its range is known', () => {
		const plain = q.join('departments', {
			on: eq('employees.departmentId', expressionRef('departments.id')),
		});
		compiled(() => {
			d.where(eq('d.title', 'a')).having(eq('d.title', 'a'));
			d.orderBy('d.title').distinctOn('d.title').max('d.title');
			d.columns([expressionRef('d.title').as('x')]);
			// @ts-expect-error departments has no such column
			d.where(eq('d.nope', 'a'));
			// @ts-expect-error departments has no such column
			d.having(eq('d.nope', 'a'));
			// @ts-expect-error departments has no such column
			d.orderBy('d.nope');
			// @ts-expect-error departments has no such column
			d.distinctOn('d.nope');
			d.sum('d.id').avg('d.id').min('d.id').count('d.id');
			d.count({ field: 'd.id' });
			// @ts-expect-error departments has no such column
			d.max('d.nope');
			// @ts-expect-error departments has no such column
			d.min('d.nope');
			// @ts-expect-error departments has no such column
			d.sum('d.nope');
			// @ts-expect-error departments has no such column
			d.avg('d.nope');
			// @ts-expect-error departments has no such column
			d.count('d.nope');
			// @ts-expect-error departments has no such column
			d.count({ field: 'd.nope' });
			// @ts-expect-error departments has no such column
			d.columns([expressionRef('d.nope').as('x')]);
			q.join('departments', { as: 'd', on: eq('d.id', 1) });
			// @ts-expect-error departments has no such column
			q.join('departments', { as: 'd', on: eq('d.nope', 1) });
			plain.where(eq('departments.title', 'a'));
			// @ts-expect-error departments has no such column
			plain.where(eq('departments.nope', 'a'));
			plain.having(eq('departments.title', 'a')).orderBy('departments.title');
			plain.distinctOn('departments.title').max('departments.title');
			plain.columns([expressionRef('departments.title').as('x')]);
			// @ts-expect-error departments has no such column
			plain.orderBy('departments.nope');
			// @ts-expect-error departments has no such column
			plain.having(eq('departments.nope', 'a'));
			// @ts-expect-error departments has no such column
			plain.distinctOn('departments.nope');
			// @ts-expect-error departments has no such column
			plain.max('departments.nope');
			// @ts-expect-error departments has no such column
			plain.min('departments.nope');
			// @ts-expect-error departments has no such column
			plain.sum('departments.nope');
			// @ts-expect-error departments has no such column
			plain.avg('departments.nope');
			// @ts-expect-error departments has no such column
			plain.count('departments.nope');
			// @ts-expect-error departments has no such column
			plain.count({ field: 'departments.nope' });
			plain.sum('departments.id').avg('departments.id').min('departments.id');
			plain.count('departments.id').count({ field: 'departments.id', as: 'n' });
			// @ts-expect-error departments has no such column
			plain.columns([expressionRef('departments.nope').as('x')]);
			// @ts-expect-error departments has no such column
			q.join('departments', { on: eq('departments.nope', 1) });
			// @ts-expect-error employees has no such column
			d.where(eq('employees.nope', 1));
		});
	});

	it('does not take a qualifier written only in on for an alias', () => {
		compiled(() => {
			const joined = q.join('departments', { on: eq('x.id', 1) });
			joined.where(eq('x.nope', 1));
		});
	});

	it('takes a relation path and a whole row after a known range', () => {
		const b = db.select('badges').join('employee');
		const u = db.select('badges').join('employees', {
			as: 'u',
			on: eq('badges.employeeId', expressionRef('u.id')),
		});
		const n = fn('count', star());
		compiled(() => {
			b.columns([n.filter(eq('employee.department.title', 'a')).as('n')]);
			u.columns([n.filter(eq('u.department.title', 'a')).as('n')]);
			u.where(op('@@@', expressionRef('u.*'), param('x')));
			// @ts-expect-error employees has no such column
			u.where(op('@@@', expressionRef('u.nope'), param('x')));
		});
	});

	it('takes the name a join gives its range as a whole row', () => {
		const b = db.select('badges');
		const whole = <const N extends string>(n: N) =>
			op('@@@', expressionRef(n), param('x'));
		const on = eq('s.id', expressionRef('badges.employeeId'));
		compiled(() => {
			b.where(whole('badges'));
			b.join('employees', { as: 's', on }).where(whole('s'));
			b.join('employee').where(whole('employee'));
			const s = b.join('employee', { as: 's' });
			s.where(whole('s'));
			// @ts-expect-error the alias replaces the name of the relation
			s.where(whole('employee'));
			// @ts-expect-error nothing has this name
			b.where(whole('s'));
			// A hop of a path without an alias is named by the path to it.
			const p = b.join('employee.department');
			p.where(whole('employee')).where(whole('employee_department'));
			// @ts-expect-error not the name of the second hop
			p.where(whole('department'));
			const last = b.join('employee.department.employees', { as: 's' });
			last.where(whole('employee')).where(whole('employee_department'));
			last.where(whole('s'));
			// @ts-expect-error the alias replaces it
			last.where(whole('employee_department_employees'));
			const each = b.join('employee.department', { as: ['k', 'l'] });
			each.where(whole('k')).where(whole('l'));
			// @ts-expect-error the aliases replace it
			each.where(whole('employee'));
			let r = b;
			if (cond) r = r.join('employee');
			if (cond) r = r.join('employee', { as: 's' });
			r.where(eq('id', 1));
			b.join(name).join('employee', { as: name }).where(eq('id', 1));
		});
	});

	it('reads the names from the table, whatever row type the caller gives', () => {
		const given = db.select<'employees', { id: string }>('employees');
		const from = db.from(db.tables.employees);
		compiled(() => {
			given.where(eq('salary', '1'));
			// @ts-expect-error not a column
			given.where(eq('nope', 1));
			from.where(eq('salary', '1'));
			// @ts-expect-error not a column
			from.where(eq('nope', 1));
		});
	});

	it('leaves a dotted name of groupBy to the library', () => {
		compiled(() => {
			d.groupBy(['d.title']);
			d.groupBy(['d.nope']);
			// @ts-expect-error not a column
			d.groupBy(['nope']);
		});
		expect(() =>
			d
				.columns([one.as('x')])
				.groupBy(['d.nope'])
				.dump(),
		).toThrow("Table 'departments' has no column 'nope'.");
	});

	it('accepts a qualifier it does not know, which the library checks', () => {
		compiled(() => {
			q.where(eq('department.title', 'a'));
			q.where(eq('walk.zz', 1));
		});
		expect(() => q.where(eq('walk.zz', 1)).dump()).toThrow(
			"condition 'walk.zz': 'walk' is not a relation of table 'employees'.",
		);
	});

	it('leaves these forms to the library, which refuses them', () => {
		const missing = "Table 'employees' has no column 'nope'.";
		const filter = { id: 1, nope: 1 };
		const order = { id: 'asc', nope: 'asc' } as const;
		const body = subquery('departments').where(eq('nope', 1)).count();
		const listed = db
			.select('badges')
			.join('employee.department', { as: ['c', 'd'] });
		for (const [query, message] of [
			[() => q.where(filter), missing],
			[() => q.orderBy(order), missing],
			[() => q.where({ id: expressionRef('nope') }), missing],
			[
				() => q.columns([body.asExpr('n')]),
				"Table 'departments' has no column 'nope'.",
			],
			[
				() => listed.where(eq('d.nope', 1)),
				"Table 'departments' has no column 'nope'.",
			],
			[
				() => d.orderBy({ 'd.nope': 'asc' }),
				"Table 'departments' has no column 'nope'.",
			],
			[
				() => d.orderBy([{ column: 'd.nope' }]),
				"Table 'departments' has no column 'nope'.",
			],
		] as const)
			expect(() => query().dump()).toThrow(message);
		const scalar = db.select('departments').columns(['id']);
		compiled(() => db.selectExpression(scalar.where(eq('title', 'a'))));
		expect(() =>
			db.selectExpression(subquery('departments').max('nope')),
		).toThrow("Table 'departments' has no column 'nope'.");
	});

	it('takes the names every table of a union has', () => {
		const t = 'departments' as 'departments' | 'badges';
		compiled(() => {
			db.select(t).where(eq('id', 1));
			// @ts-expect-error badges has no title
			db.select(t).where(eq('title', 'a'));
			if (t === 'departments') db.select(t).where(eq('title', 'a'));
		});
	});

	it('checks outerRef against the query just around', () => {
		compiled(() => {
			const body = subquery('badges');
			const built = db.select('badges');
			q.where(existsSubquery(body.where(eq('employeeId', outerRef('id')))));
			// @ts-expect-error not a column of employees
			q.where(existsSubquery(body.where(eq('employeeId', outerRef('nope')))));
			q.where(existsSubquery(built.where(eq('employeeId', outerRef('id')))));
			// @ts-expect-error not a column of employees
			q.where(existsSubquery(built.where(eq('employeeId', outerRef('nope')))));
			const good = body.where(eq('id', outerRef('employees.id')));
			const bad = body.where(eq('id', outerRef('employees.nope')));
			q.where(existsSubquery(good));
			// @ts-expect-error not a column of employees
			q.where(existsSubquery(bad));
			const builtBad = built.where(eq('id', outerRef('employees.nope')));
			// @ts-expect-error not a column of employees
			q.where(existsSubquery(builtBad));
			const inner = existsSubquery(good);
			q.where(existsSubquery(db.select('employees').where(inner)));
			const innerBad = existsSubquery(body.where(eq('id', outerRef('nope'))));
			// @ts-expect-error not a column of employees, two bodies deep
			q.where(existsSubquery(db.select('employees').where(innerBad)));
		});
	});

	it('leaves outerRef two queries up to the library', () => {
		const e = db.select('departments').join('employees', {
			as: 'e',
			on: eq('e.departmentId', expressionRef('departments.id')),
		});
		compiled(() => {
			const middle = db.select('employees');
			const low = db.select('badges');
			for (const body of [
				low.where(eq('employeeId', outerRef('e.id'))),
				low.where(eq('employeeId', outerRef('e.nope'))),
			])
				e.where(existsSubquery(middle.where(existsSubquery(body))));
		});
		const nested = (body: SubqueryArgument) =>
			e.where(
				existsSubquery(
					db.select('employees').where(existsSubquery(body) as WhereIntent),
				),
			);
		const badges = db.select('badges');
		const good = badges.where(eq('employeeId', outerRef('e.id')));
		expect(nested(good).dump().sql).toContain('= e.id');
		const wrong = badges.where(eq('employeeId', outerRef('e.nope')));
		expect(() => nested(wrong).dump()).toThrow(
			"Table 'employees' has no column 'nope'.",
		);
	});

	it('checks the columns of a CTE', () => {
		const chain = db.withCte('paid').as(q.columns(['id', 'name']));
		const fake = { include() {}, all: async () => [{ id: 1 }] };
		// @ts-expect-error not a query
		expect(() => chain.query(() => fake)).toThrow(
			'withCte().query() callback must return a query builder',
		);
		compiled(() => {
			// @ts-expect-error not a query
			chain.query(fake);
			chain.query((c) => {
				const p = c.select('paid');
				p.where(eq('id', 1)).where(eq('paid.id', 1));
				// @ts-expect-error not projected
				p.where(eq('salary', 1));
				// @ts-expect-error not projected
				p.where(eq('paid.salary', 1));
				const j = c
					.select('badges')
					.join('paid', { on: eq('paid.id', expressionRef('badges.id')) });
				j.where(eq('paid.id', 1));
				// @ts-expect-error not projected
				j.where(eq('paid.salary', 1));
				// @ts-expect-error neither a column of badges nor of paid
				j.where(eq('nope', 1));
				return p;
			});
			chain
				.withCte('over')
				.as((c) => c.select('paid'))
				.query((c) => {
					const over = c.select('over').where(eq('id', 1));
					// @ts-expect-error the first CTE does not return it
					over.where(eq('salary', 1));
					return over;
				});
		});
	});

	it('takes a column of a joined table in a query that reads a CTE', () => {
		const chain = db.withCte('b').as(db.select('badges'));
		compiled(() => {
			chain.query((c) => {
				const j = c.select('b').join('departments', {
					as: 'd',
					on: eq('d.id', expressionRef('b.id')),
				});
				j.columns([expressionRef('title').as('x')]);
				j.columns([fn('max', expressionRef('title')).as('x')]);
				j.distinctOn('title');
				// @ts-expect-error neither a column of b nor of departments
				j.distinctOn('nope');
				// @ts-expect-error neither a column of b nor of departments
				j.columns([expressionRef('nope').as('x')]);
				// @ts-expect-error neither a column of b nor of departments
				j.columns([fn('max', expressionRef('nope')).as('x')]);
				return j;
			});
		});
	});

	it('keeps the names through every step of a chain', () => {
		const nope = expressionRef('nope');
		const wrongBody = subquery('departments').select('nope');
		compiled(() => {
			q.where(expressionRef('salary').gt(1)).orderBy(fn('abs', 'salary'));
			q.where(
				inSubquery(db.tables.employees.id, subquery('badges').select('id')),
			);
			q.where(eq('departmentId', subquery('departments').select('id').build()));
			db.modify(db.tables.employees)
				.set({ name: 'a' })
				.where(eq('employees.id', 1));
			db.removeFrom(db.tables.employees).where(eq('employees.id', 1));
			const upsert = db
				.upsert('departments')
				.values({ id: 1, title: 'a' })
				.onConflict(['id'])
				.returning(['id']);
			upsert.doUpdate({ title: 'b' }, eq('title', 'a'));
			// @ts-expect-error returning() before doUpdate() keeps the names
			upsert.doUpdate({ title: 'b' }, eq('nope', 1));
			// @ts-expect-error an expression in orderBy
			q.orderBy(fn('abs', nope));
			// @ts-expect-error a comparison written on the expression
			q.where(nope.eq(1));
			// @ts-expect-error the value of such a comparison
			q.where(expressionRef('salary').lt(nope));
			// @ts-expect-error an alias on a predicate
			q.columns([boolFn('isfinite', 'nope').as('ok')]);
			// @ts-expect-error build() keeps the names of the body
			q.where(eq('departmentId', wrongBody.build()));
			// @ts-expect-error a string variable
			q.where(inSubquery(name, subquery('badges').select('id')));
			// @ts-expect-error a mutation given a table reference
			db.modify(db.tables.employees).where(eq('employees.nope', 1));
			// @ts-expect-error a mutation given a table reference
			db.removeFrom(db.tables.employees).where(eq('employees.nope', 1));
		});
	});

	it('refuses the conditions a clause cannot read', () => {
		const joinOn = op(
			'=',
			expressionRef('employees.id'),
			expressionRef('b.id'),
		);
		compiled(() => {
			// @ts-expect-error update() takes a filter, not an object
			db.update('employees').set({ name: 'a' }).where({ id: 1 });
			// @ts-expect-error delete() takes a filter, not an object
			db.delete('employees').where({ id: 1 });
			// @ts-expect-error a join takes a filter, not a predicate of op()
			q.join('badges', { as: 'b', on: joinOn });
			// @ts-expect-error having() takes a filter, not a predicate of op()
			q.groupBy(['id']).having(op('>', expressionRef('id'), literal(1)));
		});
	});

	it('does not judge the statement', () => {
		compiled(() => {
			q.columns(['id', 'name']).groupBy(['id']);
			q.where(op('>', fn('sum', expressionRef('id')), one));
			q.sum('name');
			q.groupBy(['id']).count().having(eq('name', 'a'));
		});
		const twice = () =>
			d.join('departments', { as: 'd', on: eq('d.id', 1) }).dump();
		expect(twice).toThrow("Query scope already binds qualifier 'd'.");
	});

	it('checks the object form', () => {
		const snake = createOrm({
			schema: staff,
			adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
		});
		const wrong = { nope: 1 };
		compiled(() => {
			q.where({ id: 1 });
			// @ts-expect-error not a column
			q.where({ nope: 1 });
			// @ts-expect-error id is a number
			q.where({ id: 'x' });
			// @ts-expect-error no key is a column
			q.where(wrong);
			// @ts-expect-error a key is a column of the table read
			d.where({ 'd.title': 'a' });
			// @ts-expect-error a part of a condition is not a column either
			q.where({ field: 1 });
			q.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 });
			const set = db.update('employees').set({ name: 'a' });
			// @ts-expect-error an object without a kind is not a condition
			set.where({});
			// @ts-expect-error an object without a kind is not a condition
			db.delete('employees').where({ field: 'id' });
			// @ts-expect-error an object without a kind is not a condition
			q.join('departments', { as: 'd', on: { field: 'id' } });
			snake.select('employees').where(eq('departmentId', 1));
			// @ts-expect-error the declared name is departmentId
			snake.select('employees').where(eq('department_id', 1));
		});
	});

	it('takes any string where the columns are unknown, and still checks a known range', () => {
		const untyped = createOrm({ model: staff.model, adapter });
		const anything = null as any;
		compiled(() => {
			const introspected = createOrm({
				schema: null as unknown as Awaited<ReturnType<typeof getSchemaFromDb>>,
				adapter,
			});
			for (const t of [
				untyped.select('employees'),
				introspected.select('employees'),
			]) {
				t.where(eq(name, 1)).having(eq('x.y', 1)).orderBy('zz');
				t.groupBy(['zz']).distinctOn('zz').sum('zz');
				t.columns(['zz']).coalesce(['zz', 'yy'], 'x').count('zz');
				t.orderBy({ zz: 'asc' }).orderBy([{ column: 'zz' }]);
				t.where({ zz: 1 }).orderBy(name);
				t.avg('zz').min('zz').max('zz').count({ field: 'zz' });
				t.join('departments', { as: 'd', on: eq(name, 1) });
			}
			for (const o of [untyped, introspected]) {
				o.update('employees').set({ zz: 1 }).where(eq(name, 1));
				o.delete('employees').where(eq(name, 1));
				o.upsert('employees')
					.values({ zz: 1 })
					.onConflict(['zz'])
					.doUpdate({ zz: 1 }, eq(name, 1));
			}
			const ofAnyOrm = (o: OrmInstance<any>) => {
				o.select('employees').where(eq(name, 1)).count(name).sum(name);
				o.select('employees').join('t', { on: eq(name, 1) });
				o.update('employees').set({ zz: 1 }).where(eq(name, 1));
				o.delete('employees').where(eq(name, 1));
				o.upsert('employees')
					.values({ zz: 1 })
					.onConflict(['zz'])
					.doUpdate({ zz: 1 }, eq(name, 1));
			};
			ofAnyOrm(anything);
			const ofAny = (t: QueryBuilder<any>) =>
				t.where(eq(name, 1)).columns([name]).orderBy(name).max(name);
			(t: QueryBuilder<any>) => t.groupBy([name]).distinctOn(name);
			ofAny(anything);
			const w = db
				.withCte('v')
				.fromUnnest({ id: [1] }, { id: 'int4' })
				.query((c) => {
					const j = c.select('employees').join('v', {
						on: eq('v.id', expressionRef('employees.id')),
					});
					j.where(eq('v.anything', 1));
					// @ts-expect-error not a column of employees
					j.where(eq('employees.nope', 1));
					return j;
				});
			w.dump();
		});
	});

	it('passes a query to a helper', () => {
		type Employee = NonNullable<RowOf<typeof q>>;
		const inferred = <T>(x: QueryBuilder<T>) => x.where(eq('id', 1));
		const exact = (x: QueryBuilder<Employee>) => x.where({ id: 1 });
		const unknowns = (x: QueryBuilder<unknown>) => x.where({ id: 1 });
		const anys = (x: QueryBuilder<any>) => x.where({ id: 1 });
		const withId = (x: QueryBuilder<{ id: number }>) => x;
		const any1 = <T>(x: AnyQueryBuilder<T>) => x.where(eq('id', 1));
		const object = <T>(x: AnyQueryBuilder<T>) => x.where({ id: 1 });
		const any2 = (x: AnyQueryBuilder<{ id: number }>) => x;
		const instance = (x: OrmInstance<any>) => x.select('employees');
		const d2 = db.select('departments');
		compiled(() => {
			for (const x of [q, d]) {
				inferred(x);
				exact(x);
				unknowns(x);
				anys(x);
			}
			// Another query without grouping would lose the key.
			const byId = q.groupBy(['id']);
			const countById = (x: typeof byId) => x.count();
			countById(byId);
			countById(q.groupBy(['id', 'name']));
			// @ts-expect-error not grouped
			countById(q);
			// @ts-expect-error grouped by another column
			countById(q.groupBy(['name']));
			// @ts-expect-error not grouped by name
			(): typeof byBoth => byId;
			const byBoth = q.groupBy(['id', 'name']);
			inferred(q.groupBy(['id']));
			exact(q.groupBy(['id']));
			unknowns(q.groupBy(['id']));
			anys(q.groupBy(['id']));
			any1(q.count());
			object(q);
			any2(q.columns(['id']).count());
			// @ts-expect-error the row of count() has no id
			any2(q.count());
			// @ts-expect-error the row of count() has no id
			withId(q.count());
			inferred(q.count());
			// @ts-expect-error another table
			exact(d2);
			// @ts-expect-error a projection of the table
			exact(q.columns(['id']));
			instance(db);
			// @ts-expect-error not a key of the row
			(x: QueryBuilder<Employee>) => x.where({ nope: 1 });
		});
		// A query without the aggregate would lose it in the row of `columns()`.
		const alias = q.columns(['id', expressionRef('id').as('n')]);
		const summed = alias.sum('id', 'n');
		const withSum = (x: typeof summed) => x.columns(['id']);
		compiled(() => {
			withSum(summed);
			// @ts-expect-error no aggregate
			withSum(alias);
		});
		const counted = (x: QueryBuilder<Employee>) => x.count();
		const merged = (x: QueryBuilder<Employee>) =>
			x.coalesce(['name', 'nickname'], 'shown');
		// A query written in the call keeps its row too.
		const rowOf = <T>(_: AnyQueryBuilder<T>) => [] as T[];
		const direct = () => rowOf(db.select('employees'));
		expectTypeOf<ReturnType<typeof direct>>().toEqualTypeOf<Employee[]>();
		const closed = () =>
			db
				.withCte('x')
				.as(q.columns(['id']))
				.query(db.select('employees'));
		expectTypeOf<RowOf<ReturnType<typeof closed>>>().toEqualTypeOf<Employee>();
		const anyColumns = (x: AnyQueryBuilder<Employee>) => x.columns(['id']);
		const alone = () => inferred(q.count());
		expectTypeOf<RowOf<ReturnType<typeof alone>>>().toEqualTypeOf<{
			readonly count: bigint;
		}>();
		const projected = (x: QueryBuilder<Employee>) => x.columns(['id']);
		expectTypeOf<RowOf<ReturnType<typeof projected>>>().toEqualTypeOf<{
			readonly id: number;
		}>();
		// The parameter does not change the name of the aggregate.
		const grouped = () => inferred(q.groupBy(['id']).count());
		expectTypeOf<RowOf<ReturnType<typeof grouped>>>().toEqualTypeOf<{
			readonly id: number;
			readonly count: bigint;
		}>();
		const kept = () => any1(q.groupBy(['id']).count());
		expectTypeOf<RowOf<ReturnType<typeof kept>>>().toEqualTypeOf<{
			readonly id: number;
			readonly count: bigint;
		}>();
		expectTypeOf<RowOf<ReturnType<typeof counted>>>().toEqualTypeOf<
			Flat<Partial<Employee> & { readonly count: bigint }>
		>();
		expectTypeOf<RowOf<ReturnType<typeof merged>>>().toEqualTypeOf<
			Flat<Partial<Employee> & { shown: string }>
		>();
		expectTypeOf<
			Awaited<ReturnType<ReturnType<typeof anyColumns>['all']>>[number]
		>().toBeAny();
	});

	it('does not take an output for the column of the same name in a helper', () => {
		const { employees, departments } = db.tables;
		// `salary` has the type of the column, `id` and `nickname` another one, and
		// `label` is no column.
		const salary = q.columns([employees.name.as('salary')]);
		const joined = q
			.join('departments', { as: 'd', on: eq('d.id', 1) })
			.columns([departments.title.as('id')]);
		const nickname = q.coalesce(['nickname', 'name'], 'nickname');
		const label = q.coalesce(['name'], 'label');
		const count = q.count();
		const page = <T>(x: QueryBuilder<T>) => x.limit(20);
		const anyPage = <T>(x: AnyQueryBuilder<T>) => x.limit(20);
		const id = <T>(x: QueryBuilder<T>) => x.columns(['id']);
		const none = <T>(x: QueryBuilder<T>) => x.columns([]);
		const star = <T>(x: QueryBuilder<T>) => x.columns(['*']);
		const optional = (x: QueryBuilder<{ nickname?: string }>) =>
			x.coalesce(['nickname'], 'shown');
		compiled(() => {
			// @ts-expect-error the column id is a number
			id(joined);
			page(salary);
			// @ts-expect-error the column nickname can be null
			optional(nickname);
			// @ts-expect-error the column nickname can be null
			page(nickname);
			anyPage(nickname);
			anyPage(salary);
			anyPage(joined);
			// @ts-expect-error another direction does not exist
			(x: QueryBuilder<{ id: number }>) => x.orderBy({ id: 'up' });
			// @ts-expect-error not a name
			(x: QueryBuilder<{ id: number }>) => x.orderBy(true);
		});
		type Rows<T> = Flat<NonNullable<RowOf<T>>>;
		const paged = () => page(label);
		expectTypeOf<Rows<ReturnType<typeof paged>>>().toEqualTypeOf<{
			label: string;
		}>();
		const idOfLabel = () => id(label);
		expectTypeOf<Rows<ReturnType<typeof idOfLabel>>>().toEqualTypeOf<{
			id: unknown;
		}>();
		const noneOfLabel = () => none(label);
		expectTypeOf<Rows<ReturnType<typeof noneOfLabel>>>().toEqualTypeOf<{
			label?: string;
		}>();
		const starOfLabel = () => star(label);
		expectTypeOf<Rows<ReturnType<typeof starOfLabel>>>().toEqualTypeOf<{
			label?: string;
		}>();
		const noneOfCount = () => none(count);
		expectTypeOf<Rows<ReturnType<typeof noneOfCount>>>().toEqualTypeOf<{
			readonly count?: bigint;
		}>();
		const noneOfGroup = () => none(q.groupBy(['id']).count());
		expectTypeOf<Rows<ReturnType<typeof noneOfGroup>>>().toEqualTypeOf<{
			readonly id?: number;
			readonly count?: bigint;
		}>();
		const idOfCount = () => id(q.groupBy(['id']).count());
		expectTypeOf<
			NonNullable<RowOf<ReturnType<typeof idOfCount>>>['id']
		>().toEqualTypeOf<number>();
		const twice = (x: typeof count) => x.count({ as: 'n' });
		expectTypeOf<Rows<ReturnType<typeof twice>>>().toEqualTypeOf<{
			readonly count: bigint;
			readonly n: bigint;
		}>();
		expect(id(label).dump().sql).toBe('SELECT employees.id FROM employees');
		expect(none(label).dump().sql).toBe('SELECT * FROM employees');
		expect(none(count).dump().sql).toBe('SELECT count(*) FROM employees');
		expect(none(q.groupBy(['id']).count()).dump().sql).toBe(
			'SELECT count(*) FROM employees GROUP BY employees.id',
		);
	});

	it('composes a query and its conditions through variables', () => {
		compiled(() => {
			let r = db.select('employees');
			if (cond) r = r.join('departments', { as: 'd', on: eq('d.id', 1) });
			r.where(eq('id', 1)).columns(['id']).count();
			let s = db.select('employees');
			if (cond) s = s.where(eq('id', 1));
			if (cond) s = s.orderBy('id');
			if (cond) s = s.limit(1);
			if (cond) s = s.groupBy(['id']);
			s.count();
			const pushed = [eq('id', 1)];
			for (const n of [1, 2]) pushed.push(eq('id', n));
			q.where(and(...pushed))
				.where(or(...pushed))
				.where(and(pushed));
			q.where(or(...[1, 2].map((n) => eq('id', n))));
			q.where(and(...[1, 2].map((n) => eq('id', n))));
			q.where(and(...[eq('id', 1), eq('name', 'a')]));
			q.where(or(...[eq('id', 1), eq('name', 'a')]));
			const intents: WhereIntent[] = [];
			intents.push(eq('id', 1), isNull('nickname'));
			q.where(and(...intents)).where(or(...intents));
			let w: WhereIntent = eq('id', 1);
			w = and(w, eq('name', 'a'));
			q.where(w);
			const wrong = [eq('id', 1), eq('nope', 2)];
			// @ts-expect-error not a column
			q.where(and(...wrong));
			// @ts-expect-error not a column
			q.where(and(wrong));
			// @ts-expect-error not a column
			q.where(or(...wrong));
		});
	});

	it('keeps every clause callable on a variable', () => {
		compiled(() => {
			const joined = cond ? d : d.limit(1);
			const summed = cond ? q.sum('id') : q.sum('id').limit(1);
			summed.where(eq('id', 1)).orderBy('id').groupBy(['id']);
			summed.having(gt('sum', 1)).distinctOn('id').sum('id', 'b');
			for (const x of [q.columns(['id']), joined, q.sum('id')]) {
				x.where(eq('id', 1));
				x.orderBy('id');
				x.groupBy(['id']);
				x.having(eq('id', 1));
				x.sum('id');
				x.distinctOn('id');
				x.limit(1);
			}
			const total = q.sum('id');
			total.where(eq('id', 1)).orderBy('sum').groupBy(['id']);
			total.having(gt('sum', 1)).sum('id', 'b').distinctOn('id').limit(1);
		});
	});

	it('refuses a string variable and takes columnName()', () => {
		const either = null as unknown as 'id' | 'name';
		const { employees, departments } = db.tables;
		compiled(() => {
			// @ts-expect-error any string
			q.where(eq(name, 1));
			// @ts-expect-error any string
			q.orderBy(name);
			// @ts-expect-error any string
			q.columns([name]);
			// @ts-expect-error any string
			q.sum(name);
			// @ts-expect-error any string
			q.groupBy([name]);
			// @ts-expect-error any string
			q.distinctOn(name);
			q.where(eq(either, 1)).orderBy(either).columns([either]);
			q.columns([name].map((n) => columnName(employees, n)));
			// @ts-expect-error a union of lists is passed whole
			q.columns([...(null as unknown as 'id'[] | 'name'[])]);
			q.columns(null as unknown as 'id'[] | 'name'[]);
		});
		const wanted = (n: string) => `d.${columnName(departments, n)}` as const;
		const f =
			' FROM employees JOIN departments AS d ON employees."departmentId" = d.id';
		expect(
			d
				.columns(['id'])
				.where(eq(wanted('title'), 'a'))
				.dump().sql,
		).toBe(`SELECT employees.id${f} WHERE d.title = $1`);
		expect(d.columns(['id']).orderBy(wanted('title')).dump().sql).toBe(
			`SELECT employees.id${f} ORDER BY d.title ASC`,
		);
		expect(
			d
				.columns(['id'])
				.where(
					existsSubquery(
						subquery('badges').where(eq('label', outerRef(wanted('title')))),
					),
				)
				.dump().sql,
		).toBe(
			`SELECT employees.id${f} WHERE EXISTS (SELECT 1 FROM badges AS badges_sq WHERE badges_sq.label = d.title)`,
		);
		expect(() => wanted('nope')).toThrow(
			"Table 'departments' has no column 'nope'.",
		);
	});

	it('gives the row of an aggregate its own keys', () => {
		const flag = null as unknown as 'id' | 'name';
		const list = null as unknown as ('id' | 'name')[];
		const pair = ['id', 'name'] as const;
		const pattern = null as unknown as `p_${string}`;
		const ids = null as unknown as readonly ['id'] | readonly [];
		const more = null as unknown as readonly ['id'] | readonly ['name'] | [];
		const star = null as unknown as readonly ['id'] | readonly ['*'] | [];
		const every = null as unknown as readonly ['id'] | typeof columns | [];
		const columns = [
			'id',
			'name',
			'nickname',
			'salary',
			'period',
			'departmentId',
		] as const;
		const make = () => ({
			whole: q.where(eq('id', 1)),
			alone: q.count(),
			before: q.groupBy(['id']).count({ as: 'n' }).sum('id'),
			after: q.count({ as: 'n' }).groupBy(['id']),
			both: q.groupBy(['id']).count({ as: 'n' }).groupBy(['name']),
			refs: q.groupBy([db.tables.employees.id]).count(),
			none: q.count().columns([]),
			min: q.min('salary'),
			minAs: q.min('salary', 'low'),
			max: q.max('salary'),
			sum: q.sum('salary'),
			avg: q.avg('salary'),
			orStar: q.columns(star).count(),
			orEvery: q.columns(every).count(),
			orStarMerged: q.columns(star).coalesce(['name'], 'a'),
			orEveryMerged: q.columns(every).coalesce(['name'], 'a'),
			projected: q.count({ as: 'n' }).columns(['id']),
			ungrouped: q.columns(['id']).groupBy(['name']).count(),
			joined: d.columns([]),
			dotted: d.groupBy(['d.title']).count(),
			given: db
				.select<'employees', { id: string }>('employees')
				.groupBy(['salary'])
				.count(),
			listed: q.groupBy(list).count(),
			mixed: q.groupBy(['id', ...list]).count(),
			tuple: q.groupBy(pair).count(),
			chosen: q.groupBy([flag]).count(),
			alias: q.count({ as: flag }),
			open: q.count({ as: name }),
			patterned: q.count({ as: pattern }),
			empty: q.count({ as: '' }),
			literal: q.count({ as: 'p_n' }),
			question: q.count({ as: '?n' }),
			coalesced: q
				.coalesce(['name', 'nickname'], 'a')
				.coalesce(['nickname', 'name'], 'b'),
			replaced: q.coalesce(['name', 'nickname'], 'a').columns(['id']),
			cleared: q.columns([]).coalesce(['name', 'nickname'], 'a'),
			starred: q.count().columns(['*']),
			optional: q.count(null as unknown as { as?: 'n' }),
			either: q.columns(ids).count(),
			oneOf: q.columns(more).count(),
			eitherMerged: q.columns(ids).coalesce(['name', 'nickname'], 'a'),
		});
		type M = {
			[K in keyof ReturnType<typeof make>]: RowOf<ReturnType<typeof make>[K]>;
		};
		type Whole = RowOf<typeof q>;
		type N = { readonly count: bigint };
		expectTypeOf<M['whole']>().toEqualTypeOf<Whole>();
		expectTypeOf<M['alone']>().toEqualTypeOf<N>();
		expectTypeOf<M['before']>().toEqualTypeOf<{
			readonly id: number;
			readonly n: bigint;
			readonly sum: unknown;
		}>();
		expectTypeOf<M['after']>().toEqualTypeOf<{
			readonly id: number;
			readonly n: bigint;
		}>();
		expectTypeOf<M['both']>().toEqualTypeOf<{
			readonly id: number;
			readonly name: string;
			readonly n: bigint;
		}>();
		expectTypeOf<M['refs']>().toEqualTypeOf<
			Flat<{ readonly id: number } & N>
		>();
		expectTypeOf<M['none']>().toEqualTypeOf<N>();
		expectTypeOf<M['projected']>().toEqualTypeOf<{
			readonly id: number;
			readonly n: bigint;
		}>();
		expectTypeOf<M['ungrouped']>().toEqualTypeOf<
			Flat<{ readonly id: number } & N>
		>();
		// The SQL also returns the columns of the joined table.
		expectTypeOf<M['joined']>().toEqualTypeOf<Whole>();
		expectTypeOf<M['dotted']>().toEqualTypeOf<N>();
		expectTypeOf<M['given']>().toEqualTypeOf<N>();
		type Maybe2 = Flat<{ readonly id?: number; readonly name?: string } & N>;
		expectTypeOf<M['listed']>().toEqualTypeOf<Maybe2>();
		expectTypeOf<M['mixed']>().toEqualTypeOf<Maybe2>();
		expectTypeOf<M['tuple']>().toEqualTypeOf<
			Flat<{ readonly id: number; readonly name: string } & N>
		>();
		expectTypeOf<M['chosen']>().toEqualTypeOf<Maybe2>();
		expectTypeOf<M['alias']>().toEqualTypeOf<
			Flat<{
				readonly id?: bigint;
				readonly name?: bigint;
			}>
		>();
		// The SQL returns one key the type does not name.
		expectTypeOf<keyof M['open']>().toBeNever();
		expectTypeOf<keyof M['patterned']>().toBeNever();
		expectTypeOf<keyof M['empty']>().toBeNever();
		expectTypeOf<M['literal']>().toEqualTypeOf<{ readonly p_n: bigint }>();
		expectTypeOf<M['question']>().toEqualTypeOf<{ readonly '?n': bigint }>();
		expectTypeOf<keyof M['coalesced']>().toEqualTypeOf<'a' | 'b'>();
		expectTypeOf<keyof M['replaced']>().toEqualTypeOf<'id'>();
		expectTypeOf<keyof M['cleared']>().toEqualTypeOf<'a'>();
		expectTypeOf<M['starred']>().toEqualTypeOf<Flat<Whole & N>>();
		// Without the option, the SQL names the column count.
		expectTypeOf<M['optional']>().toEqualTypeOf<{ readonly n: bigint }>();
		expectTypeOf<M['either']>().toEqualTypeOf<
			Flat<{ readonly id?: number } & N>
		>();
		expectTypeOf<M['oneOf']>().toEqualTypeOf<Maybe2>();
		expectTypeOf<M['orStar']>().toEqualTypeOf<Flat<Partial<Whole> & N>>();
		expectTypeOf<M['orEvery']>().toEqualTypeOf<Flat<Partial<Whole> & N>>();
		type Merged = keyof Whole | 'a';
		expectTypeOf<keyof M['orStarMerged']>().toEqualTypeOf<Merged>();
		expectTypeOf<keyof M['orEveryMerged']>().toEqualTypeOf<Merged>();
		expectTypeOf<M['min']>().toEqualTypeOf<{ readonly min: unknown }>();
		expectTypeOf<M['minAs']>().toEqualTypeOf<{ readonly low: unknown }>();
		expectTypeOf<M['max']>().toEqualTypeOf<{ readonly max: unknown }>();
		expectTypeOf<M['sum']>().toEqualTypeOf<{ readonly sum: unknown }>();
		expectTypeOf<M['avg']>().toEqualTypeOf<{ readonly avg: unknown }>();
		expectTypeOf<M['eitherMerged']['id']>().toEqualTypeOf<number | undefined>();
		expectTypeOf<keyof M['eitherMerged']>().toEqualTypeOf<'id' | 'a'>();
		expect(() => d.groupBy(['d.title']).count().dump()).toThrow(
			"Table 'employees' has no column 'd.title'.",
		);
	});

	it('takes an output of the last projection only, and none in distinctOn', () => {
		compiled(() => {
			const n = q.columns([col('id', 'n')]);
			n.orderBy('n');
			// @ts-expect-error the second list has no output n
			n.columns(['id']).orderBy('n');
			// @ts-expect-error the second list has no output n
			n.columns(['id']).having(eq('n', 1));
			q.sum('id', 'n').columns(['id']).orderBy('n').having(gt('n', 1));
			// @ts-expect-error DISTINCT ON reads the table
			q.sum('id', 'n').distinctOn('n');
			const byRef = q.columns([db.tables.employees.id]);
			byRef.orderBy('id');
			// @ts-expect-error the output of a column reference is its column
			byRef.orderBy('zz');
			// The name of this output is not known, so a plain name may be it.
			q.count({ as: name }).orderBy('zz');
			// @ts-expect-error a qualified name is still a column of d
			d.count({ as: name }).orderBy('d.zz');
			const dynamic = q.join('badges', { as: name, on: eq('id', 1) });
			dynamic.where(eq('id', 1));
			// @ts-expect-error the alias opens no plain name
			dynamic.where(eq('zz', 1));
		});
	});

	it('takes a choice between two names, two lists or two kinds of join', () => {
		const list = null as unknown as readonly ['id'] | readonly ['id', 'name'];
		const choice = cond ? 'id' : 'd.title';
		const make = () => ({
			lists: q.groupBy(list).count(),
			joined: d.groupBy([db.tables.departments.id]).count(),
			own: d.groupBy([db.tables.employees.id]).count(),
			unnamed: q.count({ as: name }).groupBy(['id']),
			patterned: q.sum('id', null as unknown as `p_${string}`).groupBy(['id']),
			collided: q.groupBy(['id']).count({ as: cond ? 'id' : 'n' }),
			twice: q.count({ as: cond ? 'n' : 'm' }).avg('id', 'n'),
		});
		type M = {
			[K in keyof ReturnType<typeof make>]: RowOf<ReturnType<typeof make>[K]>;
		};
		expectTypeOf<M['lists']>().toEqualTypeOf<{
			readonly id: number;
			readonly name?: string;
			readonly count: bigint;
		}>();
		expectTypeOf<M['joined']>().toEqualTypeOf<{ readonly count: bigint }>();
		expectTypeOf<M['own']>().toEqualTypeOf<{
			readonly id: number;
			readonly count: bigint;
		}>();
		expectTypeOf<M['unnamed']>().toEqualTypeOf<{ readonly id: number }>();
		expectTypeOf<M['patterned']>().toEqualTypeOf<{ readonly id: number }>();
		expectTypeOf<M['collided']['id']>().toEqualTypeOf<number | bigint>();
		expectTypeOf<M['twice']['n']>().toEqualTypeOf<unknown>();
		compiled(() => {
			d.orderBy(choice);
			// @ts-expect-error one of the two is not a column
			d.orderBy(cond ? 'id' : 'd.zz');
			const either = db
				.select('departments')
				.join(
					'employees',
					cond ? { as: 'e' } : { as: 'e', on: eq('e.departmentId', 1) },
				);
			either.where(eq('title', 'a'));
		});
	});

	it('checks the bodies a comparison, a list and doUpdate hold', () => {
		const wrong = subquery('departments').select('zz');
		const up = db
			.upsertInto(db.tables.departments)
			.values({ id: 1, title: 'a' })
			.onConflict(['id']);
		compiled(() => {
			const body = subquery('departments').select('id');
			q.where(eq('id', body.where(eq('id', outerRef('salary')))));
			// @ts-expect-error not a column of employees
			q.where(eq('id', body.where(eq('id', outerRef('zz')))));
			const built = db.select('departments').columns(['id']);
			// @ts-expect-error not a column of employees
			q.where(eq('id', built.where(eq('id', outerRef('employees.zz')))));
			// @ts-expect-error not a column of employees
			q.having(eq('id', body.where(eq('id', outerRef('zz')))));
			// @ts-expect-error not a column of employees
			q.where(expressionRef('id').eq(body.where(eq('id', outerRef('zz')))));
			const deep = (ref: 'id' | 'title') =>
				existsSubquery(
					subquery('departments').where(
						existsSubquery(subquery('badges').where(eq('id', outerRef(ref)))),
					),
				);
			q.where(deep('id'));
			const wrongDeep = subquery('departments').where(
				existsSubquery(subquery('badges').where(eq('id', outerRef('salary')))),
			);
			// @ts-expect-error salary is of employees, two queries up, not of departments
			q.where(existsSubquery(wrongDeep));
			// @ts-expect-error a string variable in a body
			q.where(eq('id', body.where(eq(name, 1))));
			// @ts-expect-error a string variable in outerRef()
			q.where(eq('id', body.where(eq('id', outerRef(name)))));
			// @ts-expect-error a wrong name stays one when a second select() replaces it
			q.where(eq('id', subquery('departments').select('zz').select('id')));
			// @ts-expect-error the aggregate keeps the name it was given
			q.where(eq('id', subquery('departments').select('zz').count()));
			d.orderBy([{ column: expressionRef('d.title') }]);
			// @ts-expect-error departments has no such column
			d.orderBy([{ column: expressionRef('d.zz') }]);
			// @ts-expect-error not a column of the body
			q.orderBy(fn('abs', wrong));
			up.doUpdate({ title: 'b' }, eq('title', 'a'));
			// @ts-expect-error not a column of the target
			up.doUpdate({ title: 'b' }, eq('zz', 'a'));
			// @ts-expect-error not a column of the body
			up.doUpdate({ title: 'b' }, eq('id', wrong));
			db.withCte('v')
				.as(q)
				.query((c) => {
					const inCte = c
						.upsert('departments')
						.values({ id: 1, title: 'a' })
						.onConflict(['id']);
					inCte.doUpdate({ title: 'b' }, eq('title', 'a'));
					// @ts-expect-error not a column of the target
					inCte.doUpdate({ title: 'b' }, eq('zz', 'a'));
					return c.select('v');
				});
		});
	});

	it('leaves the names of an open CTE to PostgreSQL', () => {
		const other = db.select<'employees', { id: number }>('employees');
		compiled(() => {
			db.withCte('b')
				.as(q.columns(['*', col('id', 'n')]))
				.query((c) => c.select('b').where(eq('b.other', 1)));
			db.withCte('b')
				.as(other)
				.query((c) => {
					const b = c.select('b').where(eq('b.salary', '1'));
					// @ts-expect-error the schema has no such column
					b.where(eq('b.zz', 1));
					return b;
				});
			db.withCte('b')
				.as(q.columns(['id', col('id', 'n')]))
				.query((c) => {
					const b = c.select('b').where(eq('b.n', 1));
					// @ts-expect-error a closed list without it
					b.where(eq('b.salary', 1));
					return b;
				});
			other.coalesce(['nickname', 'name'], 'x');
			// @ts-expect-error not a column of the schema
			other.coalesce(['zz'], 'x');
		});
	});

	it('checks the names an aggregate helper holds', () => {
		compiled(() => {
			q.columns([count('id').as('n'), sum('salary').as('s')]);
			q.columns([count().as('n')]).having(gt(count(), 1));
			q.orderBy(max('id')).having(gt(max('employees.id'), 1));
			d.columns([avg('d.id').as('a'), sum(distinct('id')).as('m')]);
			q.columns([count('id').filter(eq('name', 'a')).as('n')]);
			// @ts-expect-error not a column
			q.columns([count('zz').as('n')]);
			// @ts-expect-error not a column
			q.columns([sum('zz').as('n')]);
			// @ts-expect-error departments has no such column
			d.columns([avg('d.zz').as('n')]);
			// @ts-expect-error not a column
			q.columns([sum(distinct('zz')).as('n')]);
			// @ts-expect-error not a column
			q.columns([count('id').filter(eq('zz', 'a')).as('n')]);
			// @ts-expect-error not a column
			q.orderBy(max('zz'));
			// @ts-expect-error not a column
			q.having(gt(max('zz'), 1));
			// @ts-expect-error not a column
			q.columns([cast(sum('zz'), 'int4').as('n')]);
		});
	});

	it('checks the last name of a long chain', () => {
		const long = () =>
			q
				.join('departments', { as: 'a', on: eq('a.id', 1) })
				.join('departments', { as: 'b', on: eq('b.id', 1) })
				.join('badges', { as: 'c', on: eq('c.id', 1) })
				.join('badges', { as: 'f', on: eq('f.id', 1) })
				.where(and(eq('a.title', 'x'), or(eq('b.title', 'x'), eq('id', 1))))
				.where(existsSubquery(subquery('badges').where(eq('id', 1))))
				.columns(['id', fn('abs', expressionRef('c.id')).as('n')])
				.groupBy(['id', 'name'])
				.sum('salary', 's')
				.count({ as: 'm' })
				.having(and(gt('s', 1), gt('m', 1n)))
				.orderBy('n')
				.orderBy('f.id');
		compiled(() => {
			const chain = long();
			chain.where(eq('f.id', 1)).orderBy('m');
			// @ts-expect-error badges has no such column
			chain.where(eq('f.nope', 1));
			// @ts-expect-error neither a column nor an output
			chain.orderBy('nope');
		});
	});

	it('takes column references beside names', () => {
		const { employees: e, departments: t } = db.tables;
		compiled(() => {
			d.orderBy(e.id).orderBy(t.title).groupBy([e.id, 'name', t.title]);
			d.distinctOn(e.id, 'name');
			d.columns([fn('count', distinct(e.id)).as('x')]);
			d.columns([fn('count', distinct(t.id)).as('x')]);
			d.columns([rowNumber().partitionBy(t.id, 'id').orderBy(e.id).as('x')]);
			d.columns([lag(e.salary).orderBy(t.title).as('x')]);
			d.columns([rowNumber().partitionBy(e.id).orderBy(t.id).as('x')]);
			d.columns([lag(t.title).orderBy('id').as('x')]);
		});
	});
});
