/**
 * FR-8: orm.recursive() — WITH RECURSIVE CTE via explicit base/step builders.
 *
 * Tests compile to exact SQL using createPgCompileOnlyAdapter + createOrm.
 * No DB connection required.
 */

import {
	and,
	caseWhen,
	createOrm,
	createRawCteBuilder,
	eq,
	exprRef,
	fn,
	gt,
	inSubquery,
	literal,
	NotYetSupportedError,
	op,
	param,
	rangeOverlaps,
	rawExists,
	ref,
	schema,
	star,
	subquery,
} from '@dbsp/core';
import type { Dump, WhereIntent } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import {
	createPgAdapter,
	createPgCompileOnlyAdapter,
} from '../pgsql-adapter.js';
import { builtShape, parsedShape } from './statement-shape.js';

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const testSchema = schema({
	symbols: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text' },
		file_id: { type: 'integer' },
	},
	symbol_parents: {
		id: { type: 'integer', primaryKey: true },
		parent_symbol_id: { type: 'integer' },
		child_symbol_id: { type: 'integer' },
	},
	categories: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text' },
		parent_id: { type: 'integer' },
	},
	chain: {
		id: { type: 'integer', primaryKey: true },
	},
	departments: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text' },
	},
	employees: {
		id: { type: 'integer', primaryKey: true },
		departmentId: ref('departments', { inverse: 'employees' }),
	},
} as const);

function buildOrm() {
	const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
	return createOrm({ model: testSchema.model, adapter });
}

/** Normalize whitespace for SQL comparison */
function ws(sql: string): string {
	return sql.replace(/\s+/g, ' ').trim();
}

function relationQuery(from = 'employees', column = 'name') {
	return {
		type: 'select' as const,
		from,
		select: {
			type: 'expressions' as const,
			columns: [
				{ kind: 'column' as const, column: 'id' },
				{
					kind: 'relationColumn' as const,
					relation: 'department',
					column,
					as: `department.${column}`,
				},
			],
		},
		include: [{ relation: 'department', strategy: 'flat' as const }],
	};
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('FR-8: orm.recursive() — WITH RECURSIVE CTE', () => {
	it('resolves a declared recursive CTE root from the physical inventory', () => {
		const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
		const result = adapter.compileCteQuery({
			kind: 'cteQuery',
			ctes: [
				{
					kind: 'rawCte',
					name: 'employee_rows',
					base: {
						type: 'select',
						from: 'employees',
						select: { type: 'all' },
					},
					step: {
						type: 'select',
						from: 'employee_rows',
						select: { type: 'all' },
					},
					unionAll: true,
				},
			],
			query: { type: 'select', from: 'employee_rows', select: { type: 'all' } },
		});

		expect(ws(result.sql)).toBe(
			'WITH RECURSIVE employee_rows AS (SELECT employees.* FROM employees UNION ALL SELECT employee_rows.* FROM employee_rows) SELECT employee_rows.* FROM employee_rows',
		);
	});

	it('plans relation paths in a recursive CTE anchor over a model table', () => {
		const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
		const result = adapter.compileCteQuery({
			kind: 'cteQuery',
			ctes: [
				{
					kind: 'rawCte',
					name: 'employee_rows',
					base: relationQuery(),
					step: {
						type: 'select',
						from: 'employee_rows',
						select: { type: 'all' },
					},
					unionAll: true,
				},
			],
			query: { type: 'select', from: 'employee_rows', select: { type: 'all' } },
		});

		expect(ws(result.sql)).toBe(
			'WITH RECURSIVE employee_rows AS (SELECT employees.id, department.name AS "department.name" FROM employees JOIN departments AS department ON employees."departmentId" = department.id UNION ALL SELECT employee_rows.* FROM employee_rows) SELECT employee_rows.* FROM employee_rows',
		);
	});

	it('plans relation paths in a recursive CTE step over a model table', () => {
		const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
		const result = adapter.compileCteQuery({
			kind: 'cteQuery',
			ctes: [
				{
					kind: 'rawCte',
					name: 'employee_rows',
					base: {
						type: 'select',
						from: 'employees',
						select: { type: 'fields', fields: ['id', 'departmentId'] },
					},
					step: relationQuery('employees', 'id'),
					unionAll: true,
				},
			],
			query: { type: 'select', from: 'employee_rows', select: { type: 'all' } },
		});

		expect(ws(result.sql)).toBe(
			'WITH RECURSIVE employee_rows AS (SELECT employees.id, employees."departmentId" FROM employees UNION ALL SELECT employees.id, department.id AS "department.id" FROM employees JOIN departments AS department ON employees."departmentId" = department.id) SELECT employee_rows.* FROM employee_rows',
		);
	});

	it('T1: basic — base + step, no maxDepth, UNION ALL (default)', () => {
		const orm = buildOrm() as any;

		const chain = orm.recursive('parent_chain', {
			base: orm.select('symbols').where(eq('id', 1)),
			step: orm.select('parent_chain'),
		});

		const dump = chain.dump();

		expect(ws(dump.sql)).toEqual(
			'WITH RECURSIVE parent_chain AS (' +
				'SELECT symbols.* FROM symbols WHERE symbols.id = $1' +
				' UNION ALL ' +
				'SELECT parent_chain.* FROM parent_chain' +
				') SELECT parent_chain.* FROM parent_chain',
		);
		expect(dump.params).toEqual([1]);
	});

	it('keeps its recursive source unqualified under a schema scope', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.withSchema('tenant_x')
			.recursive('chain', {
				base: orm.select('categories').where(eq('id', 1)),
				step: orm.select('chain'),
			})
			.dump();

		expect(ws(dump.sql)).toEqual(
			'WITH RECURSIVE chain AS (' +
				'SELECT categories.* FROM tenant_x.categories WHERE categories.id = $1' +
				' UNION ALL ' +
				'SELECT chain.* FROM chain' +
				') SELECT chain.* FROM chain',
		);
		expect(dump.params).toEqual([1]);
	});

	it('keeps a physical table in the anchor and its own name in the step', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.withSchema('tenant_x')
			.recursive('chain', {
				base: orm.select('chain'),
				step: orm.select('chain'),
			})
			.dump();

		expect(ws(dump.sql)).toEqual(
			'WITH RECURSIVE chain AS (' +
				'SELECT chain.* FROM tenant_x.chain' +
				' UNION ALL ' +
				'SELECT chain.* FROM chain' +
				') SELECT chain.* FROM chain',
		);
	});

	it('T2: UNION (dedup) instead of UNION ALL', () => {
		const orm = buildOrm() as any;

		const chain = orm.recursive('cats', {
			base: orm.select('categories').where(eq('id', 5)),
			step: orm.select('cats'),
			unionAll: false,
		});

		const dump = chain.dump();

		expect(ws(dump.sql)).toContain('UNION SELECT');
		expect(ws(dump.sql)).not.toContain('UNION ALL');
		expect(dump.params).toEqual([5]);
	});

	it('T3: outer .columns() projection', () => {
		const orm = buildOrm() as any;

		const chain = orm.recursive('parent_chain', {
			base: orm.select('symbols').where(eq('id', 42)),
			step: orm.select('parent_chain'),
		});

		const dump = chain.columns(['id', 'name']).dump();

		// Outer query should SELECT only id, name
		const outerSelect = dump.sql.split(') SELECT ')[1];
		expect(outerSelect).toContain('parent_chain.id');
		expect(outerSelect).toContain('parent_chain.name');
		expect(outerSelect).not.toContain('file_id');
		expect(dump.params).toEqual([42]);
	});

	it('T3b: successive outer .where() calls combine with AND (#1063)', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('parent_chain', {
				base: orm.select('symbols').where(eq('id', 42)),
				step: orm.select('parent_chain'),
			})
			.where(eq('file_id', 7))
			.where(gt('id', 1))
			.dump();

		expect(ws(dump.sql)).toEqual(
			'WITH RECURSIVE parent_chain AS (SELECT symbols.* FROM symbols WHERE symbols.id = $1 UNION ALL SELECT parent_chain.* FROM parent_chain) SELECT parent_chain.* FROM parent_chain WHERE parent_chain.file_id = $2 AND parent_chain.id > $3',
		);
		expect(dump.params).toEqual([42, 7, 1]);
	});

	it('T4: outer .orderBy() appended to outer query', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('parent_chain', {
				base: orm.select('symbols').where(eq('id', 1)),
				step: orm.select('parent_chain'),
			})
			.columns(['id', 'name'])
			.orderBy('id')
			.dump();

		expect(ws(dump.sql)).toContain('ORDER BY parent_chain.id ASC');
	});

	it('T5: outer .orderBy() DESC', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('parent_chain', {
				base: orm.select('symbols').where(eq('id', 1)),
				step: orm.select('parent_chain'),
			})
			.orderBy('name', 'desc')
			.dump();

		expect(ws(dump.sql)).toContain('ORDER BY parent_chain.name DESC');
	});

	it('T6: outer .limit() and .offset()', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('parent_chain', {
				base: orm.select('symbols').where(eq('id', 7)),
				step: orm.select('parent_chain'),
			})
			.limit(10)
			.offset(5)
			.dump();

		expect(ws(dump.sql)).toContain('LIMIT 10');
		expect(ws(dump.sql)).toContain('OFFSET 5');
	});

	it('T7: base params are correctly offset in final output', () => {
		const orm = buildOrm() as any;

		// Base has $1 (id = rootId), outer query has no extra params
		const dump = orm
			.recursive('parent_chain', {
				base: orm.select('symbols').where(eq('id', 99)),
				step: orm.select('parent_chain'),
			})
			.dump();

		// Base param → $1; outer SELECT has no params
		expect(dump.params).toEqual([99]);
		expect(dump.sql).toContain('$1');
	});

	it('binds a tuple range in the recursive outer WHERE after the anchor parameter', () => {
		const orm = buildOrm();
		const { sql, params } = orm
			.recursive('tree', {
				base: orm
					.select('symbols')
					.columns(['id', fn('int4range', literal(1), literal(5)).as('span')])
					.where(eq('id', 99)),
				step: orm.select('tree').columns(['id', 'span']),
			})
			.where(gt('id', 3))
			.where(rangeOverlaps('span', [2, 4], 'int4range'))
			.dump();

		expect({ sql, params }).toEqual({
			sql: 'WITH RECURSIVE tree AS (SELECT symbols.id, int4range(1, 5) AS span FROM symbols WHERE symbols.id = $1 UNION ALL SELECT tree.id, tree.span FROM tree) SELECT tree.* FROM tree WHERE tree.id > $2 AND tree.span && int4range($3, $4)',
			params: [99, 3, 2, 4],
		});
	});

	it('lowers a composed predicate in a recursive outer WHERE', () => {
		const orm = buildOrm();
		const { sql, params } = orm
			.recursive('tree', {
				base: orm.select('symbols').columns(['id']).where(eq('id', 99)),
				step: orm.select('tree').columns(['id']),
			})
			.where(
				op(
					'AND',
					op('>', exprRef('id'), param(1)),
					op('<', exprRef('id'), param(4)),
				),
			)
			.dump();

		expect({ sql, params }).toEqual({
			sql: 'WITH RECURSIVE tree AS (SELECT symbols.id FROM symbols WHERE symbols.id = $1 UNION ALL SELECT tree.id FROM tree) SELECT tree.* FROM tree WHERE tree.id > $2 AND tree.id < $3',
			params: [99, 1, 4],
		});
	});

	it('T8: WITH RECURSIVE keyword is present', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('cats', {
				base: orm.select('categories').where(eq('parent_id', 1)),
				step: orm.select('cats'),
			})
			.dump();

		expect(ws(dump.sql)).toMatch(/^WITH RECURSIVE/);
	});

	it('T9: buildIntent() produces correct CteQueryIntent structure', () => {
		const orm = buildOrm() as any;

		const builder = orm.recursive('parent_chain', {
			base: orm.select('symbols').where(eq('id', 1)),
			step: orm.select('parent_chain'),
			maxDepth: 10,
			unionAll: true,
		});

		const intent = builder.buildIntent();

		expect(intent.kind).toBe('cteQuery');
		expect(intent.ctes).toHaveLength(1);
		const cte = intent.ctes[0];
		expect(cte.kind).toBe('rawCte');
		expect(cte.name).toBe('parent_chain');
		expect(cte.unionAll).toBe(true);
		expect(cte.maxDepth).toBe(10);
		expect(cte.base.from).toBe('symbols');
		expect(cte.step.from).toBe('parent_chain');
		expect(intent.query.from).toBe('parent_chain');
	});

	it('T10: step query with WHERE compiles correctly and renumbers params', () => {
		const orm = buildOrm() as any;

		// Base: WHERE id = $1 (param: rootId)
		// Step: WHERE name IS NOT NULL (no extra params)
		// Outer: no params
		const dump = orm
			.recursive('parent_chain', {
				base: orm.select('symbols').where(eq('id', 42)),
				step: orm.select('parent_chain').where(eq('name', 'foo')),
			})
			.dump();

		// Base param → $1 (42), step param → $2 ('foo')
		expect(dump.params).toEqual([42, 'foo']);
		expect(dump.sql).toContain('$1');
		expect(dump.sql).toContain('$2');
	});

	it('T11: error thrown when no adapter provided', () => {
		const orm = buildOrm() as any;

		// createRawCteBuilder is imported at top level — build without adapter
		const builder = createRawCteBuilder(
			'test',
			{
				base: orm.select('symbols'),
				step: orm.select('test'),
			},
			undefined, // no adapter
		);

		expect(() => builder.dump()).toThrow(/requires an adapter/);
	});

	it('T12: maxDepth injects WHERE "depth" < $N in step query (no prior step WHERE)', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('chain', {
				base: orm.select('categories').where(eq('parent_id', 1)),
				step: orm.select('chain'),
				maxDepth: 10,
				depthColumn: 'depth',
			})
			.dump();

		// base: $1=1 (parent_id), maxDepth: $2=10
		// step has no WHERE → depth guard becomes: WHERE depth < $2
		expect(dump.params).toEqual([1, 10]);
		expect(ws(dump.sql)).toEqual(
			'WITH RECURSIVE chain AS (' +
				'SELECT categories.* FROM categories WHERE categories.parent_id = $1' +
				' UNION ALL ' +
				'SELECT chain.* FROM chain WHERE depth < $2' +
				') SELECT chain.* FROM chain',
		);
	});

	it('quotes a depth column named binary, a keyword PostgreSQL refuses bare', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('chain', {
				base: orm.select('categories').where(eq('parent_id', 1)),
				step: orm.select('chain'),
				maxDepth: 3,
				depthColumn: 'binary',
			})
			.dump();

		expect(dump.params).toEqual([1, 3]);
		expect(ws(dump.sql)).toEqual(
			'WITH RECURSIVE chain AS (' +
				'SELECT categories.* FROM categories WHERE categories.parent_id = $1' +
				' UNION ALL ' +
				'SELECT chain.* FROM chain WHERE "binary" < $2' +
				') SELECT chain.* FROM chain',
		);
	});

	it('T13: maxDepth AND-ed with existing step WHERE clause', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('chain', {
				base: orm.select('categories').where(eq('parent_id', 1)),
				step: orm.select('chain').where(eq('name', 'active')),
				maxDepth: 5,
				depthColumn: 'depth',
			})
			.dump();

		// base: $1=1, step: $2='active', maxDepth: $3=5
		// step already has WHERE → depth guard becomes: AND depth < $3
		expect(dump.params).toEqual([1, 'active', 5]);
		expect(ws(dump.sql)).toContain('WHERE chain.name = $2 AND depth < $3');
	});

	it('T14: maxDepth without depthColumn defaults to "depth"', () => {
		const orm = buildOrm() as any;

		const dump = orm
			.recursive('chain', {
				base: orm.select('categories').where(eq('parent_id', 2)),
				step: orm.select('chain'),
				maxDepth: 7,
				// depthColumn not specified — should default to 'depth'
			})
			.dump();

		expect(dump.params).toEqual([2, 7]);
		expect(ws(dump.sql)).toContain('WHERE depth < $2');
	});
});

// ---------------------------------------------------------------------------
// One tree per CTE statement (ADR 0012): no `$N` text is renumbered
// ---------------------------------------------------------------------------

const dollarSchema = schema({
	items: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		cost$1: { type: 'string', nullable: true },
	},
});

function dollarOrm() {
	const adapter = createPgCompileOnlyAdapter({ model: dollarSchema.model });
	// Untyped like buildOrm(): a recursive step reads the CTE name, not a model table.
	const orm = createOrm({ model: dollarSchema.model, adapter }) as any;
	return { adapter, orm };
}

/** `concat('Price: $1', <column>) = $N`: a constant holding `$1` in a WHERE. */
function priceEq(column: string) {
	return fn('concat', literal('Price: $1'), exprRef(column)).eq('Price: $1x');
}

describe('CTE composition keeps $-constants and $-identifiers (ADR 0012)', () => {
	it('AC2 simple-cte: a simple CTE after a parameterised CTE keeps its constant and column', () => {
		const { orm } = dollarOrm();

		const dump =
			orm.nql`with a as (items | where name = ${'x'} | select id), b as (items | where "cost$1" = ${'y'} | select id, "cost$1", 'Price: $1' as label) b | select id, label`.dump() as Dump;

		expect(dump.sql).toBe(
			'WITH a AS (SELECT items.id FROM items WHERE items.name = $1), b AS (SELECT items.id, items."cost$1", \'Price: $1\' AS label FROM items WHERE items."cost$1" = $2) SELECT b.id, b.label FROM b',
		);
		expect(dump.params).toEqual(['x', 'y']);
	});

	it('AC2b recursive-outer: the outer query of orm.recursive keeps its constant and column', () => {
		const { orm } = dollarOrm();

		const dump = orm
			.recursive('chain', {
				base: orm.select('items').where(eq('name', 'root')),
				step: orm.select('chain').where(eq('name', 'k')),
			})
			.where(and(eq('cost$1', 'c'), priceEq('name')))
			.dump();

		expect(dump.sql).toBe(
			'WITH RECURSIVE chain AS (SELECT items.* FROM items WHERE items.name = $1 UNION ALL SELECT chain.* FROM chain WHERE chain.name = $2) SELECT chain.* FROM chain WHERE chain."cost$1" = $3 AND concat(\'Price: $1\', chain.name) = $4',
		);
		expect(dump.params).toEqual(['root', 'k', 'c', 'Price: $1x']);
	});

	it('AC2c recursive-step: the step keeps its constant and column beside the depth guard', () => {
		const { orm } = dollarOrm();

		const filtered = orm
			.recursive('chain', {
				base: orm.select('items').where(eq('name', 'root')),
				step: orm
					.select('chain')
					.where(and(eq('cost$1', 'k'), priceEq('name'))),
				maxDepth: 3,
			})
			.dump();

		expect(filtered.sql).toBe(
			'WITH RECURSIVE chain AS (SELECT items.* FROM items WHERE items.name = $1 UNION ALL SELECT chain.* FROM chain WHERE chain."cost$1" = $2 AND concat(\'Price: $1\', chain.name) = $3 AND depth < $4) SELECT chain.* FROM chain',
		);
		expect(filtered.params).toEqual(['root', 'k', 'Price: $1x', 3]);
	});

	it("AC2c recursive-step: a step with no WHERE and a 'WHERE' constant gets a valid depth guard", () => {
		const { orm } = dollarOrm();

		const unfiltered = orm
			.recursive('chain', {
				base: orm
					.select('items')
					.columns(['id', 'name'])
					.where(eq('name', 'root')),
				step: orm
					.select('chain')
					.columns([
						'id',
						fn('concat', literal('a WHERE b $1'), exprRef('name')).as('name'),
					]),
				maxDepth: 3,
			})
			.dump();

		expect(unfiltered.sql).toBe(
			"WITH RECURSIVE chain AS (SELECT items.id, items.name FROM items WHERE items.name = $1 UNION ALL SELECT chain.id, concat('a WHERE b $1', name) AS name FROM chain WHERE depth < $2) SELECT chain.* FROM chain",
		);
		expect(unfiltered.params).toEqual(['root', 3]);
		expect(parsedShape(unfiltered.sql)).toEqual({
			sort: false,
			limit: false,
			offset: false,
			lock: false,
			with: { recursive: true, ctes: [{ name: 'chain', columns: [] }] },
		});
	});

	it('AC2d raw-cte-after-cte: a raw CTE after a parameterised CTE keeps its constant and column', () => {
		const { adapter, orm } = dollarOrm();

		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'a',
						query: orm.select('items').where(eq('name', 'x')).buildIntent(),
					},
					{
						kind: 'rawCte',
						name: 'chain',
						base: orm.select('items').where(eq('name', 'root')).buildIntent(),
						step: orm
							.select('chain')
							.where(and(eq('cost$1', 'k'), priceEq('name')))
							.buildIntent(),
						unionAll: true,
					},
				],
				query: orm.select('chain').buildIntent(),
			},
			{ model: dollarSchema.model },
		);

		expect(compiled.sql).toBe(
			'WITH RECURSIVE a AS (SELECT items.* FROM items WHERE items.name = $1), chain AS (SELECT items.* FROM items WHERE items.name = $2 UNION ALL SELECT chain.* FROM chain WHERE chain."cost$1" = $3 AND concat(\'Price: $1\', chain.name) = $4) SELECT chain.* FROM chain',
		);
		expect(compiled.parameters).toEqual(['x', 'root', 'k', 'Price: $1x']);
		const expected = {
			sort: false,
			limit: false,
			offset: false,
			lock: false,
			with: {
				recursive: true,
				ctes: [
					{ name: 'a', columns: [] },
					{ name: 'chain', columns: [] },
				],
			},
		};
		expect(parsedShape(compiled.sql)).toEqual(expected);
		expect(builtShape(compiled)).toEqual(expected);
	});
});

// ============================================================================
// ADR 0011 delivery 6: outer columns() and orderBy() leaves
// ============================================================================

describe('raw CTE outer columns and orderBy leaves (ADR 0011 delivery 6)', () => {
	const d6Db = schema({
		posts: {
			id: { type: 'integer', primaryKey: true },
			user_id: { type: 'integer' },
			score: { type: 'integer' },
		},
	});
	const orm = createOrm({
		schema: d6Db,
		adapter: createPgCompileOnlyAdapter({ model: d6Db.model }),
		suppressDxWarnings: true,
	});
	const base = orm
		.select('posts')
		.columns(['id', 'user_id', 'score'])
		.where(eq('id', 1));
	const step = orm.select('posts').columns(['id', 'user_id', 'score']);
	const rc = () => orm.recursive('tree', { base, step });
	const head =
		'WITH RECURSIVE tree AS (SELECT posts.id, posts.user_id, posts.score FROM posts WHERE posts.id = $1 UNION ALL SELECT posts.id, posts.user_id, posts.score FROM posts) ';
	const out = (dump: { sql: string; params: readonly unknown[] }) => [
		dump.sql,
		dump.params,
	];
	const notYet = (
		run: () => unknown,
		construct: string,
		position: string,
		issue: number,
	) => {
		let caught: unknown;
		try {
			run();
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(NotYetSupportedError);
		const e = caught as NotYetSupportedError;
		expect([e.construct, e.position, e.issue]).toEqual([
			construct,
			position,
			issue,
		]);
	};

	it('AC16 raw CTE expression columns and orderings', () => {
		expect(
			out(
				rc()
					.columns(['id', fn('abs', exprRef('score')).as('a')])
					.dump(),
			),
		).toEqual([`${head}SELECT tree.id, abs(score) AS a FROM tree`, [1]]);
		expect(
			out(
				rc()
					.columns([literal(1).as('one')])
					.dump(),
			),
		).toEqual([`${head}SELECT 1 AS one FROM tree`, [1]]);
		expect(
			out(
				rc()
					.orderBy(fn('abs', exprRef('score')), 'desc')
					.dump(),
			),
		).toEqual([`${head}SELECT tree.* FROM tree ORDER BY abs(score) DESC`, [1]]);
		expect(out(rc().orderBy(1, 'desc').dump())).toEqual([
			`${head}SELECT tree.* FROM tree ORDER BY 1 DESC`,
			[1],
		]);
		expect(
			out(
				rc()
					.columns(['id', ref('score')])
					.dump(),
			),
		).toEqual([`${head}SELECT tree.id, score FROM tree`, [1]]);
		expect(out(rc().columns(['id', 'score']).dump())).toEqual([
			`${head}SELECT tree.id, tree.score FROM tree`,
			[1],
		]);
		expect(out(rc().orderBy('score', 'desc').dump())).toEqual([
			`${head}SELECT tree.* FROM tree ORDER BY tree.score DESC`,
			[1],
		]);
	});

	it('RF9 raw CTE refusals: ColumnRefs, null entries, unaliased subqueries and constants, non-position orderings', () => {
		const posts = orm.tables.posts;
		const colRef = (helper: string) =>
			`Invalid ${helper}: a ColumnRef names a model table; the recursive query reads only 'tree', so use a column name or an expression`;
		expect(() => rc().columns([posts.score])).toThrow(colRef('columns'));
		expect(() => rc().orderBy(posts.score)).toThrow(colRef('orderBy'));
		const nullRefusal = (helper: string) =>
			`Invalid ${helper}: null is not an expression argument; use literal(null), param(value) or an expression`;
		expect(() => rc().columns(['id', null as never])).toThrow(
			nullRefusal('columns'),
		);
		expect(() => rc().orderBy(null as never)).toThrow(nullRefusal('orderBy'));
		expect(() => rc().columns([subquery('posts').count() as never])).toThrow(
			'Invalid columns: a subquery column needs a name; use .asExpr(alias)',
		);
		expect(() => rc().columns([5 as never])).toThrow(
			'Invalid columns: a constant column needs a name; use literal(value).as(alias) or param(value).as(alias)',
		);
		for (const [leaf, kind] of [
			[1.5, 'the number 1.5'],
			[true, 'a boolean'],
			[new Date('2024-01-01T00:00:00Z'), 'a Date'],
		] as const)
			expect(() => rc().orderBy(leaf as never)).toThrow(
				`Invalid orderBy: ${kind} does not name a column or an expression to order by`,
			);
	});

	it('AC16 bound data shaped like a query stays data in raw CTE entries', () => {
		const data = { kind: 'subquery', query: 'text' };
		expect(
			out(
				rc()
					.columns(['id', param(data).as('d')])
					.dump(),
			),
		).toEqual([`${head}SELECT tree.id, $2 AS d FROM tree`, [1, data]]);
		expect(out(rc().orderBy(param(data)).dump())).toEqual([
			`${head}SELECT tree.* FROM tree ORDER BY $2 ASC`,
			[1, data],
		]);
	});
});

describe('raw CTE outer query and default filters (#1095)', () => {
	const tables = {
		categories: {
			id: { type: 'integer', primaryKey: true },
			name: { type: 'text' },
			parent_id: { type: 'integer' },
		},
		users: {
			id: { type: 'integer', primaryKey: true },
			name: { type: 'text' },
		},
		// The CTE name, declared so the step builder type-checks (as in T12).
		chain: { id: { type: 'integer', primaryKey: true } },
	} as const;
	const db = schema(tables, undefined, {
		defaultFilters: { users: eq('id', 7) },
	});
	const orm = createOrm({
		schema: db,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
		suppressDxWarnings: true,
	});
	const off = orm.withoutDefaultFilters();
	type Orm = typeof orm;
	// The T12 shape: the injected depth guard reads a column this fixture does
	// not carry, so these rows assert compiled SQL and never execute it.
	const rc = (o: Orm = orm) =>
		o.recursive('chain', {
			base: o.select('categories').where(eq('parent_id', 1)),
			step: o.select('chain'),
			maxDepth: 3,
		});
	const HEAD =
		'WITH RECURSIVE chain AS (SELECT categories.* FROM categories WHERE categories.parent_id = $1 UNION ALL SELECT chain.* FROM chain WHERE depth < $2) ';
	const out = (d: { sql: string; params: readonly unknown[] }) => [
		d.sql,
		d.params,
	];

	it('filters an unissued subquery in the outer where through dump, buildIntent and all', async () => {
		const query = (o: Orm) =>
			rc(o).where(eq('id', subquery('users').max('id')));
		const sql = `${HEAD}SELECT chain.* FROM chain WHERE chain.id = (SELECT max(users.id) FROM users WHERE users.id = $3)`;
		expect(out(query(orm).dump())).toEqual([sql, [1, 3, 7]]);
		const compiled = createPgCompileOnlyAdapter({
			model: db.model,
		}).compileCteQuery(query(orm).buildIntent(), { model: db.model });
		expect([compiled.sql, compiled.parameters]).toEqual([sql, [1, 3, 7]]);
		const calls: unknown[][] = [];
		const pool = {
			query: async (...args: unknown[]) => {
				calls.push(args);
				return { rows: [], rowCount: 0, fields: [] };
			},
			connect: async () => {
				throw new Error('no connection in this test');
			},
			end: async () => {},
		};
		const connected = createOrm({
			schema: db,
			adapter: createPgAdapter(pool as never),
			suppressDxWarnings: true,
		});
		await query(connected as unknown as Orm).all();
		expect(calls).toHaveLength(1);
		expect(calls[0]).toEqual([sql, [1, 3, 7]]);
	});
	it('keeps issued builders in the outer query', () => {
		expect(
			out(
				rc()
					.where(eq('id', orm.select('users').max('id')))
					.dump(),
			),
		).toEqual([
			`${HEAD}SELECT chain.* FROM chain WHERE chain.id = (SELECT max(users.id) FROM users WHERE users.id = $3)`,
			[1, 3, 7],
		]);
		expect(
			out(
				rc()
					.where(eq('id', off.select('users').max('id')))
					.dump(),
			),
		).toEqual([
			`${HEAD}SELECT chain.* FROM chain WHERE chain.id = (SELECT max(users.id) FROM users)`,
			[1, 3],
		]);
		expect(
			out(
				rc()
					.columns(['id', orm.select('users').count().asExpr('n')])
					.dump(),
			),
		).toEqual([
			`${HEAD}SELECT chain.id, (SELECT count(*) FROM users WHERE users.id = $3) AS n FROM chain`,
			[1, 3, 7],
		]);
		expect(
			out(
				rc()
					.columns(['id', off.select('users').count().asExpr('n')])
					.dump(),
			),
		).toEqual([
			`${HEAD}SELECT chain.id, (SELECT count(*) FROM users) AS n FROM chain`,
			[1, 3],
		]);
		expect(
			out(rc().orderBy(orm.select('users').count().asExpr('n')).dump()),
		).toEqual([
			`${HEAD}SELECT chain.* FROM chain ORDER BY (SELECT count(*) FROM users WHERE users.id = $3) ASC`,
			[1, 3, 7],
		]);
		expect(
			out(rc().orderBy(off.select('users').count().asExpr('n')).dump()),
		).toEqual([
			`${HEAD}SELECT chain.* FROM chain ORDER BY (SELECT count(*) FROM users) ASC`,
			[1, 3],
		]);
	});
	it('keeps a builder issued by an ORM over another schema object', () => {
		const otherDb = schema(tables, undefined, {
			defaultFilters: { users: eq('id', 11) },
		});
		const other = createOrm({
			schema: otherDb,
			adapter: createPgCompileOnlyAdapter({ model: otherDb.model }),
			suppressDxWarnings: true,
		});
		expect(
			out(
				rc()
					.where(eq('id', other.select('users').max('id')))
					.dump(),
			),
		).toEqual([
			`${HEAD}SELECT chain.* FROM chain WHERE chain.id = (SELECT max(users.id) FROM users WHERE users.id = $3)`,
			[1, 3, 11],
		]);
	});
	it('reads unfiltered after withoutDefaultFilters', () => {
		expect(
			out(
				rc(off)
					.where(eq('id', subquery('users').max('id')))
					.dump(),
			),
		).toEqual([
			`${HEAD}SELECT chain.* FROM chain WHERE chain.id = (SELECT max(users.id) FROM users)`,
			[1, 3],
		]);
	});
	it('keeps unissued subqueries over unfiltered tables', () => {
		expect(
			out(
				rc()
					.where(eq('id', subquery('categories').max('id')))
					.dump(),
			),
		).toEqual([
			`${HEAD}SELECT chain.* FROM chain WHERE chain.id = (SELECT max(categories.id) FROM categories)`,
			[1, 3],
		]);
	});
	describe('unissued subqueries in outer columns and orderBy', () => {
		const exist = () =>
			caseWhen(rawExists(subquery('users').select('id')), literal(1)).else(
				literal(0),
			);
		// Each form reads the filtered table `users`: [build, SQL with `<f>` where
		// the filter predicate goes].
		const forms: readonly [
			string,
			(o: Orm) => { dump(): Dump },
			(filter: (qualifier: string, glue: string) => string) => string,
		][] = [
			[
				'a column',
				(o) => rc(o).columns(['id', subquery('users').count().asExpr('n')]),
				(f) =>
					`SELECT chain.id, (SELECT count(*) FROM users${f('users', ' WHERE ')}) AS n FROM chain`,
			],
			[
				'an ordering',
				(o) => rc(o).orderBy(subquery('users').count()),
				(f) =>
					`SELECT chain.* FROM chain ORDER BY (SELECT count(*) FROM users${f('users', ' WHERE ')}) ASC`,
			],
			[
				'an operator operand',
				(o) =>
					rc(o).columns([
						'id',
						op('+', exprRef('id'), subquery('users').count()).as('m'),
					]),
				(f) =>
					`SELECT chain.id, id + (SELECT count(*) FROM users${f('users', ' WHERE ')}) AS m FROM chain`,
			],
			[
				'a CASE condition',
				(o) => rc(o).columns(['id', exist().as('f')]),
				(f) =>
					`SELECT chain.id, CASE WHEN EXISTS (SELECT users_sq.id FROM users AS users_sq${f('users_sq', ' WHERE ')}) THEN 1 ELSE 0 END AS f FROM chain`,
			],
			[
				'an IN body',
				(o) =>
					rc(o).columns([
						'id',
						caseWhen(
							inSubquery('id', subquery('users').select('id')),
							literal(1),
						)
							.else(literal(0))
							.as('f'),
					]),
				(f) =>
					`SELECT chain.id, CASE WHEN chain.id = ANY (SELECT users_subq_0.id FROM users AS users_subq_0${f('users_subq_0', ' WHERE ')}) THEN 1 ELSE 0 END AS f FROM chain`,
			],
			[
				'an aggregate FILTER',
				(o) =>
					rc(o).columns([
						fn('count', star())
							.filter(rawExists(subquery('users').select('id')))
							.as('n'),
					]),
				(f) =>
					`SELECT count(*) FILTER (WHERE EXISTS (SELECT users_sq.id FROM users AS users_sq${f('users_sq', ' WHERE ')})) AS n FROM chain`,
			],
			[
				'a CASE ordering',
				(o) => rc(o).orderBy(exist()),
				(f) =>
					`SELECT chain.* FROM chain ORDER BY CASE WHEN EXISTS (SELECT users_sq.id FROM users AS users_sq${f('users_sq', ' WHERE ')}) THEN 1 ELSE 0 END ASC`,
			],
		];
		const plainDb = schema(tables);
		const plain = createOrm({
			schema: plainDb,
			adapter: createPgCompileOnlyAdapter({ model: plainDb.model }),
			suppressDxWarnings: true,
		}) as unknown as Orm;
		it.each(forms)('filters %s under the filtered ORM', (_name, build, sql) => {
			expect(out(build(orm).dump())).toEqual([
				`${HEAD}${sql((qualifier, glue) => `${glue}${qualifier}.id = $3`)}`,
				[1, 3, 7],
			]);
		});
		it.each(forms)(
			'leaves %s unfiltered without a filter and after an opt-out',
			(_name, build, sql) => {
				for (const o of [plain, off])
					expect(out(build(o).dump())).toEqual([
						`${HEAD}${sql(() => '')}`,
						[1, 3],
					]);
			},
		);
		it('keeps the policy of an issued builder for the bodies it holds', () => {
			expect(
				out(
					rc()
						.columns([
							'id',
							orm
								.select('categories')
								.where(rawExists(subquery('users').select('id')))
								.count()
								.asExpr('n'),
						])
						.dump(),
				),
			).toEqual([
				`${HEAD}SELECT chain.id, (SELECT count(*) FROM categories WHERE EXISTS (SELECT users_sq.id FROM users AS users_sq WHERE users_sq.id = $3)) AS n FROM chain`,
				[1, 3, 7],
			]);
		});
	});
	it('filters a subquery used as a range bound in a step body', () => {
		const ranged = schema(
			{
				users: { id: { type: 'integer', primaryKey: true }, name: 'text' },
				posts: {
					id: { type: 'integer', primaryKey: true },
					score: 'integer',
					span: { type: 'int4range' },
				},
			},
			undefined,
			{ defaultFilters: { users: eq('id', 7) } },
		);
		const form = createOrm({
			schema: ranged,
			adapter: createPgCompileOnlyAdapter({ model: ranged.model }),
			suppressDxWarnings: true,
		});
		expect(
			out(
				form
					.recursive('tree', {
						base: form.select('posts').columns(['id', 'score', 'span']),
						step: form
							.select('tree' as never)
							.columns(['id', 'score', 'span'])
							.where(
								rawExists(
									subquery('posts')
										.select('id')
										.where(
											rangeOverlaps('span', {
												lower: subquery('users').max('id'),
												upper: 6,
											}),
										),
								),
							),
					})
					.dump(),
			),
		).toEqual([
			"WITH RECURSIVE tree AS (SELECT posts.id, posts.score, posts.span FROM posts UNION ALL SELECT tree.id, tree.score, tree.span FROM tree WHERE EXISTS (SELECT posts_sq.id FROM posts AS posts_sq WHERE posts_sq.span && int4range((SELECT max(users.id) FROM users WHERE users.id = $1), $2, '[)'))) SELECT tree.* FROM tree",
			[7, 6],
		]);
	});
	it('checks an outer condition whose metadata points back at it', () => {
		const cond = {
			kind: 'comparison',
			field: 'id',
			operator: 'eq',
			value: 1,
		} as Record<string, unknown>;
		cond.meta = { cond };
		expect(
			out(
				rc()
					.where(cond as unknown as WhereIntent)
					.dump(),
			),
		).toEqual([
			`${HEAD}SELECT chain.* FROM chain WHERE chain.id = $3`,
			[1, 3, 1],
		]);
		expect(() =>
			rc().columns([
				'id',
				caseWhen(cond as unknown as WhereIntent, literal(1))
					.else(literal(0))
					.as('f'),
			]),
		).not.toThrow();
	});
	it('treats a FROM naming the CTE as the local source', () => {
		expect(
			out(
				orm
					.recursive('users', {
						base: orm.select('categories'),
						step: off.select('users'),
						maxDepth: 2,
					})
					.where(eq('id', subquery('users').max('id')))
					.dump(),
			),
		).toEqual([
			'WITH RECURSIVE users AS (SELECT categories.* FROM categories UNION ALL SELECT users.* FROM users WHERE depth < $1) SELECT users.* FROM users WHERE users.id = (SELECT max(users_1.id) FROM users AS users_1)',
			[2],
		]);
	});
	it('keeps base and step policies', () => {
		// The opted-out base reads a table the schema filters.
		const filteredDb = schema(tables, undefined, {
			defaultFilters: { users: eq('id', 7), categories: eq('parent_id', 9) },
		});
		const filtered = createOrm({
			schema: filteredDb,
			adapter: createPgCompileOnlyAdapter({ model: filteredDb.model }),
			suppressDxWarnings: true,
		});
		expect(
			out(
				filtered
					.recursive('chain', {
						base: filtered.withoutDefaultFilters().select('categories'),
						step: filtered.select('chain'),
						maxDepth: 3,
					})
					.dump(),
			),
		).toEqual([
			'WITH RECURSIVE chain AS (SELECT categories.* FROM categories UNION ALL SELECT chain.* FROM chain WHERE depth < $1) SELECT chain.* FROM chain',
			[3],
		]);
		expect(
			out(
				orm
					.recursive('chain', {
						base: off.select('categories'),
						step: orm.select('chain'),
						maxDepth: 3,
					})
					.dump(),
			),
		).toEqual([
			'WITH RECURSIVE chain AS (SELECT categories.* FROM categories UNION ALL SELECT chain.* FROM chain WHERE depth < $1) SELECT chain.* FROM chain',
			[3],
		]);
		expect(
			out(
				orm
					.recursive('chain', {
						base: orm.select('categories').where(eq('parent_id', 1)),
						step: off
							.select('chain')
							.where(eq('id', subquery('users').max('id'))),
						maxDepth: 3,
					})
					.dump(),
			),
		).toEqual([
			'WITH RECURSIVE chain AS (SELECT categories.* FROM categories WHERE categories.parent_id = $1 UNION ALL SELECT chain.* FROM chain WHERE chain.id = (SELECT max(users.id) FROM users) AND depth < $2) SELECT chain.* FROM chain',
			[1, 3],
		]);
		// A filtered step filters its unissued scan.
		expect(
			out(
				orm
					.recursive('chain', {
						base: orm.select('categories').where(eq('parent_id', 1)),
						step: orm
							.select('chain')
							.where(eq('id', subquery('users').max('id'))),
						maxDepth: 3,
					})
					.dump(),
			),
		).toEqual([
			'WITH RECURSIVE chain AS (SELECT categories.* FROM categories WHERE categories.parent_id = $1 UNION ALL SELECT chain.* FROM chain WHERE chain.id = (SELECT max(users.id) FROM users WHERE users.id = $2) AND depth < $3) SELECT chain.* FROM chain',
			[1, 7, 3],
		]);
	});
});
