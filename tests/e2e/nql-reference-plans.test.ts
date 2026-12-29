/**
 * NQL Reference Guide — Plan Validation
 *
 * Extracts NQL queries from packages/docs/nql/index.md,
 * compiles each against its schema, and validates the plan.
 *
 * This test ensures all documented NQL queries actually compile
 * and produce valid plans with reasonable decisions.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
	createPgAdapter,
	createPgPhysicalModel,
	generateDDL as generatePgDDL,
} from '@dbsp/adapter-pgsql';
import type {
	InsertFromIntent,
	Schema,
	SchemaDefinition,
	UpsertFromIntent,
} from '@dbsp/core';
import {
	batchValues,
	caseWhen,
	createHookManager,
	createOrm,
	eq,
	exprRef,
	gt,
	isDeleteIntent,
	isDistinctFrom,
	isInsertIntent,
	isUpdateIntent,
	isUpsertIntent,
	literal,
	ModelIRImpl,
	nqlRaw,
	op,
	POSTGRESQL_CAPABILITIES,
	plan,
	ref,
	schema,
} from '@dbsp/core';
import { compile } from '@dbsp/nql';
import { afterAll, describe, expect, it, type TestContext, vi } from 'vitest';
import { createPgCompileOnlyAdapter } from '../../packages/adapter-pgsql/src/pgsql-adapter.js';
import {
	createSqliteAdapter,
	generateDDL,
	openSqliteDatabase,
} from '../../packages/adapter-sqlite/src/index.js';
import { closeTestDb, getTestPool } from './testkit/index.js';

const ROOT_DIR = resolve(import.meta.dirname, '../..');
const DOC_PATH = resolve(ROOT_DIR, 'packages/docs/nql/index.md');

it('distinguishes direct simple and composed NQL alias collisions (#1478)', () => {
	const model = schema({ roots: { id: 'integer', other: 'text' } }).model;
	const prefix = 'x'.repeat(63);
	const first = `${prefix}a`;
	const second = `${prefix}b`;
	const columns = `id as ${first}, other as ${second}`;
	const adapter = createPgCompileOnlyAdapter();
	const simple = compile(`roots | select ${columns}`, model);
	const simpleBundle = simple.ast;
	if (!simple.success || !simpleBundle?.query)
		throw new Error('Expected a simple NQL query');
	expect(() => adapter.compile(simpleBundle, { model })).toThrow(
		/63-byte identifier truncation/,
	);

	const composed = [
		`with relay as (roots | select id, other)\nrelay | select ${columns}`,
		`roots | select ${columns} | union all (roots | select ${columns})`,
	];
	for (const source of composed) {
		const parsed = compile(source, model);
		if (!parsed.success)
			throw new Error(parsed.errors.map((error) => error.message).join(', '));
		const result = parsed.ast
			? adapter.compile(parsed.ast, { model })
			: undefined;
		expect(result).toBeDefined();
		expect([...(result?.outputKeyMap ?? [])]).toEqual([
			[first, first],
			[second, second],
		]);
	}
});

// ---------------------------------------------------------------------------
// All schemas used in the reference document
// ---------------------------------------------------------------------------

type SchemaName =
	| 'blog'
	| 'blog-extended'
	| 'ecommerce'
	| 'hierarchy'
	| 'iam'
	| 'minimal'
	| 'scheduling'
	| 'test-locking'
	| 'test-strategies';

const SCHEMA_NAMES: SchemaName[] = [
	'blog',
	'blog-extended',
	'ecommerce',
	'hierarchy',
	'iam',
	'minimal',
	'scheduling',
	'test-locking',
	'test-strategies',
];

// ---------------------------------------------------------------------------
// Schema loading — dynamic import of example schemas
// ---------------------------------------------------------------------------

async function loadExampleSchema(name: string) {
	const schemaPath = resolve(ROOT_DIR, `examples/${name}.schema.ts`);
	const mod = await import(schemaPath);
	return mod.default;
}

// ---------------------------------------------------------------------------
// NQL query extraction from markdown
// ---------------------------------------------------------------------------

interface NqlBlock {
	/** Section title for display */
	section: string;
	/** The NQL query text */
	nql: string;
	/** Which schema to use */
	schema: SchemaName;
	/** Query or mutation */
	type: 'query' | 'mutation';
	/** Line number in the markdown file */
	lineNumber: number;
}

/**
 * Parse the markdown document and extract compilable NQL blocks.
 *
 * Schema detection: uses `*Schema: X*` annotations that precede code blocks
 * in the document. Falls back to table-name heuristics if no annotation found.
 */
function extractNqlBlocks(
	markdown: string,
	include = isCompilableNql,
): NqlBlock[] {
	const lines = markdown.split('\n');
	const blocks: NqlBlock[] = [];
	let currentSection = '';
	let currentSchema: SchemaName = 'ecommerce';

	let inCodeBlock = false;
	let codeBlockLang = '';
	let codeBlockContent: string[] = [];
	let codeBlockStartLine = 0;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;

		// Track section headers (## or ###)
		const headerMatch = line.match(/^#{2,3}\s+(.*)/);
		if (headerMatch) {
			currentSection = headerMatch[1]!.trim();
			continue;
		}

		// Track schema annotations: *Schema: X*
		const schemaMatch = line.match(/^\*Schema:\s*(\S+)\*/);
		if (schemaMatch) {
			const name = schemaMatch[1]!.toLowerCase().replace(/[^a-z0-9-]/g, '');
			if (SCHEMA_NAMES.includes(name as SchemaName)) {
				currentSchema = name as SchemaName;
			}
			continue;
		}

		// Track code blocks
		if (line.startsWith('```') && !inCodeBlock) {
			inCodeBlock = true;
			codeBlockLang = line.slice(3).trim().toLowerCase();
			codeBlockContent = [];
			codeBlockStartLine = i + 1;
			continue;
		}

		if (line.startsWith('```') && inCodeBlock) {
			inCodeBlock = false;
			const content = codeBlockContent.join('\n').trim();

			// Only process blocks explicitly tagged as NQL
			if (codeBlockLang !== 'nql') {
				continue;
			}

			// Split multi-query blocks into individual queries
			const queries = splitNqlQueries(content);
			for (const q of queries) {
				if (!include(q)) continue;

				const isMutation = /^\s*(insert|update|delete|upsert)\b/i.test(q);

				blocks.push({
					section: currentSection,
					nql: q,
					schema: currentSchema,
					type: isMutation ? 'mutation' : 'query',
					lineNumber: codeBlockStartLine,
				});
			}
			continue;
		}

		if (inCodeBlock) {
			codeBlockContent.push(line);
		}
	}

	return blocks;
}

/**
 * Split a code block with multiple NQL queries into individual queries.
 * Blank lines and comment-only lines separate queries.
 * Handles `\` line continuation (joins lines ending with `\`).
 */
/**
 * Split a code block with multiple NQL queries into individual queries.
 * Blank lines and comment-only lines separate queries.
 * Handles `\` line continuation (joins lines ending with `\`).
 * Handles multi-line CTE blocks: `with name as (...)\nmainQuery` is joined
 * into a single query string before splitting.
 */
function splitNqlQueries(content: string): string[] {
	const rawLines = content.split('\n');
	const queries: string[] = [];

	// First pass: join lines with `\` continuation
	const contLines: string[] = [];
	let pending = '';
	for (const line of rawLines) {
		const trimmed = line.trim();
		if (trimmed.endsWith('\\')) {
			pending += `${trimmed.slice(0, -1).trimEnd()} `;
		} else {
			contLines.push(pending + trimmed);
			pending = '';
		}
	}
	if (pending) contLines.push(pending.trimEnd());

	// Keep a binding with the statement on the next line, when `| bind name` ends
	// the line. This is the only form that the guide uses in an `nql` block.
	for (let i = contLines.length - 2; i >= 0; i--) {
		if (/\|\s*bind\s+\w+$/.test(contLines[i]!) && contLines[i + 1]) {
			contLines.splice(i, 2, `${contLines[i]}\n${contLines[i + 1]}`);
		}
	}

	// Second pass: join multi-line CTE blocks into a single logical line.
	//
	// Multi-line CTE patterns found in NQL docs:
	//   Pattern A — CTE definition on line 1, main query on line 2:
	//     with name as (query)
	//     mainQuery
	//   Pattern B — multi-CTE block:
	//     with
	//       cte1 as (query1),
	//       cte2 as (query2)
	//     mainQuery
	//
	// Rule: a line that starts with `with\b` and ends with `)` (no trailing `,`)
	// has a complete preamble but no main query yet — mark preamble done and
	// wait for the next non-empty line as the main query.
	// A line that starts with `with\b` and ends with `,` or is bare `with` is
	// still accumulating CTE definitions.
	const lines: string[] = [];
	let cteAccum: string[] = [];
	let ctePreambleDone = false;

	for (const line of contLines) {
		const trimmed = line.trim();

		if (cteAccum.length === 0) {
			// Not inside a CTE block — check if this line opens one
			if (/^with\b/i.test(trimmed)) {
				// Bare `with` or `with name as (...)` ending with `)` without main query,
				// or a CTE line ending with `,` (more definitions follow).
				// In all these cases the main query is on a subsequent line.
				const needsJoin =
					/^with\s*$/i.test(trimmed) || // bare "with"
					trimmed.endsWith(')') || // preamble complete, main query missing
					trimmed.endsWith(','); // more CTE definitions follow
				if (needsJoin) {
					cteAccum.push(trimmed);
					ctePreambleDone = trimmed.endsWith(')') && !trimmed.endsWith(',');
					continue;
				}
			}
			lines.push(line);
		} else if (ctePreambleDone) {
			// Preamble is complete — this line is the main query
			if (trimmed) {
				lines.push(`${cteAccum.join(' ')} ${trimmed}`);
				cteAccum = [];
				ctePreambleDone = false;
			}
			// blank lines between preamble and main query: skip, keep waiting
		} else {
			// Still accumulating CTE definitions
			if (trimmed) {
				cteAccum.push(trimmed);
				if (trimmed.endsWith(')') && !trimmed.endsWith(',')) {
					ctePreambleDone = true;
				}
			}
			// blank lines inside multi-line CTE block: skip
		}
	}
	// Flush any leftover accumulator (malformed CTE without main query)
	if (cteAccum.length > 0) {
		lines.push(cteAccum.join(' '));
	}

	// Third pass: each logical line is an independent NQL query
	for (const line of lines) {
		const trimmed = line.trim();

		// Skip empty and comment-only lines
		if (!trimmed || trimmed.startsWith('#')) continue;

		// Strip inline comments (SQL-style `-- ...` and NQL-style `# ...`)
		const withoutComment = trimmed
			.replace(/\s+--\s.*$/, '')
			.replace(/\s+#\s.*$/, '');

		// Strip REPL mutation terminator `!` at end of line
		const withoutTerminator = withoutComment.endsWith('!')
			? withoutComment.slice(0, -1)
			: withoutComment;

		if (withoutTerminator) {
			queries.push(withoutTerminator);
		}
	}

	return queries;
}

/**
 * Check if a string is a compilable NQL query (not a syntax pattern or command).
 */
function isCompilableNql(nql: string): boolean {
	const trimmed = nql.trim();

	// Skip syntax patterns
	if (trimmed.includes('| operator')) return false;
	if (trimmed.includes('<table>')) return false;
	if (trimmed.includes('<col>')) return false;
	if (trimmed.includes('<val>')) return false;
	if (trimmed.includes('<column>')) return false;
	if (trimmed.includes('<relation>')) return false;
	if (trimmed.includes('<condition>')) return false;
	if (trimmed.startsWith('function()')) return false;

	// Skip dot commands
	if (trimmed.startsWith('.')) return false;

	// Skip raw SQL escape hatches
	if (trimmed.startsWith('!')) return false;

	// Skip a bind without the statement that reads it, and one that a write reads
	if (/\| bind \w+(\n(insert|update|delete|upsert)\b.*)?$/i.test(trimmed))
		return false;

	// Skip EXISTS subquery (not supported in NQL)
	if (trimmed.includes('where exists (')) return false;

	// Skip insert from (different parse path, not fully supported in compile-only)
	if (/^insert\s+into\s+\w+\s+from\b/i.test(trimmed)) return false;

	// Skip upsert from
	if (/^upsert\s+into\s+\w+\s+on\s+\w+\s+from\b/i.test(trimmed)) return false;

	// Skip HAVING via "where count/sum/avg/min/max" after group by (not yet supported)
	if (/\|\s*where\s+(count|sum|avg|min|max)\s*\(/i.test(trimmed)) return false;

	// Skip quoted identifier examples
	if (/^"[^"]*"$/.test(trimmed)) return false;

	// Skip placeholder examples
	if (/\.\.\./i.test(trimmed)) return false;

	// Must start with a word (table name or mutation keyword)
	if (!/^[a-zA-Z]/.test(trimmed)) return false;

	return true;
}

// ---------------------------------------------------------------------------
// Compilation helpers
// ---------------------------------------------------------------------------

interface CompileResult {
	sql: string;
	params: readonly unknown[];
	planReport?: ReturnType<typeof plan>;
}

function compileQuery(
	nql: string,
	schemaObj: ReturnType<Awaited<ReturnType<typeof loadExampleSchema>>>,
): CompileResult {
	const compiled = compile(nql, schemaObj.model);
	if (!compiled.success) {
		throw new Error(
			`NQL parse failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}

	// Only the whole bundle carries the bindings that its last statement reads
	if (compiled.ast?.bindings?.size) {
		const result = createPgCompileOnlyAdapter().compile(compiled.ast, {
			model: schemaObj.model,
		});
		return { sql: result.sql, params: result.parameters };
	}

	// Set operations produce ast.setOperation instead of ast.query
	if (compiled.ast?.setOperation) {
		const adapter = createPgCompileOnlyAdapter();
		const result = adapter.compileSetOperation(
			compiled.ast.setOperation,
			schemaObj.model,
		);
		return { sql: result.sql, params: result.parameters };
	}

	// CTE queries (WITH ... AS (...) mainQuery) produce ast.cteQuery
	if (compiled.ast?.cteQuery) {
		const adapter = createPgCompileOnlyAdapter();
		const result = adapter.compileCteQuery(compiled.ast.cteQuery, {
			model: schemaObj.model,
		});
		return { sql: result.sql, params: result.parameters };
	}

	if (!compiled.ast?.query) {
		throw new Error(
			`NQL parse failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}

	const planReport = plan(compiled.ast.query, schemaObj.model, {
		dialectCapabilities: POSTGRESQL_CAPABILITIES,
	});

	const adapter = createPgCompileOnlyAdapter();
	const result = adapter.compile(planReport, { model: schemaObj.model });

	return {
		sql: result.sql,
		params: result.parameters,
		planReport,
	};
}

function compileMutation(
	nql: string,
	schemaObj: ReturnType<Awaited<ReturnType<typeof loadExampleSchema>>>,
): CompileResult {
	const compiled = compile(nql, schemaObj.model);
	if (!compiled.success || !compiled.ast?.mutation) {
		throw new Error(
			`NQL mutation parse failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}

	const mutation = compiled.ast.mutation;
	const adapter = createPgCompileOnlyAdapter();
	const options = { model: schemaObj.model };

	if (isInsertIntent(mutation)) {
		const result = adapter.compileInsert(mutation, options);
		return { sql: result.sql, params: result.parameters };
	}
	if (isUpdateIntent(mutation)) {
		const result = adapter.compileUpdate(mutation, options);
		return { sql: result.sql, params: result.parameters };
	}
	if (isDeleteIntent(mutation)) {
		const result = adapter.compileDelete(mutation, options);
		return { sql: result.sql, params: result.parameters };
	}
	if (isUpsertIntent(mutation)) {
		const result = adapter.compileUpsert(mutation, options);
		return { sql: result.sql, params: result.parameters };
	}
	// InsertFromIntent
	if ((mutation as InsertFromIntent).type === 'insert_from') {
		const result = adapter.compileInsertFrom(
			mutation as InsertFromIntent,
			options,
		);
		return { sql: result.sql, params: result.parameters };
	}
	// UpsertFromIntent
	if ((mutation as { type: string }).type === 'upsert_from') {
		const result = adapter.compileUpsertFrom(
			mutation as UpsertFromIntent,
			options,
		);
		return { sql: result.sql, params: result.parameters };
	}

	throw new Error(
		`Unhandled mutation type: ${(mutation as { type: string }).type}`,
	);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const markdown = readFileSync(DOC_PATH, 'utf-8');
const allBlocks = extractNqlBlocks(markdown);

// Match the admitted examples exactly so a changed guide cannot drop a read.
const sqliteReferenceReads: Partial<Record<SchemaName, readonly string[]>> = {
	blog: [
		'posts | select distinct *',
		'comments | where approved = true | select count(distinct authorName)',
	],
	'blog-extended': [
		'posts | where viewCount > 1000',
		'posts | where featured = true and viewCount > 1500',
		'posts | order by viewCount desc',
		'posts | order by viewCount desc | limit 3',
	],
	ecommerce: [
		'categories',
		'customers',
		'products | where active = true | limit 5',
		'customers | select *, orders.*',
		'categories | select *, products.* | flat',
		'orders | group by customerId | select count(*)',
		'orders | group by status | select sum(total)',
		'orders | select avg(total)',
		'products | select *, rank() over (partition by categoryId order by price desc) as priceRank',
		'orders | select orderNumber, total, sum(total) over (order by createdAt) as runningTotal',
		'products | where price > stock * 2 | select sku',
	],
	hierarchy: [
		'employees | select name, managementChain.*',
		'employees | select name, allReports.*',
		'employees | select name, allReports.name',
		'employees | select id, name, managerId | bind staff staff | select name, allReports.name',
	],
	iam: [
		'resources | where parentId is null',
		'users | where active = true | select *, userRoles.roleId, userRoles.role.rolePermissions.permission.*',
		'roleEdges | select *, parentRole.*, childRole.*',
		'userRoles | group by roleId | select roleId, count(*) as userCount',
		"auditLog | where details ->> 'ip' = '10.0.0.1'",
		"auditLog | where action = 'login' | select id, action, details -> 'ip' as ipJson",
		`auditLog | where details @> '{"ip": "10.0.0.1"}'`,
		"auditLog | where details ? 'ip'",
		'roles | where id in (userRoles | where userId = 1 | select roleId)',
		'users | where active = true | select id, username | union (users | where active = false | select id, username)',
		'users | where active = true | select id, username | intersect (users | select id, username)',
		'users | where active = true | select id, username | except (users | where active = false | select id, username)',
		'userRoles | where roleId = 1 | select userId, roleId | union all (userRoles | where roleId = 2 | select userId, roleId)',
		'with active_users as (users | where active = true | select id, username) active_users | select *',
		"with active_users as (users | where active = true), granted_roles as (userRoles | where grantedAt > '2026-01-01T00:00:00Z') granted_roles | where userId in (active_users | select id) | select userId, roleId, grantedAt",
		'with recent_users as (users | where active = true | order by createdAt desc | limit 5) recent_users | select username, createdAt',
		'users | where active = true | select id | bind activeUsers',
		'roles | where id in (userRoles | where userId = 1 | select roleId)',
	],
	minimal: ['posts | limit 10', 'posts | limit 10 | offset 20'],
	'test-locking': [
		'jobs | for update',
		'jobs | for update skip locked',
		'jobs | for update nowait',
		"jobs | where status = 'pending' | order by priority desc | limit 1 | for update skip locked",
	],
	'test-strategies': [
		'employees | where salary between 50000 and 100000',
		"employees | where name like 'A%'",
		'employees | where departmentId in (1, 2, 3)',
		'employees | where departmentId not in (4, 5)',
		"employees | select name, case when salary > 80000 then 'senior' when salary > 50000 then 'mid' else 'junior' end as level",
		"employees | select name, case departmentId when 1 then 'Engineering' when 2 then 'Marketing' else 'Other' end as dept",
		'departments | where employees.active = true',
		"departments | where employees.hireDate in '2024-Q1'",
		"departments | where employees.hireDate >= '2024-01-01' and employees.hireDate < '2024-04-01'",
		"departments | where some(employees, hireDate >= '2024-01-01' and hireDate < '2024-04-01')",
		'departments | where some(employees as e, e.salary > budget)',
	],
};

const normalizedSource = ({ nql }: NqlBlock) => nql.replace(/\s+/g, ' ');
const sqliteBlocks = extractNqlBlocks(markdown, (nql) =>
	isCompilableNql(nql.replace(/\|\s*bind\s+\w+$/i, '').trim()),
);

function rowMultiset(rows: readonly unknown[]): unknown[] {
	return rows
		.map((row) => {
			const key = JSON.stringify(row, (_name, value: unknown) => {
				if (typeof value === 'bigint') return { bigint: String(value) };
				if (value && typeof value === 'object' && !Array.isArray(value)) {
					const fields = value as Record<string, unknown>;
					return Object.fromEntries(
						Object.keys(fields)
							.sort()
							.map((field) => [field, fields[field]]),
					);
				}
				return value;
			});
			return { key, row };
		})
		.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
		.map(({ row }) => row);
}

async function openReferenceScalars(test: TestContext) {
	const definition = schema({
		users: { id: 'bigint' },
		documents: {
			id: { type: 'integer', primaryKey: true },
			data: { type: 'json', dbType: 'jsonb' },
		},
		copies: { id: 'integer', extracted: 'text' },
		employees: {
			id: 'integer',
			salary: { type: 'decimal', nullable: true },
			fixed_salary: {
				type: 'decimal',
				dbType: 'numeric(18,2)',
				nullable: true,
			},
			stock: { type: 'integer', nullable: true },
			details: { type: 'jsonb', nullable: true },
			details_text: { type: 'text', nullable: true },
		},
	});
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const seed = `INSERT INTO users VALUES (9007199254740993);
		INSERT INTO employees (id, salary, fixed_salary, stock, details) VALUES
		(1, '80000.00', '80000.00', 40000, '{"ip":"10.0.0.1"}'),
		(2, '80000.01', '80000.01', 40000, '{"ip":{"region":"test"}}'),
		(3, '50000.01', '50000.01', 25000, '{"ip":null}'),
		(4, NULL, NULL, 5, '{}'),
		(5, '-0.01', '-0.01', 0, NULL),
		(6, '0.01', '0.01', 0, '{"ip":true}'),
		(7, '80000.0000000000000001', '80000.00', 40000, '{"outer":{"inner":"leaf"}}'),
		(8, '1', '1.00', NULL, '{"0":"object"}'),
		(9, '0', '0.00', 0, '["array"]');
		UPDATE employees SET details_text = CAST(details AS text) WHERE id = 1;
		UPDATE employees SET details_text = 'A' WHERE id = 2;`;
	await client.query(`CREATE TEMP TABLE users(id BIGINT);
		CREATE TEMP TABLE employees(id INTEGER, salary NUMERIC, fixed_salary NUMERIC(18,2),
			stock INTEGER, details JSONB, details_text TEXT); ${seed}`);
	database.exec(`CREATE TABLE users(id INTEGER);
		CREATE TABLE employees(id INTEGER, salary TEXT, fixed_salary TEXT, stock INTEGER,
			details TEXT, details_text TEXT); ${seed}`);
	const postgres = createOrm({
		schema: definition,
		adapter: createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		}),
	});
	const sqlite = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	return { client, database, postgres, sqlite };
}

function expectedDecimalPredicate(
	operator: string,
	left: string,
	right: string,
) {
	const sign = (value: string) => `"substr"(${value}, 1, 1) <> '-'`;
	const key = (value: string) =>
		`("printf"('%06d', "instr"("ltrim"(${value}, '-') || '.', '.')) || "rtrim"("replace"("ltrim"(${value}, '-'), '.', ''), '0'))`;
	const leftSign = sign(left);
	const rightSign = sign(right);
	const leftKey = key(left);
	const rightKey = key(right);
	const equality = `(${leftSign}) = (${rightSign}) AND ${leftKey} = ${rightKey}`;
	if (operator === '=') return equality;
	if (operator === '<>') return `NOT (${equality})`;
	return `"iif"((${leftSign}) <> (${rightSign}), (${leftSign}) ${operator} (${rightSign}), "iif"(${leftSign}, ${leftKey} ${operator} ${rightKey}, ${rightKey} ${operator} ${leftKey}))`;
}

describe('SQLite NQL reference guide reads', () => {
	afterAll(closeTestDb);
	it('projects exact NQL and fluent scalar literals', async (test) => {
		const { postgres, sqlite } = await openReferenceScalars(test);
		const pgWide = postgres.nql`users | select 9007199254740993 as n`;
		const liteWide = sqlite.nql`users | select 9007199254740993 as n`;
		expect(pgWide.dump()).toMatchObject({
			sql: 'SELECT 9007199254740993 AS n FROM pg_temp.users',
			params: [],
		});
		expect(liteWide.dump()).toMatchObject({
			sql: 'SELECT 9007199254740993 AS "n" FROM "main"."users"',
			params: [],
		});
		const wide = [{ n: 9007199254740993n }];
		expect(await pgWide.all()).toStrictEqual(wide);
		expect(await liteWide.all()).toStrictEqual(wide);

		const source =
			nqlRaw(`employees | where id = 1 | select -2147483648 as min32,
			2147483648 as first64, 9223372036854775807 as max64, -9223372036854775808 as min64,
			9223372036854775808 as above64, 1.50 as scale, -0.00 as zero, [1, 5) as r,
			'[1, 5)' as quoted`);
		const pgLiterals = postgres.nql`${source}`;
		const liteLiterals = sqlite.nql`${source}`;
		expect(pgLiterals.dump()).toMatchObject({
			sql: "SELECT -2147483648 AS min32, 2147483648 AS first64, 9223372036854775807 AS max64, -9223372036854775808 AS min64, 9223372036854775808 AS above64, 1.50 AS scale, -0.00 AS zero, '[1,5)' AS r, '[1, 5)' AS quoted FROM pg_temp.employees WHERE employees.id = $1",
			params: [1],
		});
		expect(liteLiterals.dump()).toMatchObject({
			sql: `SELECT -2147483648 AS "min32", 2147483648 AS "first64", 9223372036854775807 AS "max64", -9223372036854775808 AS "min64", '9223372036854775808' AS "above64", '1.50' AS "scale", '0.00' AS "zero", '[1,5)' AS "r", '[1, 5)' AS "quoted" FROM "main"."employees" WHERE "employees"."id" = $1`,
			params: [1n],
		});
		const literals = [
			{
				min32: -2147483648,
				first64: 2147483648n,
				max64: 9223372036854775807n,
				min64: -9223372036854775808n,
				above64: '9223372036854775808',
				scale: '1.50',
				zero: '0.00',
				r: '[1,5)',
				quoted: '[1, 5)',
			},
		];
		expect(await pgLiterals.all()).toStrictEqual(literals);
		expect(await liteLiterals.all()).toStrictEqual(literals);

		const fluent = (orm: typeof postgres) =>
			orm
				.select('employees')
				.columns([
					literal(2 ** 62).as('big'),
					literal(-(2 ** 63)).as('decimal'),
					literal("it's 007").as('quoted'),
					literal('0007').as('digits'),
					literal(true).as('enabled'),
					literal(null).as('missing'),
				])
				.where(eq('id', 1));
		const pgFluent = fluent(postgres);
		const liteFluent = fluent(sqlite);
		expect(pgFluent.dump()).toMatchObject({
			sql: "SELECT 4611686018427388000 AS big, -9223372036854776000 AS decimal, 'it''s 007' AS quoted, '0007' AS digits, true AS enabled, NULL AS missing FROM pg_temp.employees WHERE employees.id = $1",
			params: [1],
		});
		expect(liteFluent.dump()).toMatchObject({
			sql: `SELECT 4611686018427388000 AS "big", '-9223372036854776000' AS "decimal", 'it''s 007' AS "quoted", '0007' AS "digits", 1 AS "enabled", NULL AS "missing" FROM "main"."employees" WHERE "employees"."id" = $1`,
			params: [1n],
		});
		const fluentRows = [
			{
				big: 4611686018427388000n,
				decimal: '-9223372036854776000',
				quoted: "it's 007",
				digits: '0007',
				enabled: true,
				missing: null,
			},
		];
		expect(await pgFluent.all()).toStrictEqual(fluentRows);
		expect(await liteFluent.all()).toStrictEqual(fluentRows);
		const unaliased = [{ '?column?': 7 }];
		expect(
			await postgres.nql`employees | where id = 1 | select 7`.all(),
		).toStrictEqual(unaliased);
		expect(
			await sqlite.nql`employees | where id = 1 | select 7`.all(),
		).toStrictEqual(unaliased);
		await expect(
			sqlite.nql`employees | where id = 1 | select 7, 8`.all(),
		).rejects.toThrow('Duplicate SQLite output "?column?"');
	});

	it('projects declared JSONB arrows with bound text keys in order', async (test) => {
		const { client, database, postgres, sqlite } =
			await openReferenceScalars(test);
		const arrows = nqlRaw(
			"employees | where id <= 6 | select id, details -> 'ip' as document, details ->> 'ip' as textValue | order by id",
		);
		const pgArrows = postgres.nql`${arrows}`;
		const liteArrows = sqlite.nql`${arrows}`;
		expect(pgArrows.dump()).toMatchObject({
			sql: 'SELECT employees.id, employees.details -> $1 AS document, employees.details ->> $2 AS "textValue" FROM pg_temp.employees WHERE employees.id <= $3 ORDER BY employees.id ASC',
			params: ['ip', 'ip', 6],
		});
		expect(liteArrows.dump()).toMatchObject({
			sql: 'SELECT "employees"."id", "dbsp_jsonb_extract"("employees"."details", $1) AS "document", "dbsp_jsonb_text"("employees"."details", $2) AS "textValue" FROM "main"."employees" WHERE "employees"."id" <= $3 ORDER BY "employees"."id" ASC NULLS LAST',
			params: ['ip', 'ip', 6n],
		});
		const documents = [
			{ id: 1, document: '10.0.0.1', textValue: '10.0.0.1' },
			{ id: 2, document: { region: 'test' }, textValue: '{"region": "test"}' },
			{ id: 3, document: null, textValue: null },
			{ id: 4, document: null, textValue: null },
			{ id: 5, document: null, textValue: null },
			{ id: 6, document: true, textValue: 'true' },
		];
		expect(await pgArrows.all()).toStrictEqual(documents);
		expect(await liteArrows.all()).toStrictEqual(documents);

		const chained = (
			orm: typeof postgres,
		) => orm.nql`employees | where id = ${7}
			| select json_extract_text(details, ${'outer'}, ${'inner'}) as x`;
		const pgChain = chained(postgres);
		const liteChain = chained(sqlite);
		expect(pgChain.dump()).toMatchObject({
			sql: 'SELECT (employees.details -> $1) ->> $2 AS x FROM pg_temp.employees WHERE employees.id = $3',
			params: ['outer', 'inner', 7],
		});
		expect(liteChain.dump()).toMatchObject({
			sql: 'SELECT "dbsp_jsonb_text"("dbsp_jsonb_extract"("employees"."details", $1), $2) AS "x" FROM "main"."employees" WHERE "employees"."id" = $3',
			params: ['outer', 'inner', 7n],
		});
		expect(await pgChain.all()).toStrictEqual([{ x: 'leaf' }]);
		expect(await liteChain.all()).toStrictEqual([{ x: 'leaf' }]);

		const numericKey = nqlRaw(
			'employees | where id >= 8 | select id, details -> 000 as x | order by id',
		);
		const pgKey = postgres.nql`${numericKey}`;
		const liteKey = sqlite.nql`${numericKey}`;
		expect(pgKey.dump()).toMatchObject({
			sql: 'SELECT employees.id, employees.details -> $1 AS x FROM pg_temp.employees WHERE employees.id >= $2 ORDER BY employees.id ASC',
			params: ['0', 8],
		});
		expect(liteKey.dump()).toMatchObject({
			sql: 'SELECT "employees"."id", "dbsp_jsonb_extract"("employees"."details", $1) AS "x" FROM "main"."employees" WHERE "employees"."id" >= $2 ORDER BY "employees"."id" ASC NULLS LAST',
			params: ['0', 8n],
		});
		const keys = [
			{ id: 8, x: 'object' },
			{ id: 9, x: null },
		];
		expect(await pgKey.all()).toStrictEqual(keys);
		expect(await liteKey.all()).toStrictEqual(keys);

		for (const modifier of ['', 'DISTINCT '] as const) {
			const ordered = (orm: typeof postgres) =>
				orm.nql`employees | where id <= 2
					| select ${nqlRaw(modifier.toLowerCase())}id, details ->> 'ip' as details_text
					| order by details_text`;
			const pgOrdered = ordered(postgres);
			const liteOrdered = ordered(sqlite);
			expect(pgOrdered.dump()).toMatchObject({
				sql: `SELECT ${modifier}employees.id, employees.details ->> $1 AS details_text FROM pg_temp.employees WHERE employees.id <= $2 ORDER BY details_text ASC`,
				params: ['ip', 2],
			});
			expect(liteOrdered.dump()).toMatchObject({
				sql: `SELECT ${modifier}"employees"."id", "dbsp_jsonb_text"("employees"."details", $1) AS "details_text" FROM "main"."employees" WHERE "employees"."id" <= $2 ORDER BY "dbsp_jsonb_text"("employees"."details", $1) ASC NULLS LAST`,
				params: ['ip', 2n],
			});
			const projected = [
				{ id: 1, details_text: '10.0.0.1' },
				{ id: 2, details_text: '{"region": "test"}' },
			];
			expect(await pgOrdered.all()).toStrictEqual(projected);
			expect(await liteOrdered.all()).toStrictEqual(projected);
		}

		const seedDocuments = `INSERT INTO documents VALUES (1,'{"label":"B"}'), (2,'{"label":"A"}'), (3,'{}');`;
		await client.query(`CREATE TEMP TABLE documents (id INTEGER PRIMARY KEY, data JSONB);
			CREATE TEMP TABLE copies (id INTEGER, extracted TEXT); ${seedDocuments}`);
		database.exec(`CREATE TABLE documents (id INTEGER PRIMARY KEY, data TEXT);
			CREATE TABLE copies (id INTEGER, extracted TEXT); ${seedDocuments}`);
		const copyFirst = (orm: typeof postgres) => {
			const sorted = orm
				.select('documents')
				.columns([
					'id',
					op('->>', exprRef('data'), literal('label')).as('extracted'),
				])
				.orderBy('extracted')
				.limit(1);
			return orm
				.withCte('picked')
				.as(sorted)
				.query((db) =>
					db.insert('copies').from('picked', { columns: ['id', 'extracted'] }),
				)
				.returning(['id', 'extracted']);
		};
		const pgCopy = copyFirst(postgres);
		const liteCopy = copyFirst(sqlite);
		expect(pgCopy.dump()).toMatchObject({
			sql: "INSERT INTO pg_temp.copies (id, extracted) WITH picked AS (SELECT documents.id, data ->> 'label' AS extracted FROM pg_temp.documents ORDER BY extracted ASC LIMIT 1) SELECT picked.id, picked.extracted FROM picked RETURNING copies.id AS id, copies.extracted AS extracted",
			params: [],
		});
		expect(liteCopy.dump()).toMatchObject({
			sql: [
				'INSERT INTO "main"."copies" ("id", "extracted") SELECT "__dbsp_input"."id" AS "id", ',
				`CASE WHEN "__dbsp_input"."extracted" IS NULL THEN "dbsp_batch_assignment"("__dbsp_input"."extracted", 'extracted', 'text', 'required') ELSE "__dbsp_input"."extracted" END AS "extracted" `,
				`FROM (WITH "picked" AS (SELECT "documents"."id", "dbsp_jsonb_text"("data", 'label') AS "extracted" FROM "main"."documents" ORDER BY "dbsp_jsonb_text"("data", 'label') ASC NULLS LAST LIMIT 1) `,
				'SELECT "picked"."id", "picked"."extracted" FROM "picked") AS "__dbsp_input" ',
				'RETURNING "copies"."id" AS "id", "copies"."extracted" AS "extracted"',
			].join(''),
			params: [],
		});
		const copied = [{ id: 2, extracted: 'A' }];
		expect(await pgCopy.execute()).toStrictEqual(copied);
		expect(await liteCopy.execute()).toStrictEqual(copied);
		expect(await postgres.select('copies').all()).toStrictEqual(copied);
		expect(await sqlite.select('copies').all()).toStrictEqual(copied);
	});

	it('uses exact scalar decimal predicates in projected CASE', async (test) => {
		const { postgres, sqlite } = await openReferenceScalars(test);
		const source =
			nqlRaw(`employees | select id, case when salary > 80000 then 'senior'
			when salary > 50000 then 'mid' else 'junior' end as level | order by id`);
		const pgCase = postgres.nql`${source}`;
		const liteCase = sqlite.nql`${source}`;
		const pgSql =
			"SELECT employees.id, CASE WHEN employees.salary > $1 THEN 'senior' WHEN employees.salary > $2 THEN 'mid' ELSE 'junior' END AS level FROM pg_temp.employees ORDER BY employees.id ASC";
		const salary = '"employees"."salary"';
		const liteSql = `SELECT "employees"."id", CASE WHEN ${expectedDecimalPredicate('>', salary, '$1')} THEN 'senior' WHEN ${expectedDecimalPredicate('>', salary, '$2')} THEN 'mid' ELSE 'junior' END AS "level" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST`;
		expect(pgCase.dump()).toMatchObject({ sql: pgSql, params: [80000, 50000] });
		expect(liteCase.dump()).toMatchObject({
			sql: liteSql,
			params: ['80000', '50000'],
		});
		const fluent = (orm: typeof postgres) =>
			orm
				.select('employees')
				.columns([
					'id',
					caseWhen(gt('salary', '80000'), literal('senior'))
						.when(gt('salary', '50000'), literal('mid'))
						.else(literal('junior'))
						.as('level'),
				])
				.orderBy('id');
		const pgFluent = fluent(postgres);
		const liteFluent = fluent(sqlite);
		expect(pgFluent.dump()).toMatchObject({
			sql: pgSql,
			params: ['80000', '50000'],
		});
		expect(liteFluent.dump()).toMatchObject({
			sql: liteSql,
			params: ['80000', '50000'],
		});
		const rows = [
			{ id: 1, level: 'mid' },
			{ id: 2, level: 'senior' },
			{ id: 3, level: 'mid' },
			{ id: 4, level: 'junior' },
			{ id: 5, level: 'junior' },
			{ id: 6, level: 'junior' },
			{ id: 7, level: 'senior' },
			{ id: 8, level: 'junior' },
			{ id: 9, level: 'junior' },
		];
		for (const query of [pgCase, liteCase, pgFluent, liteFluent])
			expect(await query.all()).toStrictEqual(rows);

		const negated = nqlRaw(`employees | where id = 4
			| select case when not salary > 80000 then 'low' else 'other' end as level`);
		expect(await postgres.nql`${negated}`.all()).toStrictEqual([
			{ level: 'other' },
		]);
		expect(await sqlite.nql`${negated}`.all()).toStrictEqual([
			{ level: 'other' },
		]);

		const variants = nqlRaw(`employees | where id in (1, 4, 7)
			| select id, case salary when 80000 then 'tie' else 'other' end as simple,
				case when salary between 50000 and 80000 then 'inside' else 'outside' end as span,
				case when fixed_salary in (80000, 0) then 'in' else 'out' end as member,
				case when salary > fixed_salary then 'higher' else 'other' end as related
			| order by id`);
		const pgVariants = postgres.nql`${variants}`;
		const liteVariants = sqlite.nql`${variants}`;
		expect(pgVariants.dump()).toMatchObject({
			sql: "SELECT employees.id, CASE WHEN employees.salary = $1 THEN 'tie' ELSE 'other' END AS simple, CASE WHEN employees.salary BETWEEN $2 AND $3 THEN 'inside' ELSE 'outside' END AS span, CASE WHEN employees.fixed_salary = ANY ($4) THEN 'in' ELSE 'out' END AS member, CASE WHEN employees.salary > employees.fixed_salary THEN 'higher' ELSE 'other' END AS related FROM pg_temp.employees WHERE employees.id = ANY ($5) ORDER BY employees.id ASC",
			params: [80000, 50000, 80000, [80000, 0], [1, 4, 7]],
		});
		expect(liteVariants.dump()).toMatchObject({
			sql: `SELECT "employees"."id", CASE WHEN ${expectedDecimalPredicate('=', salary, '$1')} THEN 'tie' ELSE 'other' END AS "simple", CASE WHEN ${expectedDecimalPredicate('>=', salary, '$2')} AND ${expectedDecimalPredicate('<=', salary, '$3')} THEN 'inside' ELSE 'outside' END AS "span", CASE WHEN "employees"."fixed_salary" IN (SELECT "value" FROM "temp"."json_each"($4)) THEN 'in' ELSE 'out' END AS "member", CASE WHEN ${expectedDecimalPredicate('>', salary, '"employees"."fixed_salary"')} THEN 'higher' ELSE 'other' END AS "related" FROM "main"."employees" WHERE "employees"."id" IN (SELECT CAST("value" AS integer) FROM "temp"."json_each"($5)) ORDER BY "employees"."id" ASC NULLS LAST`,
			params: [
				'80000',
				'50000',
				'80000',
				'["80000.00","0.00"]',
				'["1","4","7"]',
			],
		});
		const shaped = [
			{ id: 1, simple: 'tie', span: 'inside', member: 'in', related: 'other' },
			{
				id: 4,
				simple: 'other',
				span: 'outside',
				member: 'out',
				related: 'other',
			},
			{
				id: 7,
				simple: 'other',
				span: 'outside',
				member: 'in',
				related: 'higher',
			},
		];
		expect(await pgVariants.all()).toStrictEqual(shaped);
		expect(await liteVariants.all()).toStrictEqual(shaped);
	});

	it('compares exact decimals with checked int32 WHERE computations', async (test) => {
		const { client, database, postgres, sqlite } =
			await openReferenceScalars(test);
		const salary = '"employees"."salary"';
		const checkedProduct =
			'CAST("dbsp_int32_result"("employees"."stock" * 2) AS text)';
		const liteRead = 'SELECT "employees"."id" FROM "main"."employees" WHERE ';
		const liteOrder = ' ORDER BY "employees"."id" ASC NULLS LAST';
		const pgRead = 'SELECT employees.id FROM pg_temp.employees WHERE ';
		const pgOrder = ' ORDER BY employees.id ASC';
		for (const [sourceOperator, sqlOperator, rows] of [
			['>', '>', [{ id: 2 }, { id: 3 }, { id: 6 }, { id: 7 }]],
			['<', '<', [{ id: 5 }]],
			['<=', '<=', [{ id: 1 }, { id: 5 }, { id: 9 }]],
			['=', '=', [{ id: 1 }, { id: 9 }]],
			['!=', '<>', [{ id: 2 }, { id: 3 }, { id: 5 }, { id: 6 }, { id: 7 }]],
			[
				'>=',
				'>=',
				[{ id: 1 }, { id: 2 }, { id: 3 }, { id: 6 }, { id: 7 }, { id: 9 }],
			],
		] as const) {
			const query = (orm: typeof postgres) =>
				orm.nql`employees | where salary ${nqlRaw(sourceOperator)} stock * 2 | select id | order by id`;
			const pgQuery = query(postgres);
			const liteQuery = query(sqlite);
			expect(await pgQuery.all(), sourceOperator).toStrictEqual(rows);
			expect(await liteQuery.all(), sourceOperator).toStrictEqual(rows);
			expect(pgQuery.dump()).toMatchObject({
				sql: `${pgRead}employees.salary ${sqlOperator} (employees.stock * 2)${pgOrder}`,
				params: [],
			});
			const liteWhere = expectedDecimalPredicate(
				sqlOperator,
				salary,
				checkedProduct,
			);
			expect(liteQuery.dump()).toMatchObject({
				sql: `${liteRead}${liteWhere}${liteOrder}`,
				params: [],
			});
		}

		const fluent = (orm: typeof postgres) =>
			orm
				.select('employees')
				.columns(['id'])
				.where(gt('salary', op('*', exprRef('stock'), literal(2))))
				.orderBy('id');
		const fluentRows = [{ id: 2 }, { id: 3 }, { id: 6 }, { id: 7 }];
		expect(await fluent(postgres).all()).toStrictEqual(fluentRows);
		expect(await fluent(sqlite).all()).toStrictEqual(fluentRows);

		const bound = (orm: typeof postgres) =>
			orm.nql`employees | where salary > stock * ${2} and salary > ${50000}
				| select id | order by id`;
		const pgBound = bound(postgres);
		const liteBound = bound(sqlite);
		expect(pgBound.dump()).toMatchObject({
			sql: `${pgRead}employees.salary > (employees.stock * $1) AND employees.salary > $2${pgOrder}`,
			params: [2, 50000],
		});
		const boundProduct =
			'CAST("dbsp_int32_result"("employees"."stock" * $1) AS text)';
		expect(liteBound.dump()).toMatchObject({
			sql: `${liteRead}${expectedDecimalPredicate('>', salary, boundProduct)} AND ${expectedDecimalPredicate('>', salary, '$2')}${liteOrder}`,
			params: [2n, '50000'],
		});
		const boundRows = [{ id: 2 }, { id: 3 }, { id: 7 }];
		expect(await pgBound.all()).toStrictEqual(boundRows);
		expect(await liteBound.all()).toStrictEqual(boundRows);

		const fixed = nqlRaw(
			'employees | where fixed_salary > stock * 2 | select id | order by id',
		);
		const pgFixed = postgres.nql`${fixed}`;
		const liteFixed = sqlite.nql`${fixed}`;
		expect(pgFixed.dump()).toMatchObject({
			sql: `${pgRead}employees.fixed_salary > (employees.stock * 2)${pgOrder}`,
			params: [],
		});
		expect(liteFixed.dump()).toMatchObject({
			sql: `${liteRead}${expectedDecimalPredicate('>', '"employees"."fixed_salary"', checkedProduct)}${liteOrder}`,
			params: [],
		});
		const fixedRows = [{ id: 2 }, { id: 3 }, { id: 6 }];
		expect(await pgFixed.all()).toStrictEqual(fixedRows);
		expect(await liteFixed.all()).toStrictEqual(fixedRows);

		const negated = nqlRaw(
			'employees | where not salary > stock * 2 | select id | order by id',
		);
		const negatedRows = [{ id: 1 }, { id: 5 }, { id: 9 }];
		expect(await postgres.nql`${negated}`.all()).toStrictEqual(negatedRows);
		expect(await sqlite.nql`${negated}`.all()).toStrictEqual(negatedRows);

		const overflow =
			"INSERT INTO employees (id, salary, stock) VALUES (10, '4294967295', 2147483647)";
		await client.query(overflow);
		database.exec(overflow);
		const intermediate = nqlRaw(
			'employees | where salary > stock * 2 - stock | select id',
		);
		await expect(postgres.nql`${intermediate}`.all()).rejects.toMatchObject({
			code: '22003',
		});
		await expect(sqlite.nql`${intermediate}`.all()).rejects.toThrow(
			'integer out of range',
		);
	});

	it('retains the scalar projection and predicate boundaries before prepare', async (test) => {
		const { database, sqlite } = await openReferenceScalars(test);
		const employees = sqlite.select('employees');
		const computed = op('*', exprRef('stock'), literal(2));
		const prepare = vi.spyOn(database, 'prepare');
		const excessFraction = nqlRaw(`0.${'0'.repeat(16_383)}1`);
		for (const [run, reason] of [
			[
				() =>
					sqlite.nql`employees | select details -> 'ip' as details_text | order by details_text`.all(),
				'Use ->> on a declared JSONB value',
			],
			[
				() => employees.columns([literal('\uD800').as('x')]).all(),
				'without NUL or unpaired surrogates',
			],
			[
				() => sqlite.nql`employees | select details_text ->> 'ip' as x`.all(),
				'Use a declared JSONB column',
			],
			[
				() => employees.columns([literal('bad\0text').as('x')]).all(),
				'without NUL or unpaired surrogates',
			],
			[
				() => sqlite.nql`employees | select ${excessFraction} as x`.all(),
				'PostgreSQL numeric domain',
			],
			[
				() => sqlite.nql`employees | where salary > stock | select id`.all(),
				'Comparison or ordering of decimal column',
			],
			[
				() => employees.where(isDistinctFrom('salary', computed)).all(),
				'Use a declared int32, text or Boolean column',
			],
			[
				() =>
					employees
						.where(
							caseWhen(gt('salary', computed), literal(true))
								.else(literal(false))
								.eq(literal(true)),
						)
						.all(),
				'Use a declared int32, text or Boolean column',
			],
			[
				() =>
					sqlite
						.update('employees')
						.set({ stock: 0 })
						.where(gt('salary', computed))
						.execute(),
				'Use a declared int32, text or Boolean column',
			],
		] as const)
			await expect(run(), reason).rejects.toThrow(reason);
		expect(prepare).not.toHaveBeenCalled();
	});

	it('binds tag and direct named values, including the root limit and offset', async (test) => {
		const definition = schema({
			users: { id: 'integer', active: 'boolean' },
			posts: { id: 'integer', createdAt: 'integer', title: 'text' },
		});
		const client = await (await getTestPool()).connect();
		test.onTestFinished(() => client.release(true));
		const database = openSqliteDatabase();
		test.onTestFinished(() => database.close());
		await client.query(`CREATE TEMP TABLE users(id INT, active BOOLEAN);
			INSERT INTO users VALUES (41,FALSE),(42,TRUE),(43,FALSE);
			CREATE TEMP TABLE posts(id INT, "createdAt" INT, title TEXT);`);
		database.exec(`CREATE TABLE users(id INT, active INT);
			INSERT INTO users VALUES (41,0),(42,1),(43,0);
			CREATE TABLE posts(id INT, "createdAt" INT, title TEXT);`);
		const title = "O'Reilly | bind caption";
		await client.query(
			'INSERT INTO posts VALUES (1,100,$1),(2,300,$2),(3,200,$3)',
			['First', 'Second', title],
		);
		database
			.prepare('INSERT INTO posts VALUES (1,100,?),(2,300,?),(3,200,?)')
			.run('First', 'Second', title);
		const pgAdapter = createPgAdapter(client, { borrowedClient: true });
		const liteAdapter = createSqliteAdapter(database);
		const postgres = createOrm({ schema: definition, adapter: pgAdapter });
		const sqlite = createOrm({ schema: definition, adapter: liteAdapter });
		const options = { model: definition.model };
		const parsed = compile(
			'users | where id = :id and active = :active',
			definition.model,
			undefined,
			{ params: { id: 42, active: true } },
		);
		if (!parsed.success || !parsed.ast?.query)
			throw new Error('Expected an ordinary named-parameter NQL read.');
		const bundle = parsed.ast;
		const pg = pgAdapter.compile(bundle, options);
		const lite = liteAdapter.compile(bundle, options);
		expect(lite.sql).toBe(
			'SELECT "users".* FROM "main"."users" WHERE "users"."id" = $1 AND "users"."active" = $2',
		);
		expect(lite.parameters).toStrictEqual([42n, 1n]);
		expect(pg.sql).toBe(
			'SELECT users.* FROM users WHERE users.id = $1 AND users.active = $2',
		);
		expect(pg.parameters).toStrictEqual([42, true]);
		const user = [{ id: 42, active: true }];
		expect(await pgAdapter.execute(pg)).toStrictEqual(user);
		expect(await liteAdapter.execute(lite)).toStrictEqual(user);
		expect(() => liteAdapter.compile(bundle)).toThrow(
			'Compile SQLite queries through an ORM with a declared table.',
		);
		const assignment = compile(
			'update users set active = false where id = 42',
			definition.model,
		).ast?.mutation;
		if (!assignment) throw new Error('Expected an NQL mutation.');
		expect(() =>
			liteAdapter.compile({ ...bundle, mutation: assignment }, options),
		).toThrow('NQL outside a standalone mutation');

		const selectPage = (orm: typeof postgres) => orm.nql`posts
			| where id = ANY(${[1, 2, 3]})
			| select id, createdAt
			| ${nqlRaw('order by createdAt desc')}
			| limit ${1} | offset ${1}`;
		const page = [{ id: 3, createdAt: 200 }];
		expect(selectPage(postgres).dump()).toMatchObject({
			sql: 'SELECT posts.id, posts."createdAt" FROM posts WHERE posts.id = ANY ($1) ORDER BY posts."createdAt" DESC LIMIT $2 OFFSET $3',
			params: [[1, 2, 3], 1, 1],
		});
		expect(selectPage(sqlite).dump()).toMatchObject({
			sql: 'SELECT "posts"."id", "posts"."createdAt" FROM "main"."posts" WHERE "posts"."id" IN (SELECT CAST("value" AS integer) FROM "temp"."json_each"($1)) ORDER BY "posts"."createdAt" DESC NULLS FIRST LIMIT $2 OFFSET $3',
			params: ['["1","2","3"]', 1, 1],
		});
		expect(await selectPage(postgres).all()).toStrictEqual(page);
		expect(await selectPage(sqlite).all()).toStrictEqual(page);
		const sqliteText = sqlite.nql`posts | where title = ${title} | select id`;
		expect(sqliteText.dump()).toMatchObject({
			sql: 'SELECT "posts"."id" FROM "main"."posts" WHERE "posts"."title" = $1',
			params: [title],
		});
		expect(await sqliteText.all()).toStrictEqual([{ id: 3 }]);
		for (const orm of [postgres, sqlite]) {
			expect(
				await orm.nql`posts | select id | order by id | offset ${1}`.all(),
			).toStrictEqual([{ id: 2 }, { id: 3 }]);
			expect(
				await orm.nql`posts | select id | order by id | limit ${0}`.all(),
			).toStrictEqual([]);
		}
	});

	it('accepts a typed batch join in a direct NQL read bundle', async (test) => {
		const definition = schema({ employees: { id: 'integer' } });
		const client = await (await getTestPool()).connect();
		test.onTestFinished(() => client.release(true));
		const database = openSqliteDatabase();
		test.onTestFinished(() => database.close());
		const seed = 'INSERT INTO employees VALUES (1),(2),(3)';
		await client.query(`CREATE TEMP TABLE employees(id INT); ${seed}`);
		database.exec(`CREATE TABLE employees(id INTEGER); ${seed}`);
		const pgAdapter = createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		});
		const sqliteAdapter = createSqliteAdapter(database);
		const picked = batchValues([[1, 2, 2, 3, 99]], ['id'], ['int4'], {
			alias: 'picked',
		});
		for (const [adapter, sql, parameters] of [
			[
				pgAdapter,
				'SELECT employees.id FROM pg_temp.employees JOIN (SELECT pg_catalog.unnest(CAST($2 AS int4[])) AS id) AS picked ON employees.id = picked.id WHERE employees.id > $1 ORDER BY employees.id ASC',
				[1, [1, 2, 2, 3, 99]],
			],
			[
				sqliteAdapter,
				'SELECT "employees"."id" FROM "main"."employees" JOIN (SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "id" FROM "temp"."json_each"($2) AS "__dbsp_batch_rows") AS "picked" ON "employees"."id" = "picked"."id" WHERE "employees"."id" > $1 ORDER BY "employees"."id" ASC NULLS LAST',
				[1n, '[["1"],["2"],["2"],["3"],["99"]]'],
			],
		] as const) {
			const orm = createOrm({ schema: definition, adapter });
			const typed = orm
				.select('employees')
				.join(picked, { on: eq('employees.id', exprRef('picked.id')) })
				.columns(['id'])
				.where(gt('employees.id', 1))
				.orderBy('employees.id');
			const { intent } = typed.plan();
			if (!intent) throw new Error('Expected the typed JOIN to plan');
			const compiled = adapter.compile(
				{ query: intent },
				{ model: definition.model },
			);
			expect(compiled).toMatchObject({ sql, parameters });
			const expected = [{ id: 2 }, { id: 2 }, { id: 3 }];
			expect(await adapter.execute(compiled)).toStrictEqual(expected);
			expect(await typed.all()).toStrictEqual(expected);
		}
	});

	it('uses ranked named producers in a direct NQL UNION ALL', async (test) => {
		const definition = schema({
			employees: { id: 'integer', team: 'integer' },
		});
		const { model } = definition;
		const client = await (await getTestPool()).connect();
		test.onTestFinished(() => client.release(true));
		const database = openSqliteDatabase();
		test.onTestFinished(() => database.close());
		const seed = 'INSERT INTO employees VALUES (1,1),(2,1),(3,2)';
		await client.query(
			`CREATE TEMP TABLE employees(id INT, team INT); ${seed}`,
		);
		database.exec(`CREATE TABLE employees(id INTEGER, team INTEGER); ${seed}`);
		const pgAdapter = createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		});
		const sqliteAdapter = createSqliteAdapter(database);
		const sqlite = createOrm({ schema: definition, adapter: sqliteAdapter });
		const ranked = sqlite
			.select('employees')
			.where(gt('id', 0))
			.columns(['id', 'team'])
			.distinctOn('team')
			.orderBy('team')
			.orderBy('id', 'desc');
		const { intent } = ranked.plan();
		const { ast } = compile(
			'employees | select id, team | bind picked\npicked | select id, team | union all (employees | where id = 2 | select id, team)',
			model,
		);
		if (!intent || !ast?.setOperation) throw new Error('Expected a ranked set');
		const bundle = {
			...ast,
			bindings: new Map([['picked', intent]]),
			setOperation: {
				...ast.setOperation,
				orderBy: [{ field: 'id', direction: 'asc' as const }],
			},
		};
		const expected = [
			{ id: 2, team: 1 },
			{ id: 2, team: 1 },
			{ id: 3, team: 2 },
		];
		const pg = pgAdapter.compile(bundle, { model });
		expect(pg).toMatchObject({
			sql: 'WITH picked AS (SELECT DISTINCT ON (team) employees.id, employees.team FROM pg_temp.employees WHERE employees.id > $1 ORDER BY employees.team ASC, employees.id DESC) SELECT picked.id, picked.team FROM picked UNION ALL SELECT employees.id, employees.team FROM pg_temp.employees WHERE employees.id = $2 ORDER BY id ASC',
			parameters: [0, 2],
		});
		const lite = sqliteAdapter.compile(bundle, { model });
		expect(lite).toMatchObject({
			sql: 'WITH "picked" AS (SELECT "__dbsp_ranked"."id" AS "id", "__dbsp_ranked"."team" AS "team" FROM (SELECT "row_number"() OVER (PARTITION BY "employees"."team" ORDER BY "employees"."team" ASC NULLS LAST, "employees"."id" DESC NULLS FIRST) AS "__dbsp_rank", "employees"."team" AS "__dbsp_order_0", "employees"."id" AS "__dbsp_order_1", "employees"."id", "employees"."team" FROM "main"."employees" WHERE "employees"."id" > $1) AS "__dbsp_ranked" WHERE "__dbsp_ranked"."__dbsp_rank" = 1 ORDER BY "__dbsp_ranked"."__dbsp_order_0" ASC NULLS LAST, "__dbsp_ranked"."__dbsp_order_1" DESC NULLS FIRST) SELECT "picked"."id", "picked"."team" FROM "picked" UNION ALL SELECT "employees"."id", "employees"."team" FROM "main"."employees" WHERE "employees"."id" = $2 ORDER BY 1 ASC NULLS LAST',
			parameters: [0n, 2n],
		});
		expect(await pgAdapter.execute(pg)).toStrictEqual(expected);
		expect(await sqliteAdapter.execute(lite)).toStrictEqual(expected);
	});

	it('uses named output once in set arms and keeps private set names out of the binding scope', async (test) => {
		const definition = schema({
			employees: { id: 'integer' },
			excluded: { id: 'integer' },
		});
		const client = await (await getTestPool()).connect();
		test.onTestFinished(() => client.release(true));
		const database = openSqliteDatabase();
		test.onTestFinished(() => database.close());
		const seed = `INSERT INTO employees VALUES (1),(1),(2),(2);
			INSERT INTO excluded VALUES (1),(2);`;
		await client.query(`CREATE TEMP TABLE employees(id INT);
			CREATE TEMP TABLE excluded(id INT); ${seed}`);
		database.exec(`CREATE TABLE employees(id INTEGER);
			CREATE TABLE excluded(id INTEGER); ${seed}`);
		const pgAdapter = createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		});
		const liteAdapter = createSqliteAdapter(database);
		const pg = createOrm({ schema: definition, adapter: pgAdapter });
		const lite = createOrm({ schema: definition, adapter: liteAdapter });
		const expected = [{ id: 1 }, { id: 2 }];
		const page = (orm: typeof pg) => orm.nql`
			employees | where id >= ${1} | select id | order by id | limit ${1} | bind picked
			picked | select id | union all (excluded | where id = ${2} | select id)`;
		const pgPage =
			'WITH picked AS (SELECT employees.id FROM pg_temp.employees WHERE employees.id >= $1 ORDER BY employees.id ASC LIMIT $2) SELECT picked.id FROM picked UNION ALL SELECT excluded.id FROM pg_temp.excluded WHERE excluded.id = $3';
		const litePage =
			'WITH "picked" AS (SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" >= $1 ORDER BY "employees"."id" ASC NULLS LAST LIMIT $2) SELECT "picked"."id" FROM "picked" UNION ALL SELECT "excluded"."id" FROM "main"."excluded" WHERE "excluded"."id" = $3';
		for (const [orm, sql, params] of [
			[pg, pgPage, [1, 1, 2]],
			[lite, litePage, [1n, 1, 2n]],
		] as const) {
			const query = page(orm);
			expect(query.dump()).toMatchObject({ sql, params });
			expect(rowMultiset(await query.all())).toStrictEqual(expected);
		}
		const source = `employees | select id | bind __DBSP_SET_LEFT
			__DBSP_SET_LEFT | select id | except all (excluded | select id)`;
		const pgBag = pg.nql`${nqlRaw(source)}`;
		const liteBag = lite.nql`${nqlRaw(source)}`;
		expect(pgBag.dump()).toMatchObject({
			sql: 'WITH "__DBSP_SET_LEFT" AS (SELECT employees.id FROM pg_temp.employees) SELECT "__DBSP_SET_LEFT".id FROM "__DBSP_SET_LEFT" EXCEPT ALL SELECT excluded.id FROM pg_temp.excluded',
			params: [],
		});
		const bagSql = [
			'WITH "__DBSP_SET_LEFT" AS (SELECT "employees"."id" FROM "main"."employees")',
			'SELECT "__dbsp_set_value_0" AS "id" FROM (WITH "__dbsp_set_left_1"("__dbsp_set_value_0") AS (SELECT "__DBSP_SET_LEFT"."id" FROM "__DBSP_SET_LEFT"),',
			'"__dbsp_set_right"("__dbsp_set_value_0") AS (SELECT "excluded"."id" FROM "main"."excluded")',
			'SELECT "__dbsp_set_value_0", "__dbsp_set_side", "row_number"() OVER (PARTITION BY "__dbsp_set_value_0", "__dbsp_set_side") AS "__dbsp_set_occurrence",',
			'"count"(*) FILTER (WHERE "__dbsp_set_side" = 1) OVER (PARTITION BY "__dbsp_set_value_0") AS "__dbsp_set_right_count"',
			'FROM (SELECT "__dbsp_set_value_0", 0 AS "__dbsp_set_side" FROM "__dbsp_set_left_1" UNION ALL SELECT "__dbsp_set_value_0", 1 AS "__dbsp_set_side" FROM "__dbsp_set_right") AS "__dbsp_tagged") AS "__dbsp_numbered"',
			'WHERE "__dbsp_set_side" = 0 AND "__dbsp_set_occurrence" > "__dbsp_set_right_count"',
		].join(' ');
		expect(rowMultiset(await pgBag.all())).toStrictEqual(expected);
		expect(rowMultiset(await liteBag.all())).toStrictEqual(expected);
		expect(liteBag.dump()).toMatchObject({ sql: bagSql, params: [] });
		const parsed = compile(source, definition.model);
		if (!parsed.success || !parsed.ast)
			throw new Error('Expected a set with a binding.');
		const direct = liteAdapter.compile(parsed.ast, { model: definition.model });
		expect([direct.sql, direct.parameters]).toStrictEqual([bagSql, []]);
		expect(rowMultiset(await liteAdapter.execute(direct))).toStrictEqual(
			expected,
		);
	});

	it('reads a nullable relation through a named NQL read', async (test) => {
		const definition = schema({
			departments: { id: { type: 'integer', primaryKey: true }, name: 'text' },
			employees: {
				id: { type: 'integer', primaryKey: true },
				name: 'text',
				active: 'boolean',
				externalId: 'uuid',
				salary: { type: 'decimal', dbType: 'numeric(10,2)', nullable: true },
				departmentId: ref('departments', {
					inverse: 'employees',
					nullable: true,
				}),
			},
		});
		const client = await (await getTestPool()).connect();
		test.onTestFinished(() => client.release(true));
		const database = openSqliteDatabase();
		test.onTestFinished(() => database.close());
		const seed = `CREATE TEMP TABLE departments(id INT PRIMARY KEY, name TEXT);
			CREATE TEMP TABLE employees(id INT PRIMARY KEY, name TEXT, active BOOLEAN, "externalId" UUID, salary NUMERIC(10,2), "departmentId" INT REFERENCES departments(id));
			INSERT INTO departments VALUES (1,'Sales'),(2,'Empty');
			INSERT INTO employees VALUES (1,'Ada',TRUE,'00000000-0000-4000-8000-000000000002','12.30',1),
			(2,'Ben',TRUE,'00000000-0000-4000-8000-000000000003',NULL,NULL),
			(3,'Cy',FALSE,'00000000-0000-4000-8000-000000000001','0.01',1);`;
		await client.query(seed);
		database.exec(
			seed.replaceAll('TEMP ', '').replace('NUMERIC(10,2)', 'TEXT'),
		);
		const pg = createOrm({
			schema: definition,
			adapter: createPgAdapter(client, {
				borrowedClient: true,
				managedTransactions: true,
				schemaName: 'pg_temp',
			}),
		});
		const sqliteAdapter = createSqliteAdapter(database);
		const lite = createOrm({ schema: definition, adapter: sqliteAdapter });
		const source = `employees | select id, name, departmentId | bind staff
			staff | select id, name, department.* | order by id`;
		const choose = vi.spyOn(sqliteAdapter, 'resolveIncludeStrategy');
		const expected = [
			{ id: 1, name: 'Ada', department: { id: 1, name: 'Sales' } },
			{ id: 2, name: 'Ben', department: null },
			{ id: 3, name: 'Cy', department: { id: 1, name: 'Sales' } },
		];
		const pgRead = pg.nql`${nqlRaw(source)}`;
		const liteRead = lite.nql`${nqlRaw(source)}`;
		expect(pgRead.dump()).toMatchObject({
			sql: `WITH staff AS (SELECT employees.id, employees.name, employees."departmentId" FROM pg_temp.employees) SELECT staff.id, staff.name, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'name', __t__.name) ORDER BY __t__.id ASC NULLS LAST) FROM pg_temp.departments AS __t__ WHERE __t__.id = staff."departmentId"), '[]'::json) AS department_json FROM staff ORDER BY staff.id ASC`,
			params: [],
		});
		expect(await pgRead.all()).toStrictEqual(expected);
		expect(await liteRead.all()).toStrictEqual(expected);
		expect(choose).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				relation: expect.objectContaining({
					source: 'staff',
					target: 'departments',
				}),
				output: 'nested',
				intentPath: 'include[0]',
			}),
			undefined,
		);
		const dump = liteRead.dump();
		expect(liteRead.plan()).toMatchObject({
			rootTable: 'staff',
			decisions: [
				expect.objectContaining({
					type: 'include-strategy',
					choice: 'json_agg',
				}),
			],
		});
		expect(dump).toMatchObject({
			sql: `WITH "staff" AS (SELECT "employees"."id", "employees"."name", "employees"."departmentId" FROM "main"."employees") SELECT "staff"."id", "staff"."name", COALESCE((SELECT "json_group_array"("json_object"('id', CASE "typeof"("__t__"."id") WHEN 'null' THEN "__t__"."id" WHEN 'integer' THEN "__t__"."id" ELSE "json_array"() END, 'name', "__t__"."name") ORDER BY "__t__"."id" ASC NULLS LAST) FROM "main"."departments" AS "__t__" WHERE "__t__"."id" = "staff"."departmentId"), '[]') AS "department_json" FROM "staff" ORDER BY "staff"."id" ASC NULLS LAST`,
			params: [],
		});
		expect(dump).toMatchObject({
			plan: {
				decisions: [
					expect.objectContaining({
						type: 'include-strategy',
						choice: 'json_agg',
					}),
				],
			},
		});
		const parsed = compile(source, definition.model);
		if (!parsed.success || !parsed.ast)
			throw new Error('Expected a binding read.');
		const direct = sqliteAdapter.compile(parsed.ast, {
			model: definition.model,
		});
		expect([direct.sql, direct.parameters]).toStrictEqual([
			dump.sql,
			dump.params,
		]);
		expect(await sqliteAdapter.execute(direct)).toStrictEqual([
			{ id: 1, name: 'Ada', department_json: [{ id: 1, name: 'Sales' }] },
			{ id: 2, name: 'Ben', department_json: [] },
			{ id: 3, name: 'Cy', department_json: [{ id: 1, name: 'Sales' }] },
		]);
		const scalar = source.replace('department.*', 'department.name');
		const scalarRows = [
			{ id: 1, name: 'Ada', 'department.name': 'Sales' },
			{ id: 2, name: 'Ben', 'department.name': null },
			{ id: 3, name: 'Cy', 'department.name': 'Sales' },
		];
		expect(await pg.nql`${nqlRaw(scalar)}`.all()).toStrictEqual(scalarRows);
		const scalarRead = lite.nql`${nqlRaw(scalar)}`;
		expect(scalarRead.dump()).toMatchObject({
			sql: 'WITH "staff" AS (SELECT "employees"."id", "employees"."name", "employees"."departmentId" FROM "main"."employees") SELECT "staff"."id", "staff"."name", (SELECT "rc_0"."name" FROM "main"."departments" AS "rc_0" WHERE "rc_0"."id" = "staff"."departmentId") AS "department.name" FROM "staff" ORDER BY "staff"."id" ASC NULLS LAST',
			params: [],
		});
		expect(await scalarRead.all()).toStrictEqual(scalarRows);
		const internalAlias = lite.nql`
			employees | select id, name, departmentId | bind rc_0
			rc_0 | select id, name, department.name | order by id
		`;
		expect(internalAlias.dump()).toMatchObject({
			sql: 'WITH "rc_0" AS (SELECT "employees"."id", "employees"."name", "employees"."departmentId" FROM "main"."employees") SELECT "rc_0"."id", "rc_0"."name", (SELECT "rc_1"."name" FROM "main"."departments" AS "rc_1" WHERE "rc_1"."id" = "rc_0"."departmentId") AS "department.name" FROM "rc_0" ORDER BY "rc_0"."id" ASC NULLS LAST',
			params: [],
		});
		expect(await internalAlias.all()).toStrictEqual(scalarRows);

		const model = new ModelIRImpl(
			new Map(definition.model.tables),
			new Map(
				[...definition.model.relations].map(([key, relation]) => [
					key,
					relation.source === 'employees' && relation.name === 'department'
						? { ...relation, includeStrategy: 'join' as const }
						: relation,
				]),
			),
		);
		const withJoin = createOrm({ model, adapter: sqliteAdapter }).nql`
			employees | select id, name, departmentId | bind staff
			with picked as (departments | select id)
			staff | select id, name, department.* | order by id
		`;
		choose.mockClear();
		const withDump = withJoin.dump();
		expect(withDump).toMatchObject({
			sql: 'WITH "staff" AS (SELECT "employees"."id", "employees"."name", "employees"."departmentId" FROM "main"."employees"), "picked" AS (SELECT "departments"."id" FROM "main"."departments") SELECT "staff"."id", "staff"."name", "department"."id" AS "department.id", "department"."name" AS "department.name", "department"."id" AS "__dbsp_presence_department" FROM "staff" LEFT JOIN "main"."departments" AS "department" ON "staff"."departmentId" = "department"."id" ORDER BY "staff"."id" ASC NULLS LAST',
			params: [],
		});
		expect(choose).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				requested: { strategy: 'join', reason: 'relation hint' },
			}),
			undefined,
		);
		expect(withDump).toMatchObject({
			plan: {
				decisions: [
					{
						type: 'include-strategy',
						choice: 'join',
						reasoning: 'relation hint',
					},
				],
			},
		});
		expect(await withJoin.all()).toStrictEqual(expected);

		const many = `departments | select id, name | bind units
			units | select id, employees.name, employees.id as employeeIds, employees.active, employees.externalId | order by id`;
		const manyRows = [
			{
				id: 1,
				'employees.name': ['Ada', 'Cy'],
				employeeIds: [1, 3],
				'employees.active': [false, true],
				'employees.externalId': [
					'00000000-0000-4000-8000-000000000001',
					'00000000-0000-4000-8000-000000000002',
				],
			},
			{
				id: 2,
				'employees.name': [],
				employeeIds: [],
				'employees.active': [],
				'employees.externalId': [],
			},
		];
		expect(await pg.nql`${nqlRaw(many)}`.all()).toStrictEqual(manyRows);
		expect(await lite.nql`${nqlRaw(many)}`.all()).toStrictEqual(manyRows);
		const nested = `departments | select id | bind units
			units | select id, employees.*, employees.salary as pay | order by id`;
		const nestedRows = [
			{
				id: 1,
				employees: [
					{
						id: 1,
						name: 'Ada',
						active: true,
						externalId: '00000000-0000-4000-8000-000000000002',
						salary: '12.30',
						pay: '12.30',
						departmentId: 1,
					},
					{
						id: 3,
						name: 'Cy',
						active: false,
						externalId: '00000000-0000-4000-8000-000000000001',
						salary: '0.01',
						pay: '0.01',
						departmentId: 1,
					},
				],
			},
			{ id: 2, employees: [] },
		];
		for (const orm of [pg, lite]) {
			expect(await orm.nql`${nqlRaw(nested)}`.all()).toStrictEqual(nestedRows);
		}
		const predicate = `employees | select id, name, departmentId | bind staff
			staff | where some(department, name = 'Sales') | select id | order by id`;
		for (const orm of [pg, lite]) {
			await orm
				.insert('departments')
				.values({ id: 3, name: 'Also empty' })
				.execute();
			const distinct = orm.nql`
				departments | select id | bind units
				units | select distinct employees.name
			`;
			expect(rowMultiset(await distinct.all())).toStrictEqual(
				rowMultiset([
					{ 'employees.name': ['Ada', 'Cy'] },
					{ 'employees.name': [] },
				]),
			);
			expect(await orm.nql`${nqlRaw(predicate)}`.all()).toStrictEqual([
				{ id: 1 },
				{ id: 3 },
			]);
		}
		expect(lite.nql`${nqlRaw(predicate)}`.dump()).toMatchObject({
			sql: 'WITH "staff" AS (SELECT "employees"."id", "employees"."name", "employees"."departmentId" FROM "main"."employees") SELECT "staff"."id" FROM "staff" WHERE EXISTS (SELECT 1 FROM "main"."departments" AS "departments_exists_0" WHERE "staff"."departmentId" = "departments_exists_0"."id" AND "departments_exists_0"."name" = $1) ORDER BY "staff"."id" ASC NULLS LAST',
			params: ['Sales'],
		});
		for (const orm of [pg, lite]) {
			await orm
				.insert('employees')
				.values({
					id: 7,
					name: 'Eve',
					active: true,
					externalId: '00000000-0000-4000-8000-000000000004',
					departmentId: 1,
				})
				.execute();
		}
		const snapshot = `employees | where id = 7 | select id, name, departmentId as sourceKey | bind staff
			update employees set departmentId = 2 where id = 7 | select id | bind transferred
			update departments set name = 'Sales now' where id = 1 | select id | bind renamed
			staff | select id, name, department.*`;
		const snapshotRows = [
			{ id: 7, name: 'Eve', department: { id: 1, name: 'Sales now' } },
		];
		expect(await pg.nql`${nqlRaw(snapshot)}`.all()).toStrictEqual(snapshotRows);
		const snapshotRead = lite.nql`${nqlRaw(snapshot)}`;
		choose.mockClear();
		expect(snapshotRead.dump()).toMatchObject({
			sql: `WITH "staff" AS (SELECT NULL AS "id", NULL AS "name", NULL AS "sourceKey" WHERE 0) SELECT "staff"."id", "staff"."name", COALESCE((SELECT "json_group_array"("json_object"('id', CASE "typeof"("__t__"."id") WHEN 'null' THEN "__t__"."id" WHEN 'integer' THEN "__t__"."id" ELSE "json_array"() END, 'name', "__t__"."name") ORDER BY "__t__"."id" ASC NULLS LAST) FROM "main"."departments" AS "__t__" WHERE "__t__"."id" = "staff"."sourceKey"), '[]') AS "department_json" FROM "staff"`,
			params: [],
			plan: {
				rootTable: 'staff',
				decisions: [
					expect.objectContaining({
						type: 'include-strategy',
						choice: 'json_agg',
					}),
				],
			},
		});
		expect(choose).toHaveBeenCalledTimes(1);
		expect(await snapshotRead.all()).toStrictEqual(snapshotRows);
		for (const orm of [pg, lite]) {
			expect(
				await orm
					.select('employees')
					.columns(['id', 'departmentId'])
					.where(eq('id', 7))
					.all(),
			).toStrictEqual([{ id: 7, departmentId: 2 }]);
		}
		const prepare = vi.spyOn(database, 'prepare');
		const transaction = vi.spyOn(sqliteAdapter, 'transaction');
		const missingProof = lite.nql`
			update employees set departmentId = 1 where id = 1 | select id, name, departmentId | bind moved
			moved | select id, name, department.*
		`;
		await expect(missingProof.all()).rejects.toThrow(
			'no binding relation metadata is available',
		);
		expect(prepare).not.toHaveBeenCalled();
		expect(transaction).not.toHaveBeenCalled();
	});

	it('checks SQLite relation names and captures scalar relation reads before writes', async (test) => {
		const definition = schema({
			divisions: { id: { type: 'integer', primaryKey: true }, name: 'text' },
			departments: {
				id: { type: 'integer', primaryKey: true },
				name: 'text',
				divisionId: ref('divisions', { nullable: true }),
			},
			employees: {
				id: { type: 'integer', primaryKey: true },
				true: 'text',
				departmentId: ref('departments', { nullable: true }),
				managerId: ref('employees', {
					nullable: true,
					roles: {
						parent: 'manager',
						children: 'reports',
						ancestors: 'managementChain',
						descendants: 'allReports',
					},
				}),
			},
			archive: {
				id: { type: 'integer', primaryKey: true },
				label: { type: 'text', nullable: true },
			},
		});
		const database = openSqliteDatabase();
		test.onTestFinished(() => database.close());
		database.exec(`
			CREATE TABLE divisions(id INT PRIMARY KEY, name TEXT);
			CREATE TABLE departments(id INT PRIMARY KEY, name TEXT, divisionId INT REFERENCES divisions(id));
			CREATE TABLE employees(id INT PRIMARY KEY, "true" TEXT, departmentId INT REFERENCES departments(id), managerId INT REFERENCES employees(id));
			CREATE TABLE archive(id INT PRIMARY KEY, label TEXT);
			INSERT INTO divisions VALUES (1,'HQ');
			INSERT INTO departments VALUES (1,'Sales',1),(2,'Empty',NULL);
			INSERT INTO employees VALUES (1,'chief',1,NULL),(2,'direct',NULL,1),(3,'indirect',1,2);
		`);
		const adapter = createSqliteAdapter(database);
		const model = new ModelIRImpl(
			new Map(definition.model.tables),
			new Map(
				[...definition.model.relations].map(([key, relation]) => [
					key,
					relation.source === 'employees' && relation.name === 'department'
						? { ...relation, includeStrategy: 'join' as const }
						: relation,
				]),
			),
		);
		const orm = createOrm({ model, adapter });
		const prepare = vi.spyOn(database, 'prepare');
		const transaction = vi.spyOn(adapter, 'transaction');
		const byBindName = orm.nql`
			departments | select id | bind DEPARTMENTS
			employees | select id, departmentId | bind staff
			staff | select id, department.name
		`;
		const byWithName = orm.nql`
			employees | select id, departmentId | bind staff
			with DIVISIONS as (divisions | select id)
			staff | select id, department.*, department.division.*
		`;
		const byDottedPredicate = orm.nql`
			departments | select id | bind DEPARTMENTS
			employees | where department.name = 'Sales' | select id
		`;
		for (const read of [byBindName, byWithName, byDottedPredicate]) {
			expect(() => read.dump()).toThrow('Give the binding another name.');
			await expect(read.all()).rejects.toThrow(
				'Give the binding another name.',
			);
		}
		const inlineWrite = orm.nql`
			employees | select id, departmentId | bind staff
			delete from archive where id in (staff | where some(department, name = 'Sales') | select id) | select id
		`;
		const bindFirst =
			'Bind the relation read first, then write from that binding.';
		expect(() => inlineWrite.dump()).toThrow(bindFirst);
		await expect(inlineWrite.all()).rejects.toThrow(bindFirst);
		expect(prepare).not.toHaveBeenCalled();
		expect(transaction).not.toHaveBeenCalled();

		expect(
			await orm.nql`
				departments | select id | bind DEPARTMENTS
				employees | select id | order by id
			`.all(),
		).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
		const nestedJoin = orm.nql`
			employees | select id, departmentId | bind staff
			staff | select id, department.*, department.division.* | order by id
		`;
		expect(nestedJoin.dump()).toMatchObject({
			sql: 'WITH "staff" AS (SELECT "employees"."id", "employees"."departmentId" FROM "main"."employees") SELECT "staff"."id", "department"."id" AS "department.id", "department"."name" AS "department.name", "department"."divisionId" AS "department.divisionId", "department"."id" AS "__dbsp_presence_department", "division"."id" AS "department.division.id", "division"."name" AS "department.division.name", "division"."id" AS "__dbsp_presence_department.division" FROM "staff" LEFT JOIN "main"."departments" AS "department" ON "staff"."departmentId" = "department"."id" LEFT JOIN "main"."divisions" AS "division" ON "department"."divisionId" = "division"."id" ORDER BY "staff"."id" ASC NULLS LAST',
			params: [],
		});
		const department = {
			id: 1,
			name: 'Sales',
			divisionId: 1,
			division: { id: 1, name: 'HQ' },
		};
		expect(await nestedJoin.all()).toStrictEqual([
			{ id: 1, department },
			{ id: 2, department: null },
			{ id: 3, department },
		]);

		const walk = orm.nql`
			employees | select id, managerId | bind staff
			staff | where id = 1 | select allReports."true" as vals
		`;
		expect(walk.dump()).toMatchObject({
			sql: [
				'WITH "staff" AS (SELECT "employees"."id", "employees"."managerId" FROM "main"."employees")',
				'SELECT (WITH RECURSIVE "__rc_0" AS (SELECT "__n"."id", "__n"."managerId", "__n"."true" AS "__dbsp_walk_column", 1 AS "__depth",',
				`CASE WHEN "__n"."id" IS NOT NULL THEN ('|' || "hex"("__n"."id")) || '|' ELSE '|' END AS "__visited" FROM "main"."employees" AS "__n" WHERE "__n"."managerId" = "staff"."id"`,
				`UNION ALL SELECT "__n"."id", "__n"."managerId", "__n"."true" AS "__dbsp_walk_column", "__rc_0"."__depth" + 1 AS "__depth", ("__rc_0"."__visited" || "hex"("__n"."id")) || '|' AS "__visited"`,
				`FROM "__rc_0" JOIN "main"."employees" AS "__n" ON "__n"."managerId" = "__rc_0"."id" WHERE "__rc_0"."__depth" < 10 AND "__n"."id" IS NOT NULL AND "instr"("__rc_0"."__visited", ('|' || "hex"("__n"."id")) || '|') = 0)`,
				'SELECT "json_group_array"("__rc_0"."__dbsp_walk_column" ORDER BY "__rc_0"."__depth" NULLS LAST) FROM "__rc_0") AS "vals" FROM "staff" WHERE "staff"."id" = $1',
			].join(' '),
			params: [1n],
		});
		expect(await walk.all()).toStrictEqual([{ vals: ['direct', 'indirect'] }]);

		const copy = orm.nql`
			employees | select id, departmentId | bind staff
			staff | select id, department.name as label | bind picked
			insert into archive from picked | select id, label
		`;
		const copied = [
			{ id: 1, label: 'Sales' },
			{ id: 2, label: null },
			{ id: 3, label: 'Sales' },
		];
		const readStaff = {
			kind: 'query',
			bindName: 'staff',
			sql: 'SELECT "employees"."id", "employees"."departmentId" FROM "main"."employees"',
			params: [],
		};
		expect(copy.dump()).toMatchObject({
			sequence: [
				readStaff,
				{
					kind: 'query',
					bindName: 'picked',
					sql: 'WITH "staff" AS (SELECT "employees"."id", "employees"."departmentId" FROM "main"."employees") SELECT "staff"."id", (SELECT "rc_0"."name" FROM "main"."departments" AS "rc_0" WHERE "rc_0"."id" = "staff"."departmentId") AS "label" FROM "staff"',
					params: [],
				},
				{
					kind: 'mutation',
					sql: `INSERT INTO "main"."archive" ("id", "label") SELECT CASE WHEN "__dbsp_input"."id" IS NULL THEN "dbsp_batch_assignment"("__dbsp_input"."id", 'id', 'integer', 'required') ELSE "__dbsp_input"."id" END AS "id", "__dbsp_input"."label" AS "label" FROM (WITH "staff" AS (SELECT "employees"."id", "employees"."departmentId" FROM "main"."employees"), "picked" AS (SELECT NULL AS "id", NULL AS "label" WHERE 0) SELECT "picked"."id", "picked"."label" FROM "picked") AS "__dbsp_input" RETURNING "archive"."id" AS "id", "archive"."label" AS "label"`,
					params: [],
				},
			],
		});
		expect(rowMultiset(await copy.all())).toStrictEqual(rowMultiset(copied));
		expect(await orm.select('archive').orderBy('id').all()).toStrictEqual(
			copied,
		);

		const remove = orm.nql`
			employees | select id, departmentId | bind staff
			staff | where some(department, name = 'Sales') | select id | bind to_remove
			delete from archive where id in (to_remove | select id) | select id
		`;
		expect(remove.dump()).toMatchObject({
			sequence: [
				readStaff,
				{
					kind: 'query',
					bindName: 'to_remove',
					sql: 'WITH "staff" AS (SELECT "employees"."id", "employees"."departmentId" FROM "main"."employees") SELECT "staff"."id" FROM "staff" WHERE EXISTS (SELECT 1 FROM "main"."departments" AS "departments_exists_0" WHERE "staff"."departmentId" = "departments_exists_0"."id" AND "departments_exists_0"."name" = $1)',
					params: ['Sales'],
				},
				{
					kind: 'mutation',
					sql: 'WITH "staff" AS (SELECT "employees"."id", "employees"."departmentId" FROM "main"."employees"), "to_remove" AS (SELECT NULL AS "id" WHERE 0) DELETE FROM "main"."archive" WHERE "archive"."id" IN (SELECT "to_remove_subq_0"."id" FROM "to_remove" AS "to_remove_subq_0") RETURNING "archive"."id" AS "id"',
					params: [],
				},
			],
		});
		expect(rowMultiset(await remove.all())).toStrictEqual(
			rowMultiset([{ id: 1 }, { id: 3 }]),
		);
		expect(await orm.select('archive').all()).toStrictEqual([
			{ id: 2, label: null },
		]);
	});

	it('keeps the physical terminal page when an unused bind names its source (#2301)', async (test) => {
		const definition = schema({ employees: { id: 'integer' } });
		const database = openSqliteDatabase();
		test.onTestFinished(() => database.close());
		database.exec(
			'CREATE TABLE employees(id INTEGER); INSERT INTO employees VALUES (1),(2),(3)',
		);
		const adapter = createSqliteAdapter(database);
		const orm = createOrm({ schema: definition, adapter });
		const source = `employees | select id | bind picked
			employees | where id in (picked | select id) | select id | order by id | limit 2 | offset 1 | bind employees`;
		const query = orm.nql`${nqlRaw(source)}`;
		const sql =
			'WITH "picked" AS (SELECT "employees"."id" FROM "main"."employees") SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" IN (SELECT "picked_subq_0"."id" FROM "picked" AS "picked_subq_0") ORDER BY "employees"."id" ASC NULLS LAST LIMIT 2 OFFSET 1';
		expect(query.plan().execution?.rootRange.source).toBe('declared');
		expect(query.dump()).toMatchObject({ sql, params: [] });
		expect(await query.all()).toStrictEqual([{ id: 2 }, { id: 3 }]);
		expect(await query.first()).toStrictEqual({ id: 2 });
		const parsed = compile(source, definition.model);
		if (!parsed.success || !parsed.ast)
			throw new Error('Expected a terminal read binding.');
		const direct = adapter.compile(parsed.ast, { model: definition.model });
		expect([direct.sql, direct.parameters]).toStrictEqual([sql, []]);
		expect(await adapter.execute(direct)).toStrictEqual([{ id: 2 }, { id: 3 }]);
	});

	for (const name of SCHEMA_NAMES) {
		const expected = sqliteReferenceReads[name];
		if (!expected) continue;
		it(`executes the reference reads for ${name} on both engines`, async (test) => {
			const selected = sqliteBlocks.filter(
				(block) =>
					block.schema === name && expected.includes(normalizedSource(block)),
			);
			expect(selected.map(normalizedSource)).toStrictEqual(expected);
			const definition: Schema<SchemaDefinition> =
				await loadExampleSchema(name);
			const client = await (await getTestPool()).connect();
			test.onTestFinished(() => client.release(true));
			const database = openSqliteDatabase();
			test.onTestFinished(() => database.close());
			await client.query('SET search_path TO pg_temp');
			const physical = createPgPhysicalModel({
				mode: 'logical',
				schema: 'pg_temp',
				dbCasing: 'snake_case',
				model: definition.model,
			});
			for (const statement of generatePgDDL(physical))
				await client.query(statement);
			await client.query(
				readFileSync(resolve(ROOT_DIR, `examples/${name}.seed.sql`), 'utf8'),
			);
			const postgres = createOrm({
				schema: definition,
				adapter: createPgAdapter(client, {
					borrowedClient: true,
					schemaName: 'pg_temp',
					dbCasing: 'snake_case',
				}),
			});
			const sqlite = createOrm({
				schema: definition,
				adapter: createSqliteAdapter(database),
			});
			// Use PostgreSQL's seeded values for both engines, including its defaults.
			const tables = new Map(
				[...definition.model.tables].map(([key, table]) => [
					key,
					{
						...table,
						columns: table.columns.map(
							({ default: _default, ...column }) => column,
						),
					},
				]),
			);
			for (const statement of generateDDL(
				new ModelIRImpl(tables, new Map(definition.model.relations)),
			))
				database.exec(statement);
			database.exec('PRAGMA foreign_keys=OFF');
			try {
				for (const table of tables.keys()) {
					const rows = await postgres
						.withoutDefaultFilters()
						.select(table)
						.all();
					if (rows.length) await sqlite.insert(table).values(rows).execute();
				}
			} finally {
				database.exec('PRAGMA foreign_keys=ON');
			}
			expect(database.prepare('PRAGMA foreign_key_check').all()).toStrictEqual(
				[],
			);
			for (const { lineNumber, nql } of selected) {
				const locking = /\|\s*for update\b/i.test(nql);
				if (locking) await client.query('BEGIN');
				let pgRows: unknown[];
				try {
					pgRows = await postgres.nql`${nqlRaw(nql)}`.all();
				} finally {
					if (locking) await client.query('ROLLBACK');
				}
				const sqliteRows = locking
					? await sqlite.transaction((tx) => tx.nql`${nqlRaw(nql)}`.all())
					: await sqlite.nql`${nqlRaw(nql)}`.all();
				if (name === 'hierarchy' && nql.includes('| bind staff')) {
					const sql = [
						'WITH "staff" AS (SELECT "employees"."id", "employees"."name", "employees"."managerId" FROM "main"."employees")',
						'SELECT "staff"."name", (WITH RECURSIVE "__rc_0" AS (SELECT "__n"."id", "__n"."managerId", "__n"."name", 1 AS "__depth",',
						`CASE WHEN "__n"."id" IS NOT NULL THEN ('|' || "hex"("__n"."id")) || '|' ELSE '|' END AS "__visited" FROM "main"."employees" AS "__n" WHERE "__n"."managerId" = "staff"."id"`,
						`UNION ALL SELECT "__n"."id", "__n"."managerId", "__n"."name", "__rc_0"."__depth" + 1 AS "__depth", ("__rc_0"."__visited" || "hex"("__n"."id")) || '|' AS "__visited"`,
						`FROM "__rc_0" JOIN "main"."employees" AS "__n" ON "__n"."managerId" = "__rc_0"."id" WHERE "__rc_0"."__depth" < 10 AND "__n"."id" IS NOT NULL AND "instr"("__rc_0"."__visited", ('|' || "hex"("__n"."id")) || '|') = 0)`,
						'SELECT "json_group_array"("__rc_0"."name" ORDER BY "__rc_0"."__depth" NULLS LAST) FROM "__rc_0") AS "allReports.name" FROM "staff"',
					].join(' ');
					expect(sqlite.nql`${nqlRaw(nql)}`.dump()).toMatchObject({
						sql,
						params: [],
					});
					const byDepth = new Map([
						[
							'Alice',
							[
								['Bob', 'Carol'],
								['Dave', 'Eve'],
								['Frank', 'Grace', 'Heidi'],
							],
						],
						['Bob', [['Dave'], ['Frank', 'Grace']]],
						['Carol', [['Eve'], ['Heidi']]],
						['Dave', [['Frank', 'Grace']]],
						['Eve', [['Heidi']]],
						['Frank', []],
						['Grace', []],
						['Heidi', []],
					]);
					for (const rows of [pgRows, sqliteRows]) {
						const matches = rows as {
							name: string;
							'allReports.name': string[];
						}[];
						expect(matches.map(({ name }) => name).sort()).toStrictEqual([
							...byDepth.keys(),
						]);
						for (const row of matches) {
							const depths = byDepth.get(row.name) ?? [];
							const reports = row['allReports.name'];
							let start = 0;
							const observed = depths.map((depth) => {
								const names = reports.slice(start, start + depth.length).sort();
								start += depth.length;
								return names;
							});
							expect(row).toStrictEqual({
								name: row.name,
								'allReports.name': reports,
							});
							expect(reports).toHaveLength(start);
							expect(observed).toStrictEqual(depths);
						}
					}
					continue;
				}
				const { ast } = compile(nql, definition.model);
				const finalOrder =
					ast?.query?.orderBy ??
					ast?.cteQuery?.query.orderBy ??
					ast?.setOperation?.orderBy;
				if (finalOrder?.length)
					expect(sqliteRows, `Reference line ${lineNumber}`).toStrictEqual(
						pgRows,
					);
				else
					expect(
						rowMultiset(sqliteRows),
						`Reference line ${lineNumber}`,
					).toStrictEqual(rowMultiset(pgRows));
			}
		});
	}
});

describe('SQLite NQL reference guide writes', () => {
	const definition = schema(
		{
			categories: {
				id: { type: 'integer', primaryKey: true, autoIncrement: true },
				name: 'text',
				slug: { type: 'text', unique: true },
				sortOrder: 'integer',
			},
			products: {
				id: { type: 'integer', primaryKey: true, autoIncrement: true },
				sku: { type: 'text', unique: true },
				name: 'text',
				price: 'decimal',
				stock: 'integer',
				categoryId: ref('categories'),
				active: 'boolean',
				createdAt: { type: 'timestamp', default: 'now()' },
			},
			orders: { id: { type: 'integer', primaryKey: true }, status: 'text' },
		},
		undefined,
		{ defaultFilters: { products: eq('active', true) } },
	);
	const existing = { id: 1, name: 'Existing', slug: 'existing', sortOrder: 0 };
	const createdAt = new Date('2026-01-02T03:04:05.123Z');
	const widget = {
		id: 1,
		sku: 'WIDGET-001',
		name: 'Widget',
		price: '8.5',
		stock: 2,
		categoryId: 1,
		active: false,
		createdAt,
	};
	const other = {
		id: 2,
		sku: 'WIDGET-002',
		name: 'Other',
		price: '22.4',
		stock: 0,
		categoryId: 1,
		active: true,
		createdAt,
	};
	const added = {
		id: 3,
		sku: 'WIDGET-NEW',
		name: 'New Widget',
		price: '19.99',
		stock: 0,
		categoryId: 1,
		active: true,
		createdAt,
	};
	const bulkCategories = [
		existing,
		{ id: 2, name: 'Toys', slug: 'toys', sortOrder: 0 },
		{ id: 3, name: 'Sports', slug: 'sports', sortOrder: 0 },
	];
	const upsert =
		"upsert into products on sku set name = 'New Widget', sku = 'WIDGET-NEW', price = 19.99, categoryId = 1, active = true";
	const expected = new Map<
		string,
		{
			table: 'categories' | 'products' | 'orders';
			rows: readonly unknown[];
		}
	>([
		[
			"insert into categories set name = 'Accessories', slug = 'accessories'",
			{
				table: 'categories',
				rows: [
					existing,
					{ id: 2, name: 'Accessories', slug: 'accessories', sortOrder: 0 },
				],
			},
		],
		[
			"update products set price = 29.99 where sku = 'WIDGET-001'",
			{ table: 'products', rows: [{ ...widget, price: '29.99' }, other] },
		],
		[
			'update products set price = price * 1.1, name = upper(name) where stock > 0',
			{
				table: 'products',
				rows: [{ ...widget, price: '9.35', name: 'WIDGET' }, other],
			},
		],
		[
			"delete from orders where status = 'cancelled'",
			{ table: 'orders', rows: [{ id: 2, status: 'paid' }] },
		],
		[upsert, { table: 'products', rows: [widget, other, added] }],
		[
			`${upsert} where active = true`,
			{ table: 'products', rows: [widget, other, added] },
		],
		[
			"insert into categories values (name = 'Toys', slug = 'toys'), (name = 'Sports', slug = 'sports')",
			{ table: 'categories', rows: bulkCategories },
		],
		[
			"insert into categories set name = 'Toys', slug = 'toys' | set name = 'Sports', slug = 'sports'",
			{ table: 'categories', rows: bulkCategories },
		],
	]);
	const written = allBlocks.filter(
		({ schema, type }) => schema === 'ecommerce' && type === 'mutation',
	);

	it('has a result for each standalone write fence', () => {
		expect(written.map(({ nql }) => nql).sort()).toStrictEqual(
			[...expected.keys()].sort(),
		);
	});

	it.for(written)(
		'runs the write on line $lineNumber',
		async ({ nql }, test) => {
			const result = expected.get(nql);
			if (!result) throw new Error(`Missing expected write result for ${nql}`);
			const client = await (await getTestPool()).connect();
			test.onTestFinished(() => client.release(true));
			const database = openSqliteDatabase();
			test.onTestFinished(() => database.close());
			const pgAdapter = createPgAdapter(client, {
				borrowedClient: true,
				schemaName: 'pg_temp',
			});
			const sqliteAdapter = createSqliteAdapter(database);
			const postgres = createOrm({ schema: definition, adapter: pgAdapter });
			const sqlite = createOrm({ schema: definition, adapter: sqliteAdapter });
			const fixture = (pg: boolean) => {
				const table = pg ? 'CREATE TEMP TABLE' : 'CREATE TABLE';
				const id = pg ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY';
				const timestamp = pg
					? "TIMESTAMPTZ NOT NULL DEFAULT '2026-01-02 03:04:05.123456+00'"
					: "TEXT NOT NULL DEFAULT '2026-01-02T03:04:05.123456Z'";
				return `${table} categories(id ${id}, name TEXT NOT NULL, slug TEXT UNIQUE NOT NULL, "sortOrder" INTEGER NOT NULL DEFAULT 0);
				${table} products(id ${id}, sku TEXT UNIQUE NOT NULL, name TEXT NOT NULL, price ${pg ? 'NUMERIC' : 'TEXT'} NOT NULL,
					stock INTEGER NOT NULL DEFAULT 0, "categoryId" INTEGER NOT NULL REFERENCES categories(id),
					active ${pg ? 'BOOLEAN' : 'INTEGER'} NOT NULL, "createdAt" ${timestamp});
				${table} orders(id INTEGER PRIMARY KEY, status TEXT NOT NULL);
				INSERT INTO categories(name,slug) VALUES ('Existing','existing');
				INSERT INTO products(sku,name,price,stock,"categoryId",active) VALUES
					('WIDGET-001','Widget',8.5,2,1,${pg ? 'false' : '0'}),
					('WIDGET-002','Other',22.4,0,1,${pg ? 'true' : '1'});
				INSERT INTO orders VALUES (1,'cancelled'),(2,'paid');`;
			};
			await client.query(fixture(true));
			database.exec(fixture(false));
			expect(await postgres.nql`${nqlRaw(nql)}`.all()).toStrictEqual([]);
			expect(
				await postgres
					.withoutDefaultFilters()
					.select(result.table)
					.orderBy('id')
					.all(),
			).toStrictEqual(result.rows);
			expect(await sqlite.nql`${nqlRaw(nql)}`.all()).toStrictEqual([]);
			expect(
				await sqlite
					.withoutDefaultFilters()
					.select(result.table)
					.orderBy('id')
					.all(),
			).toStrictEqual(result.rows);
		},
	);

	it('compiles the tag example without writing and executes it with mutation hooks', async (test) => {
		const users = schema({
			users: {
				id: { type: 'integer', primaryKey: true, autoIncrement: true },
				name: 'text',
				email: { type: 'text', unique: true },
			},
		});
		const client = await (await getTestPool()).connect();
		test.onTestFinished(() => client.release(true));
		const database = openSqliteDatabase();
		test.onTestFinished(() => database.close());
		await client.query(
			'CREATE TEMP TABLE users(id SERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL)',
		);
		database.exec(
			'CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL)',
		);
		const postgres = createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
		});
		const sqlite = createSqliteAdapter(database);
		for (const [adapter, sql] of [
			[postgres, 'INSERT INTO pg_temp.users (name, email) VALUES ($1, $2)'],
			[sqlite, 'INSERT INTO "main"."users" ("name", "email") VALUES ($1, $2)'],
		] as const) {
			const before = vi.fn();
			const after = vi.fn();
			const orm = createOrm({
				schema: users,
				adapter,
				hooks: createHookManager()
					.beforeMutation(({ operation, table }) => {
						before(operation, table);
					})
					.afterMutation(({ operation, table, affectedRows }, rows) => {
						after(operation, table, affectedRows, rows);
					}),
			});
			const params = ['Alice', 'alice@example.com'];
			const created = orm.nql`
				insert into users set name = ${'Alice'}, email = ${'alice@example.com'}
			`.dump();
			expect(created).toMatchObject({ sql, params });
			expect(before).not.toHaveBeenCalled();
			expect(after).not.toHaveBeenCalled();
			expect(await orm.select('users').all()).toStrictEqual([]);
			const named = compile(
				'insert into users set name = :name, email = :email | select id as written',
				users.model,
				undefined,
				{ params: { name: 'Bob', email: 'bob@example.com' } },
			);
			if (!named.ast?.mutation) throw new Error('Expected named mutation');
			const query = adapter.compile(named.ast, { model: users.model });
			const returning =
				adapter === postgres
					? 'users.id AS written'
					: '"users"."id" AS "written"';
			expect(query).toMatchObject({
				sql: `${sql} RETURNING ${returning}`,
				parameters: ['Bob', 'bob@example.com'],
			});
			expect(await adapter.execute(query)).toStrictEqual([{ written: 1 }]);
			expect(
				await orm.nql`
					insert into users set name = ${'Alice'}, email = ${'alice@example.com'} | select id
				`.all(),
			).toStrictEqual([{ id: 2 }]);
			expect(before).toHaveBeenCalledExactlyOnceWith('insert', 'users');
			expect(after).toHaveBeenCalledExactlyOnceWith('insert', 'users', 1, [
				{ id: 2 },
			]);
			expect(await orm.select('users').orderBy('id').all()).toStrictEqual([
				{ id: 1, name: 'Bob', email: 'bob@example.com' },
				{ id: 2, name: 'Alice', email: 'alice@example.com' },
			]);
		}
	});
});

it('executes the reference NQL program with two bound updates on both engines', async (test) => {
	const id = '11111111-2222-4333-8444-555555555555';
	const definition = schema({
		users: {
			id: { type: 'uuid', primaryKey: true },
			name: 'text',
			email: { type: 'text', unique: true },
			active: 'boolean',
		},
	});
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	await client.query(`CREATE TEMP TABLE users (
		id UUID PRIMARY KEY DEFAULT '${id}', name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
		active BOOLEAN NOT NULL DEFAULT false
	)`);
	database.exec(`CREATE TABLE users (
		id TEXT PRIMARY KEY DEFAULT '${id}', name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
		active INTEGER NOT NULL DEFAULT 0
	)`);
	const postgres = createPgAdapter(client, {
		borrowedClient: true,
		managedTransactions: true,
		schemaName: 'pg_temp',
	});
	for (const adapter of [postgres, createSqliteAdapter(database)]) {
		const receipt = vi.fn();
		const orm = createOrm({
			schema: definition,
			adapter,
			hooks: createHookManager().afterMutation(
				({ operation, inTransaction, affectedRows }, rows) => {
					receipt(operation, inTransaction, affectedRows, rows);
				},
			),
		});
		const program = orm.nql`
			insert into users set name = ${'Alice'}, email = ${'alice@example.com'} | select id | bind created_user
			update users set active = ${true} where id in (created_user) | select id | bind activated_user
			update users set active = ${false} where id in (activated_user) | select id
		`;
		expect(
			program.dump().sequence?.map(({ kind, bindName }) => [kind, bindName]),
		).toStrictEqual([
			['mutation', 'created_user'],
			['mutation', 'activated_user'],
			['mutation', undefined],
		]);
		expect(await orm.select('users').all()).toStrictEqual([]);
		expect(await program.all()).toStrictEqual([{ id }]);
		expect(receipt.mock.calls).toStrictEqual([
			['insert', true, 1, [{ id }]],
			['update', true, 1, [{ id }]],
			['update', true, 1, [{ id }]],
		]);
		expect(await orm.select('users').all()).toStrictEqual([
			{ id, name: 'Alice', email: 'alice@example.com', active: false },
		]);
	}
});

it('uses generated IDs from a mixed INSERT in the next NQL write', async (test) => {
	const definition = schema({
		inventory: {
			id: { type: 'integer', primaryKey: true, autoIncrement: true },
			tag: 'text',
			note: { type: 'text', default: "'live'" },
			active: 'boolean',
		},
	});
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const fields = `tag TEXT NOT NULL, note TEXT DEFAULT 'live' NOT NULL,
		active BOOLEAN DEFAULT FALSE NOT NULL`;
	const seed = "INSERT INTO inventory (id, tag) VALUES (0, 'existing')";
	await client.query(`CREATE TEMP TABLE inventory (
		id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, ${fields}); ${seed}`);
	database.exec(`CREATE TABLE inventory (
		id INTEGER PRIMARY KEY AUTOINCREMENT, ${fields}); ${seed}`);
	const insertParams = ['first', 'second', 'explicit'];
	const postgresInsert =
		'INSERT INTO pg_temp.inventory (tag, note) VALUES ($1, DEFAULT), ($2, $3) RETURNING inventory.id AS inserted_id';
	const sqliteInsert =
		'INSERT INTO "main"."inventory" ("tag") VALUES ($1) RETURNING "inventory"."id" AS "inserted_id";\n' +
		'INSERT INTO "main"."inventory" ("tag", "note") VALUES ($2, $3) RETURNING "inventory"."id" AS "inserted_id"';
	const postgresUpdate =
		'UPDATE pg_temp.inventory SET active = $2 WHERE inventory.id = ANY (SELECT inserted_subq_0.inserted_id FROM inserted AS inserted_subq_0) RETURNING inventory.id AS id';
	const sqliteUpdate =
		'UPDATE "main"."inventory" SET "active" = $2 WHERE "inventory"."id" IN (SELECT "inserted_subq_0"."inserted_id" FROM "inserted" AS "inserted_subq_0") RETURNING "inventory"."id" AS "id"';
	for (const [adapter, expectedInsert, expectedUpdate, expectedValue] of [
		[
			createPgAdapter(client, {
				borrowedClient: true,
				managedTransactions: true,
				schemaName: 'pg_temp',
			}),
			postgresInsert,
			'WITH inserted(inserted_id) AS (SELECT NULL::integer AS inserted_id WHERE false UNION ALL SELECT nql_binding_input.c0 AS c0 FROM pg_catalog.json_to_recordset(CAST($1 AS pg_catalog.json)) AS nql_binding_input(c0 integer)) ' +
				postgresUpdate,
			true,
		],
		[
			createSqliteAdapter(database),
			sqliteInsert,
			'WITH "inserted" AS (SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "inserted_id" FROM "temp"."json_each"($1) AS "__dbsp_batch_rows") ' +
				sqliteUpdate,
			1n,
		],
	] as const) {
		const receipt = vi.fn();
		const orm = createOrm({
			schema: definition,
			adapter,
			hooks: createHookManager().afterMutation(
				({ operation, sql, parameters, inTransaction, affectedRows }) => {
					receipt(operation, sql, parameters, inTransaction, affectedRows);
				},
			),
		});
		const program = orm.nql<{ id: number }>`
			insert into inventory values (tag = 'first'), (tag = 'second', note = 'explicit')
				| select id as inserted_id | bind inserted
			update inventory set active = true where id in (inserted) | select id
		`;
		const dump = program.dump();
		expect(dump.sequence?.[0]).toMatchObject({
			kind: 'mutation',
			bindName: 'inserted',
			sql: expectedInsert,
			params: insertParams,
		});
		expect(receipt).not.toHaveBeenCalled();
		expect(
			[...(await program.all())].sort((left, right) => left.id - right.id),
		).toStrictEqual([{ id: 1 }, { id: 2 }]);
		const postgresCaptures = [
			'[{"c0":"1"},{"c0":"2"}]',
			'[{"c0":"2"},{"c0":"1"}]',
		];
		const captured = receipt.mock.calls[1]?.[2]?.[0];
		if (expectedValue === true) expect(postgresCaptures).toContain(captured);
		expect(receipt.mock.calls).toStrictEqual([
			['insert', expectedInsert, insertParams, true, 2],
			[
				'update',
				expectedUpdate,
				[expectedValue === true ? captured : '[["1"],["2"]]', expectedValue],
				true,
				2,
			],
		]);
		expect(await orm.select('inventory').orderBy('id').all()).toStrictEqual([
			{ id: 0, tag: 'existing', note: 'live', active: false },
			{ id: 1, tag: 'first', note: 'live', active: true },
			{ id: 2, tag: 'second', note: 'explicit', active: true },
		]);
	}
});

it('reads ordered NQL snapshots from their source position on both engines', async (test) => {
	const definition = schema({
		employees: { id: { type: 'integer', primaryKey: true }, name: 'text' },
	});
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	await client.query(
		'CREATE TEMP TABLE employees(id INT PRIMARY KEY, name TEXT)',
	);
	database.exec('CREATE TABLE employees(id INT PRIMARY KEY, name TEXT)');
	const postgres = createPgAdapter(client, {
		borrowedClient: true,
		managedTransactions: true,
		schemaName: 'pg_temp',
	});
	for (const adapter of [postgres, createSqliteAdapter(database)]) {
		const snapshot = vi.fn();
		const orm = createOrm({
			schema: definition,
			adapter,
			hooks: createHookManager().afterQuery(
				({ inTransaction, intent }, rows) => {
					if (
						inTransaction &&
						intent.from === 'employees' &&
						Array.isArray(rows)
					) {
						snapshot(rows);
						return rows.map((row) => ({
							...(row as object),
							name: 'hook value',
						})) as typeof rows;
					}
				},
			),
		});
		await orm
			.insert('employees')
			.values([
				{ id: 1, name: 'one' },
				{ id: 2, name: 'two' },
			])
			.execute();
		for (const [offset, expected] of [
			[0, { id: 2, name: 'two' }],
			[1, { id: 1, name: 'one' }],
		] as const) {
			await orm
				.update('employees')
				.set({ name: 'one' })
				.where(eq('id', 1))
				.execute();
			snapshot.mockClear();
			const program = orm.nql`
				employees | select id, name | order by id desc | bind captured
				update employees set name = 'new' where id = 1 | select id | bind written
				captured | select id, name | offset ${offset} | limit 1
			`;
			const dump = program.dump();
			expect(dump).toMatchObject({
				plan: {
					rootTable: 'captured',
					execution: { rootRange: { source: 'local' } },
				},
			});
			expect(
				dump.sequence?.map(({ kind, bindName }) => [kind, bindName]),
			).toStrictEqual([
				['query', 'captured'],
				['mutation', 'written'],
				['query', undefined],
			]);
			expect(await program.all()).toStrictEqual([expected]);
			expect(snapshot.mock.calls).toStrictEqual([
				[
					[
						{ id: 2, name: 'two' },
						{ id: 1, name: 'one' },
					],
				],
			]);
		}
		expect(await orm.select('employees').orderBy('id').all()).toStrictEqual([
			{ id: 1, name: 'new' },
			{ id: 2, name: 'two' },
		]);
		const count = orm.nql`
			employees | select count(*) as total | bind captured
			insert into employees set id = 3, name = 'three' | select id | bind written
			captured | select total
		`;
		expect(await count.all()).toStrictEqual([{ total: 2n }]);
	}
});

it('copies NQL bindings into writes with target defaults on both engines', async (test) => {
	const fields = {
		id: { type: 'integer', primaryKey: true },
		label: 'text',
	} as const;
	const definition = schema({
		documents: fields,
		records: { ...fields, retries: { type: 'integer', default: 7 } },
		shadow: { id: 'integer', renamed: 'text' },
	});
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const setup = `CREATE TEMP TABLE documents(id INT PRIMARY KEY, label TEXT NOT NULL);
		CREATE TEMP TABLE records(id INT PRIMARY KEY, label TEXT NOT NULL, retries INT NOT NULL DEFAULT 7);
		CREATE TEMP TABLE shadow(id INT, renamed TEXT);
		INSERT INTO shadow VALUES (9, 'wrong physical source');
		INSERT INTO records VALUES (1, 'existing', 3);`;
	await client.query(setup);
	database.exec(setup.replaceAll('TEMP ', ''));
	const postgres = createPgAdapter(client, {
		borrowedClient: true,
		managedTransactions: true,
		schemaName: 'pg_temp',
	});
	for (const adapter of [postgres, createSqliteAdapter(database)]) {
		const orm = createOrm({ schema: definition, adapter });
		expect(
			await orm.nql`
			records | select id, label as renamed | bind shadow
			shadow | select id, renamed as label | bind projected
			projected | select * | bind copied
			insert into documents from copied | select id, label
		`.all(),
		).toStrictEqual([{ id: 1, label: 'existing' }]);
		const copy = orm.nql`
			insert into documents values (id = 2, label = 'copy'), (id = 3, label = 'skip') | select id, label | bind written
			insert into records from written where label = ${'copy'} limit ${1} | select id, label, retries
		`;
		const dump = copy.dump();
		expect(dump.sequence?.map(({ bindName }) => bindName)).toStrictEqual([
			'written',
			undefined,
		]);
		if (adapter !== postgres) {
			expect(dump.sequence).toStrictEqual([
				{
					kind: 'mutation',
					bindName: 'written',
					sql: 'INSERT INTO "main"."documents" ("id", "label") VALUES ($1, $2), ($3, $4) RETURNING "documents"."id" AS "id", "documents"."label" AS "label"',
					params: [2n, 'copy', 3n, 'skip'],
				},
				{
					kind: 'mutation',
					sql: `INSERT INTO "main"."records" ("id", "label") SELECT CASE WHEN "__dbsp_input"."id" IS NULL THEN "dbsp_batch_assignment"("__dbsp_input"."id", 'id', 'integer', 'required') ELSE "__dbsp_input"."id" END AS "id", CASE WHEN "__dbsp_input"."label" IS NULL THEN "dbsp_batch_assignment"("__dbsp_input"."label", 'label', 'text', 'required') ELSE "__dbsp_input"."label" END AS "label" FROM (WITH "written" AS (SELECT NULL AS "id", NULL AS "label" WHERE 0) SELECT "written"."id", "written"."label" FROM "written" WHERE "written"."label" = $1 LIMIT $2) AS "__dbsp_input" RETURNING "records"."id" AS "id", "records"."label" AS "label", "records"."retries" AS "retries"`,
					params: ['copy', 1],
				},
			]);
		}
		expect(await copy.all()).toStrictEqual([
			{ id: 2, label: 'copy', retries: 7 },
		]);
		expect(
			await orm.nql`
			update documents set label = 'replacement' where id = 1 | select id, label | bind written
			upsert into records on id from written | select id, label, retries
		`.all(),
		).toStrictEqual([{ id: 1, label: 'replacement', retries: 3 }]);
		expect(
			await orm.nql`
			update documents set label = 'missed' where id = 9 | select id, label | bind absent
			insert into records from absent | select id, label, retries
		`.all(),
		).toStrictEqual([]);
		await expect(
			orm.nql`
			update documents set label = 'pending' where id = 1 | select id, label | bind written
			insert into records from written | select id, retries
		`.all(),
		).rejects.toThrow();
		expect(await orm.select('records').orderBy('id').all()).toStrictEqual([
			{ id: 1, label: 'replacement', retries: 3 },
			{ id: 2, label: 'copy', retries: 7 },
		]);
		expect(await orm.select('documents').orderBy('id').all()).toStrictEqual([
			{ id: 1, label: 'replacement' },
			{ id: 2, label: 'copy' },
			{ id: 3, label: 'skip' },
		]);
	}
});

it('runs a final NQL WITH or set operation after a write on both engines', async (test) => {
	const fields = {
		id: { type: 'integer', primaryKey: true },
		label: 'text',
	} as const;
	const definition = schema({ documents: fields, records: fields });
	const client = await (await getTestPool()).connect();
	test.onTestFinished(() => client.release(true));
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const setup = `CREATE TEMP TABLE documents(id INT PRIMARY KEY, label TEXT NOT NULL);
		CREATE TEMP TABLE records(id INT PRIMARY KEY, label TEXT NOT NULL);
		INSERT INTO records VALUES (1, 'existing');`;
	await client.query(setup);
	database.exec(setup.replaceAll('TEMP ', ''));
	const postgres = createPgAdapter(client, {
		borrowedClient: true,
		managedTransactions: true,
		schemaName: 'pg_temp',
	});
	for (const adapter of [postgres, createSqliteAdapter(database)]) {
		const orm = createOrm({ schema: definition, adapter });
		const withRead = orm.nql`
			insert into documents set id = 2, label = 'captured' | select id, label | bind written
			with chosen as (written | select id)
			chosen | select id
		`;
		const setRead = orm.nql<{ id: number }>`
			update documents set label = 'updated' where id = 2 | select id, label | bind written
			written | select id | union all (records | where id = 1 | select id)
		`;
		for (const read of [withRead, setRead]) {
			const dump = read.dump();
			expect(
				dump.sequence?.map(({ kind, bindName }) => [kind, bindName]),
			).toStrictEqual([
				['mutation', 'written'],
				['query', undefined],
			]);
			expect(dump).not.toHaveProperty('plan');
		}
		expect(await withRead.all()).toStrictEqual([{ id: 2 }]);
		expect(
			(await setRead.all()).sort((left, right) => left.id - right.id),
		).toStrictEqual([{ id: 1 }, { id: 2 }]);
		const orderedCapture = orm.nql<{ id: number; label: string }>`
			documents | select id, label | order by id desc | bind captured
			update documents set label = 'renamed' where id = 2 | select id | bind written
			captured | select id, label | union all (records | select id, label)
		`;
		expect(
			(await orderedCapture.all()).sort((left, right) => left.id - right.id),
		).toStrictEqual([
			{ id: 1, label: 'existing' },
			{ id: 2, label: 'updated' },
		]);
		expect(await orm.select('documents').all()).toStrictEqual([
			{ id: 2, label: 'renamed' },
		]);
	}
});

// Group by schema
const blocksBySchema = new Map<SchemaName, NqlBlock[]>();
for (const block of allBlocks) {
	const existing = blocksBySchema.get(block.schema) ?? [];
	existing.push(block);
	blocksBySchema.set(block.schema, existing);
}

describe('NQL Reference Guide — Plan Validation', () => {
	for (const schemaName of SCHEMA_NAMES) {
		const schemaBlocks = blocksBySchema.get(schemaName) ?? [];
		if (schemaBlocks.length === 0) continue;

		describe(`${schemaName} schema queries (${schemaBlocks.length})`, () => {
			let schema: Awaited<ReturnType<typeof loadExampleSchema>>;

			it(`loads ${schemaName} schema`, async () => {
				schema = await loadExampleSchema(schemaName);
				expect(schema).toBeDefined();
				expect(schema.model).toBeDefined();
			});

			for (const block of schemaBlocks) {
				const label = `${block.section}: ${block.nql.slice(0, 70)}${block.nql.length > 70 ? '...' : ''}`;

				it(label, () => {
					expect(schema).toBeDefined();
					const result =
						block.type === 'mutation'
							? compileMutation(block.nql, schema)
							: compileQuery(block.nql, schema);

					expect(result.sql).toBeTruthy();
					expect(typeof result.sql).toBe('string');

					if (result.planReport) {
						expect(result.planReport.rootTable).toBeTruthy();
						expect(Array.isArray(result.planReport.decisions)).toBe(true);
					}
				});
			}
		});
	}

	it('compiles a binding with the statement that reads it, and no binding alone', async () => {
		const bound = allBlocks.filter(({ nql }) => /\| bind \w+/.test(nql));
		const example =
			'employees | select id, name, managerId | bind staff\nstaff | select name, allReports.name';
		expect(bound.map(({ nql }) => nql)).toContain(example);
		expect(
			bound.filter(({ nql }) => /\| bind \w+$/.test(nql)).map(({ nql }) => nql),
		).toEqual([]);
		const { sql } = compileQuery(example, await loadExampleSchema('hierarchy'));
		expect(sql).toMatch(/^WITH staff AS \(/);
		expect(sql).toMatch(/ AS "allReports\.name" FROM staff$/);
	});

	it('extracted a reasonable number of queries', () => {
		const total = allBlocks.length;
		// We expect at least 30 compilable queries from the reference
		expect(total).toBeGreaterThan(30);
	});
});

const ONE_ROW =
	'SELECT departments.* FROM departments WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE departments.id = employees_exists_0."departmentId" AND employees_exists_0."hireDate" >= $1 AND employees_exists_0."hireDate" < $2)';
const TWO_ROWS =
	'SELECT departments.* FROM departments WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE departments.id = employees_exists_0."departmentId" AND employees_exists_0."hireDate" >= $1) AND EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE departments.id = employees_exists_1."departmentId" AND employees_exists_1."hireDate" < $2)';

it('compiles the period examples to one related row, and two hand-written comparisons to two (#2011)', async () => {
	const blocks = allBlocks.filter((block) =>
		/employees\.hireDate|some\(employees, hireDate/.test(block.nql),
	);
	expect(blocks.map((block) => [block.schema, block.nql])).toEqual([
		['test-strategies', "departments | where employees.hireDate in '2024-Q1'"],
		[
			'test-strategies',
			"departments | where employees.hireDate >= '2024-01-01' and employees.hireDate < '2024-04-01'",
		],
		[
			'test-strategies',
			"departments | where some(employees, hireDate >= '2024-01-01' and hireDate < '2024-04-01')",
		],
	]);
	const schema = await loadExampleSchema(blocks[0]!.schema);
	expect(
		blocks.map((block) => {
			const { sql, params } = compileQuery(block.nql, schema);
			return { sql, params };
		}),
	).toEqual(
		[ONE_ROW, TWO_ROWS, ONE_ROW].map((sql) => ({
			sql,
			params: ['2024-01-01', '2024-04-01'],
		})),
	);
});
