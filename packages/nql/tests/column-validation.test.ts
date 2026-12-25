import { describe, expect, it } from 'vitest';
import {
	type ColumnValidatorSchema,
	compile,
	createCompiler,
	parse,
} from '../src/index.js';

/**
 * Mock schema implementing ColumnValidatorSchema for testing.
 * Models a simple e-commerce domain: users, orders, products, categories.
 */
function createMockSchema(): ColumnValidatorSchema {
	const tables: Record<
		string,
		{
			columns: { name: string }[];
			pseudoColumns?: { parentRole: string; childRole: string }[];
		}
	> = {
		users: {
			columns: [
				{ name: 'id' },
				{ name: 'name' },
				{ name: 'email' },
				{ name: 'active' },
				{ name: 'createdAt' },
			],
		},
		orders: {
			columns: [
				{ name: 'id' },
				{ name: 'userId' },
				{ name: 'total' },
				{ name: 'status' },
				{ name: 'createdAt' },
			],
		},
		products: {
			columns: [
				{ name: 'id' },
				{ name: 'name' },
				{ name: 'price' },
				{ name: 'categoryId' },
			],
		},
		categories: {
			columns: [
				{ name: 'id' },
				{ name: 'name' },
				{ name: 'sortOrder' },
				{ name: 'parentId' },
			],
			pseudoColumns: [{ parentRole: 'parent', childRole: 'children' }],
		},
	};

	const relations: Record<string, { name: string; target: string }[]> = {
		users: [{ name: 'orders', target: 'orders' }],
		orders: [
			{ name: 'user', target: 'users' },
			{ name: 'products', target: 'products' },
		],
		categories: [
			{ name: 'parent', target: 'categories' },
			{ name: 'children', target: 'categories' },
		],
	};

	return {
		getTable(name: string) {
			return tables[name];
		},
		getRelationsFrom(sourceTable: string) {
			return relations[sourceTable] ?? [];
		},
	};
}

describe('Column Validation', () => {
	const schema = createMockSchema();

	describe('valid queries — no errors', () => {
		it('should accept valid simple columns', () => {
			const result = compile('users | select id, name, email', schema);
			expect(result.success).toBe(true);
		});

		it('should accept wildcard select', () => {
			const result = compile('users | select *', schema);
			expect(result.success).toBe(true);
		});

		it('should accept valid WHERE column', () => {
			const result = compile('users | where active = true', schema);
			expect(result.success).toBe(true);
		});

		it('should accept valid ORDER BY column', () => {
			const result = compile('users | order by createdAt desc', schema);
			expect(result.success).toBe(true);
		});

		it('should accept valid GROUP BY column', () => {
			const result = compile(
				'orders | select status, count(*) as cnt | group by status',
				schema,
			);
			expect(result.success).toBe(true);
		});

		it('should accept valid aggregate function column', () => {
			const result = compile(
				'orders | select sum(total) as totalRevenue',
				schema,
			);
			expect(result.success).toBe(true);
		});

		it('should accept valid SELECT function argument columns', () => {
			const result = compile('users | select lower(name) as x', schema);
			expect(result.success).toBe(true);
		});

		it('should not validate named params in SELECT function args as columns', () => {
			const result = compile(
				'users | select lower(:nope) as x',
				schema,
				undefined,
				{
					params: { nope: 'alice' },
				},
			);
			expect(result.success).toBe(true);
		});

		it('should accept valid relation path (relation.column)', () => {
			const result = compile('orders | select id, user.name', schema);
			expect(result.success).toBe(true);
		});

		it('should accept valid pseudo-column path (parent.name)', () => {
			const result = compile(
				'categories | select id, name, parent.name',
				schema,
			);
			expect(result.success).toBe(true);
		});

		it('should accept valid BETWEEN columns', () => {
			const result = compile('orders | where total between 10 and 100', schema);
			expect(result.success).toBe(true);
		});

		it('should accept valid IN columns', () => {
			const result = compile(
				'orders | where status in ("pending", "shipped")',
				schema,
			);
			expect(result.success).toBe(true);
		});

		it('should accept valid IS NULL column', () => {
			const result = compile('users | where email is null', schema);
			expect(result.success).toBe(true);
		});

		it('should accept valid LIKE column', () => {
			const result = compile('users | where name like "%john%"', schema);
			expect(result.success).toBe(true);
		});

		it('should accept valid INSERT columns', () => {
			const result = compile(
				'insert into users set name = "John", email = "john@example.com"',
				schema,
			);
			expect(result.success).toBe(true);
		});

		it('should accept valid UPDATE columns', () => {
			const result = compile(
				'update users set active = false where id = 1',
				schema,
			);
			expect(result.success).toBe(true);
		});

		it('should accept valid UPSERT columns', () => {
			const result = compile(
				'upsert into users on (email) set name = "John", email = "john@example.com"',
				schema,
			);
			expect(result.success).toBe(true);
		});

		it('should accept valid RETURNING columns', () => {
			const result = compile(
				'insert into users set name = "John" | select id, name',
				schema,
			);
			expect(result.success).toBe(true);
		});
	});

	describe('invalid columns — produces errors', () => {
		it('should reject non-existent column in SELECT', () => {
			const result = compile('users | select id, namee', schema);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.code).toBe('ERR-SEM-001');
			expect(result.errors[0]?.message).toContain(
				"Column 'namee' does not exist on table 'users'",
			);
			expect(result.errors[0]?.message).toContain('Available columns:');
		});

		it('should reject non-existent column in WHERE', () => {
			const result = compile('users | where actve = true', schema);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain(
				"Column 'actve' does not exist on table 'users'",
			);
		});

		it('should reject non-existent column in ORDER BY', () => {
			const result = compile('users | order by sortOrder2 desc', schema);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain(
				"Column 'sortOrder2' does not exist on table 'users'",
			);
		});

		it('should reject non-existent column in GROUP BY', () => {
			const result = compile(
				'orders | select statusX, count(*) as cnt | group by statusX',
				schema,
			);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain("Column 'statusX'");
		});

		it('should reject non-existent column in aggregate', () => {
			const result = compile(
				'orders | select sum(totall) as totalRevenue',
				schema,
			);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain(
				"Column 'totall' does not exist on table 'orders'",
			);
		});

		it('should reject non-existent column in SELECT function args', () => {
			const result = compile('users | select lower(nope) as x', schema);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.code).toBe('ERR-SEM-001');
			expect(result.errors[0]?.message).toContain(
				"Column 'nope' does not exist on table 'users'",
			);
		});

		it('should reject non-existent column in nested SELECT function arg expressions', () => {
			const result = compile(
				'users | select round(nope + :d) as x',
				schema,
				undefined,
				{ params: { d: 1 } },
			);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.code).toBe('ERR-SEM-001');
			expect(result.errors[0]?.message).toContain(
				"Column 'nope' does not exist on table 'users'",
			);
		});

		it('should reject non-existent column on relation target', () => {
			const result = compile('orders | select id, user.namee', schema);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain(
				"Column 'namee' does not exist on table 'users'",
			);
		});

		it('should reject non-existent column in INSERT', () => {
			const result = compile('insert into users set namee = "John"', schema);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain(
				"Column 'namee' does not exist on table 'users'",
			);
		});

		it('should reject non-existent column in UPDATE', () => {
			const result = compile(
				'update users set actve = false where id = 1',
				schema,
			);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain(
				"Column 'actve' does not exist on table 'users'",
			);
		});

		it('should reject non-existent column in UPSERT', () => {
			const result = compile(
				'upsert into users on (email) set namee = "John", email = "john@example.com"',
				schema,
			);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain(
				"Column 'namee' does not exist on table 'users'",
			);
		});

		it('should reject non-existent column in RETURNING', () => {
			const result = compile(
				'insert into users set name = "John" | select id, namee',
				schema,
			);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain(
				"Column 'namee' does not exist on table 'users'",
			);
		});

		it('should reject non-existent column in BETWEEN', () => {
			const result = compile(
				'orders | where totall between 10 and 100',
				schema,
			);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain("Column 'totall'");
		});

		it('should reject non-existent column in IN', () => {
			const result = compile(
				'orders | where statusX in ("pending", "shipped")',
				schema,
			);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain("Column 'statusX'");
		});

		it('should reject non-existent column in IS NULL', () => {
			const result = compile('users | where emaill is null', schema);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain("Column 'emaill'");
		});

		it('should reject non-existent column in pseudo-column path', () => {
			const result = compile('categories | select id, parent.namee', schema);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain(
				"Column 'namee' does not exist on table 'categories'",
			);
		});
	});

	describe('JSON predicates (#1878)', () => {
		it.each([
			"payload->>'x' = 'a'",
			"json_extract_text(payload, 'x') = 'a'",
			"json_contains(payload, '{}')",
			"json_contained_by(payload, '{}')",
			"json_exists(payload, 'x')",
			"payload ? 'x'",
			"payload @> '{}'",
			"payload <@ '{}'",
		])('refuses a column the table does not have: %s', (condition) => {
			for (const input of [
				`orders | where ${condition}`,
				`users | where some(orders, ${condition})`,
				`users | where some(orders as o, ${condition.replace('payload', 'o.payload')})`,
			])
				expect(compile(input, schema).errors.map((e) => e.message)).toEqual([
					"Column 'payload' does not exist on table 'orders'. Available columns: id, userId, total, status, createdAt",
				]);
		});
	});

	describe('relation filter context validation', () => {
		it('should validate inner scope column in relation filter', () => {
			const result = compile(
				"users | where some(orders as o, o.statusX = 'pending')",
				schema,
			);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain(
				"Column 'statusX' does not exist on table 'orders'",
			);
		});

		it('should validate outer scope (bare column) in relation filter', () => {
			const result = compile(
				"users | where some(orders as o, o.status = 'pending' and activee = true)",
				schema,
			);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain(
				"Column 'activee' does not exist on table 'users'",
			);
		});

		it('should accept valid columns in relation filter', () => {
			const result = compile(
				"users | where some(orders as o, o.status = 'pending' and active = true)",
				schema,
			);
			expect(result.success).toBe(true);
		});

		it('should accept valid column in dot-syntax relation filter', () => {
			const result = compile(
				'users | where some(orders).status = true',
				schema,
			);
			expect(result.success).toBe(true);
		});

		it('should reject invalid column in dot-syntax relation filter', () => {
			const result = compile(
				'users | where some(orders).statusX = true',
				schema,
			);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain(
				"Column 'statusX' does not exist on table 'orders'",
			);
		});
	});

	describe('nested quantifier scope (#1828)', () => {
		it('looks a nested relation up on the table the enclosing one reached', () => {
			const result = compile(
				"users | where some(orders, some(products, name = 'x'))",
				schema,
			);
			expect(result.errors).toEqual([]);
			expect(result.success).toBe(true);
		});

		it('refuses a nested relation the reached table does not declare', () => {
			const result = compile(
				'users | where some(orders, some(orders, id = 1))',
				schema,
			);
			expect(result.success).toBe(false);
			expect(
				result.errors.map(({ code, message }) => ({ code, message })),
			).toEqual([
				{
					code: 'ERR-SEM-007',
					message:
						"some('orders'): 'orders' is not a relation of table 'orders'. One of its relations may be meant: 'user' (users), 'products' (products).",
				},
			]);
		});

		it('validates a sub-query in a body against its own table', () => {
			const result = compile(
				'users | where some(orders, id in (products | where userId = 1 | select id))',
				schema,
			);
			expect(result.success).toBe(false);
			expect(
				result.errors.map(({ code, message }) => ({ code, message })),
			).toEqual([
				{
					code: 'ERR-SEM-001',
					message:
						"Column 'userId' does not exist on table 'products'. Available columns: id, name, price, categoryId",
				},
			]);
		});

		it('lets a sub-query read a column named like an outer HAVING alias', () => {
			const result = compile(
				"users | group by id | where some(orders, id in (products | where name = 'x' | select id)) | select id, count(*) as name",
				schema,
			);
			expect(result.errors).toEqual([]);
			expect(result.success).toBe(true);
		});

		it.each([
			[
				'a bare name, on the row the inner quantifier starts from',
				"users | where some(orders, some(products as p, email = 'x'))",
				"Column 'email' does not exist on table 'orders'. Available columns: id, userId, total, status, createdAt",
			],
			[
				'the alias of an outer quantifier, on the row that one reached',
				"users | where some(orders as o, some(products as p, o.email = 'x'))",
				"Column 'email' does not exist on table 'orders'. Available columns: id, userId, total, status, createdAt",
			],
			[
				'a bare name on the right, on the row the inner quantifier starts from',
				'users | where some(orders, some(products as p, p.name = email))',
				"Column 'email' does not exist on table 'orders'. Available columns: id, userId, total, status, createdAt",
			],
			[
				'the alias of an outer quantifier, in a body without one',
				"users | where some(orders as o, some(products, o.email = 'x'))",
				"Column 'email' does not exist on table 'orders'. Available columns: id, userId, total, status, createdAt",
			],
			[
				'a bare name after a sub-query, on the same row as before it',
				"users | where some(orders, some(products as p, p.id in (products | select id) and email = 'x'))",
				"Column 'email' does not exist on table 'orders'. Available columns: id, userId, total, status, createdAt",
			],
			[
				'a bare name after a nested quantifier, on the same row as before it',
				"users | where some(orders as o, some(products as p, p.name = 'x') and status = 'x')",
				"Column 'status' does not exist on table 'users'. Available columns: id, name, email, active, createdAt",
			],
		])('validates %s', (_, input, message) => {
			expect(compile(input, schema).errors.map((e) => e.message)).toEqual([
				message,
			]);
		});

		it.each([
			"users | where some(orders, some(products as p, status = 'x'))",
			"users | where some(orders as o, some(products as p, o.status = 'x'))",
			'users | where some(orders, some(products as p, p.name = status))',
		])('accepts a column of that row: %s', (input) => {
			expect(compile(input, schema).errors).toEqual([]);
		});

		it('carries the row that the name of a table reads', () => {
			const condition = (where: string) => {
				let node = compile(`users | where ${where}`, schema).ast?.query
					?.where as { kind: string; where?: unknown };
				while (node.kind === 'relationFilter') node = node.where as typeof node;
				return node;
			};
			expect(
				condition("some(orders as o, some(products as p, users.email = 'x'))"),
			).toEqual({
				kind: 'comparison',
				field: 'email',
				row: 2,
				operator: 'eq',
				value: 'x',
			});
			expect(
				condition(
					'some(orders as o, some(products as p, p.name = users.email))',
				),
			).toEqual({
				kind: 'comparison',
				field: 'name',
				operator: 'eq',
				value: { kind: 'fieldRef', column: 'email', scope: 'outer', row: 2 },
			});
			// The related row itself: a column of the tested row carries nothing.
			expect(condition("some(orders, orders.status = 'x')")).toEqual({
				kind: 'comparison',
				field: 'status',
				operator: 'eq',
				value: 'x',
			});
		});

		it.each(['count(*) > 1', 'sum(total) > 1'])(
			'refuses the aggregate %s in the condition of a quantifier',
			(condition) => {
				const name = condition.slice(0, condition.indexOf('('));
				for (const input of [
					`users | where some(orders, ${condition}) | select id`,
					`users | group by id | where some(orders, ${condition}) | select id`,
				])
					expect(compile(input, schema).errors.map((e) => e.message)).toEqual([
						`${name}() is an aggregate, and the condition of a relation quantifier tests one related row at a time. Compare a column of that row instead.`,
					]);
			},
		);

		it('hides a select alias only from the body of a quantifier', () => {
			const grouped = (where: string) =>
				compile(
					`users | group by id | where ${where} | select id, count(*) as status`,
					schema,
				);
			const inOrders = (where: object) => ({
				kind: 'relationFilter',
				relation: ['orders'],
				where,
				mode: 'some',
			});
			expect(grouped("some(orders, status = 'x')").ast?.query?.having).toEqual(
				inOrders({
					kind: 'comparison',
					field: 'status',
					operator: 'eq',
					value: 'x',
				}),
			);
			expect(
				grouped('some(orders, status is null)').ast?.query?.having,
			).toEqual(
				inOrders({ kind: 'null', field: 'status', operator: 'isNull' }),
			);
			expect(
				grouped("some(orders, status = 'x') and status > 1").errors.map(
					(e) => e.message,
				),
			).toEqual([
				"HAVING cannot reference SELECT alias 'status'. PostgreSQL does not allow SELECT aliases in HAVING; repeat the aggregate expression or filter the result in an outer query.",
			]);
		});

		it('leaves no quantifier scope behind after a refusal', () => {
			const compiler = createCompiler({}, schema);
			const program = (input: string) => {
				const parsed = parse(input);
				if (!parsed.ast) throw new Error(`cannot parse ${input}`);
				return parsed.ast;
			};
			expect(() =>
				compiler.compile(program('users | where some(orders, unknown = 1)')),
			).toThrow("Column 'unknown' does not exist on table 'orders'");
			expect(() =>
				compiler.compile(program('users | where some(orders, id = 1)')),
			).not.toThrow();
		});
	});

	describe('snake_case ↔ camelCase column name matching', () => {
		it('should accept snake_case equivalent of camelCase schema column', () => {
			const result = compile('users | where created_at is null', schema);
			expect(result.success).toBe(true);
		});

		it('should accept camelCase column directly', () => {
			const result = compile('users | where createdAt is null', schema);
			expect(result.success).toBe(true);
		});

		it('should reject column that matches neither camelCase nor snake_case', () => {
			const result = compile('users | where created_att is null', schema);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain(
				"Column 'created_att' does not exist on table 'users'",
			);
		});

		it('should accept snake_case column in SELECT', () => {
			const result = compile('orders | select id, user_id, created_at', schema);
			expect(result.success).toBe(true);
		});

		it('should accept snake_case column in ORDER BY', () => {
			const result = compile('users | order by created_at desc', schema);
			expect(result.success).toBe(true);
		});
	});

	describe('backward compatibility — no schema', () => {
		it('should accept any column when no schema is provided', () => {
			const result = compile('users | select nonExistent', null);
			expect(result.success).toBe(true);
		});

		it('should accept any column when schema is undefined', () => {
			const result = compile('users | select nonExistent', undefined);
			expect(result.success).toBe(true);
		});

		it('should accept any column when schema lacks getTable', () => {
			const result = compile('users | select nonExistent', { foo: 'bar' });
			expect(result.success).toBe(true);
		});
	});

	describe('unknown table validation', () => {
		it('should reject unknown table in SELECT query', () => {
			const result = compile('unknown_table | select anyColumn', schema);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain(
				"Table 'unknown_table' does not exist",
			);
		});

		it('should reject unknown table in INSERT', () => {
			const result = compile('insert into unknown_table set col = 1', schema);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain(
				"Table 'unknown_table' does not exist",
			);
		});

		it('should reject unknown table in DELETE', () => {
			const result = compile('delete from unknown_table where id = 1', schema);
			expect(result.success).toBe(false);
			expect(result.errors[0]?.message).toContain(
				"Table 'unknown_table' does not exist",
			);
		});
	});
});
