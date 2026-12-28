/**
 * A typed ColumnRef addresses the range its table or relation binds in the
 * query (#991): a TableRef column compiles as `<table>.<column>`, a ref reached
 * through a relation as `<path>.<column>`, and the qualifier resolves through
 * the query scope like the same string.
 */
import {
	and,
	any,
	caseWhen,
	createOrm,
	distinct,
	ExpressionRef,
	eq,
	every,
	exists,
	existsSubquery,
	exprRef,
	fn,
	gt,
	InvalidOperationError,
	inArray,
	inSubquery,
	isNotNull,
	isNull,
	like,
	literal,
	NotYetSupportedError,
	neq,
	none,
	notExists,
	outerRef,
	param,
	planRecursive,
	rangeContains,
	rangeOverlaps,
	raw,
	ref,
	resetLogger,
	rowNumber,
	SubqueryExpression,
	schema,
	setLogger,
	silentLogger,
	some,
	star,
	subquery,
	wSum,
} from '@dbsp/core';
import { describe, expect, it, vi } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

const fileDb = schema({
	files: { id: { type: 'integer', primaryKey: true }, path: 'text' },
	symbols: {
		id: { type: 'integer', primaryKey: true },
		start_line: 'integer',
		file_id: ref('files', { as: 'file' }),
	},
	calls: {
		id: { type: 'integer', primaryKey: true },
		caller_id: ref('symbols', { as: 'caller', inverse: 'callerCalls' }),
		callee_id: ref('symbols', { as: 'callee', inverse: 'calleeCalls' }),
	},
});
const fileOrm = createOrm({
	schema: fileDb,
	adapter: createPgCompileOnlyAdapter({ model: fileDb.model }),
});
const { files, symbols, calls } = fileOrm.tables;
const FILE_JOIN =
	'SELECT symbols.* FROM symbols JOIN files AS file ON symbols.file_id = file.id';

const nodeTables = {
	nodes: {
		id: { type: 'integer', primaryKey: true },
		label: 'text',
		parent_id: ref('nodes', {
			nullable: true,
			roles: { parent: 'parent', children: 'children' },
		}),
	},
} as const;
const nodeDb = schema(nodeTables);
const nodeOrm = createOrm({
	schema: nodeDb,
	adapter: createPgCompileOnlyAdapter({ model: nodeDb.model }),
});
const { nodes } = nodeOrm.tables;
const PARENT_JOIN =
	'SELECT nodes.* FROM nodes JOIN nodes AS parent ON nodes.parent_id = parent.id';

describe('ColumnRef in WHERE: the ref keeps its table', () => {
	it('a joined table column binds the join range', () => {
		expect(
			fileOrm.select('symbols').join('file').where(eq(files.id, 1)).dump().sql,
		).toBe(`${FILE_JOIN} WHERE file.id = $1`);
	});

	it.each([
		['like', () => like(files.path, 'a%'), 'file.path LIKE $1'],
		['inArray', () => inArray(files.id, [1]), 'file.id = ANY ($1)'],
		[
			'inSubquery',
			() => inSubquery(files.id, subquery('symbols').select('file_id')),
			'file.id = ANY (SELECT symbols_subq_1.file_id FROM symbols AS symbols_subq_1)',
		],
		['any', () => any(files.id, [1]), 'file.id = ANY ($1)'],
		['isNull', () => isNull(files.path), 'file.path IS NULL'],
		['isNotNull', () => isNotNull(files.path), 'file.path IS NOT NULL'],
		['neq', () => neq(files.id, 1), 'file.id <> $1'],
	])('%s keeps the joined table', (_name, condition, where) => {
		expect(
			fileOrm.select('symbols').join('file').where(condition()).dump().sql,
		).toBe(`${FILE_JOIN} WHERE ${where}`);
	});

	it('a single-hop relation-path ref binds the relation join', () => {
		expect(
			fileOrm
				.select('symbols')
				.join('file')
				.where(eq(symbols.file.path, 'x'))
				.dump().sql,
		).toBe(`${FILE_JOIN} WHERE file.path = $1`);
	});

	it('a TableRef column reaches a multi-hop join through its table', () => {
		expect(
			fileOrm
				.select('calls')
				.join('callee.file')
				.where(eq(files.path, 'x'))
				.dump().sql,
		).toBe(
			'SELECT calls.* FROM calls JOIN symbols AS callee ON calls.callee_id = callee.id JOIN files AS callee_file ON callee.file_id = callee_file.id WHERE callee_file.path = $1',
		);
	});

	it('a multi-hop relation-path ref follows the WHERE rule for dotted paths', () => {
		expect(
			fileOrm
				.select('calls')
				.join('callee.file')
				.where(
					eq(
						/* Keep the runtime relation path in this test. */ Reflect.get(
							calls.callee,
							'file',
						).path,
						'x',
					),
				)
				.dump().sql,
		).toBe(
			'SELECT calls.* FROM calls JOIN symbols AS callee ON calls.callee_id = callee.id JOIN files AS callee_file ON callee.file_id = callee_file.id WHERE EXISTS (SELECT 1 FROM files AS files_exists_2 WHERE callee.file_id = files_exists_2.id AND files_exists_2.path = $1)',
		);
	});

	it('a relation-path ref binds its own hop when the table is joined twice', () => {
		expect(
			fileOrm
				.select('calls')
				.join('caller')
				.join('callee')
				.where(eq(calls.callee.id, 7))
				.dump().sql,
		).toBe(
			'SELECT calls.* FROM calls JOIN symbols AS caller ON calls.caller_id = caller.id JOIN symbols AS callee ON calls.callee_id = callee.id WHERE callee.id = $1',
		);
	});

	it('a TableRef column whose table is joined twice is refused', () => {
		expect(() =>
			fileOrm
				.select('calls')
				.join('caller')
				.join('callee')
				.where(eq(symbols.id, 7))
				.dump(),
		).toThrow(
			"WHERE qualifier 'symbols' is ambiguous between 'callee', 'caller'.",
		);
	});

	it('a TableRef column in an include where binds the include range', () => {
		expect(
			fileOrm
				.select('symbols')
				.join('files', { as: 'other_file', on: eq('other_file.id', 42) })
				.include('file', { join: 'left', where: eq(files.path, 'x') })
				.dump().sql,
		).toBe(
			'SELECT symbols.*, file.id AS "file.id", file.path AS "file.path", file.id AS __dbsp_presence_file FROM symbols JOIN files AS other_file ON other_file.id = $2 LEFT JOIN files AS file ON symbols.file_id = file.id WHERE file.path = $1',
		);
	});
});

describe('ColumnRef in WHERE: a renamed relation join', () => {
	const db = schema({
		users: { id: { type: 'integer', primaryKey: true }, email: 'text' },
		posts: {
			id: { type: 'integer', primaryKey: true },
			published: 'boolean',
			author_id: ref('users', { as: 'author', inverse: 'writings' }),
		},
	});
	const orm = createOrm({
		schema: db,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
	});

	it('a relation-path ref traverses from the root', () => {
		expect(
			orm
				.select('users')
				.join('writings', { as: 'w' })
				.where(
					eq(
						/* Keep the runtime relation path in this test. */ Reflect.get(
							orm.tables.users,
							'writings',
						).published,
						true,
					),
				)
				.dump().sql,
		).toBe(
			'SELECT users.* FROM users JOIN posts AS w ON users.id = w.author_id WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_1 WHERE users.id = posts_exists_1.author_id AND posts_exists_1.published = $1)',
		);
	});
});

describe('Self-join: the root keeps its own name', () => {
	it('a root TableRef column binds the root', () => {
		expect(
			nodeOrm.select('nodes').join('parent').where(eq(nodes.label, 'x')).dump()
				.sql,
		).toBe(`${PARENT_JOIN} WHERE nodes.label = $1`);
	});

	it('a relation-path ref binds the joined relation', () => {
		expect(
			nodeOrm
				.select('nodes')
				.join('parent')
				.where(eq(nodes.parent.label, 'x'))
				.dump().sql,
		).toBe(`${PARENT_JOIN} WHERE parent.label = $1`);
	});

	it('the root-named string binds the root', () => {
		expect(
			nodeOrm
				.select('nodes')
				.join('parent')
				.where(eq('nodes.label', 'x'))
				.dump().sql,
		).toBe(`${PARENT_JOIN} WHERE nodes.label = $1`);
	});

	it('a root TableRef column binds the root under snake_case', () => {
		const db = schema({
			userProfiles: {
				id: { type: 'integer', primaryKey: true },
				displayName: 'text',
				parentId: ref('userProfiles', {
					nullable: true,
					roles: { parent: 'parent', children: 'children' },
				}),
			},
		});
		const orm = createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter({
				model: db.model,
				dbCasing: 'snake_case',
			}),
		});
		expect(
			orm
				.select('userProfiles')
				.join('parent')
				.where(eq(orm.tables.userProfiles.displayName, 'x'))
				.dump().sql,
		).toBe(
			'SELECT user_profiles.* FROM user_profiles JOIN user_profiles AS parent ON user_profiles.parent_id = parent.id WHERE user_profiles.display_name = $1',
		);
	});
});

describe('ColumnRef in an upsert guard', () => {
	it('a TableRef column guards DO UPDATE', () => {
		const db = schema({
			t: {
				id: { type: 'integer', primaryKey: true },
				extra: 'text',
				k: 'text',
			},
		});
		const orm = createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter({ model: db.model }),
		});
		const { t } = orm.tables;
		expect(
			orm
				.upsertInto(t)
				.values({ id: 1, extra: 'a', k: 'k' })
				.onConflict(['id'])
				.doUpdate({ extra: 'b' }, eq(t.extra, 'g'))
				.dump().sql,
		).toBe(
			'INSERT INTO t (id, extra, k) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET extra = $4 WHERE t.extra = $5',
		);
	});
});

describe('A relation-path ref at the top level or as data keeps its #991 reading', () => {
	const L = () => eq(nodes.parent.label, 'x');
	const writingsDb = schema({
		users: { id: { type: 'integer', primaryKey: true }, email: 'text' },
		posts: {
			id: { type: 'integer', primaryKey: true },
			published: 'boolean',
			author_id: ref('users', { as: 'author', inverse: 'writings' }),
		},
		comments: {
			id: { type: 'integer', primaryKey: true },
			body: 'text',
			post_id: ref('posts', { as: 'post', inverse: 'replies' }),
		},
	});
	const writingsOrm = createOrm({
		schema: writingsDb,
		adapter: createPgCompileOnlyAdapter({ model: writingsDb.model }),
	});
	const { users, posts } = writingsOrm.tables;
	const postsDb = schema({
		users: { id: { type: 'integer', primaryKey: true }, email: 'text' },
		posts: {
			id: { type: 'integer', primaryKey: true },
			published: 'boolean',
			author_id: ref('users', { as: 'author', inverse: 'posts' }),
		},
	});
	const postsOrm = createOrm({
		schema: postsDb,
		adapter: createPgCompileOnlyAdapter({ model: postsDb.model }),
	});
	const P = () =>
		eq(
			/* Keep the runtime relation path in this test. */ Reflect.get(
				postsOrm.tables.users,
				'posts',
			).published,
			true,
		);
	const dataDb = schema({
		nodes: {
			id: { type: 'integer', primaryKey: true },
			label: 'text',
			data: { type: 'json', dbType: 'jsonb' },
			parent_id: ref('nodes', {
				nullable: true,
				roles: { parent: 'parent', children: 'children' },
			}),
		},
	});
	const dataOrm = createOrm({
		schema: dataDb,
		adapter: createPgCompileOnlyAdapter({ model: dataDb.model }),
	});
	const dataNodes = dataOrm.tables.nodes;

	it('AC30 top-level-unchanged', () => {
		expect(nodeOrm.select('nodes').where(L()).dump().sql).toBe(
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $1)',
		);
		expect(nodeOrm.select('nodes').join('parent').where(L()).dump().sql).toBe(
			`${PARENT_JOIN} WHERE parent.label = $1`,
		);
		expect(
			nodeOrm
				.select('nodes')
				.include('parent', { join: 'left', where: L() })
				.dump().sql,
		).toBe(
			'SELECT nodes.*, parent.id AS "parent.id", parent.label AS "parent.label", parent.parent_id AS "parent.parent_id", parent.id AS __dbsp_presence_parent FROM nodes LEFT JOIN nodes AS parent ON nodes.parent_id = parent.id WHERE parent.label = $1',
		);
		expect(
			nodeOrm
				.select('nodes')
				.columns([fn('count', star()).filter(L()).as('n')])
				.dump().sql,
		).toBe(
			'SELECT count(*) FILTER (WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $1)) AS n FROM nodes',
		);
		expect(
			nodeOrm
				.select('nodes')
				.columns([caseWhen(L(), literal(1)).else(literal(0)).as('c')])
				.dump().sql,
		).toBe(
			'SELECT CASE WHEN EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $1) THEN 1 ELSE 0 END AS c FROM nodes',
		);
		expect(
			writingsOrm
				.update('users')
				.set({ email: 'e' })
				.where(
					eq(
						/* Keep the runtime relation path in this test. */ Reflect.get(
							users,
							'writings',
						).published,
						true,
					),
				)
				.dump().sql,
		).toBe(
			'UPDATE users SET email = $1 WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND posts_exists_0.published = $2)',
		);
	});

	it('AC31 unmarked-refs-accepted', () => {
		const expected =
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND posts_exists_0.published = $1)';
		expect(
			writingsOrm
				.select('users')
				.where(
					some(
						/* Keep the runtime relation path in this test. */ Reflect.get(
							users,
							'writings',
						),
						(p) => eq(p.published!, true),
					),
				)
				.dump().sql,
		).toBe(expected);
		expect(
			writingsOrm
				.select('users')
				.where(exists('writings', { where: eq(posts.published, true) }))
				.dump().sql,
		).toBe(expected);
	});

	it('AC36 in-operand-outside-body', () => {
		const result = writingsOrm
			.select('users')
			.where(
				inSubquery(
					/* Keep the runtime relation path in this test. */ Reflect.get(
						users,
						'writings',
					).id,
					subquery('posts').select('id'),
				),
			)
			.dump();
		expect(result.sql).toBe(
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND posts_exists_0.id = ANY (SELECT posts_subq_1.id FROM posts AS posts_subq_1))',
		);
		expect(result.params).toEqual([]);
	});

	it('AC37 bound-payload-opaque plain and through param()', () => {
		const leaf = eq(dataNodes.parent.label, 'x');
		const plain = dataOrm
			.select('nodes')
			.where(exists('parent', { where: eq('data', leaf) }))
			.dump();
		expect(plain.sql).toBe(
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.data = $1)',
		);
		expect(plain.params).toEqual([
			{
				kind: 'comparison',
				field: 'parent.label',
				operator: 'eq',
				value: 'x',
				pathRef: true,
				pathTable: 'nodes',
			},
		]);
		const wrapped = dataOrm
			.select('nodes')
			.where(exists('parent', { where: eq('data', param(leaf)) }))
			.dump();
		expect(wrapped.sql).toBe(
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.data = $1)',
		);
		expect(wrapped.params).toEqual(plain.params);
	});

	it('AC37 batch-and-window-data-opaque', () => {
		const leaf = eq(dataNodes.parent.label, 'x');
		const batch = dataOrm
			.from(
				dataOrm.batchValues(
					[[exists('parent', { where: leaf })]],
					['data'],
					['jsonb'],
				),
			)
			.dump();
		expect(batch.sql).toBe(
			'SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS jsonb[])) AS data) AS batch',
		);
		expect(batch.params).toEqual([[exists('parent', { where: leaf })]]);
		const lagBody = new SubqueryExpression({
			type: 'select',
			from: 'nodes',
			select: {
				type: 'expressions',
				columns: [
					{
						kind: 'window',
						function: 'lag',
						field: 'data',
						alias: 'v',
						offset: 1,
						defaultValue: leaf,
						over: { orderBy: [{ field: 'id', direction: 'asc' }] },
					},
				],
			},
		} as never);
		const lagged = dataOrm
			.select('nodes')
			.columns([lagBody.asExpr('x')])
			.dump();
		expect(lagged.sql).toBe(
			'SELECT (SELECT lag(nodes_1.data, $1, $2) OVER (ORDER BY nodes_1.id ASC) AS v FROM nodes AS nodes_1) AS x FROM nodes',
		);
		expect(lagged.params).toEqual([1, leaf]);
	});
});

describe('Typed quantifiers and callback refs (#991, #1014)', () => {
	const quantifiers = { some, every, none } as const;
	const writingsDb = schema({
		users: { id: { type: 'integer', primaryKey: true }, email: 'text' },
		posts: {
			id: { type: 'integer', primaryKey: true },
			published: 'boolean',
			author_id: ref('users', { as: 'author', inverse: 'writings' }),
			editor_id: ref('users', { as: 'editor', inverse: 'edits' }),
		},
		comments: {
			id: { type: 'integer', primaryKey: true },
			body: 'text',
			post_id: ref('posts', { as: 'post', inverse: 'replies' }),
		},
	});
	const writingsOrm = createOrm({
		schema: writingsDb,
		adapter: createPgCompileOnlyAdapter({ model: writingsDb.model }),
	});
	const { users, posts } = writingsOrm.tables;
	const plainDb = schema({
		users: { id: { type: 'integer', primaryKey: true }, name: 'text' },
		posts: {
			id: { type: 'integer', primaryKey: true },
			user_id: ref('users', { inverse: 'posts' }),
		},
		comments: {
			id: { type: 'integer', primaryKey: true },
			post_id: ref('posts', { inverse: 'comments' }),
		},
	});
	const plainOrm = createOrm({
		schema: plainDb,
		adapter: createPgCompileOnlyAdapter({ model: plainDb.model }),
	});
	const casedDb = schema({
		userProfiles: {
			id: { type: 'integer', primaryKey: true },
			displayName: 'text',
			ownerId: ref('accounts', { as: 'owner', inverse: 'profiles' }),
		},
		accounts: { id: { type: 'integer', primaryKey: true } },
		profileNotes: {
			id: { type: 'integer', primaryKey: true },
			body: 'text',
			profileId: ref('userProfiles', { as: 'profile', inverse: 'notes' }),
		},
	});
	const casedOrm = createOrm({
		schema: casedDb,
		adapter: createPgCompileOnlyAdapter({
			model: casedDb.model,
			dbCasing: 'snake_case',
		}),
	});
	const replies = (mode: keyof typeof quantifiers = 'some') =>
		quantifiers[mode](
			/* Keep the runtime relation path in this test. */ Reflect.get(
				posts,
				'replies',
			),
			(r) => eq(r.body!, 'x'),
		);
	const children = (mode: keyof typeof quantifiers = 'some') =>
		quantifiers[mode](nodes.children, (c) => eq(c.label!, 'x'));

	// O2 (#1014): a callback column nested in a body inside its callback binds
	// the callback's range (the child, nodes_exists_0), for every leaf constructor.
	it.each([
		[
			'like',
			(c: typeof nodes) => like(c.label!, 'a%'),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_0.label LIKE $1))',
			['a%'],
		],
		[
			'like case-insensitive',
			(c: typeof nodes) => like(c.label!, 'x%', true),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_0.label ILIKE $1))',
			['x%'],
		],
		[
			'like escape',
			(c: typeof nodes) => like(c.label!, 'x%', { escape: '!' }),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_0.label LIKE $1 ESCAPE $2))',
			['x%', '!'],
		],
		[
			'inArray',
			(c: typeof nodes) => inArray(c.label!, ['a']),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_0.label = ANY ($1)))',
			[['a']],
		],
		[
			'any',
			(c: typeof nodes) => any(c.label!, ['a']),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_0.label = ANY ($1)))',
			[['a']],
		],
		[
			'isNull',
			(c: typeof nodes) => isNull(c.label!),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_0.label IS NULL))',
			[],
		],
		[
			'isNotNull',
			(c: typeof nodes) => isNotNull(c.label!),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_0.label IS NOT NULL))',
			[],
		],
		[
			'inSubquery',
			(c: typeof nodes) =>
				inSubquery(c.id!, subquery('nodes').select('parent_id')),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_0.id = ANY (SELECT nodes_subq_2.parent_id FROM nodes AS nodes_subq_2)))',
			[],
		],
		[
			'aliased',
			(c: typeof nodes) => eq(c.label!.as('child_label'), 'x'),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_0.label = $1))',
			['x'],
		],
	] as const)(
		'AC40 callback-token-per-constructor %s',
		(_name, leaf, sql, params) => {
			const dumped = nodeOrm
				.select('nodes')
				.where(
					some(nodes.children, (c) =>
						exists('parent', { where: leaf(c as never) }),
					),
				)
				.dump();
			expect(dumped.sql).toBe(sql);
			expect(dumped.params).toEqual(params);
		},
	);

	it('R3b callback-scoped-columnref: a callback ColumnRef in fn() is not yet supported (#1052)', () => {
		let error: unknown;
		try {
			some(nodes.children, (child) =>
				exists('parent', {
					where: eq('label', fn('upper', child.label!)),
				}),
			);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(NotYetSupportedError);
		expect(error).toMatchObject({
			construct: 'a callback-scoped ColumnRef',
			position: 'expression argument',
			issue: 1052,
			message:
				'a callback-scoped ColumnRef in an expression argument is not supported yet (#1052).',
		});
	});

	it('R2b callback-scoped ColumnRef right: a callback ColumnRef compared as a value is not yet supported (#1052)', () => {
		let error: unknown;
		try {
			some(nodes.children, (child) =>
				exists('parent', { where: eq('label', child.label!) }),
			);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(NotYetSupportedError);
		expect(error).toMatchObject({
			construct: 'a callback-scoped ColumnRef',
			position: 'comparison value',
			issue: 1052,
			message:
				'a callback-scoped ColumnRef in a comparison value is not supported yet (#1052).',
		});
	});

	it('AC41 callback-and-top-level-kept', () => {
		expect(nodeOrm.select('nodes').where(children()).dump().sql).toBe(
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND nodes_exists_0.label = $1)',
		);
		// A callback's own relation, directly in its condition, starts from the
		// related row even when an outer range has the same table.
		expect(
			nodeOrm
				.select('nodes')
				.where(
					some(nodes.children, (c) =>
						some(
							/* Chained relation access is dynamic. */ Reflect.get(
								c,
								'children',
							),
							(g) => eq(g.label!, 'x'),
						),
					),
				)
				.dump().sql,
		).toBe(
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.id = nodes_exists_1.parent_id AND nodes_exists_1.label = $1))',
		);
	});

	it.each(['some', 'every', 'none'] as const)(
		'AC44 unambiguous-body-kept exists %s',
		(mode) => {
			expect(
				writingsOrm
					.select('users')
					.where(exists('writings', { where: replies(mode) }))
					.dump().sql,
			).toBe(
				{
					some: 'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_exists_0.id = comments_exists_1.post_id AND comments_exists_1.body = $1))',
					every:
						'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND NOT (EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_exists_0.id = comments_exists_1.post_id AND (NOT (comments_exists_1.body = $1) OR NOT (comments_exists_1.body IS DISTINCT FROM NULL)))))',
					none: 'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND NOT (EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_exists_0.id = comments_exists_1.post_id AND comments_exists_1.body = $1)))',
				}[mode],
			);
		},
	);

	it('AC44 unambiguous-body-kept existsSubquery and HAVING', () => {
		expect(
			writingsOrm
				.select('users')
				.where(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'posts',
							where: replies(),
						}),
					),
				)
				.dump().sql,
		).toBe(
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_sq WHERE EXISTS (SELECT 1 FROM comments AS comments_exists_0 WHERE posts_sq.id = comments_exists_0.post_id AND comments_exists_0.body = $1))',
		);
		expect(
			writingsOrm
				.select('users')
				.groupBy(['id'])
				.having(exists('writings', { where: replies() }))
				.dump().sql,
		).toBe(
			'SELECT users.* FROM users GROUP BY users.id HAVING EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_exists_0.id = comments_exists_1.post_id AND comments_exists_1.body = $1))',
		);
	});

	it('AC44 qualifier-only-dotted-value-kept', () => {
		expect(
			nodeOrm
				.select('nodes')
				.where(eq('nodes.id', caseWhen(children(), 1).else(2)))
				.dump().sql,
		).toBe(
			'SELECT nodes.* FROM nodes WHERE nodes.id = CASE WHEN EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND nodes_exists_0.label = $1) THEN 1 ELSE 2 END',
		);
	});

	it('AC44 top-level-second-range-kept', () => {
		expect(
			nodeOrm.select('nodes').join('parent').where(children()).dump().sql,
		).toBe(
			'SELECT nodes.* FROM nodes JOIN nodes AS parent ON nodes.parent_id = parent.id WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes.id = nodes_exists_1.parent_id AND nodes_exists_1.label = $1)',
		);
	});

	it('AC44 chained-origin-kept', () => {
		expect(
			writingsOrm
				.select('comments')
				.where(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'users',
							where: some(
								/* Keep the runtime relation path in this test. */ Reflect.get(
									users,
									'writings',
								).replies,
								(r) => eq(r.body!, 'x'),
							),
						}),
					),
				)
				.dump().sql,
		).toBe(
			'SELECT comments.* FROM comments WHERE EXISTS (SELECT 1 FROM users AS users_sq WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users_sq.id = posts_exists_0.author_id AND EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_exists_0.id = comments_exists_1.post_id AND comments_exists_1.body = $1)))',
		);
	});

	it('AC44 cased-schema-model-name-kept', () => {
		expect(
			casedOrm
				.select('accounts')
				.where(
					exists('profiles', {
						where: some(
							/* Keep the runtime relation path in this test. */ Reflect.get(
								casedOrm.tables.userProfiles,
								'notes',
							),
							(n) => eq(n.body!, 'x'),
						),
					}),
				)
				.dump().sql,
		).toBe(
			'SELECT accounts.* FROM accounts WHERE EXISTS (SELECT 1 FROM user_profiles AS "userProfiles_exists_0" WHERE accounts.id = "userProfiles_exists_0".owner_id AND EXISTS (SELECT 1 FROM profile_notes AS "profileNotes_exists_1" WHERE "userProfiles_exists_0".id = "profileNotes_exists_1".profile_id AND "profileNotes_exists_1".body = $1))',
		);
	});

	it('AC45 legacy-route-unambiguous-kept', () => {
		expect(
			writingsOrm
				.select('users')
				.columns([
					'id',
					subquery('posts').select('id').where(replies()).count().asExpr('n'),
				])
				.dump().sql,
		).toBe(
			'SELECT users.id, (SELECT count(*) FROM posts WHERE EXISTS (SELECT 1 FROM comments AS comments_exists_0 WHERE posts.id = comments_exists_0.post_id AND comments_exists_0.body = $1)) AS n FROM users',
		);
		expect(
			writingsOrm
				.select('users')
				.columns([
					'id',
					subquery('users')
						.select('id')
						.where(exists('writings', { where: replies() }))
						.count()
						.asExpr('n'),
				])
				.dump().sql,
		).toBe(
			'SELECT users.id, (SELECT count(*) FROM users AS users_1 WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users_1.id = posts_exists_0.author_id AND EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_exists_0.id = comments_exists_1.post_id AND comments_exists_1.body = $1))) AS n FROM users',
		);
		// A two-hop relation path on the same route traverses both hops (C3).
		expect(
			writingsOrm
				.select('comments')
				.columns([
					subquery('users')
						.where(
							some(
								/* Keep the runtime relation path in this test. */ Reflect.get(
									users,
									'writings',
								).replies,
								(r) => eq(r.body!, 'x'),
							),
						)
						.count()
						.asExpr('n'),
				])
				.dump().sql,
		).toBe(
			'SELECT (SELECT count(*) FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_exists_0.id = comments_exists_1.post_id AND comments_exists_1.body = $1))) AS n FROM comments',
		);
	});

	it('AC11b having-body-quantifier-resolved: a table-rooted quantifier in a dotted HAVING comparison body follows the unambiguous-range rule', () => {
		expect(
			plainOrm
				.select('users')
				.groupBy(['id'])
				.having(
					inSubquery(
						'users.id',
						subquery('posts')
							.select('user_id')
							.where(
								some(
									/* Keep the runtime relation path in this test. */ Reflect.get(
										plainOrm.tables.posts,
										'comments',
									),
									() => and(),
								),
							),
					),
				)
				.dump().sql,
		).toBe(
			'SELECT users.* FROM users GROUP BY users.id HAVING users.id = ANY (SELECT posts_subq_0.user_id FROM posts AS posts_subq_0 WHERE EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_subq_0.id = comments_exists_1.post_id AND true))',
		);
	});

	it('AC45 having-builder-body-kept', () => {
		const body = existsSubquery(
			// An issued builder body is accepted at runtime; its type lacks the
			// SubqueryBuilder shape (#994).
			plainOrm
				.select('posts')
				.columns(['user_id'])
				.where(
					some(
						/* Keep the runtime relation path in this test. */ Reflect.get(
							plainOrm.tables.posts,
							'comments',
						),
						() => and(),
					),
				) as never,
		).subquery;
		expect(
			plainOrm
				.select('users')
				.groupBy(['id'])
				.having(inSubquery('users.id', new SubqueryExpression(body)))
				.dump().sql,
		).toBe(
			'SELECT users.* FROM users GROUP BY users.id HAVING users.id = ANY (SELECT posts_subq_0.user_id FROM posts AS posts_subq_0 WHERE EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_subq_0.id = comments_exists_1.post_id AND true))',
		);
	});
});

describe('A callback-scoped ColumnRef in an ordering, grouping, aggregate or window position (ADR 0011 delivery 3)', () => {
	const scopeDb = schema({
		users: { id: { type: 'integer', primaryKey: true }, name: 'text' },
		posts: {
			id: { type: 'integer', primaryKey: true },
			score: 'integer',
			user_id: ref('users', { as: 'author', inverse: 'posts' }),
		},
	});
	const scopeOrm = createOrm({
		schema: scopeDb,
		adapter: createPgCompileOnlyAdapter({ model: scopeDb.model }),
	});
	const captured = (() => {
		let ref: any;
		some(
			/* Keep the runtime relation path in this test. */ Reflect.get(
				scopeOrm.tables.users,
				'posts',
			),
			(p) => {
				ref = p;
				return eq(p.id!, 1);
			},
		);
		return ref;
	})();

	function expect1052(build: () => unknown, position: string): void {
		let error: unknown;
		try {
			build();
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(NotYetSupportedError);
		expect(error).toMatchObject({
			construct: 'a callback-scoped ColumnRef',
			position,
			issue: 1052,
		});
	}

	it('R1b orderBy callback ColumnRef: a callback ref is refused as a single ordering and in the list form', () => {
		expect1052(
			() => scopeOrm.select('users').orderBy(captured.id).dump(),
			'ORDER BY',
		);
		expect1052(
			() =>
				scopeOrm
					.select('users')
					.orderBy([{ column: captured.id }])
					.dump(),
			'ORDER BY',
		);
	});

	it('R1d window and distinct callback ColumnRef: a callback ref is refused in wSum, partitionBy, window orderBy and distinct', () => {
		expect1052(() => wSum(captured.score), 'window field');
		expect1052(
			() => rowNumber().partitionBy(captured.score),
			'window partition',
		);
		expect1052(() => rowNumber().orderBy(captured.score), 'window order');
		expect1052(() => distinct(captured.score), 'aggregate field');
	});

	it('R1d ownTable callback ColumnRef: a callback ref of the query table is refused in groupBy and count', () => {
		expect1052(
			() => scopeOrm.select('posts').groupBy([captured.score]).dump(),
			'GROUP BY',
		);
		expect1052(
			() => scopeOrm.select('posts').count(captured.score),
			'aggregate field',
		);
	});

	it('R2b aliased refs keep the scope refusal: an aliased callback ref is refused as a column', () => {
		expect1052(
			() =>
				scopeOrm
					.select('users')
					.columns([captured.id.as('post_id')])
					.dump(),
			'expression argument',
		);
	});
});

/**
 * #1014: a typed ref inside a body resolves from the range it came from. Each
 * unit is a call of the spec's case table (`1014-typed-refs-from-origin`, M7)
 * with its expected SQL and parameters.
 */
describe('A typed ref inside a body resolves from its origin range (#1014)', () => {
	const B = schema(nodeTables);
	const D = schema({
		users: { id: { type: 'integer', primaryKey: true }, email: 'text' },
		posts: {
			id: { type: 'integer', primaryKey: true },
			published: 'boolean',
			title: 'text',
			author_id: ref('users', { as: 'author', inverse: 'writings' }),
			editor_id: ref('users', { as: 'editor', inverse: 'edits' }),
		},
		comments: {
			id: { type: 'integer', primaryKey: true },
			body: 'text',
			post_id: ref('posts', { as: 'post', inverse: 'replies' }),
		},
	});
	const S = schema({
		posts: { id: { type: 'integer', primaryKey: true }, title: 'text' },
		comments: {
			id: { type: 'integer', primaryKey: true },
			body: 'text',
			post_id: ref('posts', { as: 'post', inverse: 'replies' }),
		},
	});
	const DF = schema(
		{
			users: { id: { type: 'integer', primaryKey: true }, email: 'text' },
			posts: {
				id: { type: 'integer', primaryKey: true },
				published: 'boolean',
				deleted_at: { type: 'timestamp', nullable: true },
				author_id: ref('users', { as: 'author', inverse: 'writings' }),
			},
			comments: { id: { type: 'integer', primaryKey: true }, body: 'text' },
		},
		undefined,
		{ defaultFilters: { posts: isNull('deleted_at') } },
	);
	const b = createOrm({
		schema: B,
		adapter: createPgCompileOnlyAdapter({ model: B.model }),
	});
	const d = createOrm({
		schema: D,
		adapter: createPgCompileOnlyAdapter({ model: D.model }),
	});
	const s = createOrm({
		schema: S,
		adapter: createPgCompileOnlyAdapter({ model: S.model }),
	});
	const df = createOrm({
		schema: DF,
		adapter: createPgCompileOnlyAdapter({ model: DF.model }),
	});
	// The probes' fixtures are untyped JavaScript; the typed relations are read
	// through these loosely typed handles.
	const nodes: any = b.tables.nodes;
	const users: any = d.tables.users;
	const posts: any = d.tables.posts;
	const U: any = df.tables.users;
	const sTables: any = s.tables;
	const dTables: any = d.tables;
	const SE = SubqueryExpression;
	type Any = any;
	const L = () => eq(nodes.parent.label, 'x');
	const q = () => some(posts.replies, (k: Any) => eq(k.body, 'x'));
	// A callback parameter kept by the callback, then used outside it (O2).
	let saved: any;
	let savedRel: any;
	const sq = some(nodes.children, (k: Any) => {
		saved = k;
		savedRel = k;
		return eq(k.label, 'x');
	});
	const local = () =>
		new SE({
			type: 'select',
			from: 'recent',
			select: { type: 'fields', fields: ['id'] },
			limit: 1,
		} as never).asExpr('v');
	const lb = (where: unknown) =>
		new SE({
			type: 'select',
			from: 'recent',
			select: { type: 'fields', fields: ['id'] },
			where,
			limit: 1,
		} as never).asExpr('v');
	const cte = (query: unknown) =>
		d
			.withCte('recent')
			.fromUnnest({ id: [1, 2] }, { id: 'int4' })
			.query(query as never);
	const aggBody = (filter: unknown) =>
		new SE({
			type: 'select',
			from: 'posts',
			select: {
				type: 'aggregate',
				aggregates: [{ function: 'count', field: '*', filter }],
			},
		} as never).asExpr('n');
	const CASE = () =>
		caseWhen(eq(users.writings.published, true), literal(1)).else(literal(0));
	const leaf = L();
	// An expression object in a typed function argument is refused before any
	// origin check (#1116); R9's cases pass a caseWhen() ExpressionRef there.
	const r9Message =
		'Invalid typed function: an expression is not a typed function argument; build the call with fn(name, ...args)';
	const expectR9 = (build: () => unknown): void => {
		let error: unknown;
		try {
			dumpOf(build);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(InvalidOperationError);
		expect(error).toMatchObject({ message: r9Message });
	};
	type Dumped = { sql: string; params: unknown };
	const dumpOf = (build: () => unknown): Dumped => {
		const built = build() as { dump?: () => Dumped } & Dumped;
		return typeof built.dump === 'function' ? built.dump() : built;
	};
	const expectDump = (
		build: () => unknown,
		sql: string,
		parameters: unknown,
	): void => {
		const dumped = dumpOf(build);
		expect(dumped.sql).toBe(sql);
		expect(dumped.params).toEqual(parameters);
	};

	it('AC1 / exists (A1)', () => {
		expectDump(
			() => b.select('nodes').where(exists('parent', { where: L() })),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $1)',
			['x'],
		);
	});

	it('AC1 / notExists (A3)', () => {
		expectDump(
			() => b.select('nodes').where(notExists('parent', { where: L() })),
			'SELECT nodes.* FROM nodes WHERE NOT (EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $1))',
			['x'],
		);
	});

	it('AC1 / cross-table (A2)', () => {
		expectDump(
			() =>
				d
					.select('users')
					.where(
						exists('writings', { where: eq(users.writings.published, true) }),
					),
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND posts_exists_0.published = $1)',
			[true],
		);
	});

	it('AC1 / quantifier-body (A4)', () => {
		expectDump(
			() =>
				b
					.select('nodes')
					.where(some(nodes.children, () => eq(nodes.children.label, 'x'))),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND nodes_exists_0.label = $1)',
			['x'],
		);
	});

	it('AC1 / every (E8)', () => {
		expectDump(
			() =>
				d
					.select('users')
					.where(
						every(users.writings, () => eq(users.writings.published, true)),
					),
			'SELECT users.* FROM users WHERE NOT (EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND (NOT (posts_exists_0.published = $1) OR NOT (posts_exists_0.published IS DISTINCT FROM NULL))))',
			[true],
		);
	});

	it('AC2 / outer-root (A13)', () => {
		expectDump(
			() => b.select('nodes').where(exists('children', { where: L() })),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes.parent_id = nodes_exists_1.id AND nodes_exists_1.label = $1))',
			['x'],
		);
	});

	it('AC2 / single-range-origin (A16)', () => {
		expectDump(
			() =>
				d
					.select('posts')
					.where(
						exists('author', { where: eq(users.writings.published, true) }),
					),
			'SELECT posts.* FROM posts WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts.author_id = users_exists_0.id AND EXISTS (SELECT 1 FROM posts AS posts_exists_1 WHERE users_exists_0.id = posts_exists_1.author_id AND posts_exists_1.published = $1))',
			[true],
		);
	});

	it('AC2 / include-not-bound (E13)', () => {
		expectDump(
			() =>
				d.select('users').where(
					exists('writings', {
						include: { replies: { join: 'inner' } },
						where: eq(users.writings.replies.body, 'x'),
					}),
				),
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 JOIN comments AS replies ON posts_exists_0.id = replies.post_id WHERE users.id = posts_exists_0.author_id AND EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_exists_0.id = comments_exists_1.post_id AND comments_exists_1.body = $1))',
			['x'],
		);
	});

	it('AC2 / multi-hop-predicate (E16)', () => {
		expectDump(
			() =>
				d.select('users').where(
					exists('writings.replies', {
						where: eq(users.writings.title, 'x'),
					}),
				),
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_exists_0.id = comments_exists_1.post_id AND posts_exists_0.title = $1))',
			['x'],
		);
	});

	it('AC3 / two-bound (A14)', () => {
		expectDump(
			() =>
				b.select('nodes').where(
					exists('parent', {
						where: exists('parent', {
							where: eq(nodes.parent.parent.label, 'x'),
						}),
					}),
				),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_1.label = $1))',
			['x'],
		);
	});

	it('AC3 / bound-then-traversed (A15)', () => {
		expectDump(
			() =>
				d
					.select('users')
					.where(
						exists('writings', { where: eq(users.writings.replies.body, 'x') }),
					),
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_exists_0.id = comments_exists_1.post_id AND comments_exists_1.body = $1))',
			['x'],
		);
	});

	it('AC4 / existsSubquery (A5)', () => {
		expectDump(
			() =>
				b.select('nodes').where(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'nodes',
							where: L(),
						}),
					),
				),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_sq WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes_sq.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $1))',
			['x'],
		);
	});

	it('AC4 / inSubquery (A6)', () => {
		expectDump(
			() =>
				b
					.select('nodes')
					.where(inSubquery('id', subquery('nodes').select('id').where(L()))),
			'SELECT nodes.* FROM nodes WHERE nodes.id = ANY (SELECT nodes_subq_0.id FROM nodes AS nodes_subq_0 WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_subq_0.parent_id = nodes_exists_1.id AND nodes_exists_1.label = $1))',
			['x'],
		);
	});

	it('AC4 / scalar (A7)', () => {
		expectDump(
			() =>
				b
					.select('nodes')
					.columns([
						'id',
						subquery('nodes').select('id').where(L()).count().asExpr('n'),
					]),
			'SELECT nodes.id, (SELECT count(*) FROM nodes AS nodes_1 WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes_1.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $1)) AS n FROM nodes',
			['x'],
		);
	});

	it('AC4 / outer-origin (E9)', () => {
		expectDump(
			() =>
				d.select('users').where(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'comments',
							where: eq(users.writings.published, true),
						}),
					),
				),
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM comments AS comments_sq WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND posts_exists_0.published = $1))',
			[true],
		);
	});

	it('AC4 / chain-across-queries (E10)', () => {
		expectDump(
			() =>
				d.select('users').where(
					exists('writings', {
						where: existsSubquery(
							new SubqueryExpression({
								type: 'select',
								from: 'comments',
								where: eq(users.writings.title, 'x'),
							}),
						),
					}),
				),
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND EXISTS (SELECT 1 FROM comments AS comments_sq WHERE posts_exists_0.title = $1))',
			['x'],
		);
	});

	it('AC4 / notExistsSubquery (Q1)', () => {
		expectDump(
			() =>
				b.select('nodes').where({
					kind: 'notExistsSubquery',
					subquery: { type: 'select', from: 'nodes', where: L() },
				}),
			'SELECT nodes.* FROM nodes WHERE NOT (EXISTS (SELECT 1 FROM nodes AS nodes_sq WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes_sq.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $1)))',
			['x'],
		);
	});

	it('AC4 / scalar-comparison (V1)', () => {
		expectDump(
			() =>
				b.select('nodes').where({
					kind: 'subquery',
					field: 'id',
					operator: 'eq',
					subquery: subquery('nodes')
						.select('id')
						.where(L())
						.build()
						.toIntent(),
				}),
			'SELECT nodes.* FROM nodes WHERE nodes.id = (SELECT nodes_subq_0.id FROM nodes AS nodes_subq_0 WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_subq_0.parent_id = nodes_exists_1.id AND nodes_exists_1.label = $1))',
			['x'],
		);
	});

	it('AC4 / in-rewrite-origin (S1a)', () => {
		expectDump(
			() =>
				b
					.select('nodes')
					.where(
						inSubquery('id', subquery('nodes').select('parent_id').where(L())),
					),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_1.label = $1))',
			['x'],
		);
	});

	it('AC4 / in-rewrite-string-control (S1d)', () => {
		expectDump(
			() =>
				b
					.select('nodes')
					.where(
						inSubquery(
							'id',
							subquery('nodes').select('parent_id').where(eq('label', 'x')),
						),
					),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND nodes_exists_0.label = $1)',
			['x'],
		);
	});

	it('AC4 / local-where-scalar (W1)', () => {
		expectDump(
			() =>
				cte(d.select('posts').where(eq('id', lb(eq(posts.author.email, 'x'))))),
			'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT posts.* FROM posts WHERE posts.id = (SELECT recent.id FROM recent WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts.author_id = users_exists_0.id AND users_exists_0.email = $2) LIMIT 1)',
			[[1, 2], 'x'],
		);
	});

	it('AC4 / local-where-quantifier (W2)', () => {
		expectDump(
			() =>
				cte(
					d
						.select('posts')
						.where(
							eq('id', lb(some(posts.replies, (k: Any) => eq(k.body, 'x')))),
						),
				),
			'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT posts.* FROM posts WHERE posts.id = (SELECT recent.id FROM recent WHERE EXISTS (SELECT 1 FROM comments AS comments_exists_0 WHERE posts.id = comments_exists_0.post_id AND comments_exists_0.body = $2) LIMIT 1)',
			[[1, 2], 'x'],
		);
	});

	it('AC4 / local-where-callback (W3)', () => {
		expectDump(
			() =>
				cte(
					d
						.select('users')
						.where(
							some(users.writings, (p: Any) => eq('id', lb(eq(p.title, 'x')))),
						),
				),
			'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND posts_exists_0.id = (SELECT recent.id FROM recent WHERE posts_exists_0.title = $2 LIMIT 1))',
			[[1, 2], 'x'],
		);
	});

	it('AC4 / local-root-core-resolved (Y1)', () => {
		expectDump(
			() =>
				cte(
					d.select('users').columns([
						caseWhen(
							exists('writings', {
								where: and(
									gt(lb(eq('id', 1)), 0),
									eq(users.writings.published, true),
								),
							}),
							literal(1),
						)
							.else(literal(0))
							.as('c'),
					]),
				),
			'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT CASE WHEN EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND (SELECT recent.id FROM recent WHERE recent.id = $2 LIMIT 1) > $3 AND posts_exists_0.published = $4) THEN 1 ELSE 0 END AS c FROM users',
			[[1, 2], 1, 0, true],
		);
	});

	it('AC4 / local-existsSubquery (E26)', () => {
		expectDump(
			() =>
				d
					.withCte('recent')
					.fromUnnest({ id: [1, 2] }, { id: 'int4' })
					.query(
						d.select('posts').where(
							existsSubquery(
								new SubqueryExpression({
									type: 'select',
									from: 'recent',
									where: eq(posts.author.email, 'x'),
								}),
							),
						),
					),
			'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT posts.* FROM posts WHERE EXISTS (SELECT 1 FROM recent AS recent_sq WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts.author_id = users_exists_0.id AND users_exists_0.email = $2))',
			[[1, 2], 'x'],
		);
	});

	it('AC5 / FILTER (A8)', () => {
		expectDump(
			() =>
				b.select('nodes').columns([
					fn('count', star())
						.filter(exists('parent', { where: L() }))
						.as('n'),
				]),
			'SELECT count(*) FILTER (WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $1)) AS n FROM nodes',
			['x'],
		);
	});

	it('AC5 / CASE (A9)', () => {
		expectDump(
			() =>
				b.select('nodes').columns([
					caseWhen(exists('parent', { where: L() }), literal(1))
						.else(literal(0))
						.as('c'),
				]),
			'SELECT CASE WHEN EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $1) THEN 1 ELSE 0 END AS c FROM nodes',
			['x'],
		);
	});

	it('AC5 / HAVING (A10)', () => {
		expectDump(
			() =>
				b
					.select('nodes')
					.groupBy(['id'])
					.having(exists('parent', { where: L() })),
			'SELECT nodes.* FROM nodes GROUP BY nodes.id HAVING EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $1)',
			['x'],
		);
	});

	it('AC5 / join-on (E14)', () => {
		expectDump(
			() =>
				b.select('nodes').join('nodes', {
					as: 'n2',
					on: and(eq('n2.id', 1), exists('parent', { where: L() })),
				}),
			'SELECT nodes.* FROM nodes JOIN nodes AS n2 ON n2.id = $1 AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $2)',
			[1, 'x'],
		);
	});

	it('AC5 / body-orderBy (E28)', () => {
		expectDump(
			() =>
				b.select('nodes').columns([
					'id',
					new SubqueryExpression({
						type: 'select',
						from: 'nodes',
						select: { type: 'fields', fields: ['id'] },
						orderBy: [
							{
								expression:
									caseWhen(eq(nodes.parent.label, 'x'), literal(1)).else(
										literal(0),
									).intent ??
									caseWhen(eq(nodes.parent.label, 'x'), literal(1)).else(
										literal(0),
									),
								direction: 'asc',
							},
						],
						limit: 1,
					}).asExpr('v'),
				]),
			'SELECT nodes.id, (SELECT nodes_1.id FROM nodes AS nodes_1 ORDER BY CASE WHEN EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes_1.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $1) THEN 1 ELSE 0 END ASC LIMIT 1) AS v FROM nodes',
			['x'],
		);
	});

	it('AC5 / body-aggregate-filter-inner-ref (G3)', () => {
		expectDump(
			() =>
				d.select('users').columns(['id', aggBody(eq(posts.author.email, 'x'))]),
			'SELECT users.id, (SELECT count(*) FILTER (WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts.author_id = users_exists_0.id AND users_exists_0.email = $1)) FROM posts) AS n FROM users',
			['x'],
		);
	});

	it('AC5 / body-aggregate-filter-inner-quantifier (G4)', () => {
		expectDump(
			() =>
				d
					.select('users')
					.columns([
						'id',
						aggBody(some(posts.replies, (r: Any) => eq(r.body, 'x'))),
					]),
			'SELECT users.id, (SELECT count(*) FILTER (WHERE EXISTS (SELECT 1 FROM comments AS comments_exists_0 WHERE posts.id = comments_exists_0.post_id AND comments_exists_0.body = $1)) FROM posts) AS n FROM users',
			['x'],
		);
	});

	it('AC5 / body-call-inner-column (S2b)', () => {
		expectDump(
			() =>
				d.select('users').columns([
					'id',
					d
						.select('posts')
						.columns([
							fn(
								'count',
								caseWhen(eq('published', true), literal(1)).else(literal(null)),
							).as('n'),
						])
						.asExpr('n'),
				]),
			'SELECT users.id, (SELECT count(CASE WHEN posts.published = $1 THEN 1 ELSE NULL END) AS n FROM posts) AS n FROM users',
			[true],
		);
	});

	it('AC5 / body-call-inner-typed (X4)', () => {
		expectDump(
			() =>
				d.select('users').columns([
					'id',
					d
						.select('posts')
						.columns([
							fn(
								'count',
								caseWhen(eq(posts.author.email, 'x'), literal(1)).else(
									literal(null),
								),
							).as('n'),
						])
						.asExpr('n'),
				]),
			'SELECT users.id, (SELECT count(CASE WHEN EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts.author_id = users_exists_0.id AND users_exists_0.email = $1) THEN 1 ELSE NULL END) AS n FROM posts) AS n FROM users',
			['x'],
		);
	});

	it('AC5 / update (A11)', () => {
		expectDump(
			() =>
				d
					.update('users')
					.set({ email: 'e' })
					.where(
						exists('writings', { where: eq(users.writings.published, true) }),
					),
			'UPDATE users SET email = $1 WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND posts_exists_0.published = $2)',
			['e', true],
		);
	});

	it('AC5 / delete (A12)', () => {
		expectDump(
			() =>
				d
					.delete('users')
					.where(
						exists('writings', { where: eq(users.writings.published, true) }),
					),
			'DELETE FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND posts_exists_0.published = $1)',
			[true],
		);
	});

	it('AC5 / batchSet (E23)', () => {
		expectDump(
			() =>
				d
					.update('users')
					.batchSet('id', [{ id: 1, email: 'a' }])
					.where(
						exists('writings', { where: eq(users.writings.published, true) }),
					),
			'UPDATE users SET email = t.email FROM (SELECT pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($3 AS pg_catalog.text[])) AS email) AS t WHERE users.id OPERATOR(pg_catalog.=) t.id AND EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND posts_exists_0.published = $1)',
			[true, [1], ['a']],
		);
	});

	it('AC5 / upsert-guard (E24)', () => {
		expectDump(
			() =>
				d
					.upsert('users')
					.values({ id: 1, email: 'a' })
					.onConflict(['id'])
					.doUpdate(
						{ email: 'b' },
						exists('writings', { where: eq(users.writings.published, true) }),
					),
			'INSERT INTO users (id, email) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET email = $3 WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND posts_exists_0.published = $4)',
			[1, 'a', 'b', true],
		);
	});

	it('AC6 / some (B1)', () => {
		expectDump(
			() =>
				b
					.select('nodes')
					.where(some(nodes.children, (k: Any) => eq(k.parent.label, 'x'))),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_1.label = $1))',
			['x'],
		);
	});

	it('AC6 / every (B2)', () => {
		expectDump(
			() =>
				b
					.select('nodes')
					.where(every(nodes.children, (k: Any) => eq(k.parent.label, 'x'))),
			'SELECT nodes.* FROM nodes WHERE NOT (EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND NOT (EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_1.label = $1))))',
			['x'],
		);
	});

	it('AC6 / none (Q2)', () => {
		expectDump(
			() =>
				b
					.select('nodes')
					.where(none(nodes.children, (k: Any) => eq(k.parent.label, 'x'))),
			'SELECT nodes.* FROM nodes WHERE NOT (EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_1.label = $1)))',
			['x'],
		);
	});

	it('AC6 / nested-bound (B4)', () => {
		expectDump(
			() =>
				b
					.select('nodes')
					.where(
						some(nodes.children, (k: Any) =>
							exists('parent', { where: eq(k.parent.label, 'x') }),
						),
					),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_1.label = $1))',
			['x'],
		);
	});

	it('AC7 / in-exists (D1)', () => {
		expectDump(
			() =>
				b
					.select('nodes')
					.where(
						some(nodes.children, (k: Any) =>
							exists('parent', { where: eq(k.label, 'x') }),
						),
					),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_0.label = $1))',
			['x'],
		);
	});

	it('AC7 / in-quantifier (D2)', () => {
		expectDump(
			() =>
				b
					.select('nodes')
					.where(
						some(nodes.children, (k: Any) =>
							some(k.children, () => eq(k.label, 'x')),
						),
					),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.id = nodes_exists_1.parent_id AND nodes_exists_0.label = $1))',
			['x'],
		);
	});

	it('AC7 / in-notExists (Q3)', () => {
		expectDump(
			() =>
				b
					.select('nodes')
					.where(
						some(nodes.children, (k: Any) =>
							notExists('parent', { where: eq(k.label, 'x') }),
						),
					),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND NOT (EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_0.label = $1)))',
			['x'],
		);
	});

	it('AC7 / in-operand (S1e)', () => {
		expectDump(
			() =>
				b.select('nodes').where(
					some(nodes.children, (k: Any) =>
						exists('parent', {
							where: inSubquery(
								k.id,
								subquery('nodes').select('parent_id').where(eq('label', 'x')),
							),
						}),
					),
				),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_0.id = ANY (SELECT nodes_subq_2.parent_id FROM nodes AS nodes_subq_2 WHERE nodes_subq_2.label = $1)))',
			['x'],
		);
	});

	it('AC7 / in-operand-scalar-body (S1g)', () => {
		expectDump(
			() =>
				d.select('users').where(
					some(users.writings, (p: Any) =>
						gt(
							d
								.select('users')
								.where(inSubquery(p.id, subquery('posts').select('author_id')))
								.count()
								.asExpr('n'),
							0,
						),
					),
				),
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND (SELECT count(*) FROM users AS users_1 WHERE posts_exists_0.id = ANY (SELECT posts_subq_0.author_id FROM posts AS posts_subq_0)) > $1)',
			[0],
		);
	});

	it('AC7 / cross-table (D3)', () => {
		expectDump(
			() =>
				d
					.select('users')
					.where(
						some(users.writings, (p: Any) =>
							some(p.replies, () => eq(p.title, 'x')),
						),
					),
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_exists_0.id = comments_exists_1.post_id AND posts_exists_0.title = $1))',
			['x'],
		);
	});

	it('AC7 / dotted-value-side (E11b)', () => {
		expectDump(
			() =>
				d
					.select('users')
					.where(
						some(users.writings, (p: Any) =>
							eq(posts.id, caseWhen(eq(p.published, true), 1).else(2)),
						),
					),
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND posts_exists_0.id = CASE WHEN posts_exists_0.published = $1 THEN 1 ELSE 2 END)',
			[true],
		);
	});

	it('AC8 / single-range-kept (C1)', () => {
		expectDump(
			() => d.select('users').where(exists('writings', { where: q() })),
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_exists_0.id = comments_exists_1.post_id AND comments_exists_1.body = $1))',
			['x'],
		);
	});

	it('AC8 / subquery-root (C2)', () => {
		expectDump(
			() =>
				d.select('users').where(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'posts',
							where: q(),
						}),
					),
				),
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_sq WHERE EXISTS (SELECT 1 FROM comments AS comments_exists_0 WHERE posts_sq.id = comments_exists_0.post_id AND comments_exists_0.body = $1))',
			['x'],
		);
	});

	it('AC8 / outer-root (C3)', () => {
		expectDump(
			() => d.select('posts').where(exists('author', { where: q() })),
			'SELECT posts.* FROM posts WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts.author_id = users_exists_0.id AND EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts.id = comments_exists_1.post_id AND comments_exists_1.body = $1))',
			['x'],
		);
	});

	it('AC8 / root-wins (C4)', () => {
		expectDump(
			() =>
				b.select('nodes').where(
					exists('parent', {
						where: some(nodes.children, (k: Any) => eq(k.label, 'x')),
					}),
				),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes.id = nodes_exists_1.parent_id AND nodes_exists_1.label = $1))',
			['x'],
		);
	});

	it('AC8 / other-relation (C5)', () => {
		expectDump(
			() =>
				d.select('users').where(
					exists('writings', {
						where: some(users.edits, (p: Any) => eq(p.title, 'x')),
					}),
				),
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND EXISTS (SELECT 1 FROM posts AS posts_exists_1 WHERE users.id = posts_exists_1.editor_id AND posts_exists_1.title = $1))',
			['x'],
		);
	});

	it('AC8 / subquery-shadows (E21)', () => {
		expectDump(
			() =>
				b.select('nodes').where(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'nodes',
							where: some(nodes.children, (k: Any) => eq(k.label, 'x')),
						}),
					),
				),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_sq WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes_sq.id = nodes_exists_0.parent_id AND nodes_exists_0.label = $1))',
			['x'],
		);
	});

	it('AC8 / dotted-value-side (E11a)', () => {
		expectDump(
			() =>
				b.select('nodes').where(
					eq(
						'parent.id',
						caseWhen(
							some(nodes.children, (k: Any) => eq(k.label, 'x')),
							1,
						).else(2),
					),
				),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.id = CASE WHEN EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes.id = nodes_exists_1.parent_id AND nodes_exists_1.label = $1) THEN 1 ELSE 2 END)',
			['x'],
		);
	});

	it('AC8 / having-dotted-body (E12)', () => {
		expectDump(
			() =>
				b
					.select('nodes')
					.groupBy(['id'])
					.having(
						inSubquery(
							'nodes.id',
							subquery('nodes')
								.select('parent_id')
								.where(some(nodes.children, (k: Any) => eq(k.label, 'x'))),
						),
					),
			'SELECT nodes.* FROM nodes GROUP BY nodes.id HAVING nodes.id = ANY (SELECT nodes_subq_0.parent_id FROM nodes AS nodes_subq_0 WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_subq_0.id = nodes_exists_1.parent_id AND nodes_exists_1.label = $1))',
			['x'],
		);
	});

	it('AC9 / across-subquery (V2)', () => {
		expectDump(
			() =>
				b.select('nodes').where(
					some(nodes.children, (k: Any) =>
						existsSubquery(
							new SubqueryExpression({
								type: 'select',
								from: 'nodes',
								where: some(k.children, (g: Any) => eq(g.label, 'x')),
							}),
						),
					),
				),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_sq WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.id = nodes_exists_1.parent_id AND nodes_exists_1.label = $1)))',
			['x'],
		);
	});

	it('AC9 / in-relation-predicate (D4)', () => {
		expectDump(
			() =>
				b.select('nodes').where(
					some(nodes.children, (k: Any) =>
						exists('children', {
							where: some(k.children, (g: Any) => eq(g.label, 'x')),
						}),
					),
				),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.id = nodes_exists_1.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_2 WHERE nodes_exists_0.id = nodes_exists_2.parent_id AND nodes_exists_2.label = $1)))',
			['x'],
		);
	});

	it('AC10 / tableref-leaf-shared (V3)', () => {
		expectDump(
			() =>
				b.select('nodes').where(
					and(
						exists('children', { where: leaf }),
						existsSubquery(
							new SubqueryExpression({
								type: 'select',
								from: 'nodes',
								where: leaf,
							}),
						),
					),
				),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes.parent_id = nodes_exists_1.id AND nodes_exists_1.label = $1)) AND EXISTS (SELECT 1 FROM nodes AS nodes_sq WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_2 WHERE nodes_sq.parent_id = nodes_exists_2.id AND nodes_exists_2.label = $2))',
			['x', 'x'],
		);
	});

	it('AC10 / shared-quantifier (E20)', () => {
		expectDump(
			() => {
				const shared = some(nodes.children, (k: Any) =>
					exists('parent', { where: eq(k.label, 'x') }),
				);
				return b
					.select('nodes')
					.where(and(shared, exists('parent', { where: shared })));
			},
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_0.label = $1)) AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_2 WHERE nodes.parent_id = nodes_exists_2.id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_3 WHERE nodes.id = nodes_exists_3.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_4 WHERE nodes_exists_3.parent_id = nodes_exists_4.id AND nodes_exists_3.label = $2)))',
			['x', 'x'],
		);
	});

	it('AC11 / declared-spelling (N1c)', () => {
		expectDump(
			() =>
				s
					.select('posts')
					.where(
						exists('replies', { where: eq(sTables.posts.replies.body, 'x') }),
					),
			'SELECT posts.* FROM posts WHERE EXISTS (SELECT 1 FROM comments AS comments_exists_0 WHERE posts.id = comments_exists_0.post_id AND comments_exists_0.body = $1)',
			['x'],
		);
	});

	// AC12: every leaf constructor marks a TableRef path with its table, and the
	// leaf inside exists('parent') binds that predicate's target.
	const P = () => nodes.parent.label;
	it.each([
		[
			'AC12 / eq',
			() => eq(P(), 'x'),
			{
				kind: 'comparison',
				field: 'parent.label',
				operator: 'eq',
				value: 'x',
				pathRef: true,
				pathTable: 'nodes',
			},
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $1)',
			['x'],
		],
		[
			'AC12 / like',
			() => like(P(), 'x%'),
			{
				kind: 'like',
				field: 'parent.label',
				pattern: 'x%',
				pathRef: true,
				pathTable: 'nodes',
			},
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label LIKE $1)',
			['x%'],
		],
		[
			'AC12 / inArray',
			() => inArray(P(), ['x', 'y']),
			{
				kind: 'in',
				field: 'parent.label',
				values: ['x', 'y'],
				pathRef: true,
				pathTable: 'nodes',
			},
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label = ANY ($1))',
			[['x', 'y']],
		],
		[
			'AC12 / inSubquery',
			() => inSubquery(P(), subquery('nodes').select('label')),
			{
				kind: 'in',
				field: 'parent.label',
				subquery: {
					type: 'select',
					from: 'nodes',
					select: { type: 'fields', fields: ['label'] },
				},
				pathRef: true,
				pathTable: 'nodes',
			},
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label = ANY (SELECT nodes_subq_1.label FROM nodes AS nodes_subq_1))',
			[],
		],
		[
			'AC12 / any',
			() => any(P(), ['x']),
			{
				kind: 'any',
				field: 'parent.label',
				values: ['x'],
				pathRef: true,
				pathTable: 'nodes',
			},
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label = ANY ($1))',
			[['x']],
		],
		[
			'AC12 / isNull',
			() => isNull(P()),
			{
				kind: 'null',
				field: 'parent.label',
				operator: 'isNull',
				pathRef: true,
				pathTable: 'nodes',
			},
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label IS NULL)',
			[],
		],
		[
			'AC12 / isNotNull',
			() => isNotNull(P()),
			{
				kind: 'null',
				field: 'parent.label',
				operator: 'isNotNull',
				pathRef: true,
				pathTable: 'nodes',
			},
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label IS NOT NULL)',
			[],
		],
	] as const)('%s', (_name, build, payload, sql, params) => {
		expect(build()).toEqual(payload);
		expectDump(
			() => b.select('nodes').where(exists('parent', { where: build() })),
			sql,
			params,
		);
	});

	it('AC12 / chained', () => {
		expect(eq(users.writings.replies.body, 'x')).toEqual({
			kind: 'comparison',
			field: 'writings.replies.body',
			operator: 'eq',
			value: 'x',
			pathRef: true,
			pathTable: 'users',
		});
	});

	it('AC13 / root-where (K1)', () => {
		expectDump(
			() => b.select('nodes').where(L()),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $1)',
			['x'],
		);
	});

	it('AC13 / join-bound-by-name (T2)', () => {
		expectDump(
			() => b.select('nodes').join('parent').where(L()),
			'SELECT nodes.* FROM nodes JOIN nodes AS parent ON nodes.parent_id = parent.id WHERE parent.label = $1',
			['x'],
		);
	});

	it('AC13 / include-where (T4)', () => {
		expectDump(
			() => b.select('nodes').include('parent', { join: 'left', where: L() }),
			'SELECT nodes.*, parent.id AS "parent.id", parent.label AS "parent.label", parent.parent_id AS "parent.parent_id", parent.id AS __dbsp_presence_parent FROM nodes LEFT JOIN nodes AS parent ON nodes.parent_id = parent.id WHERE parent.label = $1',
			['x'],
		);
	});

	it('AC13 / renamed-join (T5)', () => {
		expectDump(
			() =>
				d
					.select('users')
					.join('writings', { as: 'w' })
					.where(eq(users.writings.published, true)),
			'SELECT users.* FROM users JOIN posts AS w ON users.id = w.author_id WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_1 WHERE users.id = posts_exists_1.author_id AND posts_exists_1.published = $1)',
			[true],
		);
	});

	it('AC13 / plain-columns K3 (K3)', () => {
		expectDump(
			() =>
				b
					.select('nodes')
					.where(exists('parent', { where: eq(nodes.label, 'x') })),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $1)',
			['x'],
		);
	});

	it('AC13 / plain-columns K4 (K4)', () => {
		expectDump(
			() =>
				b
					.select('nodes')
					.where(some(nodes.children, (k: Any) => eq(k.label, 'x'))),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND nodes_exists_0.label = $1)',
			['x'],
		);
	});

	it('AC13 / local-callback-direct (S3d)', () => {
		expectDump(
			() =>
				b
					.withCte('recent')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(
						b.select('nodes').columns([
							caseWhen(
								and(
									some(nodes.children, (k: Any) => eq(k.label, 'x')),
									eq('id', local()),
								),
								literal(1),
							)
								.else(literal(0))
								.as('c'),
						]),
					),
			'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT CASE WHEN EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND nodes_exists_0.label = $2) AND nodes.id = (SELECT recent.id FROM recent LIMIT 1) THEN 1 ELSE 0 END AS c FROM nodes',
			[[1], 'x'],
		);
	});

	it('AC13 / callback-in-operand-direct (S1f)', () => {
		expectDump(
			() =>
				b
					.select('nodes')
					.where(
						some(nodes.children, (k: Any) =>
							inSubquery(
								k.id,
								subquery('nodes').select('parent_id').where(eq('label', 'x')),
							),
						),
					),
			'SELECT nodes.* FROM nodes WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND nodes_exists_0.id = ANY (SELECT nodes_subq_1.parent_id FROM nodes AS nodes_subq_1 WHERE nodes_subq_1.label = $1))',
			['x'],
		);
	});

	it('AC16 / filtered-body (P1)', () => {
		expectDump(
			() =>
				df
					.select('users')
					.where(
						existsSubquery(
							df.select('comments').where(eq(U.writings.published, true)),
						),
					),
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM comments AS comments_sq WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND posts_exists_0.deleted_at IS NULL AND posts_exists_0.published = $1))',
			[true],
		);
	});

	it('AC16 / unfiltered-body (P2)', () => {
		expectDump(
			() =>
				df
					.select('users')
					.where(
						existsSubquery(
							df
								.select('comments')
								.withoutDefaultFilters()
								.where(eq(U.writings.published, true)),
						),
					),
			'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM comments AS comments_sq WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND posts_exists_0.published = $1))',
			[true],
		);
	});

	it('R1 / leaf (R1b)', () => {
		expect(() =>
			dumpOf(() =>
				d
					.select('users')
					.join('writings')
					.where(exists('edits', { where: eq(posts.author.email, 'x') })),
			),
		).toThrow(
			new Error(
				"ColumnRef 'author.email' starts at table 'posts', which several ranges in scope read: 'posts_exists_1', 'writings'; use the callback parameter of a quantifier, or write the path from this query's root.",
			),
		);
	});

	it('R1 / quantifier (E2)', () => {
		expect(() =>
			dumpOf(() =>
				d
					.select('users')
					.join('writings')
					.where(exists('edits', { where: q() })),
			),
		).toThrow(
			new Error(
				"RelationRef 'replies' starts at table 'posts', which several ranges in scope read: 'posts_exists_1', 'writings'; use the callback parameter of a quantifier, or write the path from this query's root.",
			),
		);
	});

	it('R2 / no-range (E3)', () => {
		expect(() =>
			dumpOf(() =>
				d
					.select('users')
					.where(
						exists('writings', { where: eq(dTables.comments.post.title, 'x') }),
					),
			),
		).toThrow(
			new Error(
				"ColumnRef 'post.title' starts at table 'comments', which no query in scope reads.",
			),
		);
	});

	it('R3 / leaf-top-level (E1)', () => {
		expect(() =>
			dumpOf(() => b.select('nodes').where(and(sq, eq(saved.label, 'y')))),
		).toThrow(
			new Error(
				"ColumnRef 'label' comes from a quantifier callback parameter and is used outside that callback.",
			),
		);
	});

	it('R3 / leaf-in-body (E1b)', () => {
		expect(() =>
			dumpOf(() =>
				b
					.select('nodes')
					.where(exists('parent', { where: eq(saved.label, 'y') })),
			),
		).toThrow(
			new Error(
				"ColumnRef 'label' comes from a quantifier callback parameter and is used outside that callback.",
			),
		);
	});

	it('R3 / quantifier (R3b)', () => {
		expect(() =>
			dumpOf(() =>
				b.select('nodes').where(
					and(
						sq,
						some(savedRel.children, (g: Any) => eq(g.label, 'y')),
					),
				),
			),
		).toThrow(
			new Error(
				"RelationRef 'children' comes from a quantifier callback parameter and is used outside that callback.",
			),
		);
	});

	it('R3b / in-operand (S1c)', () => {
		expect(() =>
			dumpOf(() =>
				b
					.select('nodes')
					.where(inSubquery(saved.id, subquery('nodes').select('parent_id'))),
			),
		).toThrow(
			new Error(
				"ColumnRef 'id' comes from a quantifier callback parameter and is used outside that callback.",
			),
		);
	});

	it('R4 / no-origin (E18)', () => {
		expect(() =>
			dumpOf(() =>
				b.select('nodes').where(
					exists('parent', {
						where: {
							kind: 'comparison',
							field: 'parent.label',
							operator: 'eq',
							value: 'x',
							pathRef: true,
						},
					}),
				),
			),
		).toThrow(
			new Error(
				"ColumnRef 'parent.label' follows a relation but carries no origin; build it from orm.tables or a quantifier callback parameter.",
			),
		);
	});

	// AC8 / body-leaf: a typed ref from the root inside a scalar body over a CTE
	// (in a projection, a CASE condition, HAVING) resolves from its origin.
	const localBody = (cond: unknown) =>
		new SE({
			type: 'select',
			from: 'recent',
			where: cond,
			select: {
				type: 'expressions',
				columns: [
					{
						kind: 'case',
						when: [{ condition: cond, result: { kind: 'literal', value: 1 } }],
						else: { kind: 'literal', value: 0 },
						as: 'c',
					},
				],
			},
			limit: 1,
		} as never).asExpr('v');
	it.each([
		[
			'L1',
			() =>
				cte(
					d
						.select('posts')
						.columns(['id', localBody(eq(posts.author.email, 'x'))]),
				),
		],
		[
			'L2',
			() =>
				cte(
					d.select('posts').columns([
						caseWhen(gt(localBody(eq(posts.author.email, 'x')), 0), literal(1))
							.else(literal(0))
							.as('c'),
					]),
				),
		],
		[
			'L3',
			() =>
				cte(
					d
						.select('posts')
						.groupBy(['id'])
						.having(gt(localBody(eq(posts.author.email, 'x')), 0)),
				),
		],
	])('AC8 / body-leaf (%s)', (name, build) => {
		const expected: Record<string, { sql: string; params: unknown[] }> = {
			L1: {
				sql: 'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT posts.id, (SELECT CASE WHEN EXISTS (SELECT 1 FROM users AS users_exists_1 WHERE posts.author_id = users_exists_1.id AND users_exists_1.email = $2) THEN 1 ELSE 0 END AS c FROM recent WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts.author_id = users_exists_0.id AND users_exists_0.email = $3) LIMIT 1) AS v FROM posts',
				params: [[1, 2], 'x', 'x'],
			},
			L2: {
				sql: 'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT CASE WHEN (SELECT CASE WHEN EXISTS (SELECT 1 FROM users AS users_exists_1 WHERE posts.author_id = users_exists_1.id AND users_exists_1.email = $2) THEN 1 ELSE 0 END AS c FROM recent WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts.author_id = users_exists_0.id AND users_exists_0.email = $3) LIMIT 1) > $4 THEN 1 ELSE 0 END AS c FROM posts',
				params: [[1, 2], 'x', 'x', 0],
			},
			L3: {
				sql: 'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT posts.* FROM posts GROUP BY posts.id HAVING (SELECT CASE WHEN EXISTS (SELECT 1 FROM users AS users_exists_1 WHERE posts.author_id = users_exists_1.id AND users_exists_1.email = $2) THEN 1 ELSE 0 END AS c FROM recent WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts.author_id = users_exists_0.id AND users_exists_0.email = $3) LIMIT 1) > $4',
				params: [[1, 2], 'x', 'x', 0],
			},
		};
		const want = expected[name];
		if (!want) throw new Error(`no expectation for ${name}`);
		expectDump(build, want.sql, want.params);
	});

	it('AC8 / body-leaf E25 (E25)', () => {
		expectDump(
			() =>
				d
					.withCte('recent')
					.fromUnnest({ id: [1, 2] }, { id: 'int4' })
					.query(
						d.select('posts').columns([
							'id',
							new SubqueryExpression({
								type: 'select',
								from: 'recent',
								where: eq(posts.author.email, 'x'),
								select: {
									type: 'expressions',
									columns: [{ kind: 'literal', value: 1, as: 'c' }],
								},
								limit: 1,
							}).asExpr('v'),
						]),
					),
			'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT posts.id, (SELECT 1 AS c FROM recent WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts.author_id = users_exists_0.id AND users_exists_0.email = $2) LIMIT 1) AS v FROM posts',
			[[1, 2], 'x'],
		);
	});

	it('AC8 / root-sibling-leaf (S3b)', () => {
		expectDump(
			() =>
				b
					.withCte('recent')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(
						b.select('nodes').columns([
							caseWhen(
								and(exists('parent', { where: L() }), eq('id', local())),
								literal(1),
							)
								.else(literal(0))
								.as('c'),
						]),
					),
			'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT CASE WHEN EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $2) AND nodes.id = (SELECT recent.id FROM recent LIMIT 1) THEN 1 ELSE 0 END AS c FROM nodes',
			[[1], 'x'],
		);
	});

	it('R5 / root-sibling-stray-callback (S3a)', () => {
		expect(() =>
			dumpOf(() =>
				b
					.withCte('recent')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(
						b.select('nodes').columns([
							caseWhen(and(eq(saved.label, 'x'), eq('id', local())), literal(1))
								.else(literal(0))
								.as('c'),
						]),
					),
			),
		).toThrow(
			new Error(
				"ColumnRef 'label' comes from a quantifier callback parameter and is used outside that callback.",
			),
		);
	});

	it('AC8 / root-sibling-nested-callback (S3c)', () => {
		expectDump(
			() =>
				b
					.withCte('recent')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(
						b.select('nodes').columns([
							caseWhen(
								and(
									some(nodes.children, (k: Any) =>
										exists('parent', { where: eq(k.label, 'x') }),
									),
									eq('id', local()),
								),
								literal(1),
							)
								.else(literal(0))
								.as('c'),
						]),
					),
			'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT CASE WHEN EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE nodes.id = nodes_exists_0.parent_id AND EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes_exists_0.parent_id = nodes_exists_1.id AND nodes_exists_0.label = $2)) AND nodes.id = (SELECT recent.id FROM recent LIMIT 1) THEN 1 ELSE 0 END AS c FROM nodes',
			[[1], 'x'],
		);
	});

	it('AC8 / root-reduced-typed (Y2)', () => {
		expectDump(
			() =>
				cte(
					d.select('users').columns([
						caseWhen(
							and(
								gt(lb(eq('id', 1)), 0),
								exists('writings', {
									where: eq(users.writings.published, true),
								}),
							),
							literal(1),
						)
							.else(literal(0))
							.as('c'),
					]),
				),
			'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT CASE WHEN (SELECT recent.id FROM recent WHERE recent.id = $2 LIMIT 1) > $3 AND EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0.author_id AND posts_exists_0.published = $4) THEN 1 ELSE 0 END AS c FROM users',
			[[1, 2], 1, 0, true],
		);
	});

	it('AC8 / case-body-quantifier (W4)', () => {
		expectDump(
			() =>
				cte(
					d.select('posts').columns([
						caseWhen(
							gt(lb(some(posts.replies, (k: Any) => eq(k.body, 'x'))), 0),
							literal(1),
						)
							.else(literal(0))
							.as('c'),
					]),
				),
			'WITH recent AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT CASE WHEN (SELECT recent.id FROM recent WHERE EXISTS (SELECT 1 FROM comments AS comments_exists_0 WHERE posts.id = comments_exists_0.post_id AND comments_exists_0.body = $2) LIMIT 1) > $3 THEN 1 ELSE 0 END AS c FROM posts',
			[[1, 2], 'x', 0],
		);
	});

	it('R7 / projection-filter-leaf (G1)', () => {
		expect(() =>
			dumpOf(() =>
				d
					.select('users')
					.columns(['id', aggBody(eq(users.writings.published, true))]),
			),
		).toThrow(
			new Error(
				"ColumnRef 'writings.published' resolves to a row outside this subquery body; in a function argument or FILTER there, SQL would evaluate the call in the enclosing query if it is an aggregate.",
			),
		);
	});

	it('R7 / projection-filter-quantifier (G2)', () => {
		expect(() =>
			dumpOf(() =>
				d
					.select('users')
					.columns([
						'id',
						aggBody(some(users.writings, (p: Any) => eq(p.published, true))),
					]),
			),
		).toThrow(
			new Error(
				"RelationRef 'writings' resolves to a row outside this subquery body; in a function argument or FILTER there, SQL would evaluate the call in the enclosing query if it is an aggregate.",
			),
		);
	});

	it('R7 / call-argument (S2a)', () => {
		expect(() =>
			dumpOf(() =>
				d.select('users').columns([
					'id',
					d
						.select('posts')
						.columns([
							fn(
								'count',
								caseWhen(eq(users.writings.published, true), literal(1)).else(
									literal(null),
								),
							).as('n'),
						])
						.asExpr('n'),
				]),
			),
		).toThrow(
			new Error(
				"ColumnRef 'writings.published' resolves to a row outside this subquery body; in a function argument or FILTER there, SQL would evaluate the call in the enclosing query if it is an aggregate.",
			),
		);
	});

	it('R7 / fn-filter (S2c)', () => {
		expect(() =>
			dumpOf(() =>
				d.select('users').columns([
					'id',
					d
						.select('posts')
						.columns([
							fn('count', star())
								.filter(eq(users.writings.published, true))
								.as('n'),
						])
						.asExpr('n'),
				]),
			),
		).toThrow(
			new Error(
				"ColumnRef 'writings.published' resolves to a row outside this subquery body; in a function argument or FILTER there, SQL would evaluate the call in the enclosing query if it is an aggregate.",
			),
		);
	});

	it('R7 / mixed-filter (S2d)', () => {
		expect(() =>
			dumpOf(() =>
				d.select('users').columns([
					'id',
					d
						.select('posts')
						.columns([
							fn('count', star())
								.filter(
									and(
										eq('published', true),
										eq(users.writings.published, true),
									),
								)
								.as('n'),
						])
						.asExpr('n'),
				]),
			),
		).toThrow(
			new Error(
				"ColumnRef 'writings.published' resolves to a row outside this subquery body; in a function argument or FILTER there, SQL would evaluate the call in the enclosing query if it is an aggregate.",
			),
		);
	});

	it('R7 / aggregate-extra-argument (X2)', () => {
		expect(() =>
			dumpOf(() =>
				d.select('users').columns([
					'id',
					d
						.select('posts')
						.columns([
							new ExpressionRef({
								kind: 'aggregate',
								function: 'string_agg',
								field: 'title',
								extraArgs: [CASE()],
							}).as('v'),
						])
						.asExpr('v'),
				]),
			),
		).toThrow(
			new Error(
				"ColumnRef 'writings.published' resolves to a row outside this subquery body; in a function argument or FILTER there, SQL would evaluate the call in the enclosing query if it is an aggregate.",
			),
		);
	});

	it('R7 / callback (S2e)', () => {
		expect(() =>
			dumpOf(() =>
				d.select('users').where(
					some(users.writings, (p: Any) =>
						gt(
							d
								.select('comments')
								.columns([
									fn('count', star()).filter(eq(p.published, true)).as('n'),
								])
								.asExpr('n'),
							0,
						),
					),
				),
			),
		).toThrow(
			new Error(
				"ColumnRef 'published' resolves to a row outside this subquery body; in a function argument or FILTER there, SQL would evaluate the call in the enclosing query if it is an aggregate.",
			),
		);
	});

	it('R9 / body-outer-anchor (X1)', () => {
		expectR9(() =>
			d.select('users').columns([
				'id',
				d
					.select('posts')
					.columns([
						new ExpressionRef({
							kind: 'function',
							name: 'coalesce',
							args: [CASE()],
						}).as('v'),
					])
					.limit(1)
					.asExpr('v'),
			]),
		);
	});

	it('R9 / body-inner-anchor (X3)', () => {
		expectR9(() =>
			d.select('users').columns([
				'id',
				d
					.select('posts')
					.columns([
						new ExpressionRef({
							kind: 'function',
							name: 'coalesce',
							args: [
								caseWhen(eq(posts.author.email, 'x'), literal(1)).else(
									literal(0),
								),
							],
						}).as('v'),
					])
					.limit(1)
					.asExpr('v'),
			]),
		);
	});

	it('R9 / statement-body-path (X5)', () => {
		expectR9(() =>
			d.select('users').columns([
				new ExpressionRef({
					kind: 'function',
					name: 'coalesce',
					args: [
						caseWhen(
							exists('writings', {
								where: eq(users.writings.published, true),
							}),
							literal(1),
						).else(literal(0)),
					],
				}).as('v'),
			]),
		);
	});
	it('R6 / value-and-fn (E27)', () => {
		let error: unknown;
		try {
			b.select('nodes').where(
				some(nodes.children, (k: Any) =>
					some(nodes.children, (g: Any) => eq(g.label, k.label)),
				),
			);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(NotYetSupportedError);
		expect(error).toMatchObject({
			issue: 1052,
			message:
				'a callback-scoped ColumnRef in a comparison value is not supported yet (#1052).',
		});
	});

	// Review regressions: an include's where starts O1 at the statement root, an
	// intermediate hop is a range of its predicate for O8, a HAVING aggregate's
	// extra arguments are call arguments, and the plan decides an anchored
	// quantifier from its origin table.
	const BI = schema({
		...nodeTables,
		items: { id: { type: 'integer', primaryKey: true } },
	});
	const bi = createOrm({
		schema: BI,
		adapter: createPgCompileOnlyAdapter({ model: BI.model }),
	});
	const bn: Any = bi.tables.nodes;
	it('O1 include-where body starts at the statement root', () => {
		expectDump(
			() =>
				bi.select('nodes').include('parent', {
					join: 'left',
					where: existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'items',
							where: eq(bn.parent.label, 'x'),
						}),
					),
				}),
			'SELECT nodes.*, parent.id AS "parent.id", parent.label AS "parent.label", parent.parent_id AS "parent.parent_id", parent.id AS __dbsp_presence_parent FROM nodes LEFT JOIN nodes AS parent ON nodes.parent_id = parent.id WHERE EXISTS (SELECT 1 FROM items AS items_sq WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_1 WHERE nodes.parent_id = nodes_exists_1.id AND nodes_exists_1.label = $1))',
			['x'],
		);
	});
	const commentsBody = (filter: unknown) =>
		d
			.select('comments')
			.columns([
				fn('count', star())
					.filter(filter as never)
					.as('n'),
			])
			.asExpr('n');
	it.each([
		[
			'leaf in FILTER',
			() => commentsBody(eq(users.writings.title, 'x')),
			"ColumnRef 'writings.title'",
		],
		[
			'leaf in a count argument',
			() =>
				d
					.select('comments')
					.columns([
						fn(
							'count',
							caseWhen(eq(users.writings.title, 'x'), literal(1)).else(
								literal(null),
							),
						).as('n'),
					])
					.asExpr('n'),
			"ColumnRef 'writings.title'",
		],
		[
			'quantifier in FILTER',
			() =>
				commentsBody(some(users.writings.replies, (k: Any) => eq(k.body, 'x'))),
			"RelationRef 'writings.replies'",
		],
	])(
		'O8 an intermediate-hop anchor is outside the body (%s)',
		(_name, body, written) => {
			expect(() =>
				dumpOf(() =>
					d
						.select('users')
						.where(exists('writings.replies', { where: gt(body(), 0) })),
				),
			).toThrow(
				new Error(
					`${written} resolves to a row outside this subquery body; in a function argument or FILTER there, SQL would evaluate the call in the enclosing query if it is an aggregate.`,
				),
			);
		},
	);
	it('O8 a HAVING aggregate extra argument is a call argument', () => {
		const agg = new ExpressionRef({
			kind: 'aggregate',
			function: 'string_agg',
			field: 'title',
			extraArgs: [
				caseWhen(eq(users.writings.published, true), literal(',')).else(
					literal(';'),
				),
			],
		} as never);
		expect(() =>
			dumpOf(() =>
				d.select('users').columns([
					d
						.select('posts')
						.columns([fn('count', star()).as('n')])
						.having(eq(agg, 'x'))
						.asExpr('v'),
				]),
			),
		).toThrow(
			new Error(
				"ColumnRef 'writings.published' resolves to a row outside this subquery body; in a function argument or FILTER there, SQL would evaluate the call in the enclosing query if it is an aggregate.",
			),
		);
	});
	type Planned = {
		plan?: {
			warnings: readonly { message: string }[];
			decisions: readonly {
				type: string;
				context: { sourceTable?: string; relation?: string };
			}[];
		};
	};
	const decided = (build: () => unknown) => {
		const plan = (dumpOf(build) as unknown as Planned).plan!;
		return {
			warnings: plan.warnings.map((w) => w.message),
			decisions: plan.decisions
				.filter((x) => x.type === 'filter-strategy')
				.map((x) => `${x.context.sourceTable}.${x.context.relation}`),
		};
	};
	it.each([
		[
			'table-rooted quantifier read from the outer root (C3)',
			() => d.select('posts').where(exists('author', { where: q() })),
			['posts.author', 'posts.replies'],
		],
		[
			'table-rooted quantifier read from the statement root (C5)',
			() =>
				d.select('users').where(
					exists('writings', {
						where: some(users.edits, (p: Any) => eq(p.title, 'x')),
					}),
				),
			['users.writings', 'users.edits'],
		],
		[
			'callback relation in a nested predicate',
			() =>
				d.select('users').where(
					some(users.writings, (p: Any) =>
						exists('author', {
							where: some(p.replies, (k: Any) => eq(k.body, 'x')),
						}),
					),
				),
			['users.writings', 'posts.author', 'posts.replies'],
		],
	])(
		'the plan decides an anchored quantifier from its origin table (%s)',
		(_name, build, decisions) => {
			expect(decided(build)).toEqual({ warnings: [], decisions });
		},
	);
});

describe('a column named like a member of the table reference (#1703, #1707)', () => {
	type Any = any;
	const db = schema({
		departments: {
			id: { type: 'integer', primaryKey: true },
			toString: 'text',
			constructor: 'text',
			_type: 'text',
		},
		employees: {
			id: { type: 'integer', primaryKey: true },
			department_id: ref('departments', {
				as: 'department',
				inverse: { name: 'staff', many: true },
			}),
			toString: 'text',
			constructor: 'text',
			_type: 'text',
		},
	} as Any) as Any;
	const orm = createOrm({
		schema: db,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
	}) as Any;
	const { departments, employees } = orm.tables;

	it.each([
		['toString', '"toString"'],
		['constructor', 'constructor'],
		['_type', '_type'],
	])('compiles %s from a table, a relation and a callback', (name, sql) => {
		const read = (root: string, condition: Any) => {
			const dump = orm.select(root).where(condition).dump();
			return [dump.sql, dump.params];
		};
		const related = `SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM departments AS departments_exists_0 WHERE employees.department_id = departments_exists_0.id AND departments_exists_0.${sql} = $1)`;
		expect([
			read('departments', eq(departments[name], 'x')),
			read('departments', eq(db.tables.departments[name], 'x')),
			read('employees', eq(employees.department[name], 'x')),
			read(
				'departments',
				some(departments.staff, (e: Any) => {
					expect(Object.keys(e)).toContain(name);
					return eq(e[name], 'x');
				}),
			),
		]).toStrictEqual([
			[
				`SELECT departments.* FROM departments WHERE departments.${sql} = $1`,
				['x'],
			],
			[
				`SELECT departments.* FROM departments WHERE departments.${sql} = $1`,
				['x'],
			],
			[related, ['x']],
			[
				`SELECT departments.* FROM departments WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE departments.id = employees_exists_0.department_id AND employees_exists_0.${sql} = $1)`,
				['x'],
			],
		]);
	});

	it('keeps the columns of two schemas with the same table name apart', () => {
		const columns = ['city', 'floor'].map((column) => {
			const own = schema({
				sites: { id: { type: 'integer', primaryKey: true }, [column]: 'text' },
			}) as Any;
			const view = createOrm({
				schema: own,
				adapter: createPgCompileOnlyAdapter({ model: own.model }),
			}) as Any;
			return Object.keys(view.tables.sites).filter((key) =>
				['city', 'floor'].includes(key),
			);
		});
		expect(columns).toEqual([['city'], ['floor']]);
	});

	it.each([
		['test', [['[adapter-pgsql] ⚠️ Raw SQL expression used: now()']]],
		['production', []],
	])('warns for raw SQL outside production: %s', (environment, expected) => {
		const warn = vi.fn();
		const output = vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.stubEnv('NODE_ENV', environment);
		setLogger({ warn });
		try {
			createOrm({
				schema: db,
				adapter: createPgCompileOnlyAdapter({ model: db.model }),
			})
				.select('departments')
				.columns([raw('now()', 'at')])
				.dump();
			expect(output).not.toHaveBeenCalled();
		} finally {
			resetLogger();
			vi.unstubAllEnvs();
			output.mockRestore();
		}
		expect(warn.mock.calls).toEqual(expected);
	});

	it('writes no raw SQL warning under silentLogger', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.stubEnv('NODE_ENV', 'test');
		setLogger(silentLogger);
		try {
			createOrm({
				schema: db,
				adapter: createPgCompileOnlyAdapter({ model: db.model }),
			})
				.select('departments')
				.columns([raw('now()', 'at')])
				.dump();
			expect(warn).not.toHaveBeenCalled();
		} finally {
			resetLogger();
			vi.unstubAllEnvs();
			warn.mockRestore();
		}
	});
});

/** Every level of a recursive role, in SQL (#1706); rows are in tests/e2e/recursive-role-conditions.test.ts. */
type Any = any;
describe('a condition on a recursive role reads every level (#1706)', () => {
	const staffTables = {
		departments: { id: { type: 'integer', primaryKey: true }, name: 'text' },
		employees: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			active: 'boolean',
			starts: 'integer',
			ends: 'integer',
			span: { type: 'int4range', nullable: true },
			department_id: ref('departments', { nullable: true, as: 'department' }),
			manager_id: ref('employees', {
				nullable: true,
				roles: {
					parent: 'manager',
					children: 'reports',
					ancestors: 'chain',
					descendants: 'allReports',
				},
			}),
		},
	} as const;
	const people = {
		people: {
			id: { type: 'integer', primaryKey: true },
			ancestors: 'text',
			parent_id: ref('people', {
				nullable: true,
				roles: { parent: 'parent', children: 'children' },
			}),
		},
	} as const;
	const make = (tables: Any, defaultFilters?: Any): Any => {
		const db = schema(
			tables,
			undefined,
			defaultFilters && { defaultFilters },
		) as Any;
		return createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter({ model: db.model }),
		});
	};
	const o = make(staffTables);
	const active = make(staffTables, { employees: eq('active', true) as Any });
	const named = make(people);
	const LONG = 'employees_of_every_department_and_office_in_the_whole_company';
	const longNamed = make({
		[LONG]: {
			id: { type: 'integer', primaryKey: true },
			parent_id: ref(LONG, {
				nullable: true,
				roles: { parent: 'parent', children: 'children' },
			}),
		},
	});
	const e = o.tables.employees;
	const all = (where: Any, from = o) => from.select('employees').where(where);
	const below = (id: number) => exists('allReports', { where: eq('id', id) });
	const FORMS = ['one-level', 'recursive-set', 'recursive-per-row'];
	const read = (build: () => Any) => {
		const dump = build().dump();
		return {
			sql: dump.sql,
			params: dump.params,
			forms: (dump.plan?.decisions ?? [])
				.filter(
					(d: Any) => d.type === 'filter-strategy' && FORMS.includes(d.choice),
				)
				.map((d: Any) => d.choice),
		};
	};

	it.each([
		[
			'A1: some() on the descendants',
			() => all(some(e.allReports, (r: Any) => eq(r.id, 3))),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[3],
			['recursive-set'],
		],
		[
			'A2: some() on the ancestors',
			() => all(some(e.chain, (r: Any) => eq(r.id, 1))),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.manager_id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.manager_id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[1],
			['recursive-set'],
		],
		[
			'A4: every() negates the condition',
			() => all(every(e.allReports, (r: Any) => eq(r.name, 'x'))),
			'SELECT employees.* FROM employees WHERE NOT (EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND (NOT (employees_exists_0.name = $1) OR NOT (employees_exists_0.name IS DISTINCT FROM NULL)) UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id))',
			['x'],
			['recursive-set'],
		],
		[
			'A5: none()',
			() => all(none(e.allReports, (r: Any) => eq(r.id, 3))),
			'SELECT employees.* FROM employees WHERE NOT (EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id))',
			[3],
			['recursive-set'],
		],
		[
			'A6: exists() with a condition',
			() => all(below(3)),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[3],
			['recursive-set'],
		],
		[
			'A6: notExists() with a condition',
			() => all(notExists('allReports', { where: eq('id', 3) })),
			'SELECT employees.* FROM employees WHERE NOT (EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id))',
			[3],
			['recursive-set'],
		],
		[
			'A6: a dotted column',
			() => all(eq('allReports.id', 3)),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[3],
			['recursive-set'],
		],
		[
			'A6: a column reference',
			() => all(eq(e.allReports.id, 3)),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[3],
			['recursive-set'],
		],
		[
			'A6: a joined range keeps its reading',
			() =>
				o
					.select('employees')
					.columns(['id'])
					.join('reports', { as: 'allReports' })
					.where(eq('allReports.id', 3)),
			'SELECT employees.id FROM employees JOIN employees AS "allReports" ON employees.id = "allReports".manager_id WHERE "allReports".id = $1',
			[3],
			[],
		],
		[
			'A7: an NQL condition',
			() => o.nql(['employees | where some(allReports, id = 3)']),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[3],
			['recursive-set'],
		],
		[
			'A8: an update',
			() => o.update('employees').set({ name: 'x' }).where(below(3)),
			'UPDATE employees SET name = $1 WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $2 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			['x', 3],
			[],
		],
		[
			'A8: a delete',
			() => o.delete('employees').where(below(3)),
			'DELETE FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[3],
			[],
		],
		[
			'A8: a delete, with a default filter',
			() => active.delete('employees').where(below(3)),
			'DELETE FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[3],
			[],
		],
		[
			'A8: a delete guarded by a filtered body',
			() =>
				o
					.delete('employees')
					.where(
						existsSubquery(
							active.select('employees').where(and(eq('id', 1), below(3))),
						),
					),
			'DELETE FROM employees WHERE EXISTS (SELECT 1 FROM employees AS employees_sq WHERE employees_sq.id = $1 AND EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.active = $3 AND employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $2 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.active = $4 AND employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees_sq.id AND employees_exists_0_walk.key IS DISTINCT FROM employees_sq.id) AND employees_sq.active = $5)',
			[1, 3, true, true, true],
			[],
		],
		[
			'A10: a default filter applies at every level, pairs',
			() => all(below(3), active),
			'SELECT employees.* FROM employees WHERE employees.active = $1 AND EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.active = $3 AND employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $2 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.active = $4 AND employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[true, 3, true, true],
			['recursive-set'],
		],
		[
			'A10: a default filter applies at every level, per row',
			() =>
				all(
					exists('allReports', { where: eq('id', outerRef('starts')) }),
					active,
				),
			'SELECT employees.* FROM employees WHERE employees.active = $1 AND EXISTS (WITH RECURSIVE employees_exists_0_walk(link, key, hit) AS (SELECT employees.id, employees.id, false UNION SELECT employees_exists_0.id, employees_exists_0.id, employees_exists_0.id = employees.starts FROM employees_exists_0_walk JOIN employees AS employees_exists_0 ON employees_exists_0.manager_id = employees_exists_0_walk.link WHERE employees_exists_0.active = $2 AND employees_exists_0.id IS DISTINCT FROM NULL) SELECT 1 FROM employees_exists_0_walk WHERE employees_exists_0_walk.hit AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[true, true],
			['recursive-per-row'],
		],
		[
			'A11: a segment after the role',
			() => all(eq('allReports.department.name', 'x')),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND EXISTS (SELECT 1 FROM departments AS departments_exists_1 WHERE employees_exists_0.department_id = departments_exists_1.id AND departments_exists_1.name = $1) UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			['x'],
			['recursive-set'],
		],
		[
			'A11: a segment before the role',
			() => all(eq('reports.allReports.id', 4)),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE employees.id = employees_exists_0.manager_id AND EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_1_walk(key, link) AS (SELECT employees_exists_1.id, employees_exists_1.manager_id FROM employees AS employees_exists_1 WHERE employees_exists_1.id IS DISTINCT FROM NULL AND employees_exists_1.id = $1 UNION SELECT employees_exists_1_walk.key, employees_exists_1_step.manager_id FROM employees_exists_1_walk JOIN employees AS employees_exists_1_step ON employees_exists_1_step.id = employees_exists_1_walk.link WHERE employees_exists_1_step.id IS DISTINCT FROM NULL) SELECT employees_exists_1_walk.* FROM employees_exists_1_walk) AS employees_exists_1_walk WHERE employees_exists_1_walk.link = employees_exists_0.id AND employees_exists_1_walk.key IS DISTINCT FROM employees_exists_0.id))',
			[4],
			['recursive-set'],
		],
		[
			'A11: two roles in one path',
			() => all(exists('allReports.chain', { where: eq('id', 1) })),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_1_walk(key, link) AS (SELECT employees_exists_1.id, employees_exists_1.id FROM employees AS employees_exists_1 WHERE employees_exists_1.id IS DISTINCT FROM NULL AND employees_exists_1.id = $1 UNION SELECT employees_exists_1_walk.key, employees_exists_1_step.id FROM employees_exists_1_walk JOIN employees AS employees_exists_1_step ON employees_exists_1_step.manager_id = employees_exists_1_walk.link WHERE employees_exists_1_step.id IS DISTINCT FROM NULL) SELECT employees_exists_1_walk.* FROM employees_exists_1_walk) AS employees_exists_1_walk WHERE employees_exists_1_walk.link = employees_exists_0.manager_id AND employees_exists_1_walk.key IS DISTINCT FROM employees_exists_0.id) UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[1],
			['recursive-set', 'recursive-set'],
		],
		[
			'A12: exists() without a condition',
			() => all(exists('allReports')),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE employees.id = employees_exists_0.manager_id AND employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id IS DISTINCT FROM employees.id)',
			[],
			['one-level'],
		],
		[
			'A12: notExists() without a condition',
			() => all(notExists('chain')),
			'SELECT employees.* FROM employees WHERE NOT (EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE employees.manager_id = employees_exists_0.id AND employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id IS DISTINCT FROM employees.id))',
			[],
			['one-level'],
		],
		[
			'A12: some() with an empty and()',
			() => all(some(e.allReports, () => and())),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE employees.id = employees_exists_0.manager_id AND employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id IS DISTINCT FROM employees.id AND true)',
			[],
			['one-level'],
		],
		[
			'A12: none() with an empty and()',
			() => all(none(e.allReports, () => and())),
			'SELECT employees.* FROM employees WHERE NOT (EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE employees.id = employees_exists_0.manager_id AND employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id IS DISTINCT FROM employees.id AND true))',
			[],
			['one-level'],
		],
		[
			'A12: every() with an empty and()',
			() => all(every(e.allReports, () => and())),
			'SELECT employees.* FROM employees WHERE true',
			[],
			[],
		],
		[
			'A12: an and() that holds only empty ones',
			() => all(exists('allReports', { where: and(and(), and()) })),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE employees.id = employees_exists_0.manager_id AND employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id IS DISTINCT FROM employees.id AND true AND true)',
			[],
			['one-level'],
		],
		[
			'A11: a segment after the role, without a condition',
			() => all(exists('allReports.department')),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND EXISTS (SELECT 1 FROM departments AS departments_exists_1 WHERE employees_exists_0.department_id = departments_exists_1.id) UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[],
			['recursive-set'],
		],
		[
			'A16: a relation of the reached row, tested on its own columns',
			() =>
				all(
					exists('allReports', {
						where: exists('department', { where: eq('name', 'x') }),
					}),
				),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND EXISTS (SELECT 1 FROM departments AS departments_exists_1 WHERE employees_exists_0.department_id = departments_exists_1.id AND departments_exists_1.name = $1) UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			['x'],
			['recursive-set'],
		],
		[
			'A13: a schema scope names every table, pairs',
			() => all(below(3), o.withSchema('hr')),
			'SELECT employees.* FROM hr.employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM hr.employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN hr.employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[3],
			['recursive-set'],
		],
		[
			'A13: a schema scope names every table, per row',
			() =>
				all(
					exists('allReports', { where: eq('name', outerRef('name')) }),
					o.withSchema('hr'),
				),
			'SELECT employees.* FROM hr.employees WHERE EXISTS (WITH RECURSIVE employees_exists_0_walk(link, key, hit) AS (SELECT employees.id, employees.id, false UNION SELECT employees_exists_0.id, employees_exists_0.id, employees_exists_0.name = employees.name FROM employees_exists_0_walk JOIN hr.employees AS employees_exists_0 ON employees_exists_0.manager_id = employees_exists_0_walk.link WHERE employees_exists_0.id IS DISTINCT FROM NULL) SELECT 1 FROM employees_exists_0_walk WHERE employees_exists_0_walk.hit AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[],
			['recursive-per-row'],
		],
		[
			'A13: a visible CTE of the table name is walked',
			() =>
				o
					.withSchema('hr')
					.withCte('employees')
					.fromUnnest(
						{ id: [1, 2], manager_id: [null, 1] },
						{ id: 'int4', manager_id: 'int4' },
					)
					.query((from: Any) =>
						from.select('employees').columns(['id']).where(below(2)),
					),
			"WITH employees AS (SELECT t.id AS id, t.manager_id AS manager_id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS manager_id WHERE CASE WHEN NOT ((CAST($2 AS int4[]))[1] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('fromUnnest employees: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($2 AS int4[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS t) SELECT employees.id FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $3 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)",
			[[1, 2], [null, 1], 2],
			[],
		],
		[
			'A15: a condition that reads the starting row',
			() => all(exists('allReports', { where: eq('name', outerRef('name')) })),
			'SELECT employees.* FROM employees WHERE EXISTS (WITH RECURSIVE employees_exists_0_walk(link, key, hit) AS (SELECT employees.id, employees.id, false UNION SELECT employees_exists_0.id, employees_exists_0.id, employees_exists_0.name = employees.name FROM employees_exists_0_walk JOIN employees AS employees_exists_0 ON employees_exists_0.manager_id = employees_exists_0_walk.link WHERE employees_exists_0.id IS DISTINCT FROM NULL) SELECT 1 FROM employees_exists_0_walk WHERE employees_exists_0_walk.hit AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[],
			['recursive-per-row'],
		],
		[
			'A17: a scalar subquery',
			() =>
				all(
					exists('allReports', {
						where: eq('id', subquery('departments').max('id')),
					}),
				),
			'SELECT employees.* FROM employees WHERE EXISTS (WITH RECURSIVE employees_exists_0_walk(link, key, hit) AS (SELECT employees.id, employees.id, false UNION SELECT employees_exists_0.id, employees_exists_0.id, employees_exists_0.id = (SELECT max(departments.id) FROM departments) FROM employees_exists_0_walk JOIN employees AS employees_exists_0 ON employees_exists_0.manager_id = employees_exists_0_walk.link WHERE employees_exists_0.id IS DISTINCT FROM NULL) SELECT 1 FROM employees_exists_0_walk WHERE employees_exists_0_walk.hit AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[],
			['recursive-per-row'],
		],
		[
			'A17: a function call',
			() =>
				all(
					exists('allReports', {
						where: eq(fn('lower', exprRef('name')), 'x') as Any,
					}),
				),
			'SELECT employees.* FROM employees WHERE EXISTS (WITH RECURSIVE employees_exists_0_walk(link, key, hit) AS (SELECT employees.id, employees.id, false UNION SELECT employees_exists_0.id, employees_exists_0.id, lower(employees_exists_0.name) = $1 FROM employees_exists_0_walk JOIN employees AS employees_exists_0 ON employees_exists_0.manager_id = employees_exists_0_walk.link WHERE employees_exists_0.id IS DISTINCT FROM NULL) SELECT 1 FROM employees_exists_0_walk WHERE employees_exists_0_walk.hit AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			['x'],
			['recursive-per-row'],
		],
		[
			'A17: a range that contains a value',
			() => all(exists('allReports', { where: rangeContains('span', 3) })),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND CASE WHEN false THEN pg_catalog.array_position(ARRAY[pg_catalog.lower(employees_exists_0.span)], $1) IS NULL ELSE employees_exists_0.span @> $1 END UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[3],
			['recursive-set'],
		],
		[
			'A17: a range built from two columns',
			() =>
				all(
					exists('allReports', {
						where: rangeOverlaps('span', {
							lower: exprRef('starts'),
							upper: exprRef('ends'),
						} as Any) as Any,
					}),
				),
			"SELECT employees.* FROM employees WHERE EXISTS (WITH RECURSIVE employees_exists_0_walk(link, key, hit) AS (SELECT employees.id, employees.id, false UNION SELECT employees_exists_0.id, employees_exists_0.id, employees_exists_0.span && int4range(employees_exists_0.starts, employees_exists_0.ends, '[)') FROM employees_exists_0_walk JOIN employees AS employees_exists_0 ON employees_exists_0.manager_id = employees_exists_0_walk.link WHERE employees_exists_0.id IS DISTINCT FROM NULL) SELECT 1 FROM employees_exists_0_walk WHERE employees_exists_0_walk.hit AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)",
			[],
			['recursive-per-row'],
		],
		[
			'A17: a function call in the default filter',
			() =>
				all(
					below(3),
					make(staffTables, {
						employees: eq(fn('lower', exprRef('name')), 'x') as Any,
					}),
				),
			'SELECT employees.* FROM employees WHERE lower(employees.name) = $1 AND EXISTS (WITH RECURSIVE employees_exists_0_walk(link, key, hit) AS (SELECT employees.id, employees.id, false UNION SELECT employees_exists_0.id, employees_exists_0.id, employees_exists_0.id = $2 FROM employees_exists_0_walk JOIN employees AS employees_exists_0 ON employees_exists_0.manager_id = employees_exists_0_walk.link WHERE lower(employees_exists_0.name) = $3 AND employees_exists_0.id IS DISTINCT FROM NULL) SELECT 1 FROM employees_exists_0_walk WHERE employees_exists_0_walk.hit AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			['x', 3, 'x'],
			['recursive-per-row'],
		],
		[
			'A22: a CASE condition',
			() =>
				o
					.select('employees')
					.columns([
						'id',
						caseWhen(below(3), literal(1)).else(literal(0)).as('f'),
					]),
			'SELECT employees.id, CASE WHEN EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id) THEN 1 ELSE 0 END AS f FROM employees',
			[3],
			['recursive-set'],
		],
		[
			'A22: the body of an existsSubquery',
			() => all(existsSubquery(o.select('employees').where(below(3)))),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM employees AS employees_sq WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees_sq.id AND employees_exists_0_walk.key IS DISTINCT FROM employees_sq.id))',
			[3],
			['recursive-set'],
		],
		[
			'A22: an aggregate FILTER',
			() =>
				o
					.select('employees')
					.columns([
						'manager_id',
						fn('count', exprRef('id')).filter(below(3)).as('n'),
					])
					.groupBy(['manager_id']),
			'SELECT employees.manager_id, count(id) FILTER (WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)) AS n FROM employees GROUP BY employees.manager_id',
			[3],
			['recursive-set'],
		],
		[
			'A22: HAVING',
			() =>
				o.select('employees').columns(['id']).groupBy(['id']).having(below(3)),
			'SELECT employees.id FROM employees GROUP BY employees.id HAVING EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[3],
			['recursive-set'],
		],
		[
			'A22: ORDER BY',
			() =>
				o
					.select('employees')
					.columns(['id'])
					.orderBy(caseWhen(below(3), literal(0)).else(literal(1))),
			'SELECT employees.id FROM employees ORDER BY CASE WHEN EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id) THEN 0 ELSE 1 END ASC',
			[3],
			['recursive-set'],
		],
		[
			'A23: a role joined inside a predicate, inner',
			() =>
				all(
					exists('reports', {
						include: { allReports: { join: 'inner' } },
						where: eq('allReports.id', 4),
					}),
				),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 JOIN LATERAL (WITH RECURSIVE "allReports_walk"(link) AS (SELECT employees_exists_0.id UNION SELECT "allReports_step".id FROM "allReports_walk" JOIN employees AS "allReports_step" ON "allReports_step".manager_id = "allReports_walk".link WHERE "allReports_step".id IS DISTINCT FROM NULL) SELECT "allReports".* FROM "allReports_walk" JOIN employees AS "allReports" ON "allReports".manager_id = "allReports_walk".link WHERE "allReports".id IS DISTINCT FROM NULL AND "allReports".id IS DISTINCT FROM employees_exists_0.id) AS "allReports" ON true WHERE employees.id = employees_exists_0.manager_id AND "allReports".id = $1)',
			[4],
			['recursive-per-row'],
		],
		[
			'A23: a role joined inside a predicate, left, with a default filter',
			() =>
				all(
					exists('reports', {
						include: { allReports: { join: 'left' } },
						where: eq('id', 4),
					}),
					active,
				),
			'SELECT employees.* FROM employees WHERE employees.active = $1 AND EXISTS (SELECT 1 FROM employees AS employees_exists_0 LEFT JOIN LATERAL (WITH RECURSIVE "allReports_walk"(link) AS (SELECT employees_exists_0.id UNION SELECT "allReports_step".id FROM "allReports_walk" JOIN employees AS "allReports_step" ON "allReports_step".manager_id = "allReports_walk".link WHERE "allReports_step".active = $4 AND "allReports_step".id IS DISTINCT FROM NULL) SELECT "allReports".* FROM "allReports_walk" JOIN employees AS "allReports" ON "allReports".manager_id = "allReports_walk".link WHERE "allReports".active = $5 AND "allReports".id IS DISTINCT FROM NULL AND "allReports".id IS DISTINCT FROM employees_exists_0.id) AS "allReports" ON true WHERE employees.id = employees_exists_0.manager_id AND employees_exists_0.active = $3 AND employees_exists_0.id = $2)',
			[true, 4, true, true, true],
			['recursive-per-row'],
		],
		[
			'A23: a relation joined to the reached row',
			() =>
				all(
					exists('allReports', {
						include: { department: { join: 'inner' } },
						where: eq('department.name', 'x'),
					}),
				),
			'SELECT employees.* FROM employees WHERE EXISTS (WITH RECURSIVE employees_exists_0_walk(link, key, hit) AS (SELECT employees.id, employees.id, false UNION SELECT employees_exists_0.id, employees_exists_0.id, EXISTS (SELECT 1 FROM (SELECT 1) AS employees_exists_0_row JOIN departments AS department ON employees_exists_0.department_id = department.id WHERE department.name = $1) FROM employees_exists_0_walk JOIN employees AS employees_exists_0 ON employees_exists_0.manager_id = employees_exists_0_walk.link WHERE employees_exists_0.id IS DISTINCT FROM NULL) SELECT 1 FROM employees_exists_0_walk WHERE employees_exists_0_walk.hit AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			['x'],
			['recursive-per-row'],
		],
		[
			'A24: the ON of a manual join',
			() =>
				o
					.select('departments')
					.columns(['id'])
					.join('employees', {
						as: 'e',
						on: and(gt('e.id', 0), eq('e.allReports.id', 3)),
					}),
			'SELECT departments.id FROM departments JOIN employees AS e ON e.id > $1 AND EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $2 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = e.id AND employees_exists_0_walk.key IS DISTINCT FROM e.id)',
			[0, 3],
			['recursive-set'],
		],
		[
			'A24: the guard of an upsert',
			() =>
				o
					.upsert('employees')
					.values({ id: 1, name: 'x' })
					.onConflict(['id'])
					.doUpdate({ name: 'y' }, below(3)),
			'INSERT INTO employees (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET name = $3 WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $4 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[1, 'x', 'y', 3],
			[],
		],
		[
			'A24: the guard of a batch update',
			() =>
				o
					.update('employees')
					.batchSet('id', [{ id: 2, name: 'x' }])
					.where(below(3)),
			'UPDATE employees SET name = t.name FROM (SELECT pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($3 AS pg_catalog.text[])) AS name) AS t WHERE employees.id OPERATOR(pg_catalog.=) t.id AND EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[3, [2], ['x']],
			[],
		],
		[
			'A26: a column named like the role, select',
			() =>
				named
					.select('people')
					.where(exists('ancestors', { where: eq('ancestors', 'x') })),
			'SELECT people.* FROM people WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE people_exists_0_walk(key, link) AS (SELECT people_exists_0.id, people_exists_0.id FROM people AS people_exists_0 WHERE people_exists_0.id IS DISTINCT FROM NULL AND people_exists_0.ancestors = $1 UNION SELECT people_exists_0_walk.key, people_exists_0_step.id FROM people_exists_0_walk JOIN people AS people_exists_0_step ON people_exists_0_step.parent_id = people_exists_0_walk.link WHERE people_exists_0_step.id IS DISTINCT FROM NULL) SELECT people_exists_0_walk.* FROM people_exists_0_walk) AS people_exists_0_walk WHERE people_exists_0_walk.link = people.parent_id AND people_exists_0_walk.key IS DISTINCT FROM people.id)',
			['x'],
			['recursive-set'],
		],
		[
			'A26: a column named like the role, update',
			() =>
				named
					.update('people')
					.set({ ancestors: 'y' })
					.where(exists('ancestors', { where: eq('ancestors', 'x') })),
			'UPDATE people SET ancestors = $1 WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE people_exists_0_walk(key, link) AS (SELECT people_exists_0.id, people_exists_0.id FROM people AS people_exists_0 WHERE people_exists_0.id IS DISTINCT FROM NULL AND people_exists_0.ancestors = $2 UNION SELECT people_exists_0_walk.key, people_exists_0_step.id FROM people_exists_0_walk JOIN people AS people_exists_0_step ON people_exists_0_step.parent_id = people_exists_0_walk.link WHERE people_exists_0_step.id IS DISTINCT FROM NULL) SELECT people_exists_0_walk.* FROM people_exists_0_walk) AS people_exists_0_walk WHERE people_exists_0_walk.link = people.parent_id AND people_exists_0_walk.key IS DISTINCT FROM people.id)',
			['y', 'x'],
			[],
		],
		[
			'A26: a column named like the role, delete',
			() =>
				named
					.delete('people')
					.where(exists('ancestors', { where: eq('ancestors', 'x') })),
			'DELETE FROM people WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE people_exists_0_walk(key, link) AS (SELECT people_exists_0.id, people_exists_0.id FROM people AS people_exists_0 WHERE people_exists_0.id IS DISTINCT FROM NULL AND people_exists_0.ancestors = $1 UNION SELECT people_exists_0_walk.key, people_exists_0_step.id FROM people_exists_0_walk JOIN people AS people_exists_0_step ON people_exists_0_step.parent_id = people_exists_0_walk.link WHERE people_exists_0_step.id IS DISTINCT FROM NULL) SELECT people_exists_0_walk.* FROM people_exists_0_walk) AS people_exists_0_walk WHERE people_exists_0_walk.link = people.parent_id AND people_exists_0_walk.key IS DISTINCT FROM people.id)',
			['x'],
			[],
		],
		[
			'parameters around the role, in its condition and in its default filter',
			() =>
				all(and(eq('name', 'before'), below(3), eq('name', 'after')), active),
			'SELECT employees.* FROM employees WHERE employees.active = $1 AND employees.name = $2 AND EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.active = $4 AND employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $3 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.active = $5 AND employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id) AND employees.name = $6',
			[true, 'before', 3, true, true, 'after'],
			['recursive-set'],
		],
		[
			'two conditions on one role have their own names',
			() => all(and(below(3), exists('allReports', { where: eq('id', 4) }))),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id) AND EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_1_walk(key, link) AS (SELECT employees_exists_1.id, employees_exists_1.manager_id FROM employees AS employees_exists_1 WHERE employees_exists_1.id IS DISTINCT FROM NULL AND employees_exists_1.id = $2 UNION SELECT employees_exists_1_walk.key, employees_exists_1_step.manager_id FROM employees_exists_1_walk JOIN employees AS employees_exists_1_step ON employees_exists_1_step.id = employees_exists_1_walk.link WHERE employees_exists_1_step.id IS DISTINCT FROM NULL) SELECT employees_exists_1_walk.* FROM employees_exists_1_walk) AS employees_exists_1_walk WHERE employees_exists_1_walk.link = employees.id AND employees_exists_1_walk.key IS DISTINCT FROM employees.id)',
			[3, 4],
			['recursive-set', 'recursive-set'],
		],
		[
			'Q1: a walk avoids the name of a visible CTE, select',
			() =>
				o.nql([
					'employees | select id, manager_id | bind employees_exists_0_walk\nemployees | where some(allReports, id = 3)',
				]),
			'WITH employees_exists_0_walk AS (SELECT employees.id, employees.manager_id FROM employees) SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk_1(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk_1.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk_1 JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk_1.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk_1.* FROM employees_exists_0_walk_1) AS employees_exists_0_walk_1 WHERE employees_exists_0_walk_1.link = employees.id AND employees_exists_0_walk_1.key IS DISTINCT FROM employees.id)',
			[3],
			['recursive-set'],
		],
		[
			'Q1: a walk avoids the name of a visible CTE, delete',
			() =>
				o.nql([
					'employees | select id, manager_id | bind employees_exists_0_walk\ndelete from employees where some(allReports, id = 3)',
				]),
			'WITH employees_exists_0_walk AS (SELECT employees.id, employees.manager_id FROM employees) DELETE FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk_1(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk_1.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk_1 JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk_1.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk_1.* FROM employees_exists_0_walk_1) AS employees_exists_0_walk_1 WHERE employees_exists_0_walk_1.link = employees.id AND employees_exists_0_walk_1.key IS DISTINCT FROM employees.id)',
			[3],
			[],
		],
		[
			'Q1: a walk avoids the alias of a join',
			() =>
				o
					.select('employees')
					.columns(['id'])
					.join('departments', {
						as: 'employees_exists_0_walk',
						on: eq('employees_exists_0_walk.id', 1),
					})
					.where(below(3)),
			'SELECT employees.id FROM employees JOIN departments AS employees_exists_0_walk ON employees_exists_0_walk.id = $2 WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_1_walk(key, link) AS (SELECT employees_exists_1.id, employees_exists_1.manager_id FROM employees AS employees_exists_1 WHERE employees_exists_1.id IS DISTINCT FROM NULL AND employees_exists_1.id = $1 UNION SELECT employees_exists_1_walk.key, employees_exists_1_step.manager_id FROM employees_exists_1_walk JOIN employees AS employees_exists_1_step ON employees_exists_1_step.id = employees_exists_1_walk.link WHERE employees_exists_1_step.id IS DISTINCT FROM NULL) SELECT employees_exists_1_walk.* FROM employees_exists_1_walk) AS employees_exists_1_walk WHERE employees_exists_1_walk.link = employees.id AND employees_exists_1_walk.key IS DISTINCT FROM employees.id)',
			[3, 1],
			['recursive-set'],
		],
		[
			'Q1: names are cut to 63 bytes and stay distinct',
			() =>
				longNamed
					.select(LONG)
					.where(
						and(
							exists('descendants', { where: eq('id', 3) }),
							exists('descendants', { where: eq('id', outerRef('parent_id')) }),
						),
					),
			'SELECT employees_of_every_department_and_office_in_the_whole_company.* FROM employees_of_every_department_and_office_in_the_whole_company WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_of_every_department_and_office_in_the_whole__exi_walk(key, link) AS (SELECT employees_of_every_department_and_office_in_the_whole__exists_0.id, employees_of_every_department_and_office_in_the_whole__exists_0.parent_id FROM employees_of_every_department_and_office_in_the_whole_company AS employees_of_every_department_and_office_in_the_whole__exists_0 WHERE employees_of_every_department_and_office_in_the_whole__exists_0.id IS DISTINCT FROM NULL AND employees_of_every_department_and_office_in_the_whole__exists_0.id = $1 UNION SELECT employees_of_every_department_and_office_in_the_whole__exi_walk.key, employees_of_every_department_and_office_in_the_whole__exi_step.parent_id FROM employees_of_every_department_and_office_in_the_whole__exi_walk JOIN employees_of_every_department_and_office_in_the_whole_company AS employees_of_every_department_and_office_in_the_whole__exi_step ON employees_of_every_department_and_office_in_the_whole__exi_step.id = employees_of_every_department_and_office_in_the_whole__exi_walk.link WHERE employees_of_every_department_and_office_in_the_whole__exi_step.id IS DISTINCT FROM NULL) SELECT employees_of_every_department_and_office_in_the_whole__exi_walk.* FROM employees_of_every_department_and_office_in_the_whole__exi_walk) AS employees_of_every_department_and_office_in_the_whole__exi_walk WHERE employees_of_every_department_and_office_in_the_whole__exi_walk.link = employees_of_every_department_and_office_in_the_whole_company.id AND employees_of_every_department_and_office_in_the_whole__exi_walk.key IS DISTINCT FROM employees_of_every_department_and_office_in_the_whole_company.id) AND EXISTS (WITH RECURSIVE employees_of_every_department_and_office_in_the_whole__e_walk_1(link, key, hit) AS (SELECT employees_of_every_department_and_office_in_the_whole_company.id, employees_of_every_department_and_office_in_the_whole_company.id, false UNION SELECT employees_of_every_department_and_office_in_the_whole__exists_1.id, employees_of_every_department_and_office_in_the_whole__exists_1.id, employees_of_every_department_and_office_in_the_whole__exists_1.id = employees_of_every_department_and_office_in_the_whole_company.parent_id FROM employees_of_every_department_and_office_in_the_whole__e_walk_1 JOIN employees_of_every_department_and_office_in_the_whole_company AS employees_of_every_department_and_office_in_the_whole__exists_1 ON employees_of_every_department_and_office_in_the_whole__exists_1.parent_id = employees_of_every_department_and_office_in_the_whole__e_walk_1.link WHERE employees_of_every_department_and_office_in_the_whole__exists_1.id IS DISTINCT FROM NULL) SELECT 1 FROM employees_of_every_department_and_office_in_the_whole__e_walk_1 WHERE employees_of_every_department_and_office_in_the_whole__e_walk_1.hit AND employees_of_every_department_and_office_in_the_whole__e_walk_1.key IS DISTINCT FROM employees_of_every_department_and_office_in_the_whole_company.id)',
			[3],
			['recursive-set', 'recursive-per-row'],
		],
		[
			'A6: a name on a joined range keeps its reading',
			() =>
				o
					.select('employees')
					.columns(['id'])
					.join('reports', { as: 'allReports' })
					.where(eq('allReports.id', 3)),
			'SELECT employees.id FROM employees JOIN employees AS "allReports" ON employees.id = "allReports".manager_id WHERE "allReports".id = $1',
			[3],
			[],
		],
		[
			'a typed reference of the role reads every level beside a join that has its name',
			() =>
				o
					.select('employees')
					.columns(['id'])
					.join('reports', { as: 'allReports' })
					.where(eq(e.allReports.id, 3)),
			'SELECT employees.id FROM employees JOIN employees AS "allReports" ON employees.id = "allReports".manager_id WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_1_walk(key, link) AS (SELECT employees_exists_1.id, employees_exists_1.manager_id FROM employees AS employees_exists_1 WHERE employees_exists_1.id IS DISTINCT FROM NULL AND employees_exists_1.id = $1 UNION SELECT employees_exists_1_walk.key, employees_exists_1_step.manager_id FROM employees_exists_1_walk JOIN employees AS employees_exists_1_step ON employees_exists_1_step.id = employees_exists_1_walk.link WHERE employees_exists_1_step.id IS DISTINCT FROM NULL) SELECT employees_exists_1_walk.* FROM employees_exists_1_walk) AS employees_exists_1_walk WHERE employees_exists_1_walk.link = employees.id AND employees_exists_1_walk.key IS DISTINCT FROM employees.id)',
			[3],
			['recursive-set'],
		],
		[
			'A12: notExists() on the descendants, without a condition',
			() => all(notExists('allReports')),
			'SELECT employees.* FROM employees WHERE NOT (EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE employees.id = employees_exists_0.manager_id AND employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id IS DISTINCT FROM employees.id))',
			[],
			['one-level'],
		],
		[
			'A12: every() with an and() that holds only empty ones',
			() => all(every(e.allReports, () => and(and()))),
			'SELECT employees.* FROM employees WHERE true',
			[],
			[],
		],
		[
			'A7: an insert that copies the rows of a filtered model',
			() =>
				active.nql([
					"insert into employees from employees where name = 'x' and some(allReports, id = 3)",
				]),
			'INSERT INTO employees (id, name, active, starts, ends, span, department_id, manager_id) SELECT id AS id, name AS name, active AS active, starts AS starts, ends AS ends, span AS span, department_id AS department_id, manager_id AS manager_id FROM employees WHERE employees.active = $1 AND employees.name = $2 AND EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $3 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[true, 'x', 3],
			[],
		],
		[
			'A7: an upsert that copies rows',
			() =>
				o.nql([
					'upsert into employees on id from employees where some(allReports, id = 3)',
				]),
			'INSERT INTO employees (id, name, active, starts, ends, span, department_id, manager_id) SELECT employees.id AS id, employees.name AS name, employees.active AS active, employees.starts AS starts, employees.ends AS ends, employees.span AS span, employees.department_id AS department_id, employees.manager_id AS manager_id FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id) ON CONFLICT (id) DO UPDATE SET name = excluded.name, active = excluded.active, starts = excluded.starts, ends = excluded.ends, span = excluded.span, department_id = excluded.department_id, manager_id = excluded.manager_id',
			[3],
			[],
		],
		[
			'A8: an update, with a default filter',
			() => active.update('employees').set({ name: 'x' }).where(below(3)),
			'UPDATE employees SET name = $1 WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $2 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			['x', 3],
			[],
		],
		[
			'A8: a delete guarded by a body without its filters',
			() =>
				o.delete('employees').where(
					existsSubquery(
						active
							.withoutDefaultFilters()
							.select('employees')
							.where(and(eq('id', 1), below(3))),
					),
				),
			'DELETE FROM employees WHERE EXISTS (SELECT 1 FROM employees AS employees_sq WHERE employees_sq.id = $1 AND EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $2 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees_sq.id AND employees_exists_0_walk.key IS DISTINCT FROM employees_sq.id))',
			[1, 3],
			[],
		],
		[
			'A13: a visible CTE of the table name is walked, per row',
			() =>
				o
					.withCte('employees')
					.fromUnnest(
						{ id: [1, 2], manager_id: [null, 1], name: ['a', 'b'] },
						{ id: 'int4', manager_id: 'int4', name: 'text' },
					)
					.query((from: Any) =>
						from
							.select('employees')
							.columns(['id'])
							.where(
								exists('allReports', { where: eq('name', outerRef('name')) }),
							),
					),
			"WITH employees AS (SELECT t.id AS id, t.manager_id AS manager_id, t.name AS name FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS manager_id, pg_catalog.unnest(CAST($3 AS text[])) AS name WHERE CASE WHEN NOT ((CAST($2 AS int4[]))[1] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('fromUnnest employees: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($2 AS int4[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS t) SELECT employees.id FROM employees WHERE EXISTS (WITH RECURSIVE employees_exists_0_walk(link, key, hit) AS ((SELECT employees_exists_0.id, employees_exists_0.id, false FROM employees AS employees_exists_0 WHERE false UNION ALL SELECT employees.id, employees.id, false) UNION SELECT employees_exists_0.id, employees_exists_0.id, employees_exists_0.name = employees.name FROM employees_exists_0_walk JOIN employees AS employees_exists_0 ON employees_exists_0.manager_id = employees_exists_0_walk.link WHERE employees_exists_0.id IS DISTINCT FROM NULL) SELECT 1 FROM employees_exists_0_walk WHERE employees_exists_0_walk.hit AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)",
			[
				[1, 2],
				[null, 1],
				['a', 'b'],
			],
			[],
		],
		[
			'Q1: a step avoids the name of a visible CTE',
			() =>
				o
					.withCte('employees_exists_0_step')
					.fromUnnest({ marker: [1] }, { marker: 'int4' })
					.query((from: Any) =>
						from.select('employees').columns(['id']).where(below(3)),
					),
			'WITH employees_exists_0_step AS (SELECT t.marker AS marker FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS marker) AS t) SELECT employees.id FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $2 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step_1.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step_1 ON employees_exists_0_step_1.id = employees_exists_0_walk.link WHERE employees_exists_0_step_1.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[[1], 3],
			[],
		],
		[
			'Q1: the row of a joined relation avoids the name of a visible CTE',
			() =>
				o
					.withCte('employees_exists_0_row')
					.fromUnnest({ marker: [1] }, { marker: 'int4' })
					.query((from: Any) =>
						from
							.select('employees')
							.columns(['id'])
							.where(
								exists('allReports', {
									include: { manager: { join: 'inner' } },
									where: eq('manager.id', 3),
								}),
							),
					),
			'WITH employees_exists_0_row AS (SELECT t.marker AS marker FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS marker) AS t) SELECT employees.id FROM employees WHERE EXISTS (WITH RECURSIVE employees_exists_0_walk(link, key, hit) AS (SELECT employees.id, employees.id, false UNION SELECT employees_exists_0.id, employees_exists_0.id, EXISTS (SELECT 1 FROM (SELECT 1) AS employees_exists_0_row_1 JOIN employees AS manager ON employees_exists_0.manager_id = manager.id WHERE manager.id = $2) FROM employees_exists_0_walk JOIN employees AS employees_exists_0 ON employees_exists_0.manager_id = employees_exists_0_walk.link WHERE employees_exists_0.id IS DISTINCT FROM NULL) SELECT 1 FROM employees_exists_0_walk WHERE employees_exists_0_walk.hit AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[[1], 3],
			[],
		],
		[
			'a batch as the starting row takes the types of the table',
			() =>
				o
					.from(
						o.batchValues(
							[[1], [null]],
							['id', 'manager_id'],
							['int4', 'int4'],
							{ alias: 'employees' },
						),
					)
					.where(
						exists('allReports', { where: eq(fn('abs', exprRef('id')), 3) }),
					),
			"SELECT employees.* FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS manager_id WHERE CASE WHEN NOT ((CAST($2 AS int4[]))[1] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('batch employees: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($2 AS int4[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS employees WHERE EXISTS (WITH RECURSIVE employees_exists_0_walk(link, key, hit) AS ((SELECT employees_exists_0.id, employees_exists_0.id, false FROM employees AS employees_exists_0 WHERE false UNION ALL SELECT employees.id, employees.id, false) UNION SELECT employees_exists_0.id, employees_exists_0.id, abs(employees_exists_0.id) = $3 FROM employees_exists_0_walk JOIN employees AS employees_exists_0 ON employees_exists_0.manager_id = employees_exists_0_walk.link WHERE employees_exists_0.id IS DISTINCT FROM NULL) SELECT 1 FROM employees_exists_0_walk WHERE employees_exists_0_walk.hit AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)",
			[[1], [null], 3],
			['recursive-per-row'],
		],
		[
			'A22: HAVING some() on the ancestors',
			() =>
				o
					.select('employees')
					.columns(['id'])
					.groupBy(['id'])
					.having(some(e.chain, (r: Any) => eq(r.id, 1))),
			'SELECT employees.id FROM employees GROUP BY employees.id HAVING EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.manager_id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.manager_id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[1],
			['recursive-set'],
		],
		[
			'A22: HAVING exists() on the descendants, without a condition',
			() =>
				o
					.select('employees')
					.columns(['id'])
					.groupBy(['id'])
					.having(exists('allReports')),
			'SELECT employees.id FROM employees GROUP BY employees.id HAVING EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE employees.id = employees_exists_0.manager_id AND employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id IS DISTINCT FROM employees.id)',
			[],
			['one-level'],
		],
		[
			'A22: a CASE in a grouped SELECT',
			() =>
				o
					.select('employees')
					.columns([
						'id',
						caseWhen(below(3), literal(1)).else(literal(0)).as('above'),
					])
					.groupBy(['id']),
			'SELECT employees.id, CASE WHEN EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id) THEN 1 ELSE 0 END AS above FROM employees GROUP BY employees.id',
			[3],
			['recursive-set'],
		],
		[
			'A22: a CASE in a grouped ORDER BY',
			() =>
				o
					.select('employees')
					.columns(['id'])
					.groupBy(['id'])
					.orderBy(caseWhen(below(3), literal(0)).else(literal(1)))
					.orderBy('id'),
			'SELECT employees.id FROM employees GROUP BY employees.id ORDER BY CASE WHEN EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id) THEN 0 ELSE 1 END ASC, employees.id ASC',
			[3],
			['recursive-set'],
		],
		[
			'A23: a role joined inside a predicate, left, tested on the report',
			() =>
				all(
					exists('reports', {
						include: { allReports: { join: 'left' } },
						where: eq('id', 4),
					}),
				),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 LEFT JOIN LATERAL (WITH RECURSIVE "allReports_walk"(link) AS (SELECT employees_exists_0.id UNION SELECT "allReports_step".id FROM "allReports_walk" JOIN employees AS "allReports_step" ON "allReports_step".manager_id = "allReports_walk".link WHERE "allReports_step".id IS DISTINCT FROM NULL) SELECT "allReports".* FROM "allReports_walk" JOIN employees AS "allReports" ON "allReports".manager_id = "allReports_walk".link WHERE "allReports".id IS DISTINCT FROM NULL AND "allReports".id IS DISTINCT FROM employees_exists_0.id) AS "allReports" ON true WHERE employees.id = employees_exists_0.manager_id AND employees_exists_0.id = $1)',
			[4],
			['recursive-per-row'],
		],
		[
			'A7: an insert that copies rows, without a default filter',
			() =>
				o.nql([
					'insert into employees from employees where some(allReports, id = 3)',
				]),
			'INSERT INTO employees (id, name, active, starts, ends, span, department_id, manager_id) SELECT id AS id, name AS name, active AS active, starts AS starts, ends AS ends, span AS span, department_id AS department_id, manager_id AS manager_id FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[3],
			[],
		],
		[
			'A22: HAVING exists() on the ancestors, without a condition',
			() =>
				o
					.select('employees')
					.columns(['id'])
					.groupBy(['id'])
					.having(exists('chain')),
			'SELECT employees.id FROM employees GROUP BY employees.id HAVING EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE employees.manager_id = employees_exists_0.id AND employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id IS DISTINCT FROM employees.id)',
			[],
			['one-level'],
		],
		[
			'A22: a CASE in a grouped SELECT, some() on the ancestors',
			() =>
				o
					.select('employees')
					.columns([
						'id',
						caseWhen(
							some(e.chain, (r: Any) => eq(r.id, 1)),
							literal(1),
						)
							.else(literal(0))
							.as('under'),
					])
					.groupBy(['id']),
			'SELECT employees.id, CASE WHEN EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.manager_id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.manager_id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id) THEN 1 ELSE 0 END AS under FROM employees GROUP BY employees.id',
			[1],
			['recursive-set'],
		],
		[
			'A22: a CASE in a grouped SELECT, exists() on the ancestors',
			() =>
				o
					.select('employees')
					.columns([
						'id',
						caseWhen(exists('chain'), literal(1)).else(literal(0)).as('under'),
					])
					.groupBy(['id']),
			'SELECT employees.id, CASE WHEN EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE employees.manager_id = employees_exists_0.id AND employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id IS DISTINCT FROM employees.id) THEN 1 ELSE 0 END AS under FROM employees GROUP BY employees.id',
			[],
			['one-level'],
		],
		[
			'A22: a CASE in a grouped SELECT, exists() on the descendants',
			() =>
				o
					.select('employees')
					.columns([
						'id',
						caseWhen(exists('allReports'), literal(1))
							.else(literal(0))
							.as('above'),
					])
					.groupBy(['id']),
			'SELECT employees.id, CASE WHEN EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE employees.id = employees_exists_0.manager_id AND employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id IS DISTINCT FROM employees.id) THEN 1 ELSE 0 END AS above FROM employees GROUP BY employees.id',
			[],
			['one-level'],
		],
		[
			'A22: a CASE in a grouped ORDER BY, some() on the ancestors',
			() =>
				o
					.select('employees')
					.columns(['id'])
					.groupBy(['id'])
					.orderBy(
						caseWhen(
							some(e.chain, (r: Any) => eq(r.id, 1)),
							literal(0),
						).else(literal(1)),
					),
			'SELECT employees.id FROM employees GROUP BY employees.id ORDER BY CASE WHEN EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.manager_id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.manager_id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id) THEN 0 ELSE 1 END ASC',
			[1],
			['recursive-set'],
		],
		[
			'A22: a CASE in a grouped ORDER BY, exists() on the ancestors',
			() =>
				o
					.select('employees')
					.columns(['id'])
					.groupBy(['id'])
					.orderBy(caseWhen(exists('chain'), literal(0)).else(literal(1))),
			'SELECT employees.id FROM employees GROUP BY employees.id ORDER BY CASE WHEN EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE employees.manager_id = employees_exists_0.id AND employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id IS DISTINCT FROM employees.id) THEN 0 ELSE 1 END ASC',
			[],
			['one-level'],
		],
		[
			'A22: a CASE in a grouped ORDER BY, exists() on the descendants',
			() =>
				o
					.select('employees')
					.columns(['id'])
					.groupBy(['id'])
					.orderBy(caseWhen(exists('allReports'), literal(0)).else(literal(1))),
			'SELECT employees.id FROM employees GROUP BY employees.id ORDER BY CASE WHEN EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE employees.id = employees_exists_0.manager_id AND employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id IS DISTINCT FROM employees.id) THEN 0 ELSE 1 END ASC',
			[],
			['one-level'],
		],
		[
			'A22: grouped by the key with another column',
			() =>
				o
					.select('employees')
					.columns(['id', 'name'])
					.groupBy(['id', 'name'])
					.having(below(3)),
			'SELECT employees.id, employees.name FROM employees GROUP BY employees.id, employees.name HAVING EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[3],
			['recursive-set'],
		],
		[
			'A23: a role joined inside a predicate, left, tested on the descendant',
			() =>
				all(
					exists('reports', {
						include: { allReports: { join: 'left' } },
						where: eq('allReports.id', 4),
					}),
				),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 LEFT JOIN LATERAL (WITH RECURSIVE "allReports_walk"(link) AS (SELECT employees_exists_0.id UNION SELECT "allReports_step".id FROM "allReports_walk" JOIN employees AS "allReports_step" ON "allReports_step".manager_id = "allReports_walk".link WHERE "allReports_step".id IS DISTINCT FROM NULL) SELECT "allReports".* FROM "allReports_walk" JOIN employees AS "allReports" ON "allReports".manager_id = "allReports_walk".link WHERE "allReports".id IS DISTINCT FROM NULL AND "allReports".id IS DISTINCT FROM employees_exists_0.id) AS "allReports" ON true WHERE employees.id = employees_exists_0.manager_id AND "allReports".id = $1)',
			[4],
			['recursive-per-row'],
		],
		[
			'A17: outerRef() to the reached row itself',
			() =>
				all(
					exists('allReports', {
						where: exists('manager', { where: eq('name', outerRef('name')) }),
					}),
				),
			'SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE employees_exists_0.manager_id = employees_exists_1.id AND employees_exists_1.name = employees_exists_0.name) UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = employees.id AND employees_exists_0_walk.key IS DISTINCT FROM employees.id)',
			[],
			['recursive-set'],
		],
		[
			'Q1: a row reached before the role avoids the name of a visible CTE',
			() =>
				o
					.withCte('employees_exists_0')
					.fromUnnest({ manager_id: [1] }, { manager_id: 'int4' })
					.query((from: Any) =>
						from
							.select('employees')
							.columns(['id'])
							.where(exists('reports.chain')),
					),
			'WITH employees_exists_0 AS (SELECT t.manager_id AS manager_id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS manager_id) AS t) SELECT employees.id FROM employees WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE employees.id = employees_exists_1.manager_id AND EXISTS (SELECT 1 FROM employees AS employees_exists_2 WHERE employees_exists_1.manager_id = employees_exists_2.id AND employees_exists_2.id IS DISTINCT FROM NULL AND employees_exists_2.id IS DISTINCT FROM employees_exists_1.id))',
			[[1]],
			[],
		],
		[
			'Q1: NQL, a row reached before the role avoids the name of a binding',
			() =>
				o.nql([
					"employees | select manager_id | bind employees_exists_0\nemployees | where some(reports.chain, name = 'x')",
				]),
			'WITH employees_exists_0 AS (SELECT employees.manager_id FROM employees) SELECT employees.* FROM employees WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE employees.id = employees_exists_1.manager_id AND EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_2_walk(key, link) AS (SELECT employees_exists_2.id, employees_exists_2.id FROM employees AS employees_exists_2 WHERE employees_exists_2.id IS DISTINCT FROM NULL AND employees_exists_2.name = $1 UNION SELECT employees_exists_2_walk.key, employees_exists_2_step.id FROM employees_exists_2_walk JOIN employees AS employees_exists_2_step ON employees_exists_2_step.manager_id = employees_exists_2_walk.link WHERE employees_exists_2_step.id IS DISTINCT FROM NULL) SELECT employees_exists_2_walk.* FROM employees_exists_2_walk) AS employees_exists_2_walk WHERE employees_exists_2_walk.link = employees_exists_1.manager_id AND employees_exists_2_walk.key IS DISTINCT FROM employees_exists_1.id))',
			['x'],
			['recursive-set'],
		],
	] as [string, () => Any, string, unknown[], string[]][])(
		'%s',
		(_name, build, sql, params, forms) => {
			expect(read(build)).toEqual({ sql, params, forms });
		},
	);

	it('A18: the plan gives each form its own reason', () => {
		const added = (where: Any) =>
			all(where)
				.dump()
				.plan.decisions.filter((d: Any) => FORMS.includes(d.choice))
				.map((d: Any) => [d.type, d.choice, d.context, d.reasoning]);
		const role = (relation: string, relationPath?: string) => ({
			sourceTable: 'employees',
			target: 'employees',
			relation,
			...(relationPath && { relationPath }),
			isSelfRef: true,
		});
		const SET =
			'the condition reads the reached row alone, so one recursive query from the rows that meet it serves every starting row';
		expect(added(exists('allReports'))).toEqual([
			[
				'filter-strategy',
				'one-level',
				role('allReports'),
				"Relation 'allReports' is recursive: nothing is tested on the reached row, so its first level answers without a recursive query",
			],
		]);
		for (const where of [eq('allReports.id', 3), below(3)])
			expect(added(where)).toEqual([
				[
					'filter-strategy',
					'recursive-set',
					role('allReports'),
					`Relation 'allReports' is recursive: ${SET}`,
				],
			]);
		expect(
			added(exists('allReports', { where: eq('name', outerRef('name')) })),
		).toEqual([
			[
				'filter-strategy',
				'recursive-per-row',
				role('allReports'),
				"Relation 'allReports' is recursive: the condition reads a column of a row outside it, so a recursive query runs from each starting row",
			],
		]);
		expect(added(exists('allReports.chain', { where: eq('id', 1) }))).toEqual([
			[
				'filter-strategy',
				'recursive-set',
				role('allReports', 'allReports.chain'),
				`Relation 'allReports' is recursive: ${SET}`,
			],
			[
				'filter-strategy',
				'recursive-set',
				role('chain', 'allReports.chain'),
				`Relation 'chain' is recursive: ${SET}`,
			],
		]);
		expect(
			added(
				exists('reports', {
					include: { allReports: { join: 'inner' } },
					where: eq('allReports.id', 4),
				}),
			),
		).toEqual([
			[
				'filter-strategy',
				'recursive-per-row',
				role('allReports'),
				"Relation 'allReports' is recursive: the condition joins its rows, so a recursive query runs from each row it is joined to",
			],
		]);
	});

	it('A18: a role read by the condition of another comes after it', () => {
		expect(
			all(
				exists('allReports', {
					where: exists('chain', { where: eq('id', 1) }),
				}),
			)
				.dump()
				.plan.decisions.filter((d: Any) => FORMS.includes(d.choice))
				.map((d: Any) => d.context.relation),
		).toEqual(['allReports', 'chain']);
	});

	it('A18: the final query of an NQL binding reports the roles its conditions read', () => {
		expect(
			o.nql`employees | where id > 0 | bind x
x | where id in (employees | where some(allReports, id = 3) | select id) | select id`
				.dump()
				.plan.decisions.map((d: Any) => [d.id, d.choice, d.context.relation]),
		).toEqual([['binding-filter-0', 'recursive-set', 'allReports']]);
	});

	it('A24: the start of a traversal', () => {
		const model = schema(staffTables as Any).model;
		const compiled = createPgCompileOnlyAdapter().compileRecursive(
			planRecursive(
				{
					type: 'recursive',
					cteName: 'walk',
					start: {
						from: 'employees',
						nodeIdExpr: { kind: 'column', name: 'id' },
						where: below(3),
					},
					traversal: {
						kind: 'adjacency',
						nodeTable: 'employees',
						nodeId: 'id',
						parentId: 'manager_id',
						direction: 'descendants',
					},
					maxDepth: 3,
					track: { depth: {} },
				} as Any,
				model,
			),
			model,
		);
		expect([compiled.sql, compiled.parameters]).toEqual([
			'WITH RECURSIVE walk AS (SELECT __n.id AS id, 1 AS __depth, ARRAY[__n.id] AS __visited FROM employees AS __n WHERE EXISTS (SELECT 1 FROM (WITH RECURSIVE employees_exists_0_walk(key, link) AS (SELECT employees_exists_0.id, employees_exists_0.manager_id FROM employees AS employees_exists_0 WHERE employees_exists_0.id IS DISTINCT FROM NULL AND employees_exists_0.id = $1 UNION SELECT employees_exists_0_walk.key, employees_exists_0_step.manager_id FROM employees_exists_0_walk JOIN employees AS employees_exists_0_step ON employees_exists_0_step.id = employees_exists_0_walk.link WHERE employees_exists_0_step.id IS DISTINCT FROM NULL) SELECT employees_exists_0_walk.* FROM employees_exists_0_walk) AS employees_exists_0_walk WHERE employees_exists_0_walk.link = __n.id AND employees_exists_0_walk.key IS DISTINCT FROM __n.id) UNION ALL SELECT __n.id AS id, walk.__depth + 1 AS __depth, walk.__visited || __n.id AS __visited FROM walk JOIN employees AS __n ON __n.manager_id = walk.id WHERE walk.__depth < 3 AND __n.id <> ALL (walk.__visited)) SELECT walk.id AS id, walk.__depth AS __depth FROM walk',
			[3],
		]);
	});

	it('Q1: a walk avoids the name of a table its condition reads', () => {
		const db = schema({
			...staffTables,
			employees_exists_0_walk: {
				id: { type: 'integer', primaryKey: true },
			},
		} as Any);
		const own = createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter({ model: db.model }),
		}) as Any;
		const { sql } = own
			.select('employees')
			.where(
				exists('allReports', {
					where: inSubquery(
						'id',
						subquery('employees_exists_0_walk').select('id'),
					) as Any,
				}),
			)
			.dump();
		expect(sql).toBe(
			'SELECT employees.* FROM employees WHERE EXISTS (WITH RECURSIVE employees_exists_0_walk_1(link, key, hit) AS (SELECT employees.id, employees.id, false UNION SELECT employees_exists_0.id, employees_exists_0.id, employees_exists_0.id = ANY (SELECT employees_exists_0_walk_subq_1.id FROM employees_exists_0_walk AS employees_exists_0_walk_subq_1) FROM employees_exists_0_walk_1 JOIN employees AS employees_exists_0 ON employees_exists_0.manager_id = employees_exists_0_walk_1.link WHERE employees_exists_0.id IS DISTINCT FROM NULL) SELECT 1 FROM employees_exists_0_walk_1 WHERE employees_exists_0_walk_1.hit AND employees_exists_0_walk_1.key IS DISTINCT FROM employees.id)',
		);
	});

	it('A18: a role alone in its path keeps the decision it had', () => {
		expect(
			all(exists('allReports'))
				.dump()
				.plan.decisions.map((d: Any) => [d.id, d.choice]),
		).toEqual([
			['filterstrategy-001', 'exists'],
			['filterstrategy-002', 'one-level'],
		]);
		expect(
			all(below(3))
				.dump()
				.plan.decisions.map((d: Any) => [d.id, d.choice]),
		).toEqual([
			['filterstrategy-001', 'exists'],
			['filterstrategy-002', 'recursive-set'],
		]);
		expect(
			all(every(e.allReports, () => and()))
				.dump()
				.plan.decisions.map((d: Any) => [d.id, d.choice]),
		).toEqual([['filterstrategy-001', 'exists']]);
	});

	it.each([
		['the key, pairs', ['manager_id', 'name'], eq('name', 'x'), 'id'],
		[
			'the key, per row',
			['manager_id', 'name'],
			eq('name', outerRef('name')),
			'id',
		],
		['the link', ['id', 'name'], eq('name', 'x'), 'manager_id'],
		['the link, without a condition', ['id'], undefined, 'manager_id'],
	] as [string, string[], Any, string][])(
		'A13: going up, a CTE that lacks a column is refused by the name of the role: %s',
		(_name, columns, where, missing) => {
			const types = { id: 'int4', manager_id: 'int4', name: 'text' } as Any;
			expect(() =>
				o
					.withCte('employees')
					.fromUnnest(
						Object.fromEntries(columns.map((name) => [name, [null]])),
						Object.fromEntries(columns.map((name) => [name, types[name]])),
					)
					.query((from: Any) =>
						from
							.select('employees')
							.columns([columns[0]])
							.where(exists('chain', where && { where })),
					)
					.dump(),
			).toThrow(
				new Error(
					`Relation 'chain' target 'employees' resolves to the CTE 'employees', which does not project '${missing}' (join key). Available: ${columns.join(', ')}`,
				),
			);
		},
	);

	it('A13: a CTE that lacks the link column is refused going down', () => {
		expect(() =>
			o
				.withCte('employees')
				.fromUnnest({ id: [1, 2] }, { id: 'int4' })
				.query((from: Any) =>
					from.select('employees').columns(['id']).where(below(2)),
				)
				.dump(),
		).toThrow(
			new Error(
				"Relation 'allReports' target 'employees' resolves to the CTE 'employees', which does not project 'manager_id' (join key). Available: id",
			),
		);
	});

	it('names generated for a long table stay distinct in 63 bytes', () => {
		const { sql } = longNamed
			.select(LONG)
			.where(exists('descendants', { where: eq('id', 3) }))
			.dump();
		const names = [
			...new Set(
				[...sql.matchAll(/employees_of_every\w+/g)].map((m: Any) => m[0]),
			),
		] as string[];
		expect(names.every((name) => name.length <= 63)).toBe(true);
		expect(names).toHaveLength(4);
	});

	it('a bound value is never read as a condition', () => {
		let payload: Any = {
			kind: 'relation',
			hops: [{ recursion: {} }],
			joins: [],
		};
		for (let i = 0; i < 4000; i++) payload = { child: payload };
		const planned = o
			.select('employees')
			.columns([
				subquery('employees').where(eq('span', payload)).count().asExpr('n'),
			])
			.plan();
		expect(planned.decisions).toEqual([]);
	});
});
