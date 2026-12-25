/**
 * FR-10 Block 2 — JoinIntent SQL compilation tests.
 *
 * Tests the full DX→SQL pipeline for .join() calls:
 *   - Relation mode: FK auto-resolved from model (belongsTo and hasMany/hasOne)
 *   - Table mode:   Explicit ON condition (including self-joins)
 *   - Multiple chained joins
 *
 * All assertions use exact `toEqual` SQL matching (normalised whitespace).
 */

import {
	aggOrderBy,
	and,
	caseWhen,
	count,
	createOrm,
	eq,
	every,
	exprRef,
	fn,
	gt,
	isNull,
	literal,
	neq,
	none,
	not,
	param,
	ref,
	relationColumn,
	rowNumber,
	schema,
	some,
} from '@dbsp/core';
import type { WhereComparisonIntent } from '@dbsp/types';
import { FIELD_REF_INTENT_IDENTITY, issueValue } from '@dbsp/types/internal';
import { describe, expect, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const testSchema = schema({
	symbols: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text' },
		file_id: ref('files', { as: 'file', inverse: 'symbols' }),
	},
	files: {
		id: { type: 'integer', primaryKey: true },
		path: { type: 'text' },
		project_id: ref('projects', { as: 'project', inverse: 'files' }),
	},
	projects: {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text' },
	},
	calls: {
		id: { type: 'integer', primaryKey: true },
		caller_id: ref('symbols', { as: 'caller', inverse: 'caller_calls' }),
		callee_id: ref('symbols', { as: 'callee', inverse: 'callee_calls' }),
	},
	embeddings: {
		id: { type: 'integer', primaryKey: true },
		symbol_id: { type: 'integer' },
		model: { type: 'text' },
		vector: { type: 'text' },
	},
} as const);

function buildOrm() {
	const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
	return createOrm({ model: testSchema.model, adapter });
}

/** Normalise whitespace for SQL comparison */
function ws(sql: string): string {
	return sql.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('FR-10 Block 2: JoinIntent SQL compilation', () => {
	// --- Relation mode -------------------------------------------------------

	it('T1: relation mode — INNER JOIN (default) via FK (calls.caller_id → symbols)', () => {
		const orm = buildOrm();
		const dump = orm.select('calls').join('caller').dump();
		expect(ws(dump.sql)).toEqual(
			'SELECT calls.* FROM calls JOIN symbols AS caller ON calls.caller_id = caller.id',
		);
		expect(dump.params).toEqual([]);
	});

	it('T2: relation mode — LEFT JOIN via FK', () => {
		const orm = buildOrm();
		const dump = (orm as any)
			.select('calls')
			.join('caller', { type: 'left' })
			.dump();
		expect(ws(dump.sql)).toEqual(
			'SELECT calls.* FROM calls LEFT JOIN symbols AS caller ON calls.caller_id = caller.id',
		);
		expect(dump.params).toEqual([]);
	});

	it('T3: relation mode — belongsTo join (symbols.file_id → files)', () => {
		const orm = buildOrm();
		const dump = orm.select('symbols').join('file').dump();
		expect(ws(dump.sql)).toEqual(
			'SELECT symbols.* FROM symbols JOIN files AS file ON symbols.file_id = file.id',
		);
		expect(dump.params).toEqual([]);
	});

	it('T6: relation mode — callee LEFT JOIN', () => {
		const orm = buildOrm();
		const dump = (orm as any)
			.select('calls')
			.join('callee', { type: 'left' })
			.dump();
		expect(ws(dump.sql)).toEqual(
			'SELECT calls.* FROM calls LEFT JOIN symbols AS callee ON calls.callee_id = callee.id',
		);
		expect(dump.params).toEqual([]);
	});

	// --- Table mode ----------------------------------------------------------

	it('T4: table mode — self-join with explicit ON condition', () => {
		const orm = buildOrm();
		// ON embeddings.id < e2.id
		// - field uses dotted notation ('embeddings.id') → explicit table qualifier
		// - value is FieldRef(scope:'outer') which resolves to outerTable (tableAlias = 'e2')
		const onCond: WhereComparisonIntent = {
			kind: 'comparison',
			field: 'embeddings.id',
			operator: 'lt',
			value: issueValue(
				{ kind: 'fieldRef', column: 'id', scope: 'outer' },
				FIELD_REF_INTENT_IDENTITY,
			),
		};
		const dump = (orm as any)
			.select('embeddings')
			.join('embeddings', { on: onCond, as: 'e2', type: 'inner' })
			.dump();
		expect(ws(dump.sql)).toEqual(
			'SELECT embeddings.* FROM embeddings JOIN embeddings AS e2 ON embeddings.id < e2.id',
		);
		expect(dump.params).toEqual([]);
	});

	// --- Multiple joins -------------------------------------------------------

	it('T5: multiple chained joins — both FK joins present in SQL', () => {
		const orm = buildOrm();
		const dump = (orm as any)
			.select('calls')
			.join('caller')
			.join('callee')
			.dump();
		expect(ws(dump.sql)).toEqual(
			'SELECT calls.* FROM calls JOIN symbols AS caller ON calls.caller_id = caller.id JOIN symbols AS callee ON calls.callee_id = callee.id',
		);
		expect(dump.params).toEqual([]);
	});

	// --- Bug 5: alias must not be used for FK resolution ---------------------

	it('T8: alias does not shadow relation name for FK resolution', () => {
		// Bug 5 fix: .join('caller', { as: 'callee' }) must resolve FK from 'caller'
		// not from 'callee'. Before the fix, r.name === intent.alias caused 'callee'
		// (which is also a valid relation on calls) to match the wrong relation.
		const orm = buildOrm();
		const dump = (orm as any)
			.select('calls')
			.join('caller', { as: 'c', type: 'inner' })
			.dump();
		// FK must come from caller (caller_id), not from callee (callee_id)
		expect(ws(dump.sql)).toContain('caller_id');
		expect(ws(dump.sql)).not.toContain('callee_id');
		// The output alias should be 'c'
		expect(ws(dump.sql)).toContain('symbols AS c');
	});

	// --- Combined WHERE + JOIN ------------------------------------------------

	it('T7: relation join combined with root WHERE clause', () => {
		const orm = buildOrm();
		const dump = (orm as any)
			.select('calls')
			.join('caller')
			.where(eq('id', 42))
			.dump();
		const sql = ws(dump.sql);
		expect(sql).toMatch(/JOIN symbols AS caller/);
		expect(sql).toMatch(/WHERE/i);
		expect(sql).toMatch(/\$1/);
		expect(dump.params).toEqual([42]);
	});

	it('T11: table mode — ON param and WHERE param keep distinct placeholders', () => {
		const orm = buildOrm();
		const onCond = and(
			eq('symbols.id', exprRef('embeddings.symbol_id')),
			eq('embeddings.model', param('text-embedding-3-small')),
		);
		const dump = (orm as any)
			.select('symbols')
			.join('embeddings', { type: 'left', on: onCond })
			.where(eq('symbols.name', 'normalize.ts'))
			.dump();

		expect(ws(dump.sql)).toEqual(
			'SELECT symbols.* FROM symbols LEFT JOIN embeddings AS embeddings ON symbols.id = embeddings.symbol_id AND embeddings.model = $2 WHERE symbols.name = $1',
		);
		expect(dump.params).toEqual(['normalize.ts', 'text-embedding-3-small']);
	});

	it('T12: table mode — two ON params are renumbered after the WHERE param', () => {
		const orm = buildOrm();
		const firstOn = and(
			eq('symbols.id', exprRef('e_openai.symbol_id')),
			eq('e_openai.model', param('text-embedding-3-small')),
		);
		const secondOn = and(
			eq('symbols.id', exprRef('e_local.symbol_id')),
			eq('e_local.model', param('bge-small-en')),
		);
		const dump = (orm as any)
			.select('symbols')
			.join('embeddings', { type: 'left', on: firstOn, as: 'e_openai' })
			.join('embeddings', { type: 'left', on: secondOn, as: 'e_local' })
			.where(eq('symbols.name', 'planner.ts'))
			.dump();

		expect(ws(dump.sql)).toEqual(
			'SELECT symbols.* FROM symbols LEFT JOIN embeddings AS e_openai ON symbols.id = e_openai.symbol_id AND e_openai.model = $2 LEFT JOIN embeddings AS e_local ON symbols.id = e_local.symbol_id AND e_local.model = $3 WHERE symbols.name = $1',
		);
		expect(dump.params).toEqual([
			'planner.ts',
			'text-embedding-3-small',
			'bge-small-en',
		]);
	});

	it('T13: table mode — multiple bound params in one ON renumber contiguously', () => {
		const orm = buildOrm();
		const onCond = and(
			eq('symbols.id', exprRef('embeddings.symbol_id')),
			eq('embeddings.model', param('m1')),
			eq('embeddings.vector', param('v1')),
		);
		// No `as any` cast: exercises the public table-mode .join(table, { on })
		// contract directly (QueryBuilder types this overload).
		const dump = orm
			.select('symbols')
			.join('embeddings', { type: 'left', on: onCond })
			.where(eq('symbols.name', 'x'))
			.dump();

		expect(ws(dump.sql)).toEqual(
			'SELECT symbols.* FROM symbols LEFT JOIN embeddings AS embeddings ON symbols.id = embeddings.symbol_id AND embeddings.model = $2 AND embeddings.vector = $3 WHERE symbols.name = $1',
		);
		expect(dump.params).toEqual(['x', 'm1', 'v1']);
	});
});

describe('FR-10 Block 2: JOIN ON aliases pre-population', () => {
	// Verifies Gap 3 fix: table-mode WhereCompilerCtx now pre-populates the
	// aliases map so expressions that look up root-table or alias mappings
	// work correctly when tableAlias differs from rootTable.

	it('T9: table mode — aliases map populated (rootTable → rootTable entry)', () => {
		const orm = buildOrm();
		// ON embeddings.id = e2.id (equality, explicit qualifiers on both sides)
		const onCond = {
			kind: 'comparison',
			field: 'embeddings.id',
			operator: 'eq',
			value: issueValue(
				{ kind: 'fieldRef', column: 'id', scope: 'outer' as const },
				FIELD_REF_INTENT_IDENTITY,
			),
		};
		const dump = (orm as any)
			.select('embeddings')
			.join('embeddings', { on: onCond, as: 'e2', type: 'inner' })
			.dump();
		// Must produce qualified references on both sides of the ON condition
		expect(ws(dump.sql)).toContain('embeddings.id = e2.id');
	});

	it('T10: table mode — implicit alias colliding with root is refused', () => {
		const orm = buildOrm();
		// An unaliased self-join would emit the root qualifier twice.
		const onCond = {
			kind: 'comparison',
			field: 'embeddings.id',
			operator: 'eq',
			value: issueValue(
				{ kind: 'fieldRef', column: 'id', scope: 'outer' as const },
				FIELD_REF_INTENT_IDENTITY,
			),
		};
		expect(() =>
			(orm as any)
				.select('embeddings')
				.join('embeddings', { on: onCond, type: 'inner' })
				.dump(),
		).toThrowError(
			new Error("Query scope already binds qualifier 'embeddings'."),
		);
	});
});

describe('#982: multi-hop relation join', () => {
	const CALLEE = 'JOIN symbols AS callee ON calls.callee_id = callee.id';
	const CALLEE_FILE =
		'JOIN files AS callee_file ON callee.file_id = callee_file.id';
	const C = 'JOIN symbols AS c ON calls.callee_id = c.id';
	const CF = 'JOIN files AS cf ON c.file_id = cf.id';

	it('multi-hop relation join — inner on every hop', () => {
		const dump = buildOrm().select('calls').join('callee.file').dump();
		expect(ws(dump.sql)).toEqual(
			`SELECT calls.* FROM calls ${CALLEE} ${CALLEE_FILE}`,
		);
		expect(dump.params).toEqual([]);
	});

	it('multi-hop relation join — left on every hop', () => {
		const dump = buildOrm()
			.select('calls')
			.join('callee.file', { type: 'left' })
			.dump();
		expect(ws(dump.sql)).toEqual(
			`SELECT calls.* FROM calls LEFT ${CALLEE} LEFT ${CALLEE_FILE}`,
		);
	});

	it('multi-hop relation join — third hop correlates to the second', () => {
		const dump = buildOrm().select('calls').join('callee.file.project').dump();
		expect(ws(dump.sql)).toEqual(
			`SELECT calls.* FROM calls ${CALLEE} ${CALLEE_FILE} JOIN projects AS callee_file_project ON callee_file.project_id = callee_file_project.id`,
		);
	});

	it('multi-hop relation join — as names the last hop', () => {
		const dump = buildOrm()
			.select('calls')
			.join('callee.file', { as: 'cf' })
			.dump();
		expect(ws(dump.sql)).toEqual(
			`SELECT calls.* FROM calls ${CALLEE} JOIN files AS cf ON callee.file_id = cf.id`,
		);
	});

	it('multi-hop relation join — as array names every hop', () => {
		const dump = buildOrm()
			.select('calls')
			.join('callee.file', { as: ['c', 'cf'] })
			.dump();
		expect(ws(dump.sql)).toEqual(`SELECT calls.* FROM calls ${C} ${CF}`);
	});

	it('multi-hop relation join — relation paths of every hop resolve under GROUP BY', () => {
		const dump = buildOrm()
			.select('calls')
			.join('callee.file', { type: 'left', as: ['c', 'cf'] })
			.columns([
				relationColumn('callee.file', 'path', 'file'),
				fn('count', exprRef('calls.id')).as('n'),
			])
			.groupBy(['callee.id', 'callee.file.path'])
			.dump();
		expect(ws(dump.sql)).toEqual(
			`SELECT cf.path AS file, count(calls.id) AS n FROM calls LEFT ${C} LEFT ${CF} GROUP BY c.id, cf.path`,
		);
	});

	it('multi-hop relation join — default hop aliases group', () => {
		const dump = buildOrm()
			.select('calls')
			.join('callee.file')
			.columns([relationColumn('callee.file', 'path', 'file')])
			.groupBy(['callee_file.path'])
			.dump();
		expect(ws(dump.sql)).toEqual(
			`SELECT callee_file.path AS file FROM calls ${CALLEE} ${CALLEE_FILE} GROUP BY callee_file.path`,
		);
	});

	it('multi-hop relation join — a hop aliased like an earlier hop table', () => {
		for (const as of [
			'symbols',
			['c', 'symbols'],
			['files', 'symbols'],
		] as const) {
			const [first, last] = typeof as === 'string' ? ['callee', as] : as;
			const dump = buildOrm()
				.select('calls')
				.join('callee.file', { as })
				.dump();
			expect(ws(dump.sql)).toEqual(
				`SELECT calls.* FROM calls JOIN symbols AS ${first} ON calls.callee_id = ${first}.id JOIN files AS ${last} ON ${first}.file_id = ${last}.id`,
			);
		}
	});

	it('multi-hop relation join — DISTINCT over a hop column', () => {
		const dump = buildOrm()
			.select('calls')
			.join('callee.file')
			.columns([relationColumn('callee.file', 'path', 'file')])
			.distinct()
			.dump();
		expect(ws(dump.sql)).toEqual(
			`SELECT DISTINCT callee_file.path AS file FROM calls ${CALLEE} ${CALLEE_FILE}`,
		);
	});

	it('multi-hop relation join — root WHERE on the last hop alias', () => {
		const dump = buildOrm()
			.select('calls')
			.join('callee.file')
			.where(eq('callee_file.path', 'a.ts'))
			.dump();
		expect(ws(dump.sql)).toEqual(
			`SELECT calls.* FROM calls ${CALLEE} ${CALLEE_FILE} WHERE callee_file.path = $1`,
		);
		expect(dump.params).toEqual(['a.ts']);
	});

	it('multi-hop relation join — DISTINCT ON and ORDER BY by relation path', () => {
		const dump = buildOrm()
			.select('calls')
			.join('callee.file', { as: ['c', 'cf'] })
			.distinctOn('callee.file.path')
			.orderBy('callee.file.path')
			.dump();
		expect(ws(dump.sql)).toEqual(
			`SELECT DISTINCT ON (cf.path) calls.* FROM calls ${C} ${CF} ORDER BY cf.path ASC`,
		);
	});

	it('multi-hop relation join — a projection and aggOrderBy() by relation path', () => {
		const joined = () =>
			buildOrm()
				.select('calls')
				.join('callee.file', { as: ['c', 'cf'] });
		expect(
			joined()
				.columns([exprRef('callee.file.path').as('p')])
				.dump(),
		).toMatchObject({
			sql: `SELECT cf.path AS p FROM calls ${C} ${CF}`,
			params: [],
		});
		expect(
			joined()
				.columns([
					fn(
						'array_agg',
						exprRef('calls.id'),
						aggOrderBy('callee.file.path'),
					).as('ids'),
				])
				.dump(),
		).toMatchObject({
			sql: `SELECT array_agg(calls.id ORDER BY cf.path ASC) AS ids FROM calls ${C} ${CF}`,
			params: [],
		});
	});

	it('multi-hop relation join — a path joined twice is ambiguous, each alias is not', () => {
		const twice = () =>
			buildOrm()
				.select('calls')
				.join('callee.file', { as: ['c1', 'f1'] })
				.join('callee.file', { as: ['c2', 'f2'] });
		const FROM =
			'FROM calls JOIN symbols AS c1 ON calls.callee_id = c1.id JOIN files AS f1 ON c1.file_id = f1.id JOIN symbols AS c2 ON calls.callee_id = c2.id JOIN files AS f2 ON c2.file_id = f2.id';
		const refused = new Error(
			"Qualifier 'callee.file' is ambiguous between 'f1', 'f2'.",
		);
		const path = exprRef('callee.file.path');
		expect(() =>
			twice()
				.columns([path.as('p')])
				.dump(),
		).toThrow(refused);
		expect(() => twice().orderBy(path).dump()).toThrow(refused);
		expect(() => twice().orderBy('callee.file.path').dump()).toThrow(refused);
		expect(
			twice()
				.columns([exprRef('f1.path').as('a'), exprRef('f2.path').as('b')])
				.orderBy('f2.path')
				.dump(),
		).toMatchObject({
			sql: `SELECT f1.path AS a, f2.path AS b ${FROM} ORDER BY f2.path ASC`,
			params: [],
		});
	});

	it('multi-hop relation join — HAVING binds a hop alias', () => {
		const dump = buildOrm()
			.select('calls')
			.join('callee.file', { as: ['c', 'cf'] })
			.columns([fn('count', exprRef('calls.id')).as('n')])
			.groupBy(['cf.path'])
			.having(neq('cf.path', 'x'))
			.dump();
		expect(ws(dump.sql)).toEqual(
			`SELECT count(calls.id) AS n FROM calls ${C} ${CF} GROUP BY cf.path HAVING cf.path <> $1`,
		);
		expect(dump.params).toEqual(['x']);
	});

	it('multi-hop relation join — a later ON sees every hop', () => {
		const dump = buildOrm()
			.select('calls')
			.join('callee.file', { as: ['c', 'cf'] })
			.join('projects', { as: 'p', on: eq('p.id', exprRef('cf.project_id')) })
			.dump();
		expect(ws(dump.sql)).toEqual(
			`SELECT calls.* FROM calls ${C} ${CF} JOIN projects AS p ON p.id = cf.project_id`,
		);
	});

	it('multi-hop relation join — a values join after a path keeps its payload', () => {
		const orm = buildOrm();
		const query = orm
			.select('calls')
			.join('callee.file')
			.join(orm.batchValues([[1]], ['id'], ['int4'], { alias: 'bv' }), {
				on: eq('bv.id', exprRef('calls.id')),
			})
			.where(eq('calls.id', 9));
		const dump = query.dump();
		expect(ws(dump.sql)).toEqual(
			`SELECT calls.* FROM calls ${CALLEE} ${CALLEE_FILE} JOIN (SELECT pg_catalog.unnest(CAST($2 AS int4[])) AS id) AS bv ON bv.id = calls.id WHERE calls.id = $1`,
		);
		expect(dump.params).toEqual([9, [1]]);
		expect(
			query.plan().execution!.joins.map((join) => join.intentIndex),
		).toEqual([0, 0, 1]);
	});

	it('multi-hop relation join — one path joined twice is ambiguous', () => {
		expect(() =>
			buildOrm()
				.select('calls')
				.join('callee.file', { as: ['c1', 'f1'] })
				.join('callee.file', { as: ['c2', 'f2'] })
				.columns([relationColumn('callee.file', 'path', 'p')])
				.dump(),
		).toThrowError(
			new Error(
				'relation column "callee.file"."path" is ambiguous between emitted aliases "f1" and "f2"',
			),
		);
	});

	it('multi-hop relation join — an unknown middle segment is refused by name', () => {
		expect(() =>
			buildOrm().select('calls').join('callee.nope').plan(),
		).toThrowError(
			"join('callee.nope'): 'nope' is not a relation of table 'symbols'. One of its relations may be meant: 'file' (file_id -> files), 'caller_calls' (calls.caller_id), 'callee_calls' (calls.callee_id).",
		);
	});

	it('multi-hop relation join — a hop alias already bound is refused', () => {
		expect(() =>
			buildOrm().select('calls').join('callee').join('callee.file').plan(),
		).toThrowError(new Error("Query scope already binds qualifier 'callee'."));
	});

	it('multi-hop relation join — an earlier ON cannot see a later hop alias', () => {
		expect(() =>
			buildOrm()
				.select('calls')
				.join('files', { on: eq('callee_file.id', exprRef('calls.id')) })
				.join('callee.file')
				.plan(),
		).toThrowError(
			new Error("WHERE qualifier 'callee_file' is not visible in this query."),
		);
	});
});

describe('a typed ref of a relation in ORDER BY, GROUP BY and DISTINCT ON (#1939)', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const orm = createOrm({
		schema: schema({
			author: { id, name: 'string' },
			people: { id, name: 'string' },
			writer: { id, name: 'string' },
			posts: {
				id,
				authorId: ref('author', { as: 'author' }),
				editorId: ref('author', { as: 'editor' }),
				writerId: ref('people', { as: 'writer' }),
			},
			notes: {
				id,
				postId: ref('posts', { as: 'post' }),
				backupId: ref('writer', { as: 'backup' }),
			},
		} as const),
		adapter: createPgCompileOnlyAdapter(),
	});
	const { author, writer } = orm.tables.posts;
	const posts = () => orm.select('posts').columns(['id']);
	const counted = () => orm.select('posts').columns([count('id').as('n')]);
	const notes = () => orm.select('notes').columns(['id']);
	const editor = 'JOIN author AS editor ON posts."editorId" = editor.id';
	const unseen = (name: string, ranges: string) =>
		new Error(
			`Qualifier '${name}' is not visible in this query. The query reads ${ranges}. A table or a CTE joined under an alias is read by that alias.`,
		);

	it('is refused when only another relation joins the table', () => {
		const refusal = unseen('author', "'editor', 'posts'");
		const read = () => posts().join('editor');
		expect(() => read().orderBy(author.name).dump()).toThrow(refusal);
		expect(() =>
			read()
				.orderBy([{ column: author.name, direction: 'desc' }])
				.dump(),
		).toThrow(refusal);
		expect(() => read().distinctOn(author.name).dump()).toThrow(refusal);
		expect(() =>
			counted().join('editor').groupBy([author.name]).dump(),
		).toThrow(refusal);
		expect(() =>
			posts().include('editor', { join: 'inner' }).orderBy(author.name).dump(),
		).toThrow(refusal);
	});

	it('is refused when its text names the table of another join', () => {
		const read = () => notes().join('post.writer').join('backup');
		const refusal = unseen(
			'writer',
			"'backup', 'notes', 'post', 'post_writer'",
		);
		expect(() => read().orderBy(writer.name).dump()).toThrow(refusal);
		expect(() => read().distinctOn(writer.name).dump()).toThrow(refusal);
	});

	it('reads its relation under the alias of the join, beside another one', () => {
		const from = `FROM posts ${editor} JOIN author AS w ON posts."authorId" = w.id`;
		const read = () => posts().join('editor').join('author', { as: 'w' });
		expect(read().orderBy(author.name).dump().sql).toBe(
			`SELECT posts.id ${from} ORDER BY w.name ASC`,
		);
		expect(read().distinctOn(author.name).dump().sql).toBe(
			`SELECT DISTINCT ON (w.name) posts.id ${from}`,
		);
		expect(
			counted()
				.join('editor')
				.join('author', { as: 'w' })
				.groupBy([author.name])
				.dump().sql,
		).toBe(`SELECT count(posts.id) AS n ${from} GROUP BY w.name`);
	});

	it('reads an include that joins its relation, and the root of its name', () => {
		expect(
			posts().include('author', { join: 'inner' }).orderBy(author.name).dump()
				.sql,
		).toBe(
			'SELECT posts.id, author.id AS "author.id", author.name AS "author.name", author.id AS __dbsp_presence_author FROM posts JOIN author AS author ON posts."authorId" = author.id ORDER BY author.name ASC',
		);
		expect(
			orm.select('author').columns(['id']).orderBy(author.name).dump().sql,
		).toBe('SELECT author.id FROM author ORDER BY author.name ASC');
	});

	it('orderBy() sorts by an output that has its name', () => {
		expect(
			orm
				.select('posts')
				.columns([rowNumber().orderBy('id').as('author.name')])
				.join('editor')
				.orderBy(author.name)
				.dump().sql,
		).toBe(
			`SELECT row_number() OVER (ORDER BY posts.id ASC) AS "author.name" FROM posts ${editor} ORDER BY "author.name" ASC`,
		);
	});
});

describe('a relation that has the SQL name of the root, in ORDER BY, GROUP BY and DISTINCT ON', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	// The root `userProfiles` is `user_profiles` in SQL, like its relation to people.
	const build = (root: { score?: 'integer' }) =>
		createOrm({
			schema: schema({
				people: { id, score: 'integer' },
				userProfiles: {
					id,
					...root,
					personId: ref('people', { as: 'user_profiles' }),
				},
				notes: { id, profileId: ref('userProfiles', { as: 'profile' }) },
			}),
			adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
		});
	const from =
		'FROM user_profiles JOIN people AS p ON user_profiles.person_id = p.id';
	const unseen = (name: string, ranges: string) =>
		new Error(
			`Qualifier '${name}' is not visible in this query. The query reads ${ranges}.`,
		);

	it.each([
		['has the column too', { score: 'integer' }],
		['does not have the column', {}],
	] as const)('reads the relation when the root %s', (_, root) => {
		const orm = build(root);
		const read = () =>
			orm
				.select('userProfiles')
				.columns(['id'])
				.join('user_profiles', { as: 'p' });
		for (const name of [
			'user_profiles.score',
			orm.tables.userProfiles.user_profiles.score,
		] as const) {
			expect(
				read()
					.orderBy(name as 'user_profiles.score')
					.dump().sql,
			).toBe(`SELECT user_profiles.id ${from} ORDER BY p.score ASC`);
			expect(read().distinctOn(name).dump().sql).toBe(
				`SELECT DISTINCT ON (p.score) user_profiles.id ${from}`,
			);
			expect(
				orm
					.select('userProfiles')
					.columns([count('id').as('n')])
					.join('user_profiles', { as: 'p' })
					.groupBy([name])
					.dump().sql,
			).toBe(`SELECT count(user_profiles.id) AS n ${from} GROUP BY p.score`);
		}
	});

	it('is refused when nothing joins the relation, and the name of the root still reads it', () => {
		const read = () =>
			build({ score: 'integer' }).select('userProfiles').columns(['id']);
		const refusal = unseen('user_profiles', "'userProfiles'");
		expect(() => read().orderBy('user_profiles.score').dump()).toThrow(refusal);
		expect(() => read().distinctOn('user_profiles.score').dump()).toThrow(
			refusal,
		);
		expect(() =>
			build({ score: 'integer' })
				.select('userProfiles')
				.columns([count('id').as('n')])
				.groupBy(['user_profiles.score'])
				.dump(),
		).toThrow(refusal);
		expect(read().orderBy('userProfiles.score').dump().sql).toBe(
			'SELECT user_profiles.id FROM user_profiles ORDER BY user_profiles.score ASC',
		);
	});

	// The query reads the table user_profiles as `profile`: the only range that the
	// name can mean is the include of the relation `user_profiles`, so its alias,
	// `user_profiles_1`, is the right one.
	it('reads the include of that relation, joined deeper in the query', () => {
		const read = () =>
			build({})
				.select('notes')
				.columns(['id'])
				.include('profile.user_profiles', { join: 'left' });
		const included =
			'notes.id, profile.id AS "profile.id", profile.person_id AS "profile.personId", profile.id AS __dbsp_presence_profile, user_profiles_1.id AS "profile.user_profiles.id", user_profiles_1.score AS "profile.user_profiles.score", user_profiles_1.id AS "__dbsp_presence_profile.user_profiles" FROM notes LEFT JOIN user_profiles AS profile ON notes.profile_id = profile.id LEFT JOIN people AS user_profiles_1 ON profile.person_id = user_profiles_1.id';
		expect(read().orderBy('user_profiles.score').dump().sql).toBe(
			`SELECT ${included} ORDER BY user_profiles_1.score ASC`,
		);
		expect(read().distinctOn('user_profiles.score').dump().sql).toBe(
			`SELECT DISTINCT ON (user_profiles_1.score) ${included}`,
		);
	});

	it('reads an include of the root, and the relation in NQL', () => {
		const orm = build({ score: 'integer' });
		const read = () =>
			orm
				.select('userProfiles')
				.columns(['id'])
				.include('user_profiles', { join: 'left' });
		const included =
			'user_profiles.id, user_profiles_1.id AS "user_profiles.id", user_profiles_1.score AS "user_profiles.score", user_profiles_1.id AS __dbsp_presence_user_profiles FROM user_profiles LEFT JOIN people AS user_profiles_1 ON user_profiles.person_id = user_profiles_1.id';
		expect(read().orderBy('user_profiles.score').dump().sql).toBe(
			`SELECT ${included} ORDER BY user_profiles_1.score ASC`,
		);
		expect(read().distinctOn('user_profiles.score').dump().sql).toBe(
			`SELECT DISTINCT ON (user_profiles_1.score) ${included}`,
		);
		const joined =
			'user_profiles_1.score AS "user_profiles.score" FROM user_profiles JOIN people AS user_profiles_1 ON user_profiles.person_id = user_profiles_1.id';
		expect(
			orm.nql`userProfiles | select id, user_profiles.score | flat | order by user_profiles.score`.dump()
				.sql,
		).toBe(
			`SELECT user_profiles.id, ${joined} ORDER BY user_profiles_1.score ASC`,
		);
		expect(
			orm.nql`userProfiles | group by user_profiles.score | select user_profiles.score, count(id) as n | flat`.dump()
				.sql,
		).toBe(
			`SELECT count(user_profiles.id) AS n, ${joined} GROUP BY user_profiles_1.score`,
		);
	});

	it('does not read a nested query by the alias that the compiler gives its table', () => {
		const orm = createOrm({
			schema: schema({
				people: { id, score: 'integer' },
				users: {
					id,
					score: 'integer',
					personId: ref('people', { as: 'users_1' }),
				},
			}),
			adapter: createPgCompileOnlyAdapter(),
		});
		const body = () => orm.select('users').columns(['score']);
		const clauses: [(name: any) => any, string][] = [
			[
				(name) => body().orderBy(name),
				'users_1.score FROM users AS users_1 ORDER BY users_1.score ASC',
			],
			[
				(name) => body().distinctOn(name),
				'DISTINCT ON (users_1.score) users_1.score FROM users AS users_1',
			],
			[
				(name) =>
					orm
						.select('users')
						.columns([count('id').as('n')])
						.groupBy([name]),
				'count(users_1.id) AS n FROM users AS users_1 GROUP BY users_1.score',
			],
		];
		for (const [clause, sql] of clauses) {
			const nested = (name: unknown) =>
				orm
					.select('users')
					.columns(['id'])
					.where(eq('score', clause(name).limit(1)))
					.dump();
			expect(() => nested(orm.tables.users.users_1.score)).toThrow(
				unseen('users_1', "'users'"),
			);
			expect(nested('users.score').sql).toBe(
				`SELECT users.id FROM users WHERE users.score = (SELECT ${sql} LIMIT 1)`,
			);
		}
	});

	it('expressions keep the name of the root', () => {
		const read = () =>
			build({ score: 'integer' })
				.select('userProfiles')
				.join('user_profiles', { as: 'p' });
		expect(
			read().columns(['id']).orderBy(exprRef('user_profiles.score')).dump().sql,
		).toBe(`SELECT user_profiles.id ${from} ORDER BY user_profiles.score ASC`);
		expect(read().max('user_profiles.score', 'x').dump().sql).toBe(
			`SELECT max(user_profiles.score) AS x ${from}`,
		);
	});
});

describe.each(['author', 'people'] as const)(
	'a typed ref of a relation in a condition, its table named %s (#1939)',
	(table) => {
		const id = { type: 'integer', primaryKey: true } as const;
		const orm = createOrm({
			schema: schema({
				[table]: { id, name: 'string', teamId: ref('teams', { as: 'team' }) },
				teams: { id, name: 'string' },
				boards: { id, name: 'string' },
				posts: {
					id,
					authorId: ref(table, { as: 'author', inverse: 'writings' }),
					editorId: ref(table, { as: 'editor', inverse: 'edits' }),
				},
				notes: {
					id,
					authorId: ref(table, { as: 'author', inverse: 'noted' }),
					postId: ref('posts', { as: 'post' }),
					ownerId: ref(table, { as: 'owner', inverse: 'owned' }),
					tagId: ref('teams', { as: 'owner_team' }),
				},
			}),
			adapter: createPgCompileOnlyAdapter(),
		}) as any;
		const { posts, notes, [table]: people } = orm.tables;
		const name = posts.author.name;
		const isAnn = eq(name, 'Ann');
		const read = () => orm.select('posts').columns(['id']);
		const onNotes = () => orm.select('notes').columns(['id']);
		const compile = (query: { dump(): { sql: string } }) => query.dump().sql;
		/** The test of the relation, `n` ranges into the query, from `root`. */
		const tested = (n: number, root = 'posts') =>
			`EXISTS (SELECT 1 FROM ${table} AS ${table}_exists_${n} WHERE ${root}."authorId" = ${table}_exists_${n}.id AND ${table}_exists_${n}.name = $1)`;
		const editor = `JOIN ${table} AS editor ON posts."editorId" = editor.id`;
		const writer = `JOIN ${table} AS writer ON posts."authorId" = writer.id`;
		const byHand = (target: string, as: string) => ({
			as,
			on: eq('posts.id', exprRef(`${as}.id`)),
			target,
		});
		const handJoin = (
			query: ReturnType<typeof read>,
			{ target, as, on }: ReturnType<typeof byHand>,
		) => query.join(target, { as, on });

		/** `from` with the condition in each position of the query. */
		const everywhere = (
			joined: () => ReturnType<typeof read>,
			from: string,
			inWhere: string,
			inExpression: string,
		) => {
			expect(compile(joined().where(isAnn))).toBe(
				`SELECT posts.id FROM posts ${from} WHERE ${inWhere}`,
			);
			expect(
				compile(joined().count('id', 'n').groupBy(['id']).having(isAnn)),
			).toBe(
				`SELECT posts.id, count(posts.id) AS n FROM posts ${from} GROUP BY posts.id HAVING ${inExpression}`,
			);
			expect(
				compile(joined().columns([count('id').filter(isAnn).as('n')])),
			).toBe(
				`SELECT count(posts.id) FILTER (WHERE ${inExpression}) AS n FROM posts ${from}`,
			);
			expect(
				compile(
					joined().columns([
						caseWhen(isAnn, literal(1)).else(literal(0)).as('k'),
					]),
				),
			).toBe(
				`SELECT CASE WHEN ${inExpression} THEN 1 ELSE 0 END AS k FROM posts ${from}`,
			);
			expect(compile(joined().join('boards', { as: 'b', on: isAnn }))).toBe(
				`SELECT posts.id FROM posts ${from} JOIN boards AS b ON ${inExpression}`,
			);
		};

		it('tests its relation when only another one joins the table', () => {
			everywhere(() => read().join('editor'), editor, tested(1), tested(0));
		});

		it('tests its relation when another one has its name as alias', () => {
			everywhere(
				() => read().join('editor', { as: 'author' }),
				`JOIN ${table} AS author ON posts."editorId" = author.id`,
				tested(1),
				tested(0),
			);
		});

		it('tests its relation beside a hand-written join of the table, or of another table under its name', () => {
			everywhere(
				() => handJoin(read(), byHand(table, 'x')),
				`JOIN ${table} AS x ON posts.id = x.id`,
				tested(1),
				tested(0),
			);
			everywhere(
				() => handJoin(read(), byHand('teams', 'author')),
				'JOIN teams AS author ON posts.id = author.id',
				tested(1),
				tested(0),
			);
		});

		it('follows its own relation in a longer path', () => {
			expect(
				compile(
					read()
						.join('editor', { as: 'author' })
						.where(eq(posts.author.team.name, 'Red')),
				),
			).toBe(
				`SELECT posts.id FROM posts JOIN ${table} AS author ON posts."editorId" = author.id WHERE EXISTS (SELECT 1 FROM ${table} AS ${table}_exists_1 WHERE posts."authorId" = ${table}_exists_1.id AND EXISTS (SELECT 1 FROM teams AS teams_exists_2 WHERE ${table}_exists_1."teamId" = teams_exists_2.id AND teams_exists_2.name = $1))`,
			);
			expect(
				compile(
					read().join('author.team').where(eq(posts.author.team.name, 'Red')),
				),
			).toBe(
				`SELECT posts.id FROM posts JOIN ${table} AS author ON posts."authorId" = author.id JOIN teams AS author_team ON author."teamId" = author_team.id WHERE EXISTS (SELECT 1 FROM teams AS teams_exists_2 WHERE author."teamId" = teams_exists_2.id AND teams_exists_2.name = $1)`,
			);
		});

		it('reads a hand-written join of its table under its name, over a table and over a CTE', () => {
			const from = `JOIN ${table} AS author ON posts.id = author.id`;
			everywhere(
				() => handJoin(read(), byHand(table, 'author')),
				from,
				'author.name = $1',
				'author.name = $1',
			);
			expect(
				compile(
					orm
						.withCte('recent')
						.as(orm.select('posts').columns(['id', 'authorId']))
						.query((db: any) =>
							db
								.select('recent')
								.columns(['id'])
								.join(table, {
									as: 'author',
									on: eq('recent.authorId', exprRef('author.id')),
								})
								.where(isAnn),
						),
				),
			).toBe(
				`WITH recent AS (SELECT posts.id, posts."authorId" FROM posts) SELECT recent.id FROM recent JOIN ${table} AS author ON recent."authorId" = author.id WHERE author.name = $1`,
			);
		});

		it('reads the join of its relation, and keeps the test where it had one', () => {
			const own = `JOIN ${table} AS author ON posts."authorId" = author.id`;
			everywhere(
				() => read().join('author').join('editor'),
				`${own} ${editor}`,
				'author.name = $1',
				'author.name = $1',
			);
			const sameName = table === 'author';
			expect(
				compile(
					read().join('editor').join('author', { as: 'writer' }).where(isAnn),
				),
			).toBe(
				`SELECT posts.id FROM posts ${editor} ${writer} WHERE ${sameName ? 'writer.name = $1' : tested(2)}`,
			);
			expect(
				compile(
					read()
						.join('author', { as: 'writer' })
						.count('id', 'n')
						.groupBy(['id'])
						.having(isAnn),
				),
			).toBe(
				`SELECT posts.id, count(posts.id) AS n FROM posts ${writer} GROUP BY posts.id HAVING ${sameName ? 'writer.name = $1' : tested(0)}`,
			);
			expect(
				compile(
					read()
						.join('editor')
						.join('author', { as: 'writer' })
						.columns([caseWhen(isAnn, literal(1)).else(literal(0)).as('k')]),
				),
			).toBe(
				`SELECT CASE WHEN writer.name = $1 THEN 1 ELSE 0 END AS k FROM posts ${editor} ${writer}`,
			);
			const twice = () =>
				read().join('author', { as: 'a' }).join('author', { as: 'b' });
			if (sameName)
				expect(() => twice().where(isAnn).dump()).toThrow(
					new Error("WHERE qualifier 'author' is ambiguous between 'a', 'b'."),
				);
			else
				expect(compile(twice().where(isAnn))).toBe(
					`SELECT posts.id FROM posts JOIN ${table} AS a ON posts."authorId" = a.id JOIN ${table} AS b ON posts."authorId" = b.id WHERE ${tested(2)}`,
				);
		});

		it('an ON does not read a later join of the relation', () => {
			expect(
				compile(
					read()
						.join('boards', { as: 'b', on: isAnn })
						.join('author', { as: 'writer' }),
				),
			).toBe(
				`SELECT posts.id FROM posts JOIN boards AS b ON ${tested(0)} ${writer}`,
			);
		});

		it('reads a to-many relation under its own name, and tests it under another', () => {
			const written = eq(people.writings.id, 7);
			const all = () => orm.select(table).columns(['id']);
			expect(compile(all().join('writings').where(written))).toBe(
				`SELECT ${table}.id FROM ${table} JOIN posts AS writings ON ${table}.id = writings."authorId" WHERE writings.id = $1`,
			);
			expect(compile(all().join('writings', { as: 'p' }).where(written))).toBe(
				`SELECT ${table}.id FROM ${table} JOIN posts AS p ON ${table}.id = p."authorId" WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_1 WHERE ${table}.id = posts_exists_1."authorId" AND posts_exists_1.id = $1)`,
			);
		});

		it('a relation is not hidden by the alias that a longer join gets', () => {
			expect(
				compile(
					onNotes().join('owner.team').where(eq(notes.owner_team.name, 'Red')),
				),
			).toBe(
				`SELECT notes.id FROM notes JOIN ${table} AS owner ON notes."ownerId" = owner.id JOIN teams AS owner_team ON owner."teamId" = owner_team.id WHERE EXISTS (SELECT 1 FROM teams AS teams_exists_2 WHERE notes."tagId" = teams_exists_2.id AND teams_exists_2.name = $1)`,
			);
		});

		it('starts at a range of its own table, never at another root', () => {
			const post = 'JOIN posts AS post ON notes."postId" = post.id';
			const own = `JOIN ${table} AS author ON notes."authorId" = author.id`;
			const unread = (ranges: string) =>
				new Error(
					`ColumnRef 'author.name' starts at table 'posts', which no query in scope reads. The query reads ${ranges}.`,
				);
			expect(compile(onNotes().join('post').where(isAnn))).toBe(
				`SELECT notes.id FROM notes ${post} WHERE ${tested(1, 'post')}`,
			);
			expect(compile(onNotes().join('author').join('post').where(isAnn))).toBe(
				`SELECT notes.id FROM notes ${own} ${post} WHERE ${tested(2, 'post')}`,
			);
			expect(() => onNotes().where(isAnn).dump()).toThrow(unread("'notes'"));
			for (const query of [
				onNotes().join('author'),
				onNotes().include('author', { join: 'left' }),
			])
				expect(() => query.where(isAnn).dump()).toThrow(
					unread("'author', 'notes'"),
				);
		});

		it('reads a hand-written join of its name before a join of its relation', () => {
			const read = () =>
				onNotes()
					.join('post.author')
					.join(table, {
						as: 'author',
						on: eq('notes.id', exprRef('author.id')),
					});
			const from = `FROM notes JOIN posts AS post ON notes."postId" = post.id JOIN ${table} AS post_author ON post."authorId" = post_author.id JOIN ${table} AS author ON notes.id = author.id`;
			expect(compile(read().where(isAnn))).toBe(
				`SELECT notes.id ${from} WHERE author.name = $1`,
			);
			expect(
				compile(
					read().columns([
						caseWhen(isAnn, literal(1)).else(literal(0)).as('k'),
					]),
				),
			).toBe(
				`SELECT CASE WHEN author.name = $1 THEN 1 ELSE 0 END AS k ${from}`,
			);
		});

		it('a hand-written join of its name keeps the rows of a left join', () => {
			expect(
				compile(
					onNotes()
						.join('post.author', { type: 'left', as: ['p', 'writer'] })
						.join(table, {
							type: 'left',
							as: 'author',
							on: eq('p.authorId', exprRef('author.id')),
						})
						.where(isNull(name)),
				),
			).toBe(
				`SELECT notes.id FROM notes LEFT JOIN posts AS p ON notes."postId" = p.id LEFT JOIN ${table} AS writer ON p."authorId" = writer.id LEFT JOIN ${table} AS author ON p."authorId" = author.id WHERE author.name IS NULL`,
			);
			// Two joins of the relation do not make the hand-written one ambiguous.
			expect(
				compile(
					onNotes()
						.join('post.author', { as: ['p1', 'a'] })
						.join('post.author', { as: ['p2', 'b'] })
						.join(table, {
							type: 'left',
							as: 'author',
							on: eq('p1.authorId', exprRef('author.id')),
						})
						.where(isNull(name)),
				),
			).toBe(
				`SELECT notes.id FROM notes JOIN posts AS p1 ON notes."postId" = p1.id JOIN ${table} AS a ON p1."authorId" = a.id JOIN posts AS p2 ON notes."postId" = p2.id JOIN ${table} AS b ON p2."authorId" = b.id LEFT JOIN ${table} AS author ON p1."authorId" = author.id WHERE author.name IS NULL`,
			);
		});

		it('reads a hand-written join in its own ON and before a longer path, a CTE never', () => {
			expect(compile(read().join(table, { as: 'author', on: isAnn }))).toBe(
				`SELECT posts.id FROM posts JOIN ${table} AS author ON author.name = $1`,
			);
			expect(
				compile(
					handJoin(read(), byHand(table, 'author')).where(
						eq(posts.author.team.name, 'Red'),
					),
				),
			).toBe(
				`SELECT posts.id FROM posts JOIN ${table} AS author ON posts.id = author.id WHERE EXISTS (SELECT 1 FROM teams AS teams_exists_1 WHERE author."teamId" = teams_exists_1.id AND teams_exists_1.name = $1)`,
			);
			expect(
				compile(
					orm
						.withCte('named')
						.as(orm.select(table).columns(['id', 'name']))
						.query((db: any) =>
							db
								.select('posts')
								.columns(['id'])
								.join('named', {
									as: 'author',
									on: eq('posts.id', exprRef('author.id')),
								})
								.where(isAnn),
						),
				),
			).toBe(
				`WITH named AS (SELECT ${table}.id, ${table}.name FROM ${table}) SELECT posts.id FROM posts JOIN named AS author ON posts.id = author.id WHERE ${tested(1)}`,
			);
		});

		it('reads the join of its relation, not the same relation of another table', () => {
			expect(
				compile(onNotes().join('author').join('post.author').where(isAnn)),
			).toBe(
				`SELECT notes.id FROM notes JOIN ${table} AS author ON notes."authorId" = author.id JOIN posts AS post ON notes."postId" = post.id JOIN ${table} AS post_author ON post."authorId" = post_author.id WHERE ${table === 'author' ? 'post_author.name = $1' : tested(3, 'post')}`,
			);
		});

		it('is refused between two ranges of its table', () => {
			const read = () =>
				onNotes().join('post', { as: 'p1' }).join('post', { as: 'p2' });
			const several = (ref: string) =>
				new Error(
					`${ref} starts at table 'posts', which several ranges in scope read: 'p1', 'p2'; use the callback parameter of a quantifier, or write the path from this query's root.`,
				);
			expect(() => read().where(isAnn).dump()).toThrow(
				several("ColumnRef 'author.name'"),
			);
			expect(() =>
				read()
					.where(some(posts.author.writings, (w: any) => eq(w.id, 7)))
					.dump(),
			).toThrow(several("RelationRef 'author.writings'"));
		});

		it('reads a left join under another alias where it reads an inner one', () => {
			const left = () => read().join('author', { as: 'writer', type: 'left' });
			const from = `SELECT posts.id FROM posts LEFT JOIN ${table} AS writer ON posts."authorId" = writer.id WHERE`;
			const direct = table === 'author';
			expect(compile(left().where(isAnn))).toBe(
				`${from} ${direct ? 'writer.name = $1' : tested(1)}`,
			);
			expect(compile(left().where(not(isAnn)))).toBe(
				`${from} NOT (${direct ? 'writer.name = $1' : tested(1)})`,
			);
			expect(compile(left().where(isNull(name)))).toBe(
				`${from} ${direct ? 'writer.name IS NULL' : tested(1).replace('= $1)', 'IS NULL)')}`,
			);
		});

		it('a CASE test of orderBy() reads the join, and refuses two', () => {
			const test = () => caseWhen(isAnn, literal(1)).else(literal(0));
			expect(
				compile(read().join('author', { as: 'writer' }).orderBy(test())),
			).toBe(
				`SELECT posts.id FROM posts ${writer} ORDER BY CASE WHEN writer.name = $1 THEN 1 ELSE 0 END ASC`,
			);
			const two = () =>
				read().join('author', { as: 'a' }).join('author', { as: 'b' });
			for (const query of [
				two().columns([test().as('k')]),
				two().orderBy(test()),
			])
				expect(() => query.dump()).toThrow(
					new Error(
						"CASE WHEN qualifier 'author' is ambiguous between 'a', 'b'.",
					),
				);
			if (table === 'author')
				expect(() =>
					two().join('boards', { as: 'x', on: isAnn }).dump(),
				).toThrow(
					new Error(
						"JOIN ON qualifier 'author' is ambiguous between 'a', 'b'.",
					),
				);
		});

		it('a CASE inside another condition follows that condition, a FILTER inside a CASE test follows the CASE test', () => {
			const joined = () => read().join('author', { as: 'writer' });
			const test = eq(caseWhen(isAnn, literal(1)).else(literal(0)), 1);
			const inner = table === 'author' ? 'writer.name = $1' : tested(0);
			expect(
				compile(joined().count('id', 'n').groupBy(['id']).having(test)),
			).toBe(
				`SELECT posts.id, count(posts.id) AS n FROM posts ${writer} GROUP BY posts.id HAVING CASE WHEN ${inner} THEN 1 ELSE 0 END = $2`,
			);
			expect(
				compile(joined().columns([count('id').filter(test).as('n')])),
			).toBe(
				`SELECT count(posts.id) FILTER (WHERE CASE WHEN ${inner} THEN 1 ELSE 0 END = $2) AS n FROM posts ${writer}`,
			);
			expect(
				compile(
					joined().columns([
						caseWhen(gt(count('id').filter(isAnn), 0), literal(1))
							.else(literal(0))
							.as('k'),
					]),
				),
			).toBe(
				`SELECT CASE WHEN count(posts.id) FILTER (WHERE writer.name = $1) > $2 THEN 1 ELSE 0 END AS k FROM posts ${writer}`,
			);
		});

		it('an aggregate alias spelled like it comes first in having()', () => {
			expect(
				compile(
					read()
						.join('author', { as: 'writer' })
						.count('id', 'author.name')
						.groupBy(['id'])
						.having(gt(name, 1)),
				),
			).toBe(
				`SELECT posts.id, count(posts.id) AS "author.name" FROM posts ${writer} GROUP BY posts.id HAVING count(posts.id) > $1`,
			);
		});

		it('tests its relation beside a left include of it', () => {
			expect(
				compile(read().include('author', { join: 'left' }).where(isNull(name))),
			).toBe(
				`SELECT posts.id, author.id AS "author.id", author.name AS "author.name", author."teamId" AS "author.teamId", author.id AS __dbsp_presence_author FROM posts LEFT JOIN ${table} AS author ON posts."authorId" = author.id WHERE ${tested(1).replace('= $1)', 'IS NULL)')}`,
			);
		});

		it('starts at the root before another range of its table', () => {
			const query = read().join('editor.writings.author', {
				as: ['e', 'w', 'a'],
			});
			expect(compile(query.where(isAnn))).toBe(
				`SELECT posts.id FROM posts JOIN ${table} AS e ON posts."editorId" = e.id JOIN posts AS w ON e.id = w."authorId" JOIN ${table} AS a ON w."authorId" = a.id WHERE ${tested(3)}`,
			);
		});

		it('starts at the range that an include joins', () => {
			expect(
				compile(onNotes().include('post', { join: 'left' }).where(isAnn)),
			).toBe(
				`SELECT notes.id, post.id AS "post.id", post."authorId" AS "post.authorId", post."editorId" AS "post.editorId", post.id AS __dbsp_presence_post FROM notes LEFT JOIN posts AS post ON notes."postId" = post.id WHERE ${tested(1, 'post')}`,
			);
		});

		it('never reads a batch or a CTE that has its name', () => {
			const batch = orm.batchValues(
				[[1], ['x']],
				['id', 'name'],
				['int4', 'text'],
				{ alias: 'author' },
			);
			expect(
				compile(
					read()
						.join(batch, { on: eq('posts.id', exprRef('author.id')) })
						.where(isAnn),
				),
			).toBe(
				`SELECT posts.id FROM posts JOIN (SELECT pg_catalog.unnest(CAST($2 AS int4[])) AS id, pg_catalog.unnest(CAST($3 AS text[])) AS name) AS author ON posts.id = author.id WHERE ${tested(1)}`,
			);
			const query = () =>
				orm
					.withCte('author')
					.as(orm.select('teams').columns(['id', 'name']))
					.query((db: any) =>
						db
							.select('posts')
							.columns(['id'])
							.join('author', {
								as: 'author',
								on: eq('posts.id', exprRef('author.id')),
							})
							.where(isAnn),
					);
			if (table === 'people')
				expect(compile(query())).toBe(
					`WITH author AS (SELECT teams.id, teams.name FROM teams) SELECT posts.id FROM posts JOIN author AS author ON posts.id = author.id WHERE ${tested(1)}`,
				);
		});

		it('refuses a batch without its foreign key as start, and a range joined after its ON', () => {
			const batch = orm.batchValues([[1]], ['id'], ['int4'], {
				alias: 'posts',
			});
			expect(() =>
				onNotes()
					.join(batch, { on: eq('notes.postId', exprRef('posts.id')) })
					.where(isAnn)
					.dump(),
			).toThrow(new Error("Batch 'posts' has no column 'authorId'."));
			expect(() =>
				onNotes().join('boards', { as: 'b', on: isAnn }).join('post').dump(),
			).toThrow(
				new Error(
					"ColumnRef 'author.name' starts at table 'posts', which no query in scope reads. The query reads 'b', 'notes'.",
				),
			);
		});

		it('keeps its relation through JSON, and text keeps its alias', () => {
			const read1 = (where: unknown) =>
				compile(
					read()
						.join('editor', { as: 'author' })
						.where(JSON.parse(JSON.stringify(where))),
				);
			const from = `SELECT posts.id FROM posts JOIN ${table} AS author ON posts."editorId" = author.id WHERE`;
			expect(read1(isAnn)).toBe(`${from} ${tested(1)}`);
			expect(read1(eq('author.name', 'Ann'))).toBe(`${from} author.name = $1`);
		});

		it('a CASE test reads the include of the relation beside a join of it', () => {
			expect(
				compile(
					read()
						.include('author', { join: 'left' })
						.join('author', { as: 'm' })
						.columns([
							'id',
							caseWhen(isAnn, literal(1)).else(literal(0)).as('k'),
						]),
				),
			).toBe(
				`SELECT posts.id, CASE WHEN author.name = $1 THEN 1 ELSE 0 END AS k, author.id AS "author.id", author.name AS "author.name", author."teamId" AS "author.teamId", author.id AS __dbsp_presence_author FROM posts JOIN ${table} AS m ON posts."authorId" = m.id LEFT JOIN ${table} AS author ON posts."authorId" = author.id`,
			);
		});

		it('a write does not read the relation of another table', () => {
			const unread = new Error(
				"ColumnRef 'author.name' starts at table 'posts', which no query in scope reads. The query reads 'notes'.",
			);
			expect(() => orm.delete('notes').where(isAnn).dump()).toThrow(unread);
			expect(() =>
				orm.update('notes').set({ postId: 1 }).where(isAnn).dump(),
			).toThrow(unread);
			expect(() =>
				orm
					.upsertInto(notes)
					.values({ id: 1 })
					.onConflict(['id'])
					.doUpdate({ postId: 2 }, isAnn)
					.dump(),
			).toThrow(unread);
			expect(() =>
				orm
					.update('notes')
					.batchSet('id', [{ id: 1, postId: 2 }])
					.where(isAnn)
					.dump(),
			).toThrow(unread);
			expect(compile(orm.delete('posts').where(isAnn))).toBe(
				`DELETE FROM posts WHERE ${tested(0)}`,
			);
			expect(
				compile(orm.update('posts').set({ editorId: 1 }).where(isAnn)),
			).toBe(
				`UPDATE posts SET "editorId" = $1 WHERE ${tested(0).replace('$1', '$2')}`,
			);
			expect(
				compile(
					orm
						.upsertInto(posts)
						.values({ id: 1, authorId: 1, editorId: 1 })
						.onConflict(['id'])
						.doUpdate({ editorId: 2 }, isAnn),
				),
			).toBe(
				`INSERT INTO posts (id, "authorId", "editorId") VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET "editorId" = $4 WHERE ${tested(0).replace('$1', '$5')}`,
			);
			expect(
				compile(
					orm
						.update('posts')
						.batchSet('id', [{ id: 1, editorId: 2 }])
						.where(isAnn),
				),
			).toBe(
				`UPDATE posts SET "editorId" = t."editorId" FROM (SELECT pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($3 AS pg_catalog.int4[])) AS "editorId") AS t WHERE posts.id OPERATOR(pg_catalog.=) t.id AND ${tested(0)}`,
			);
		});

		it('a quantifier starts at a range of the table of its relation', () => {
			const path = (test: string) =>
				`EXISTS (SELECT 1 FROM ${table} AS ${table}_exists_1 WHERE post."authorId" = ${table}_exists_1.id AND EXISTS (SELECT 1 FROM posts AS posts_exists_2 WHERE ${table}_exists_1.id = posts_exists_2."authorId" AND ${test}))`;
			for (const [quantifier, test] of [
				[some, path('posts_exists_2.id = $1')],
				[none, `NOT (${path('posts_exists_2.id = $1')})`],
				[
					every,
					`NOT (${path('(NOT (posts_exists_2.id = $1) OR NOT (posts_exists_2.id IS DISTINCT FROM NULL))')})`,
				],
			] as const) {
				const wrote = quantifier(posts.author.writings, (w: any) =>
					eq(w.id, 7),
				);
				expect(compile(onNotes().join('post').where(wrote))).toBe(
					`SELECT notes.id FROM notes JOIN posts AS post ON notes."postId" = post.id WHERE ${test}`,
				);
				expect(() => onNotes().where(wrote).dump()).toThrow(
					new Error(
						"RelationRef 'author.writings' starts at table 'posts', which no query in scope reads. The query reads 'notes'.",
					),
				);
			}
		});
	},
);

it('the plan of a quantifier starts where its SQL starts (#1939)', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const orm = createOrm({
		schema: schema({
			people: { id },
			teams: { id },
			posts: {
				id,
				authorId: ref('people', { as: 'author', inverse: 'writings' }),
			},
			// The author of a review is a team, and the writings of a team are reviews.
			reviews: {
				id,
				authorId: ref('teams', { as: 'author', inverse: 'writings' }),
				postId: ref('posts', { as: 'post' }),
			},
		} as const),
		adapter: createPgCompileOnlyAdapter(),
	});
	const query = orm
		.select('reviews')
		.columns(['id'])
		.join('post')
		.where(
			some((orm.tables.posts.author as any).writings, (w: any) => eq(w.id, 7)),
		);
	expect(query.dump().sql).toBe(
		'SELECT reviews.id FROM reviews JOIN posts AS post ON reviews."postId" = post.id WHERE EXISTS (SELECT 1 FROM people AS people_exists_1 WHERE post."authorId" = people_exists_1.id AND EXISTS (SELECT 1 FROM posts AS posts_exists_2 WHERE people_exists_1.id = posts_exists_2."authorId" AND posts_exists_2.id = $1))',
	);
	expect(
		query
			.plan()
			.decisions.filter(({ type }) => type === 'filter-strategy')
			.map(({ context }) => context),
	).toEqual([
		expect.objectContaining({
			sourceTable: 'people',
			relation: 'writings',
			target: 'posts',
		}),
	]);
});
