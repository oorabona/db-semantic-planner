import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
	batchValues,
	col,
	createOrm,
	eq,
	exists,
	existsSubquery,
	exprRef,
	fn,
	gt,
	ModelIRImpl,
	outerRef,
	plan,
	planRecursive,
	RelationNotFoundError,
	ref,
	schema,
	subquery,
	type WhereIntent,
} from '@dbsp/core';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { emittedBindName } from '../binding-registry.js';
import type { InsertConfig } from '../mutations/mutation-compiler.js';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';
import { MissingColumnError, queryLocal } from '../sql-identifier.js';

const sourceRoot = fileURLToPath(new URL('..', import.meta.url));
/** Catches static imports from paths ending `/naming-plugin.js` or `/naming.js`; property or string-element calls named `resolve`, `model`, `toDatabase`, or `toModel` (except `Promise.resolve()`); and bare identifier calls with those same four literal names. It does not resolve aliases and is not semantic proof. */
const namingAllowed = new Set([
	'index.ts',
	'naming-plugin.ts',
	'physical-model/index.ts',
	'sequence-name.ts',
]);
const namingAllowedDirectories = ['ddl/', 'transition/'];

function sourceFiles(
	directory: string,
	prefix = '',
): readonly [string, string][] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const relative = `${prefix}${entry.name}`;
		const absolute = `${directory}/${entry.name}`;
		if (entry.isDirectory() && entry.name === '__tests__') return [];
		if (entry.isDirectory()) return sourceFiles(absolute, `${relative}/`);
		return entry.isFile() &&
			entry.name.endsWith('.ts') &&
			!entry.name.endsWith('.test.ts')
			? [[relative, readFileSync(absolute, 'utf8')]]
			: [];
	});
}

function namingViolations(relative: string, text: string): string[] {
	const allowed =
		namingAllowed.has(relative) ||
		namingAllowedDirectories.some((directory) =>
			relative.startsWith(directory),
		);
	const source = ts.createSourceFile(
		relative,
		text,
		ts.ScriptTarget.Latest,
		true,
	);
	const violations: string[] = [];
	const visit = (node: ts.Node): void => {
		if (
			ts.isImportDeclaration(node) &&
			ts.isStringLiteral(node.moduleSpecifier)
		) {
			const specifier = node.moduleSpecifier.text;
			if (
				!allowed &&
				(specifier.endsWith('/naming-plugin.js') ||
					specifier.endsWith('/naming.js'))
			)
				violations.push(`${relative}: forbidden import ${specifier}`);
		}
		if (
			!allowed &&
			ts.isCallExpression(node) &&
			(ts.isPropertyAccessExpression(node.expression) ||
				ts.isElementAccessExpression(node.expression))
		) {
			const method = ts.isPropertyAccessExpression(node.expression)
				? node.expression.name.text
				: node.expression.argumentExpression &&
						ts.isStringLiteral(node.expression.argumentExpression)
					? node.expression.argumentExpression.text
					: '';
			const isPromiseResolve =
				method === 'resolve' &&
				ts.isIdentifier(node.expression.expression) &&
				node.expression.expression.text === 'Promise';
			if (
				!isPromiseResolve &&
				(method === 'resolve' ||
					method === 'model' ||
					method === 'toDatabase' ||
					method === 'toModel')
			)
				violations.push(
					`${relative}: property-access naming call .${method}()`,
				);
		}
		if (
			!allowed &&
			ts.isCallExpression(node) &&
			ts.isIdentifier(node.expression) &&
			['resolve', 'model', 'toDatabase', 'toModel'].includes(
				node.expression.text,
			)
		)
			violations.push(
				`${relative}: bare identifier naming call ${node.expression.text}()`,
			);
		if (
			relative !== 'sql-identifier.ts' &&
			(ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
			node.type.getText(source) === 'SqlIdentifier'
		)
			violations.push(
				`${relative}: only sql-identifier.ts may assert SqlIdentifier`,
			);
		ts.forEachChild(node, visit);
	};
	visit(source);
	return violations;
}

function identifierStringUnionViolations(
	relative: string,
	text: string,
): string[] {
	const source = ts.createSourceFile(
		relative,
		text,
		ts.ScriptTarget.Latest,
		true,
	);
	const violations: string[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isUnionTypeNode(node)) {
			const hasIdentifier = node.types.some(
				(type) =>
					ts.isTypeReferenceNode(type) &&
					ts.isIdentifier(type.typeName) &&
					type.typeName.text === 'SqlIdentifier',
			);
			const hasString = node.types.some(
				(type) => type.kind === ts.SyntaxKind.StringKeyword,
			);
			if (hasIdentifier && hasString) {
				violations.push(
					`${relative}: SqlIdentifier must not be unioned with string`,
				);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return violations;
}

function identifierStringUnionSites(relative: string, text: string): string[] {
	const source = ts.createSourceFile(
		relative,
		text,
		ts.ScriptTarget.Latest,
		true,
	);
	const sites: string[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isUnionTypeNode(node)) {
			const hasIdentifier = node.types.some(
				(type) =>
					ts.isTypeReferenceNode(type) &&
					ts.isIdentifier(type.typeName) &&
					type.typeName.text === 'SqlIdentifier',
			);
			const hasString = node.types.some(
				(type) => type.kind === ts.SyntaxKind.StringKeyword,
			);
			if (hasIdentifier && hasString) {
				const owners: string[] = [];
				let owner = node.parent;
				while (owner !== undefined && !ts.isSourceFile(owner)) {
					const ownerName = (owner as ts.NamedDeclaration).name;
					if (ownerName !== undefined) owners.push(ownerName.getText(source));
					owner = owner.parent;
				}
				sites.push(
					`${relative}:${owners.slice(0, 3).reverse().join('.')}:${node.getText(source)}`,
				);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return sites;
}

function architectureViolations(): string[] {
	return sourceFiles(sourceRoot).flatMap(([relative, text]) =>
		identifierStringUnionSites(relative, text).map(
			(site) => `${site}: SqlIdentifier | string boundary`,
		),
	);
}

describe('query naming syntax tripwire for literal member and call forms', () => {
	const typecheckMutationRawStringRefusal = (table: string): InsertConfig => ({
		// @ts-expect-error mutation compiler configs require an addressed identifier
		table,
		columns: [],
		values: [],
	});
	void typecheckMutationRawStringRefusal;

	const typecheckRawStringRefusal = (): void => {
		// @ts-expect-error raw strings cannot cross an emitted-name boundary
		emittedBindName('cte');
	};
	void typecheckRawStringRefusal;

	it('rejects SqlIdentifier | string in adapter source', () => {
		expect(emittedBindName(queryLocal('cte'))).toBe('cte');
		// This fixture is a reintroduced site: the architecture rule must flag it.
		const reintroducedUnion = 'type Name = SqlIdentifier | string;';
		expect(
			identifierStringUnionViolations('reintroduced.ts', reintroducedUnion),
		).toEqual([
			'reintroduced.ts: SqlIdentifier must not be unioned with string',
		]);
		expect(
			identifierStringUnionSites('reintroduced.ts', reintroducedUnion),
		).toHaveLength(1);
		expect(architectureViolations()).toEqual([]);
	});

	it('uses the physical root range variable for every root-table reference', () => {
		const model = schema({
			users: { id: { type: 'integer', primaryKey: true } },
			userRoles: {
				id: { type: 'integer', primaryKey: true },
				userId: ref('users', { inverse: 'userRoles' }),
				roleId: 'integer',
			},
			auditLogs: {
				id: { type: 'integer', primaryKey: true },
				userRoleId: ref('userRoles', { inverse: 'auditLogs' }),
			},
			auditEvents: {
				id: { type: 'integer', primaryKey: true },
				auditLogId: ref('auditLogs', { inverse: 'auditEvents' }),
			},
		}).model;
		const orm = createOrm({
			model,
			adapter: createPgCompileOnlyAdapter({
				model,
				dbCasing: 'snake_case',
			}),
		});

		const root = orm
			.select('userRoles')
			.where(eq('userId', 7))
			.orderBy('userId')
			.dump();
		expect(root.sql).toBe(
			'SELECT user_roles.* FROM user_roles WHERE user_roles.user_id = $1 ORDER BY user_roles.user_id ASC',
		);
		expect(orm.select('userRoles').columns(['userId']).dump().sql).toBe(
			'SELECT user_roles.user_id FROM user_roles',
		);

		const existsQuery = orm.select('users').where(exists('userRoles')).dump();
		expect(existsQuery.sql).toContain('users.id');
		expect(existsQuery.sql).toContain('"userRoles_exists_0".user_id');

		const joined = orm
			.select('userRoles')
			.include('user', { join: 'left' })
			.dump();
		expect(joined.sql).toContain('SELECT user_roles.*');
		expect(joined.sql).toContain('user_roles.user_id');

		const jsonAggregated = orm.select('userRoles').include('user').dump();
		expect(jsonAggregated.sql).toContain('user_roles.user_id');

		const lateral = orm
			.select('userRoles')
			.include('auditLogs', { limit: 1 } as never)
			.dump();
		expect(lateral.sql).toContain('user_roles.id');

		const nested = orm
			.select('userRoles')
			.include('auditLogs')
			.include('auditLogs.auditEvents')
			.dump();
		expect(nested.sql).toContain('json_agg');
	});

	it('resolves recursive edge-table addresses from their logical names', () => {
		const model = schema({
			roles: { id: { type: 'integer', primaryKey: true }, name: 'string' },
			roleEdges: {
				id: { type: 'integer', primaryKey: true },
				parentRoleId: ref('roles', { as: 'parentRole' }),
				childRoleId: ref('roles', { as: 'childRole' }),
			},
		}).model;
		const adapter = createPgCompileOnlyAdapter({
			model,
			dbCasing: 'snake_case',
		});
		const report = planRecursive(
			{
				type: 'recursive',
				cteName: 'roleTree',
				start: {
					from: 'roles',
					nodeIdExpr: { kind: 'column', name: 'id' },
				},
				traversal: {
					kind: 'edge-table',
					nodeTable: 'roles',
					edgeTable: 'roleEdges',
					nodeId: 'id',
					edgeFrom: 'parentRoleId',
					edgeTo: 'childRoleId',
					direction: 'out',
				},
				maxDepth: 2,
				dedupe: 'final',
			},
			model,
		);

		expect(adapter.compileRecursive(report, model).sql).toContain('role_edges');
	});

	it.each(['snake_case', 'preserve'] as const)(
		'keeps declared mutation relation keys at their addressed table with %s casing',
		(dbCasing) => {
			const model = schema({
				posts: {
					id: { type: 'integer', primaryKey: true },
					archived: 'boolean',
				},
				comments: {
					id: { type: 'integer', primaryKey: true },
					postId: ref('posts', { as: 'post', inverse: 'comments' }),
					flagged: 'boolean',
				},
			}).model;
			const orm = createOrm({
				model,
				adapter: createPgCompileOnlyAdapter({ model, dbCasing }),
			});

			const compiled = orm
				.update('posts')
				.set({ archived: true })
				.where(exists('comments', { where: eq('flagged', true) }))
				.dump();
			expect(compiled.sql).toContain(
				dbCasing === 'snake_case'
					? 'posts.id = comments_exists_0.post_id'
					: 'posts.id = comments_exists_0."postId"',
			);
		},
	);

	it.each(['snake_case', 'preserve'] as const)(
		'repeats a projected COUNT expression for a HAVING alias with %s casing',
		(dbCasing) => {
			const model = schema({
				posts: {
					id: { type: 'integer', primaryKey: true },
					published: 'boolean',
				},
			}).model;
			const orm = createOrm({
				model,
				adapter: createPgCompileOnlyAdapter({
					model,
					dbCasing,
				}),
			});

			expect(
				orm
					.select('posts')
					.groupBy(['published'])
					.count('id', 'postCount')
					.having(gt('postCount', 10))
					.dump().sql,
			).toBe(
				'SELECT posts.published, count(posts.id) AS "postCount" FROM posts GROUP BY posts.published HAVING count(posts.id) > $1',
			);
		},
	);

	it('repeats a projected SUM expression for a HAVING alias', () => {
		const model = schema({ posts: { id: 'integer', amount: 'integer' } }).model;
		const orm = createOrm({
			model,
			adapter: createPgCompileOnlyAdapter({ model, dbCasing: 'snake_case' }),
		});
		const dump = orm
			.select('posts')
			.groupBy(['id'])
			.sum('amount', 'totalAmount')
			.having(gt('totalAmount', 10))
			.dump();
		expect(dump.sql).toBe(
			'SELECT posts.id, sum(posts.amount) AS "totalAmount" FROM posts GROUP BY posts.id HAVING sum(posts.amount) > $1',
		);
		expect(dump.params).toEqual([10]);
	});

	it('lets PostgreSQL use aggregate result types for HAVING operands', () => {
		const declared = schema({ posts: { id: 'uuid', amount: 'decimal' } }).model;
		const table = declared.getTable('posts');
		if (!table) throw new Error('posts table missing from test schema');
		const model = new ModelIRImpl(
			new Map([
				[
					'posts',
					{
						...table,
						columns: table.columns.map((column) => ({
							...column,
							...(column.name === 'id' && { originalDbType: 'uuid' }),
							...(column.name === 'amount' && {
								originalDbType: 'numeric(10,2)',
							}),
						})),
					},
				],
			]),
			new Map(),
		);
		const orm = createOrm({
			model,
			adapter: createPgCompileOnlyAdapter({ model, dbCasing: 'snake_case' }),
		});

		const countSql = orm
			.select('posts')
			.groupBy(['amount'])
			.count('id', 'postCount')
			.having(gt('postCount', 10))
			.dump().sql;
		expect(countSql).toContain(
			'SELECT posts.amount, count(posts.id) AS "postCount" FROM posts GROUP BY posts.amount HAVING count(posts.id) > $1',
		);

		const sumSql = orm
			.select('posts')
			.groupBy(['id'])
			.sum('amount', 'totalAmount')
			.having(gt('totalAmount', 10))
			.dump().sql;
		expect(sumSql).toContain(
			'SELECT posts.id, sum(posts.amount) AS "totalAmount" FROM posts GROUP BY posts.id HAVING sum(posts.amount) > $1',
		);

		const minSql = orm
			.select('posts')
			.groupBy(['amount'])
			.min('id', 'minimumId')
			.having(gt('minimumId', '00000000-0000-0000-0000-000000000001'))
			.dump().sql;
		expect(minSql).toContain('HAVING min(posts.id) > $1');
	});

	it('refuses a HAVING operand that is not a declared column or aggregate alias', () => {
		const model = schema({
			posts: { id: 'integer', published: 'boolean' },
		}).model;
		const orm = createOrm({
			model,
			adapter: createPgCompileOnlyAdapter({ model, dbCasing: 'snake_case' }),
		});
		expect(() =>
			orm
				.select('posts')
				.groupBy(['published'])
				.count('id', 'postCount')
				.having(gt('missingMetric', 10))
				.dump(),
		).toThrow(/missingMetric/);
	});

	it('refuses undeclared addressed mutation and select references', () => {
		const model = schema({
			userProfiles: { id: 'integer', displayName: 'string' },
		}).model;
		const adapter = createPgCompileOnlyAdapter({
			model,
			dbCasing: 'snake_case',
		});
		expect(() =>
			adapter.compileInsert(
				{
					type: 'insert',
					table: 'userProfiles',
					values: [{ missingColumn: 'x' }],
				} as never,
				{ model },
			),
		).toThrow("Table 'userProfiles' has no column 'missingColumn'.");
		expect(() =>
			adapter.compileInsert(
				{ type: 'insert', table: 'missingTable', values: [{ id: 1 }] } as never,
				{ model },
			),
		).toThrow(
			"Declared table 'missingTable' is missing from the physical inventory.",
		);
		expect(() =>
			adapter.compileUpsert(
				{
					type: 'upsert',
					table: 'userProfiles',
					values: [{ id: 1 }],
					onConflict: { columns: ['missingColumn'] },
					action: { type: 'doNothing' },
				} as never,
				{ model },
			),
		).toThrow("Table 'userProfiles' has no column 'missingColumn'.");
		expect(() =>
			adapter.compile(
				plan(
					{
						type: 'select',
						from: 'userProfiles',
						select: { type: 'fields', fields: ['missingColumn'] },
					},
					model,
				),
				{ model },
			),
		).toThrow("Table 'userProfiles' has no column 'missingColumn'.");
	});

	describe('one sentence per kind of source for a name it does not have (#1729)', () => {
		const id = { type: 'integer', primaryKey: true } as const;
		const { model } = schema({
			customers: { id, name: 'text' },
			orders: {
				id,
				total: 'integer',
				customerId: ref('customers', { as: 'customer', inverse: 'orders' }),
			},
		});
		// Without a typed schema every string compiles, so the library decides.
		const orm = createOrm({ model, adapter: createPgCompileOnlyAdapter() });
		const orders = () => orm.select('orders');
		const joined = () =>
			orders().join('customers', {
				as: 'c',
				on: eq('orders.customerId', exprRef('c.id')),
			});
		const ORDERS = "Table 'orders' has no column 'nope'.";
		const CUSTOMERS = "Table 'customers' has no column 'nope'.";
		const message = (run: () => unknown) => {
			try {
				run();
			} catch (error) {
				return (error as Error).message;
			}
			return 'not refused';
		};

		it.each([
			['where', () => orders().where(eq('nope', 1)), ORDERS],
			[
				'where, for the name of the table itself',
				() => orders().where(eq('orders', 1)),
				"Table 'orders' has no column 'orders'.",
			],
			[
				'an empty groupBy name with an aggregate',
				() => orders().groupBy(['']).count(),
				"Table 'orders' has no column ''.",
			],
			[
				'having, for the alias of an expression',
				() =>
					orders()
						.columns([fn('abs', exprRef('total')).as('x')])
						.groupBy(['total'])
						.having(gt('x', 1)),
				"Table 'orders' has no column 'x'.",
			],
			['orderBy', () => orders().orderBy('nope'), ORDERS],
			['groupBy', () => orders().columns(['id']).groupBy(['nope']), ORDERS],
			['having', () => orders().count().having(eq('nope', 1)), ORDERS],
			['columns', () => orders().columns(['nope']), ORDERS],
			['an aggregate', () => orders().sum('nope'), ORDERS],
			['distinctOn', () => orders().distinctOn('nope'), ORDERS],
			[
				'outerRef',
				() =>
					orders().where(
						existsSubquery(
							subquery('customers').where(eq('id', outerRef('nope'))),
						),
					),
				ORDERS,
			],
			[
				'update',
				() => orm.update('orders').set({ total: 1 }).where(eq('nope', 1)),
				ORDERS,
			],
			['delete', () => orm.delete('orders').where(eq('nope', 1)), ORDERS],
			[
				'on',
				() => orders().join('customers', { as: 'c', on: eq('nope', 1) }),
				ORDERS,
			],
			[
				'doUpdate',
				() =>
					orm
						.upsert('orders')
						.values({ id: 1, total: 1 })
						.onConflict(['id'])
						.doUpdate({ total: 2 }, eq('nope', 1)),
				ORDERS,
			],
			[
				'a dotted name of groupBy',
				() => joined().columns(['id']).groupBy(['c.nope']),
				CUSTOMERS,
			],
			[
				'a joined alias in where',
				() => joined().where(eq('c.nope', 1)),
				CUSTOMERS,
			],
		] as const)('names the declared table in %s', (_, query, expected) => {
			expect(message(() => query().dump())).toBe(expected);
		});

		it.each([
			[
				'groupBy',
				() => joined().columns(['id']).groupBy(['x.name']),
				"Qualifier 'x' is not visible in this query. The query reads 'c', 'orders'.",
			],
			[
				'where',
				() => joined().where(eq('x.name', 1)),
				"condition 'x.name': 'x' is not a relation of table 'orders'. Its only relation is 'customer' (customerId -> customers).",
			],
			[
				'an expression',
				() => joined().columns([exprRef('x.total').as('v')]),
				"Qualifier 'x' is not visible in this query. The query reads 'c', 'orders'.",
			],
		] as const)(
			'reports an unknown qualifier of %s as a qualifier',
			(_, query, expected) => {
				expect(message(() => query().dump())).toBe(expected);
			},
		);

		it('adds the qualified name when a joined table has the column', () => {
			expect(message(() => joined().orderBy(exprRef('name')).dump())).toBe(
				"Table 'orders' has no column 'name'. The query reads it as 'c.name'.",
			);
		});

		it('reads the nearest query for an unqualified outerRef() two bodies deep', () => {
			const nested = (name: string) =>
				orders()
					.columns(['id'])
					.where(
						existsSubquery(
							subquery('customers').where(
								existsSubquery(
									subquery('orders').where(eq('id', outerRef(name))),
								),
							),
						),
					)
					.dump().sql;
			expect(nested('id')).toBe(
				'SELECT orders.id FROM orders WHERE EXISTS (SELECT 1 FROM customers AS customers_sq WHERE EXISTS (SELECT 1 FROM orders AS orders_sq WHERE orders_sq.id = customers_sq.id))',
			);
			expect(message(() => nested('total'))).toBe(
				"Table 'customers' has no column 'total'.",
			);
		});

		it('prefers the alias of an aggregate to the joined column of its name', () => {
			expect(
				joined().sum('total', 'c.name').having(gt('c.name', 1)).dump().sql,
			).toBe(
				'SELECT sum(orders.total) AS "c.name" FROM orders JOIN customers AS c ON orders."customerId" = c.id HAVING sum(orders.total) > $1',
			);
		});

		it('keeps the sentence of an unknown qualifier in an aggregate', () => {
			expect(message(() => joined().sum('x.total').dump())).toBe(
				"Qualifier 'x' is not visible in this query. The query reads 'c', 'orders'.",
			);
		});

		// A CTE lists its columns even on this ORM; a condition typed WhereIntent has no names.
		const wrong = (name: string): WhereIntent => eq(name, 1);
		it('keeps the class of each refusal', () => {
			const name = (run: () => unknown) => {
				try {
					run();
				} catch (error) {
					return (error as Error).constructor;
				}
				return 'not refused';
			};
			expect(name(() => orders().where(eq('nope', 1)).dump())).toBe(
				MissingColumnError,
			);
			expect(
				name(() =>
					orders()
						.columns([exprRef('nope').as('v')])
						.dump(),
				),
			).toBe(MissingColumnError);
			expect(
				name(() =>
					paid()
						.query((q) => q.select('paid').where(wrong('nope')))
						.dump(),
				),
			).toBe(MissingColumnError);
			expect(name(() => joined().where(eq('x.name', 1)).dump())).toBe(
				RelationNotFoundError,
			);
		});

		const paid = () => orm.withCte('paid').as(orders().columns(['id']));
		const PAID = "CTE 'paid' does not project column 'nope'.";
		it.each([
			[
				'where',
				() => paid().query((q) => q.select('paid').where(wrong('nope'))),
			],
			[
				'where under an alias',
				() =>
					paid().query((q) =>
						q
							.select('orders')
							.join('paid', { as: 'p', on: eq('p.id', exprRef('orders.id')) })
							.where(wrong('p.nope')),
					),
			],
			[
				'a nested body, whose range the library renames',
				() =>
					paid().query((q) =>
						q
							.select('paid')
							.where(existsSubquery(q.select('paid').where(wrong('nope')))),
					),
			],
		] as const)('names the CTE in %s', (_, query) => {
			expect(message(() => query().dump())).toBe(PAID);
		});

		it('lets through a name of a CTE whose columns are not all known', () => {
			const open = orm
				.withCte('b')
				.as(orders().columns(['*', col('id', 'n')]))
				.query((q) => q.select('b').where(eq('b.other', 1)));
			expect(open.dump().sql).toBe(
				'WITH b AS (SELECT orders.*, orders.id AS n FROM orders) SELECT b.* FROM b WHERE b.other = $1',
			);
		});

		const v = (alias: string) =>
			batchValues([[1], [2]], ['id', 'total'], ['int4', 'int4'], { alias });
		const BATCH = "Batch 'v' has no column 'nope'.";
		it.each([
			['insert', () => orm.insert('orders').from(v('v')).where(eq('nope', 1))],
			[
				'upsert',
				() =>
					orm
						.upsert('orders')
						.from(v('v'))
						.where(eq('nope', 1))
						.onConflict(['id'])
						.doNothing(),
			],
			[
				'a join under an alias',
				() =>
					orders()
						.join(v('v'), { as: 'w', on: eq('w.id', exprRef('orders.id')) })
						.where(eq('w.nope', 1)),
			],
		] as const)('names the batch in %s', (_, query) => {
			expect(message(() => query().dump())).toBe(BATCH);
		});

		it('reads the condition of doUpdate in the target, not in the batch', () => {
			expect(
				message(() =>
					orm
						.upsert('orders')
						.from(v('v'))
						.onConflict(['id'])
						.doUpdate({ total: 1 }, eq('nope', 1))
						.dump(),
				),
			).toBe(ORDERS);
		});

		it('refuses in doUpdate a column that only the batch returns', () => {
			const batch = batchValues([[1], [5]], ['id', 'total'], ['int4', 'int4'], {
				alias: 'v',
				ordinality: true,
			});
			const from = orm
				.upsert('orders')
				.from(batch, { columns: ['id', 'total'] })
				.where(gt('ord', 0))
				.onConflict(['id']);
			expect(from.doNothing().dump().sql).toBe(
				'INSERT INTO orders (id, total) SELECT v.id, v.total FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS total, pg_catalog.unnest(ARRAY(SELECT g FROM pg_catalog.generate_series(CAST(1 AS bigint), GREATEST(pg_catalog.cardinality(CAST($1 AS int4[])), pg_catalog.cardinality(CAST($2 AS int4[])))) AS g ORDER BY g)) AS ord) AS v WHERE v.ord > $3 ON CONFLICT (id) DO NOTHING',
			);
			expect(
				message(() => from.doUpdate({ total: 1 }, gt('ord', 0)).dump()),
			).toBe("Table 'orders' has no column 'ord'.");
		});

		it('leaves out of the SQL the projection that count() drops', () => {
			const dropped = subquery('customers').select('nope').count();
			expect(orders().where(eq('id', dropped)).dump().sql).toBe(
				'SELECT orders.* FROM orders WHERE orders.id = (SELECT count(*) FROM customers)',
			);
		});

		it('shows a control character escaped, on one line', () => {
			expect(message(() => orders().where(eq('a\nb', 1)).dump())).toBe(
				"Table 'orders' has no column 'a\\nb'.",
			);
			expect(
				message(() =>
					paid()
						.query((q) => q.select('paid').where(wrong('a\nb')))
						.dump(),
				),
			).toBe("CTE 'paid' does not project column 'a\\nb'.");
			expect(
				message(() =>
					orm.insert('orders').from(v('v')).where(eq('a\nb', 1)).dump(),
				),
			).toBe("Batch 'v' has no column 'a\\nb'.");
			expect(message(() => orders().sum('a\nb.total').dump())).toBe(
				"Qualifier 'a\\nb' is not visible in this query. The query reads 'orders'.",
			);
		});
	});

	it('resolves declared conflict constraints and rejects catalog-only constraints', () => {
		const model = schema({
			userProfiles: {
				id: { type: 'integer', primaryKey: true },
				email: 'string',
			},
		}).model;
		const adapter = createPgCompileOnlyAdapter({
			model,
			dbCasing: 'snake_case',
		});
		const base = {
			type: 'upsert' as const,
			table: 'userProfiles',
			values: [{ id: 1, email: 'a@example.test' }],
			action: { type: 'doNothing' as const },
		};

		expect(
			adapter.compileUpsert(
				{ ...base, onConflict: { constraint: 'pk_userProfiles' } },
				{ model },
			).sql,
		).toBe(
			'INSERT INTO user_profiles (id, email) VALUES ($1, $2) ON CONFLICT ON CONSTRAINT pk_user_profiles DO NOTHING',
		);
		expect(() =>
			adapter.compileUpsert(
				{
					...base,
					onConflict: { constraint: 'runtime_user_profiles_email_uq' },
				},
				{ model },
			),
		).toThrow(
			"Declared constraint 'userProfiles.runtime_user_profiles_email_uq' is absent from the physical model.",
		);
	});

	it('catches direct naming imports, property calls, SqlIdentifier assertions, and unions', () => {
		const violations = sourceFiles(sourceRoot).flatMap(([relative, text]) =>
			namingViolations(relative, text),
		);
		expect(violations).toEqual([]);
	});

	it('catches a direct naming-module import', () => {
		const violations = namingViolations(
			'compiler.ts',
			"import { identityNaming } from './naming-plugin.js';",
		);
		expect(violations).toEqual([
			'compiler.ts: forbidden import ./naming-plugin.js',
		]);
	});

	it('catches a property-access naming call', () => {
		expect(namingViolations('x.ts', 'plugin.toDatabase(name);')).toEqual([
			'x.ts: property-access naming call .toDatabase()',
		]);
	});

	it('catches bare calls with a naming-method identifier', () => {
		expect(
			namingViolations(
				'x.ts',
				'const { toDatabase } = plugin; toDatabase(name);',
			),
		).toEqual(['x.ts: bare identifier naming call toDatabase()']);
	});

	it('does not catch a destructured naming call under an alias', () => {
		expect(
			namingViolations('x.ts', 'const { toDatabase: emit } = plugin; emit(x);'),
		).toEqual([]);
	});

	it('catches as and angle-bracket SqlIdentifier assertions', () => {
		expect(
			namingViolations(
				'x.ts',
				'const a = value as SqlIdentifier; const b = <SqlIdentifier>value;',
			),
		).toEqual([
			'x.ts: only sql-identifier.ts may assert SqlIdentifier',
			'x.ts: only sql-identifier.ts may assert SqlIdentifier',
		]);
	});
});
