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
	createOrm,
	eq,
	exprRef,
	fn,
	InvalidOperationError,
	inSubquery,
	manyToMany,
	neq,
	param,
	ref,
	relationColumn,
	rowNumber,
	schema,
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

describe('a typed ref of a relation that no join follows (#1939)', () => {
	const db = schema({
		author: { id: { type: 'integer', primaryKey: true }, name: 'string' },
		posts: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('author', { as: 'author' }),
			editorId: ref('author', { as: 'editor' }),
		},
		notes: {
			id: { type: 'integer', primaryKey: true },
			postId: ref('posts', { as: 'post' }),
			authorId: ref('author', { as: 'author' }),
		},
		drafts: {
			id: { type: 'integer', primaryKey: true },
			writerId: ref('author', { as: 'writer' }),
		},
		desks: {
			id: { type: 'integer', primaryKey: true },
			draftId: ref('drafts', { as: 'draft' }),
			reviewId: ref('drafts', { as: 'review' }),
		},
	} as const);
	const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });
	const name = orm.tables.posts.author.name;
	const posts = () => orm.select('posts').columns(['id']);
	const counted = () => orm.select('posts').columns([]).count('id', 'n');
	const refused = (
		query: () => { dump(): unknown },
		call: string,
		names = "'editor'",
		join = "Add .join('author')",
		table = 'posts',
	) => {
		let error: unknown;
		try {
			query().dump();
		} catch (thrown) {
			error = thrown;
		}
		expect(error).toBeInstanceOf(InvalidOperationError);
		expect((error as Error).message).toBe(
			`Invalid ${call}: path 'author.name' starts at table '${table}', from which this query joins no 'author'. ${join} to read it. The query reads table 'author' as ${names}.`,
		);
	};
	const editor = 'JOIN author AS editor ON posts."editorId" = editor.id';

	it.each([
		['orderBy', () => posts().join('editor').orderBy(name)],
		[
			'orderBy',
			() =>
				posts()
					.join('editor')
					.orderBy([{ column: 'id' }, { column: name, direction: 'desc' }]),
		],
		['orderBy', () => posts().join('editor').orderBy(name).orderBy('id')],
		['orderBy', () => posts().join('editor').orderBy(name).distinctOn('id')],
		['groupBy', () => counted().join('editor').groupBy(['id', name])],
		['groupBy', () => counted().join('editor').groupBy([name]).groupBy(['id'])],
		['groupBy', () => posts().join('editor').groupBy([name]).distinctOn('id')],
		['distinctOn', () => posts().join('editor').distinctOn('id', name)],
	])(
		'%s() refuses it when only another relation joins the table (%#)',
		(call, query) => {
			refused(query, call);
		},
	);

	it('an include that is not compiled as a join does not follow the relation', () => {
		refused(
			() => posts().join('editor').include('author').orderBy(name),
			'orderBy',
		);
	});

	it('an include or a written on that joins the same table does not follow it', () => {
		refused(
			() => posts().include('editor', { join: 'inner' }).orderBy(name),
			'orderBy',
		);
		refused(
			() =>
				posts()
					.join('author', { as: 'x', on: eq('posts.id', exprRef('x.id')) })
					.join('editor')
					.orderBy(name),
			'orderBy',
			"'editor', 'x'",
		);
	});

	it('names the path of an include whose alias would not name one', () => {
		const query = () =>
			orm
				.select('desks')
				.columns([])
				.include('draft.writer', { join: 'inner' })
				.include('review.writer', { join: 'inner' });
		refused(
			() => query().orderBy(name),
			'orderBy',
			"'draft.writer', 'review.writer'",
			"Join the relation 'author' of 'posts'",
		);
		expect(query().orderBy('review.writer.name').dump().sql).toMatch(
			/ JOIN drafts AS (\w+) ON desks\."reviewId" = \1\.id JOIN author AS (\w+) ON \1\."writerId" = \2\.id ORDER BY \2\.name ASC$/,
		);
	});

	it('the relation of the same name from another table is another relation', () => {
		const notes = () => orm.select('notes').columns(['id']).join('post.author');
		refused(
			() => notes().orderBy(orm.tables.notes.author.name),
			'orderBy',
			"'post_author'",
			"Add .join('author')",
			'notes',
		);
		expect(notes().orderBy(name).dump().sql).toBe(
			'SELECT notes.id FROM notes JOIN posts AS post ON notes."postId" = post.id JOIN author AS post_author ON post."authorId" = post_author.id ORDER BY post_author.name ASC',
		);
	});

	it('refuses the second of two refs when a join follows only the first', () => {
		refused(
			() =>
				orm
					.select('notes')
					.columns(['id'])
					.join('post.author')
					.orderBy([
						{ column: name },
						{ column: orm.tables.notes.author.name },
					]),
			'orderBy',
			"'post_author'",
			"Add .join('author')",
			'notes',
		);
	});

	it('a ref of the table itself reads its one join', () => {
		expect(
			posts().join('editor').orderBy(orm.tables.author.name).dump().sql,
		).toBe(`SELECT posts.id FROM posts ${editor} ORDER BY editor.name ASC`);
	});

	it('keeps the direction and the place of nulls of an accepted ref in a list', () => {
		expect(
			posts()
				.join('author', { as: 'writer' })
				.orderBy([
					{ column: 'id' },
					{ column: name, direction: 'desc', nulls: 'last' },
				])
				.dump().sql,
		).toBe(
			'SELECT posts.id FROM posts JOIN author AS writer ON posts."authorId" = writer.id ORDER BY posts.id ASC, writer.name DESC NULLS LAST',
		);
	});

	it('GROUP BY and DISTINCT ON do not read an output column of that name', () => {
		const labelled = () =>
			orm
				.select('posts')
				.columns([exprRef('posts.id').as('author.name')])
				.join('editor');
		refused(() => labelled().groupBy([name]), 'groupBy');
		refused(() => labelled().distinctOn(name), 'distinctOn');
	});

	it('the body of a CTE and a leaf of a set operation refuse it', () => {
		refused(
			() =>
				orm
					.withCte('q')
					.as(posts().join('editor').orderBy(name).limit(1))
					.query((d) => d.select('q')),
			'orderBy',
		);
		refused(
			() => posts().join('editor').distinctOn(name).union(posts()),
			'distinctOn',
		);
	});

	it('a branch that is refused leaves its parent as it was', () => {
		const parent = posts().join('editor').orderBy('author.name');
		refused(() => parent.orderBy(name), 'orderBy');
		expect(parent.dump().sql).toBe(
			`SELECT posts.id FROM posts ${editor} ORDER BY editor.name ASC`,
		);
	});

	describe('a relation that has the name of another table', () => {
		const homonym = schema({
			people: { id: { type: 'integer', primaryKey: true }, name: 'string' },
			writer: { id: { type: 'integer', primaryKey: true }, name: 'string' },
			tags: { id: { type: 'integer', primaryKey: true }, name: 'string' },
			posts: {
				id: { type: 'integer', primaryKey: true },
				writerId: ref('people', { as: 'writer' }),
			},
			notes: {
				id: { type: 'integer', primaryKey: true },
				postId: ref('posts', { as: 'post' }),
				backupId: ref('writer', { as: 'backup' }),
			},
		} as const);
		const other = createOrm({
			schema: homonym,
			adapter: createPgCompileOnlyAdapter(),
		});
		const writer = other.tables.posts.writer.name;

		it.each([
			['a join', "'post_writer'", () => notes().join('post.writer')],
			[
				'an include',
				"'post.writer'",
				() => notes().include('post.writer', { join: 'inner' }),
			],
		] as const)(
			'is refused below the root when its text reads that table, beside %s',
			(_, followed, query) => {
				const message = `path 'writer.name' starts at table 'posts', whose 'writer' this query reads as ${followed}. The query reads table 'writer' as 'backup'.`;
				expect(() =>
					query().join('backup').orderBy(writer).dump(),
				).toThrowError(`Invalid orderBy: ${message}`);
				expect(() =>
					query().join('backup').distinctOn(writer).dump(),
				).toThrowError(`Invalid distinctOn: ${message}`);
			},
		);

		it('is read from the root through its join', () => {
			expect(
				other
					.select('posts')
					.columns(['id'])
					.join('writer')
					.orderBy(writer)
					.dump().sql,
			).toBe(
				'SELECT posts.id FROM posts JOIN people AS writer ON posts."writerId" = writer.id ORDER BY writer.name ASC',
			);
		});

		const notes = () => other.select('notes').columns(['id']);
	});

	it('does not advise a join that a many-to-many relation refuses', () => {
		const tagged = createOrm({
			schema: schema(
				{
					tags: { id: { type: 'integer', primaryKey: true }, name: 'string' },
					posts: {
						id: { type: 'integer', primaryKey: true },
						featuredId: ref('tags', { as: 'featured' }),
					},
					post_tags: {
						postId: ref('posts'),
						tagId: ref('tags'),
					},
				},
				undefined,
				{
					relations: {
						posts: {
							tags: manyToMany('tags', {
								through: 'post_tags',
								sourceForeignKey: ['postId'],
								targetForeignKey: ['tagId'],
								inverse: 'posts',
							}),
						},
					},
				},
			),
			adapter: createPgCompileOnlyAdapter(),
		});
		const { tags } = tagged.tables.posts as unknown as {
			tags: { name: typeof name };
		};
		expect(() =>
			tagged.select('posts').join('featured').orderBy(tags.name).dump(),
		).toThrowError(
			"path 'tags.name' starts at table 'posts', from which this query joins no 'tags'. The query reads table 'tags' as 'featured'.",
		);
	});

	it('keeps the refusal of a table that nothing reads', () => {
		expect(() => posts().orderBy(name).dump()).toThrowError(
			"Qualifier 'author' is not visible in this query. The query reads 'posts'.",
		);
	});

	it('ORDER BY still reads an output column of that name', () => {
		expect(
			orm
				.select('posts')
				.columns([exprRef('posts.id').as('author.name')])
				.join('editor')
				.orderBy(name)
				.dump().sql,
		).toBe(
			`SELECT posts.id AS "author.name" FROM posts ${editor} ORDER BY "author.name" ASC`,
		);
		expect(
			orm
				.select('posts')
				.columns([])
				.min('id', 'author.name')
				.join('editor')
				.orderBy(name)
				.dump().sql,
		).toBe(
			`SELECT min(posts.id) AS "author.name" FROM posts ${editor} ORDER BY "author.name" ASC`,
		);
	});

	it('ORDER BY still reads a window output of that name', () => {
		expect(
			orm
				.select('posts')
				.columns([rowNumber().orderBy('id').as('author.name')])
				.join('editor')
				.orderBy(name)
				.dump().sql,
		).toBe(
			`SELECT row_number() OVER (ORDER BY posts.id ASC) AS "author.name" FROM posts ${editor} ORDER BY "author.name" ASC`,
		);
	});

	it.each([
		['its name', undefined, 'author'],
		['an alias', { as: 'writer' }, 'writer'],
	])(
		'reads the relation joined under %s, whatever the order of the calls',
		(_, options, alias) => {
			const from = `${editor} JOIN author AS ${alias} ON posts."authorId" = ${alias}.id`;
			expect(
				posts().orderBy(name).join('editor').join('author', options).dump().sql,
			).toBe(`SELECT posts.id FROM posts ${from} ORDER BY ${alias}.name ASC`);
			expect(
				counted().groupBy([name]).join('editor').join('author', options).dump()
					.sql,
			).toBe(
				`SELECT count(posts.id) AS n FROM posts ${from} GROUP BY ${alias}.name`,
			);
			expect(
				posts().distinctOn(name).join('editor').join('author', options).dump()
					.sql,
			).toBe(`SELECT DISTINCT ON (${alias}.name) posts.id FROM posts ${from}`);
		},
	);

	it('reads the relation that an include joins', () => {
		const query = () =>
			posts().join('editor').include('author', { join: 'inner' });
		const returned =
			'author.id AS "author.id", author.name AS "author.name", author.id AS __dbsp_presence_author';
		const from = `${editor} JOIN author AS author ON posts."authorId" = author.id`;
		expect(query().orderBy(name).dump().sql).toBe(
			`SELECT posts.id, ${returned} FROM posts ${from} ORDER BY author.name ASC`,
		);
		expect(query().distinctOn(name).dump().sql).toBe(
			`SELECT DISTINCT ON (author.name) posts.id, ${returned} FROM posts ${from}`,
		);
	});

	it('reads the relation that the plan includes as a join', () => {
		expect(
			posts()
				.join('editor')
				.include('author')
				.withPlanOptions({ defaultIncludeStrategy: 'join' })
				.orderBy(name)
				.dump().sql,
		).toBe(
			`SELECT posts.id, author.id AS "author.id", author.name AS "author.name", author.id AS __dbsp_presence_author FROM posts ${editor} JOIN author AS author ON posts."authorId" = author.id ORDER BY author.name ASC`,
		);
	});

	it('a later distinctOn() replaces the refused one, its text included', () => {
		refused(
			() => posts().join('editor').distinctOn('author.name').distinctOn(name),
			'distinctOn',
		);
		expect(
			posts().join('editor').distinctOn(name).distinctOn('author.name').dump()
				.sql,
		).toBe(`SELECT DISTINCT ON (editor.name) posts.id FROM posts ${editor}`);
	});

	it('still reads the root or a written alias of that name', () => {
		expect(orm.select('author').columns(['id']).orderBy(name).dump().sql).toBe(
			'SELECT author.id FROM author ORDER BY author.name ASC',
		);
		expect(
			posts()
				.where(
					inSubquery(
						'authorId',
						orm.select('author').columns(['id']).orderBy(name).limit(1),
					),
				)
				.dump().sql,
		).toBe(
			'SELECT posts.id FROM posts WHERE posts."authorId" = ANY (SELECT author_subq_0.id FROM author AS author_subq_0 ORDER BY author_subq_0.name ASC LIMIT 1)',
		);
		expect(
			posts()
				.join('author', {
					as: 'author',
					on: eq('posts.id', exprRef('author.id')),
				})
				.orderBy(name)
				.dump().sql,
		).toBe(
			'SELECT posts.id FROM posts JOIN author AS author ON posts.id = author.id ORDER BY author.name ASC',
		);
	});

	it('still reads the root of a scalar subquery, whose alias is generated', () => {
		const body = () => orm.select('author').columns(['id']);
		expect(
			orm
				.select('author')
				.columns([body().orderBy(name).limit(1).asExpr('one')])
				.dump().sql,
		).toBe(
			'SELECT (SELECT author_1.id FROM author AS author_1 ORDER BY author_1.name ASC LIMIT 1) AS one FROM author',
		);
	});

	it('still reads a range of another table that has that name as its alias', () => {
		expect(
			posts()
				.join('editor')
				.join('notes', {
					as: 'author',
					on: eq('posts.id', exprRef('author.postId')),
				})
				.orderBy(orm.tables.posts.author.id)
				.dump().sql,
		).toBe(
			`SELECT posts.id FROM posts ${editor} JOIN notes AS author ON posts.id = author."postId" ORDER BY author.id ASC`,
		);
	});

	it('the same name written as text reads the one join of the table', () => {
		expect(posts().join('editor').orderBy('author.name').dump().sql).toBe(
			`SELECT posts.id FROM posts ${editor} ORDER BY editor.name ASC`,
		);
		expect(counted().join('editor').groupBy(['author.name']).dump().sql).toBe(
			`SELECT count(posts.id) AS n FROM posts ${editor} GROUP BY editor.name`,
		);
		expect(posts().join('editor').distinctOn('author.name').dump().sql).toBe(
			`SELECT DISTINCT ON (editor.name) posts.id FROM posts ${editor}`,
		);
	});
});
