import {
	and,
	any,
	caseWhen,
	createOrm,
	eq,
	every,
	exists,
	existsSubquery,
	exprRef,
	fn,
	gt,
	inArray,
	inSubquery,
	isNull,
	like,
	literal,
	manyToMany,
	namedArg,
	neq,
	none,
	not,
	notExists,
	or,
	outerRef,
	param,
	planRecursive,
	rangeOverlaps,
	ref,
	SubqueryExpression,
	schema,
	some,
	subquery,
	unsafeAsPredicate,
} from '@dbsp/core';
import type { RecursiveIntent, WhereIntent } from '@dbsp/types';
import { NotYetSupportedError } from '@dbsp/types';
import {
	FIELD_REF_INTENT_IDENTITY,
	issueValue,
	markNqlTrustedRelationFilter,
	PARAM_INTENT_IDENTITY,
} from '@dbsp/types/internal';
import { describe, expect, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

const columns = {
	id: { type: 'integer', primaryKey: true },
	name: { type: 'text' },
	score: { type: 'integer' },
	period: { type: 'daterange' },
	data: { type: 'jsonb' },
} as const;
const db = schema({
	users: columns,
	posts: {
		...columns,
		authorId: ref('users', { as: 'author', inverse: 'posts' }),
	},
	comments: {
		...columns,
		postId: ref('posts', { as: 'post', inverse: 'comments' }),
	},
	seeds: columns,
	edges: {
		...columns,
		id: { type: 'integer', primaryKey: true },
		from_id: { type: 'integer' },
		to_id: { type: 'integer' },
	},
} as const);
const profiles = schema({
	userProfiles: {
		id: { type: 'integer', primaryKey: true },
		rootValue: { type: 'integer' },
		score: { type: 'integer' },
	},
	edges: {
		id: { type: 'integer', primaryKey: true },
		from_id: { type: 'integer' },
		to_id: { type: 'integer' },
	},
	tags: { id: { type: 'integer', primaryKey: true } },
} as const);
const adapter = createPgCompileOnlyAdapter({ model: db.model });
const orm = createOrm({ schema: db, adapter });
function intent(where: WhereIntent, adjacency = false): RecursiveIntent {
	return {
		type: 'recursive',
		cteName: 'tree',
		start: { from: 'users', nodeIdExpr: { kind: 'column', name: 'id' }, where },
		traversal: adjacency
			? {
					kind: 'adjacency',
					nodeTable: 'users',
					nodeId: 'id',
					parentId: 'score',
					direction: 'descendants',
				}
			: {
					kind: 'edge-table',
					nodeTable: 'users',
					nodeId: 'id',
					edgeTable: 'edges',
					edgeFrom: 'from_id',
					edgeTo: 'to_id',
					direction: 'out',
				},
		maxDepth: 2,
	};
}
function compile(where: WhereIntent, adjacency = false) {
	return adapter.compileRecursive(
		planRecursive(intent(where, adjacency), db.model),
		db.model,
	);
}
function edgeSql(condition: string) {
	return `WITH RECURSIVE tree AS (SELECT __n.id AS id, 1 AS __depth, ARRAY[__n.id] AS __visited FROM users AS __n WHERE ${condition} UNION ALL SELECT __n.id AS id, tree.__depth + 1 AS __depth, tree.__visited || __n.id AS __visited FROM tree JOIN edges AS __e ON __e.from_id = tree.id JOIN users AS __n ON __n.id = __e.to_id WHERE tree.__depth < 2 AND __n.id <> ALL (tree.__visited)) SELECT tree.id AS id FROM tree`;
}
function postsSql(condition: string, negative = false) {
	const sql = `EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE __n.id = posts_exists_0."authorId" AND ${condition})`;
	return negative ? `NOT (${sql})` : sql;
}
const escaped = like('name', 'a!%', { escape: '!' });
const leaves: readonly [string, WhereIntent, string, readonly unknown[]][] = [
	[
		'escaped LIKE',
		escaped,
		'posts_exists_0.name LIKE $1 ESCAPE $2',
		['a!%', '!'],
	],
	[
		'range cast',
		rangeOverlaps('period', { lower: '2026-01-01', upper: '2026-02-01' }),
		"posts_exists_0.period && daterange($1, $2, '[)')",
		['2026-01-01', '2026-02-01'],
	],
	[
		'scalar subquery',
		{
			kind: 'subquery',
			field: 'score',
			operator: 'eq',
			subquery: {
				type: 'select',
				from: 'comments',
				select: { type: 'fields', fields: ['score'] },
				where: eq('id', 4),
			},
		},
		'posts_exists_0.score = (SELECT comments_subq_1.score FROM comments AS comments_subq_1 WHERE comments_subq_1.id = $1)',
		[4],
	],
	[
		'EXISTS subquery',
		existsSubquery(
			new SubqueryExpression({
				type: 'select',
				from: 'comments',
				where: eq('score', 4),
			}),
		),
		'EXISTS (SELECT 1 FROM comments AS comments_sq WHERE comments_sq.score = $1)',
		[4],
	],
	[
		'nested relation filter',
		some(
			/* Keep the runtime relation path in this test. */ Reflect.get(
				orm.tables.posts,
				'comments',
			),
			() => like('name', 'a!%', { escape: '!' }),
		),
		'EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_exists_0.id = comments_exists_1."postId" AND comments_exists_1.name LIKE $1 ESCAPE $2)',
		['a!%', '!'],
	],
];
describe('#891 recursive anchor review repairs', () => {
	for (const [name, leaf, sql, params] of leaves) {
		for (const negative of [false, true]) {
			it(`COR1 ${negative ? 'notExists' : 'exists'} descendant ${name}`, () => {
				const result = compile(
					negative
						? notExists('posts', { where: leaf })
						: exists('posts', { where: leaf }),
				);
				expect(result.sql).toBe(edgeSql(postsSql(sql, negative)));
				expect(result.parameters).toEqual(params);
			});
		}
	}
	for (const [name, where, condition, params] of [
		[
			'logical groups',
			exists('posts', { where: and(eq('id', 7), not(or(escaped))) }),
			postsSql(
				'posts_exists_0.id = $1 AND NOT (posts_exists_0.name LIKE $2 ESCAPE $3)',
			),
			[7, 'a!%', '!'],
		],
		[
			'some',
			some(
				/* Keep the runtime relation path in this test. */ Reflect.get(
					orm.tables.users,
					'posts',
				),
				() => escaped,
			),
			postsSql('posts_exists_0.name LIKE $1 ESCAPE $2'),
			['a!%', '!'],
		],
		[
			'none',
			none(
				/* Keep the runtime relation path in this test. */ Reflect.get(
					orm.tables.users,
					'posts',
				),
				() => escaped,
			),
			postsSql('posts_exists_0.name LIKE $1 ESCAPE $2', true),
			['a!%', '!'],
		],
		[
			'every',
			every(
				/* Keep the runtime relation path in this test. */ Reflect.get(
					orm.tables.users,
					'posts',
				),
				() => escaped,
			),
			postsSql('(posts_exists_0.name LIKE $1 ESCAPE $2) IS NOT TRUE', true),
			['a!%', '!'],
		],
	] as const) {
		it(`COR1 ${name} descendants`, () => {
			const result = compile(where);
			expect(result.sql).toBe(edgeSql(condition));
			expect(result.parameters).toEqual(params);
		});
	}
	for (const [name, where, condition, params] of [
		[
			'JSON path',
			{
				kind: 'comparison',
				field: 'data',
				operator: 'eq',
				value: 'yes',
				jsonPath: ['active'],
				jsonMode: 'text',
			},
			'(__n.data ->> $1) = $2',
			['active', 'yes'],
		],
		[
			'field reference',
			eq(
				'score',
				issueValue(
					{ kind: 'fieldRef', column: 'id', scope: 'inner' },
					FIELD_REF_INTENT_IDENTITY,
				),
			),
			'__n.score = __n.id',
			[],
		],
		['literal null', eq('score', null), '__n.score IS NULL', []],
		['inequality', neq('score', 7), '__n.score <> $1', [7]],
		['qualified root', eq('users.score', 7), '__n.score = $1', [7]],
	] as const) {
		it(`${name === 'qualified root' ? 'EDGE1' : 'COR2'} ${name}`, () => {
			const result = compile(where);
			expect(result.sql).toBe(edgeSql(condition));
			expect(result.parameters).toEqual(params);
		});
	}
	it.each([
		['an edge table', false],
		['adjacency', true],
	])(
		'reads the walked row in a scalar body of the start filter, through %s',
		(_name, adjacency) => {
			const snake = createPgCompileOnlyAdapter({
				model: profiles.model,
				dbCasing: 'snake_case',
			});
			const base = intent(
				gt(
					subquery('tags')
						.select(exprRef('userProfiles.rootValue'))
						.asExpr('v'),
					0,
				),
				adjacency,
			);
			const result = snake.compileRecursive(
				planRecursive(
					{
						...base,
						start: { ...base.start, from: 'userProfiles' },
						traversal: { ...base.traversal, nodeTable: 'userProfiles' },
					} as RecursiveIntent,
					profiles.model,
				),
				profiles.model,
			);
			const step = adjacency
				? 'JOIN user_profiles AS __n ON __n.score = tree.id'
				: 'JOIN edges AS __e ON __e.from_id = tree.id JOIN user_profiles AS __n ON __n.id = __e.to_id';
			expect(result.sql).toBe(
				`WITH RECURSIVE tree AS (SELECT __n.id AS id, 1 AS __depth, ARRAY[__n.id] AS __visited FROM user_profiles AS __n WHERE (SELECT __n.root_value FROM tags) > $1 UNION ALL SELECT __n.id AS id, tree.__depth + 1 AS __depth, tree.__visited || __n.id AS __visited FROM tree ${step} WHERE tree.__depth < 2 AND __n.id <> ALL (tree.__visited)) SELECT tree.id AS id FROM tree`,
			);
			expect(result.parameters).toEqual([0]);
		},
	);

	it('EDGE2 planning refuses mismatched start table', () => {
		const query = intent(eq('score', 7));
		expect(() =>
			planRecursive(
				{ ...query, start: { ...query.start, from: 'seeds' } },
				db.model,
			),
		).toThrow(
			"Recursive start.from 'seeds' must match traversal.nodeTable 'users'.",
		);
	});
	it('EDGE2 compilation refuses mismatched start table independently', () => {
		const report = planRecursive(intent(eq('score', 7)), db.model);
		expect(() =>
			adapter.compileRecursive(
				{
					...report,
					intent: {
						...report.intent,
						start: { ...report.intent.start, from: 'seeds' },
					},
				},
				db.model,
			),
		).toThrow(
			"Recursive start.from 'seeds' must match traversal.nodeTable 'users'.",
		);
	});
	it('EDGE2 omitted start.from falls back to the node table', () => {
		const query = intent(eq('score', 7));
		Reflect.deleteProperty(query.start, 'from');
		const result = adapter.compileRecursive(
			planRecursive(query, db.model),
			db.model,
		);
		expect(result.sql).toBe(edgeSql('__n.score = $1'));
		expect(result.parameters).toEqual([7]);
	});
	for (const direction of ['descendants', 'ancestors'] as const) {
		for (const [name, where, condition, params] of [
			['eq', eq('id', 1), '__n.id = $1', [1]],
			['inArray', inArray('id', [1, 2]), '__n.id = ANY ($1)', [[1, 2]]],
			['whole table', undefined, undefined, []],
		] as const) {
			it(`COR1 standalone adjacency ${direction} ${name} binds ranges and filters anchor`, () => {
				const base = intent(eq('id', 1), true);
				const query: RecursiveIntent = {
					...base,
					start: {
						from: 'users',
						nodeIdExpr: { kind: 'column', name: 'id' },
						...(where !== undefined && { where }),
					},
					traversal: {
						kind: 'adjacency',
						nodeTable: 'users',
						nodeId: 'id',
						parentId: 'score',
						direction,
					},
				};
				const result = adapter.compileRecursive(
					planRecursive(query, db.model),
					db.model,
				);
				const parent = direction === 'ancestors' ? ', __n.score AS score' : '';
				const join =
					direction === 'ancestors'
						? '__n.id = tree.score'
						: '__n.score = tree.id';
				// Ancestor steps need the parent column carried through the CTE.
				expect(result.sql).toBe(
					`WITH RECURSIVE tree AS (SELECT __n.id AS id${parent}, 1 AS __depth, ARRAY[__n.id] AS __visited FROM users AS __n${condition ? ` WHERE ${condition}` : ''} UNION ALL SELECT __n.id AS id${parent}, tree.__depth + 1 AS __depth, tree.__visited || __n.id AS __visited FROM tree JOIN users AS __n ON ${join} WHERE tree.__depth < 2 AND __n.id <> ALL (tree.__visited)) SELECT tree.id AS id FROM tree`,
				);
				expect(result.parameters).toEqual(params);
			});
		}
	}
	for (const predicate of [exists, notExists]) {
		const kind = predicate === exists ? 'exists' : 'notExists';
		for (const nested of [false, true]) {
			it(`SEC1 ${kind} recursive options refused at depth ${nested ? 2 : 1}`, () => {
				const leaf = predicate(nested ? 'comments' : 'posts', {
					recursive: { direction: 'down', through: 'posts', maxDepth: 3 },
					where: eq('score', 71),
				});
				const where = nested
					? exists('posts', { where: and(not(or(leaf))) })
					: leaf;
				expect(() => compile(where)).toThrow(
					new Error(
						`start.where ${kind}('${nested ? 'comments' : 'posts'}'): recursive relation predicates are not supported inside start.where.`,
					),
				);
			});
		}
	}
	for (const predicate of [exists, notExists]) {
		it(`SEC1 ${predicate === exists ? 'exists' : 'notExists'} recursive options refused inside an anchor subquery`, () => {
			const where = existsSubquery(
				new SubqueryExpression({
					type: 'select',
					from: 'posts',
					where: predicate('comments', {
						recursive: {
							direction: 'down',
							through: 'comments',
							maxDepth: 3,
						},
						where: eq('score', 71),
					}),
				}),
			);
			expect(() => compile(where)).toThrow(
				new Error(
					`start.where ${predicate === exists ? 'exists' : 'notExists'}('comments'): recursive relation predicates are not supported inside start.where.`,
				),
			);
		});
	}
	for (const predicate of [exists, notExists]) {
		for (const nested of [false, true]) {
			it(`SEC1 CASE ${predicate === exists ? 'exists' : 'notExists'} nested=${nested}`, () => {
				const leaf = predicate('posts', {
					recursive: { direction: 'down', through: 'posts', maxDepth: 3 },
					where: eq('score', 71),
				});
				const condition: WhereIntent = nested
					? {
							kind: 'expression',
							expr: unsafeAsPredicate(caseWhen(leaf, true).else(false)).intent,
						}
					: leaf;
				expect(() =>
					compile({
						kind: 'expression',
						expr: unsafeAsPredicate(caseWhen(condition, true).else(false))
							.intent,
					}),
				).toThrow(
					new Error(
						`start.where ${predicate === exists ? 'exists' : 'notExists'}('posts'): recursive relation predicates are not supported inside start.where.`,
					),
				);
			});
		}
	}
	it('SEC1 CASE inside named function argument and subquery HAVING refuses trusted recursion', () => {
		const leaf = markNqlTrustedRelationFilter(
			{
				kind: 'relationFilter' as const,
				relation: 'posts',
				mode: 'some' as const,
				where: and(),
			},
			{
				relation: 'posts',
				targetTable: 'posts',
				sourceColumn: ['id'],
				targetColumn: ['authorId'],
				hops: [],
				selectedColumn: 'id',
				cardinality: 'many',
				relationType: 'hasMany',
				recursive: {
					direction: 'down',
					maxDepth: 3,
					selfRefColumn: 'authorId',
					targetKeyColumn: 'id',
				},
			},
		);
		const expr = fn(
			'coalesce',
			namedArg('arg', caseWhen(leaf, true).else(false)),
		);
		const condition: WhereIntent = {
			kind: 'expression',
			expr: expr.intent,
			operator: 'eq',
			value: true,
		};
		expect(() => compile(condition)).toThrow(
			new Error(
				"start.where relationFilter('posts'): recursive relation predicates are not supported inside start.where.",
			),
		);
		expect(() =>
			compile({
				kind: 'existsSubquery',
				subquery: { type: 'select', from: 'posts', having: condition },
			}),
		).toThrow(new NotYetSupportedError('HAVING', 'EXISTS subquery body', 1087));
	});
	it('SEC1 bound JSON resembling a recursive predicate remains data', () => {
		const value = {
			kind: 'exists',
			relation: 'posts',
			recursive: { maxDepth: 3 },
		};
		expect(compile(eq('data', value)).parameters).toEqual([value]);
	});
	for (const mode of ['some', 'every', 'none'] as const) {
		for (const nested of [false, true]) {
			it(`SEC1 ${mode} relation filter recursive options refused at depth ${nested ? 2 : 1}`, () => {
				const leaf = {
					kind: 'relationFilter',
					relation: nested ? 'comments' : 'posts',
					mode,
					where: and(),
					recursive: { direction: 'down', maxDepth: 3 },
				} as const;
				expect(() =>
					compile(nested ? exists('posts', { where: leaf }) : leaf),
				).toThrow(
					new Error(
						`start.where relationFilter('${nested ? 'comments' : 'posts'}'): recursive relation predicates are not supported inside start.where.`,
					),
				);
			});
		}
	}
	for (const [name, predicate, condition, params] of [
		[
			'empty ANY',
			(field: string) => any(field, []),
			'__n.score = ANY ($1)',
			[[]],
		],
		[
			'range',
			(field: string) =>
				rangeOverlaps(field, { lower: '2026-01-01', upper: '2026-02-01' }),
			"__n.period && daterange($1, $2, '[)')",
			['2026-01-01', '2026-02-01'],
		],
	] as const) {
		it(`EDGE1 qualified ${name} preserves type authority`, () => {
			const field = name === 'range' ? 'period' : 'score';
			for (const spelling of [field, `users.${field}`]) {
				const result = compile(predicate(spelling));
				expect(result.sql).toBe(edgeSql(condition));
				expect(result.parameters).toEqual(params);
			}
		});
	}
	it('EDGE1 invisible qualifier refused', () => {
		expect(() => compile(any('invisible.score', []))).toThrow(
			"condition 'invisible.score': 'invisible' is not a relation of table 'users'. Its only relation is 'posts' (posts.authorId).",
		);
	});
	function namedOuter(alias: string) {
		return exists('posts', {
			where: exists('comments', {
				where: eq(
					'score',
					issueValue(
						{
							kind: 'fieldRef',
							column: 'id',
							scope: 'outer',
							alias,
						},
						FIELD_REF_INTENT_IDENTITY,
					),
				),
			}),
		});
	}
	it('CTR1 named outer alias resolves the root binding', () => {
		const result = compile(namedOuter('users'));
		expect(result.sql).toBe(
			edgeSql(
				postsSql(
					'EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_exists_0.id = comments_exists_1."postId" AND comments_exists_1.score = __n.id)',
				),
			),
		);
		expect(result.parameters).toEqual([]);
	});
	it('CTR1 invisible outer alias refused', () => {
		expect(() => compile(namedOuter('invisible'))).toThrow(
			new Error(
				"outerRef qualifier 'invisible' is not visible in an enclosing query.",
			),
		);
	});
});
it('unknown traversal kinds retain their named refusal', () => {
	const report = planRecursive(intent(eq('id', 1)), db.model);
	const unknown = {
		...report.intent,
		traversal: { kind: 'unknownTraversal' },
	} as unknown as RecursiveIntent;
	expect(() =>
		adapter.compileRecursive({ ...report, intent: unknown }, db.model),
	).toThrow("Unsupported traversal kind 'unknownTraversal'");
});

for (const kind of ['existsSubquery', 'notExistsSubquery'] as const) {
	for (const adjacency of [false, true]) {
		it(`${kind} anchor body keeps model array typing adjacency ${adjacency}`, () => {
			const result = compile(
				{
					...existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'posts',
							where: any('score', []),
						}),
					),
					kind,
				},
				adjacency,
			);
			const condition = `${kind === 'notExistsSubquery' ? 'NOT (' : ''}EXISTS (SELECT 1 FROM posts AS posts_sq WHERE posts_sq.score = ANY ($1))${kind === 'notExistsSubquery' ? ')' : ''}`;
			expect(result.sql).toBe(
				adjacency
					? edgeSql(condition).replace(
							'tree JOIN edges AS __e ON __e.from_id = tree.id JOIN users AS __n ON __n.id = __e.to_id',
							'tree JOIN users AS __n ON __n.score = tree.id',
						)
					: edgeSql(condition),
			);
			expect(result.parameters).toEqual([[]]);
		});
	}
}

describe('start.where resolves through core (#891 slice 4)', () => {
	const tables = {
		categories: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			score: 'integer',
			data: { type: 'json', dbType: 'jsonb' },
			deletedAt: { type: 'timestamp', nullable: true },
			parentId: ref('categories', {
				nullable: true,
				roles: { parent: 'parent', children: 'children' },
			}),
		},
		posts: {
			id: { type: 'integer', primaryKey: true },
			title: 'text',
			score: 'integer',
			deletedAt: { type: 'timestamp', nullable: true },
			categoryId: ref('categories', { as: 'category', inverse: 'posts' }),
		},
		comments: {
			id: { type: 'integer', primaryKey: true },
			postId: ref('posts', { as: 'post', inverse: 'comments' }),
		},
		archive: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			score: 'integer',
		},
	} as const;
	const filters = {
		categories: isNull('deletedAt'),
		posts: isNull('deletedAt'),
	};
	const plain = schema(tables);
	const filtered = schema(tables, undefined, { defaultFilters: filters });
	const typed = schema({
		...tables,
		categories: {
			...tables.categories,
			id: { type: 'integer', primaryKey: true, dbType: 'int4' },
		},
	});
	const tagged = schema(
		{
			...tables,
			tags: { id: { type: 'integer', primaryKey: true } },
			catTags: { categoryId: ref('categories'), tagId: ref('tags') },
		},
		undefined,
		{
			relations: {
				categories: {
					tags: manyToMany('tags', {
						through: 'catTags',
						inverse: 'categories',
						sourceForeignKey: ['categoryId'],
						targetForeignKey: ['tagId'],
					}),
				},
			},
		},
	);
	type Db = Pick<typeof plain, 'model' | 'defaultFilters'>;
	// existsSubquery() accepts an ORM builder at runtime but not in its type (#994).
	const issuedBody = (builder: unknown) =>
		builder as Parameters<typeof existsSubquery>[0];
	const local = createPgCompileOnlyAdapter();
	const plainOrm = createOrm({ schema: plain, adapter: local });
	const filteredOrm = createOrm({ schema: filtered, adapter: local });
	const deleted = ' AND __n."deletedAt" IS NULL';
	function walk(where: WhereIntent, adjacency = true): RecursiveIntent {
		return {
			type: 'recursive',
			cteName: 'tree',
			start: {
				from: 'categories',
				nodeIdExpr: { kind: 'column', name: 'id' },
				where,
			},
			traversal: adjacency
				? {
						kind: 'adjacency',
						nodeTable: 'categories',
						nodeId: 'id',
						parentId: 'parentId',
						direction: 'descendants',
					}
				: {
						kind: 'edge-table',
						nodeTable: 'categories',
						nodeId: 'id',
						edgeTable: 'archive',
						edgeFrom: 'id',
						edgeTo: 'score',
						direction: 'out',
					},
			maxDepth: 2,
		};
	}
	function plan(db: Db, where: WhereIntent, adjacency = true) {
		return planRecursive(
			walk(where, adjacency),
			db.model,
			db.defaultFilters ? { defaultFilters: db.defaultFilters } : {},
		);
	}
	function run(db: Db, where: WhereIntent, adjacency = true) {
		return local.compileRecursive(plan(db, where, adjacency), db.model);
	}
	function sql(anchor: string, adjacency = true, filter = false) {
		const join = adjacency
			? 'JOIN categories AS __n ON __n."parentId" = tree.id'
			: 'JOIN archive AS __e ON __e.id = tree.id JOIN categories AS __n ON __n.id = __e.score';
		return `WITH RECURSIVE tree AS (SELECT __n.id AS id, 1 AS __depth, ARRAY[__n.id] AS __visited FROM categories AS __n WHERE ${anchor}${filter ? deleted : ''} UNION ALL SELECT __n.id AS id, tree.__depth + 1 AS __depth, tree.__visited || __n.id AS __visited FROM tree ${join} WHERE tree.__depth < 2 AND __n.id <> ALL (tree.__visited)${filter ? deleted : ''}) SELECT tree.id AS id FROM tree`;
	}
	const rel = (filter: boolean) =>
		`EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE __n.id = posts_exists_0."categoryId"${filter ? ' AND posts_exists_0."deletedAt" IS NULL' : ''} AND posts_exists_0.title = $1)`;
	const raw = (filter: boolean) =>
		`EXISTS (SELECT 1 FROM posts AS posts_sq WHERE posts_sq.title = $1${filter ? ' AND posts_sq."deletedAt" IS NULL' : ''})`;
	const forms: readonly [
		string,
		(orm: typeof plainOrm) => WhereIntent,
		(filter: boolean) => string,
		readonly unknown[],
	][] = [
		['rel', () => exists('posts', { where: eq('title', 'x') }), rel, ['x']],
		[
			'some',
			(orm) =>
				some(
					/* Keep the runtime relation path in this test. */ Reflect.get(
						orm.tables.categories,
						'posts',
					),
					() => eq('title', 'x'),
				),
			rel,
			['x'],
		],
		[
			'none',
			(orm) =>
				none(
					/* Keep the runtime relation path in this test. */ Reflect.get(
						orm.tables.categories,
						'posts',
					),
					() => eq('title', 'x'),
				),
			(filter) => `NOT (${rel(filter)})`,
			['x'],
		],
		[
			'existssubquery',
			() =>
				existsSubquery(
					new SubqueryExpression({
						type: 'select',
						from: 'posts',
						where: eq('title', 'x'),
					}),
				),
			raw,
			['x'],
		],
		[
			'issued',
			(orm) =>
				existsSubquery(issuedBody(orm.select('posts').where(eq('title', 'x')))),
			raw,
			['x'],
		],
		[
			'insub',
			() => inSubquery('id', subquery('posts').select('categoryId')),
			(filter) =>
				`__n.id = ANY (SELECT posts_subq_0."categoryId" FROM posts AS posts_subq_0${filter ? ' WHERE posts_subq_0."deletedAt" IS NULL' : ''})`,
			[],
		],
	];
	for (const adjacency of [true, false]) {
		const walkName = adjacency ? 'adjacency' : 'edge-table';
		for (const [name, where, anchor, params] of forms) {
			it(`AC1 ${name}-filtered ${walkName}: the default filter reaches the body`, () => {
				const result = run(filtered, where(filteredOrm), adjacency);
				expect(result.sql).toBe(sql(anchor(true), adjacency, true));
				expect(result.parameters).toEqual(params);
			});
			it(`AC3 plain-unchanged ${name} ${walkName}`, () => {
				const result = run(plain, where(plainOrm), adjacency);
				expect(result.sql).toBe(sql(anchor(false), adjacency));
				expect(result.parameters).toEqual(params);
			});
		}
		for (const [name, where, anchor, params] of [
			['eq', eq('score', 1), '__n.score = $1', [1]],
			['like', like('name', 'x%'), '__n.name LIKE $1', ['x%']],
		] as const) {
			it(`AC3 plain-unchanged ${name} ${walkName}`, () => {
				const result = run(plain, where, adjacency);
				expect(result.sql).toBe(sql(anchor, adjacency));
				expect(result.parameters).toEqual(params);
			});
			it(`AC3 filtered-eq-like ${name} ${walkName}: the condition precedes the anchor filter`, () => {
				const result = run(filtered, where, adjacency);
				expect(result.sql).toBe(sql(anchor, adjacency, true));
				expect(result.parameters).toEqual(params);
			});
		}
	}
	it('AC1 scalar-filtered: a scalar subquery body takes the filter', () => {
		const result = run(filtered, {
			kind: 'expression',
			expr: {
				kind: 'subquery',
				query: {
					...subquery('posts')
						.select('score')
						.where(eq('score', 3))
						.build()
						.toIntent(),
					orderBy: [{ field: 'score', direction: 'desc' }],
					limit: 1,
				},
			},
			operator: 'gt',
			value: 67,
		} as WhereIntent);
		expect(result.sql).toBe(
			sql(
				'(SELECT posts.score FROM posts WHERE posts."deletedAt" IS NULL AND posts.score = $1 ORDER BY posts.score DESC LIMIT 1) > $2',
				true,
				true,
			),
		);
		expect(result.parameters).toEqual([3, 67]);
	});
	for (const [label, db] of [
		['plain', plain],
		['filtered', filtered],
	] as const) {
		const filter = label === 'filtered';
		it(`AC2 dotted ${label}: a dotted relation path compiles to EXISTS`, () => {
			const result = run(db, eq('posts.title', 'x'));
			expect(result.sql).toBe(sql(rel(filter), true, filter));
			expect(result.parameters).toEqual(['x']);
		});
		it(`AC2 selfdot ${label}: a self-relation path compiles to EXISTS`, () => {
			const result = run(db, eq('parent.name', 'x'));
			expect(result.sql).toBe(
				sql(
					`EXISTS (SELECT 1 FROM categories AS categories_exists_0 WHERE __n."parentId" = categories_exists_0.id${filter ? ' AND categories_exists_0."deletedAt" IS NULL' : ''} AND categories_exists_0.name = $1)`,
					true,
					filter,
				),
			);
			expect(result.parameters).toEqual(['x']);
		});
		it(`AC4 recursive-message ${label}`, () => {
			expect(() =>
				run(
					db,
					exists('children', {
						recursive: { direction: 'down', through: 'children' },
					}),
				),
			).toThrow(
				new Error(
					"start.where exists('children'): recursive relation predicates are not supported inside start.where.",
				),
			);
		});
		it(`R1 undeclared-relation ${label}: planRecursive alone refuses`, () => {
			expect(() => plan(db, exists('nope'))).toThrow(
				"exists('nope'): 'nope' is not a relation of table 'categories'. One of its relations may be meant: 'parent' (parentId -> categories), 'children' (categories.parentId), 'ancestors' (categories.parentId), 'descendants' (categories.parentId), 'posts' (posts.categoryId). Use existsSubquery(orm.select(...)) with a projection-free body for an EXISTS over an undeclared or uncorrelated subquery.",
			);
		});
	}
	const pathBody =
		'SELECT 1 FROM posts AS posts_exists_0 WHERE __n.id = posts_exists_0."categoryId" AND EXISTS (SELECT 1 FROM categories AS categories_exists_1 WHERE posts_exists_0."categoryId" = categories_exists_1.id AND categories_exists_1.id = $1)';
	it('AC2 exists-path: a relation path given to exists() compiles to nested EXISTS', () => {
		const result = run(plain, exists('posts.category', { where: eq('id', 1) }));
		expect(result.sql).toBe(sql(`EXISTS (${pathBody})`));
		expect(result.parameters).toEqual([1]);
	});
	it('AC2 notexists-path: a relation path given to notExists() compiles under NOT', () => {
		const result = run(
			plain,
			notExists('posts.category', { where: eq('id', 1) }),
		);
		expect(result.sql).toBe(sql(`NOT (EXISTS (${pathBody}))`));
		expect(result.parameters).toEqual([1]);
	});
	it('AC4 outer-invisible: an invisible outerRef qualifier gets the resolver message', () => {
		expect(() =>
			run(
				plain,
				existsSubquery(
					new SubqueryExpression({
						type: 'select',
						from: 'posts',
						where: eq('categoryId', outerRef('invisible.id')),
					}),
				),
			),
		).toThrow(
			new Error(
				"outerRef qualifier 'invisible' is not visible in an enclosing query.",
			),
		);
	});
	it('AC4 unknown-kind: an unknown kind gets the shared message', () => {
		expect(() =>
			plan(plain, JSON.parse('{"kind":"bogusKind"}') as WhereIntent),
		).toThrow(new Error("Unsupported predicate kind 'bogusKind'"));
	});
	it('AC4 many-to-many: a many-to-many exists carries the start.where label', () => {
		expect(() => plan(tagged, exists('tags'))).toThrow(
			new NotYetSupportedError(
				"many-to-many traversal exists('tags')",
				'start.where condition',
				787,
			),
		);
	});
	it('AC2 recursive-refusal: a report without recursiveFilters.start is refused (#1105)', () => {
		const report = plan(plain, neq('score', 1));
		const { start, ...rest } = report.recursiveFilters ?? {};
		expect(start).toBeDefined();
		expect(() =>
			local.compileRecursive(
				{ ...report, recursiveFilters: rest },
				plain.model,
			),
		).toThrow(
			"A recursive report's start.where reached the adapter without core's resolution; plan it with planRecursive() or the ORM.",
		);
	});
	const correlated = (column: string) =>
		existsSubquery(
			new SubqueryExpression({
				type: 'select',
				from: 'posts',
				where: eq('categoryId', outerRef(column)),
			}),
		);
	for (const column of ['id', 'categories.id']) {
		for (const [label, db] of [
			['plain', plain],
			['filtered', filtered],
		] as const) {
			const filter = label === 'filtered';
			const body = `SELECT 1 FROM posts AS posts_sq WHERE posts_sq."categoryId" = __n.id${filter ? ' AND posts_sq."deletedAt" IS NULL' : ''}`;
			it(`AC9 correlated-existssubquery outerRef('${column}') ${label}`, () => {
				const result = run(db, correlated(column));
				expect(result.sql).toBe(sql(`EXISTS (${body})`, true, filter));
				expect(result.parameters).toEqual([]);
			});
			it(`AC9 correlated-notexistssubquery outerRef('${column}') ${label}`, () => {
				const result = run(db, {
					...correlated(column),
					kind: 'notExistsSubquery',
				} as WhereIntent);
				expect(result.sql).toBe(sql(`NOT (EXISTS (${body}))`, true, filter));
				expect(result.parameters).toEqual([]);
			});
		}
	}
	for (const [column, target] of [
		['id', 'posts_exists_0.id'],
		['posts.id', 'posts_exists_0.id'],
		['categories.id', '__n.id'],
	] as const) {
		it(`AC9 correlated-nested outerRef('${column}') binds ${target}`, () => {
			const result = run(
				plain,
				exists('posts', {
					where: existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'categories',
							where: eq('id', outerRef(column)),
						}),
					),
				}),
			);
			expect(result.sql).toBe(
				sql(
					`EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE __n.id = posts_exists_0."categoryId" AND EXISTS (SELECT 1 FROM categories AS categories_sq WHERE categories_sq.id = ${target}))`,
				),
			);
			expect(result.parameters).toEqual([]);
		});
	}
	it('AC10 issued-policy-filtered: a filtered issuer keeps its filter under an unfiltered plan', () => {
		const result = run(
			plain,
			existsSubquery(
				issuedBody(filteredOrm.select('posts').where(eq('title', 'x'))),
			),
		);
		expect(result.sql).toBe(sql(raw(true)));
		expect(result.parameters).toEqual(['x']);
	});
	it('AC10 issued-policy-optout: an opted-out issuer adds no filter under a filtered plan', () => {
		const result = run(
			filtered,
			existsSubquery(
				issuedBody(
					filteredOrm
						.select('posts')
						.withoutDefaultFilters()
						.where(eq('title', 'x')),
				),
			),
		);
		expect(result.sql).toBe(sql(raw(false), true, true));
		expect(result.parameters).toEqual(['x']);
	});
	for (const [name, where, anchor, params] of [
		['eq', eq('id', 1), '__n.id = $1', [1]],
		['in', inArray('id', [1, 2]), '__n.id = ANY ($1)', [[1, 2]]],
		[
			'ParamIntent',
			eq('id', issueValue({ kind: 'param', value: 3 }, PARAM_INTENT_IDENTITY)),
			'__n.id = $1',
			[3],
		],
		['param() wrapper', eq('id', param(3)), '__n.id = $1', [3]],
		[
			'any param() elements',
			any('id', [param(1), param(2)]),
			'__n.id = ANY ($1)',
			[[1, 2]],
		],
	] as const) {
		const key =
			name === 'eq' || name === 'in' ? 'typed-cast' : 'typed-param-forms';
		it(`AC11 ${key} ${name}`, () => {
			const result = run(typed, where);
			expect(result.sql).toBe(sql(anchor));
			expect(result.parameters).toEqual(params);
		});
	}
	const pr = { paramIndex: 7, value: 'payload' };
	for (const [key, name, where, anchor, params] of [
		['paramref-anchor', 'eq', eq('data', pr), '__n.data = $1', [pr]],
		[
			'plain param-shaped document',
			'eq',
			eq('data', { kind: 'param', value: { kind: 'param', value: 'payload' } }),
			'__n.data = $1',
			[{ kind: 'param', value: { kind: 'param', value: 'payload' } }],
		],
		[
			'param-wrapper',
			'jsonContains',
			{
				kind: 'jsonContains',
				field: 'data',
				value: param({ active: true }),
				reversed: false,
			},
			'__n.data @> $1',
			[{ active: true }],
		],
		[
			'param-wrapper',
			'like',
			{ kind: 'like', field: 'name', pattern: param('x%') },
			'__n.name LIKE $1',
			['x%'],
		],
		[
			'param-wrapper',
			'jsonExists',
			{ kind: 'jsonExists', field: 'data', key: param('k') },
			'__n.data ? $1',
			['k'],
		],
		[
			'in-param-wrapper',
			'elements',
			inArray('id', [param(1), param(2)]),
			'__n.id = ANY ($1)',
			[[1, 2]],
		],
		[
			'in-param-wrapper',
			'single array',
			inArray('id', [param([1, 2])]),
			'__n.id = ANY ($1)',
			[[1, 2]],
		],
		[
			'in-param-wrapper',
			'whole list',
			{ kind: 'in', field: 'id', values: param([1, 2]) },
			'__n.id = ANY ($1)',
			[[1, 2]],
		],
	] as const) {
		it(`AC12 ${key} ${name}: the resolved value binds as data`, () => {
			const result = run(plain, where as WhereIntent);
			expect(result.sql).toBe(sql(anchor));
			expect(result.parameters).toEqual(params);
		});
	}
	const recursion = {
		kind: 'exists',
		relation: 'children',
		where: eq('score', 71),
		recursive: { direction: 'down', through: 'children', maxDepth: 3 },
	} as const;
	it('refuses an EXISTS projection containing recursion in the anchor', () => {
		expect(() =>
			run(
				plain,
				existsSubquery(
					issuedBody(
						plainOrm
							.select('categories')
							.columns([
								caseWhen(recursion, literal(1)).else(literal(0)).as('flag'),
							]),
					),
				),
			),
		).toThrow(/EXISTS.*explicit projection/);
	});
	it('refuses an EXISTS aggregate projection with a recursive FILTER in the anchor', () => {
		expect(() =>
			run(plain, {
				kind: 'existsSubquery',
				subquery: {
					type: 'select',
					from: 'categories',
					where: or(),
					select: {
						type: 'aggregate',
						aggregates: [{ function: 'count', field: '*', filter: recursion }],
					},
				},
			} as WhereIntent),
		).toThrow(/EXISTS.*explicit projection/);
	});
	it('AC14 expression-rhs-ref: a column reference on the right compiles to the column', () => {
		const result = run(plain, {
			...fn('abs', exprRef('score')).eq(5),
			value: ref('score'),
		} as WhereIntent);
		expect(result.sql).toBe(sql('abs(__n.score) = __n.score'));
		expect(result.parameters).toEqual([]);
	});
	it('AC14 jsonpath-rhs-ref: the JSON extraction is kept', () => {
		const result = run(plain, {
			kind: 'comparison',
			field: 'data',
			operator: 'eq',
			jsonPath: ['foo'],
			jsonMode: 'json',
			value: exprRef('data'),
		} as WhereIntent);
		expect(result.sql).toBe(sql('(__n.data -> $1) = __n.data'));
		expect(result.parameters).toEqual(['foo']);
	});
	const hops = (column: string) =>
		({
			kind: 'relationFilter',
			relation: ['posts', 'comments'],
			mode: 'some',
			where: eq('id', outerRef(column)),
		}) as WhereIntent;
	it('AC15 multi-hop-outer-unqualified: binds the anchor range', () => {
		const result = run(plain, hops('id'));
		expect(result.sql).toBe(
			sql(
				'EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE __n.id = posts_exists_0."categoryId" AND EXISTS (SELECT 1 FROM comments AS comments_exists_1 WHERE posts_exists_0.id = comments_exists_1."postId" AND comments_exists_1.id = __n.id))',
			),
		);
		expect(result.parameters).toEqual([]);
	});
	it('AC15 multi-hop-outer-intermediate: an intermediate hop qualifier is refused', () => {
		expect(() => plan(plain, hops('posts.id'))).toThrow(
			new Error(
				"outerRef qualifier 'posts' is not visible in an enclosing query.",
			),
		);
	});
	it('an unknown start table is reported before a start.where refusal', () => {
		const query = walk(exists('rel'));
		expect(() =>
			planRecursive(
				{
					...query,
					start: { ...query.start, from: 'nope' },
					traversal: { ...query.traversal, nodeTable: 'nope' },
				} as RecursiveIntent,
				plain.model,
			),
		).toThrow(new Error('Unknown table: nope'));
	});
	it('R2 scalar-aggregate-filter: planRecursive alone refuses', () => {
		expect(() =>
			plan(plain, {
				kind: 'subquery',
				field: 'score',
				operator: 'gt',
				subquery: {
					type: 'select',
					from: 'posts',
					select: {
						type: 'aggregate',
						aggregates: [
							{ function: 'count', field: '*', filter: eq('score', 1) },
						],
					},
				},
			} as WhereIntent),
		).toThrow(
			new Error(
				'scalar subquery with an aggregate FILTER is not supported — it would silently change which rows match; restructure the query or use a CTE.',
			),
		);
	});
});

describe('a relation-path ColumnRef in a recursive start.where (#991)', () => {
	const nodeDb = schema({
		nodes: {
			id: { type: 'integer', primaryKey: true },
			label: 'text',
			parent_id: ref('nodes', {
				nullable: true,
				roles: { parent: 'parent', children: 'children' },
			}),
		},
	});
	const nodeOrm = createOrm({
		schema: nodeDb,
		adapter: createPgCompileOnlyAdapter({ model: nodeDb.model }),
	});
	const { nodes } = nodeOrm.tables;
	const walk = (where: WhereIntent): RecursiveIntent => ({
		type: 'recursive',
		cteName: 'tree',
		start: { from: 'nodes', nodeIdExpr: { kind: 'column', name: 'id' }, where },
		traversal: {
			kind: 'adjacency',
			nodeTable: 'nodes',
			nodeId: 'id',
			parentId: 'parent_id',
			direction: 'descendants',
		},
		maxDepth: 2,
	});
	const L = () => eq(nodes.parent.label, 'x');
	// #1014 AC5: inside start.where's exists('parent') body the typed path binds
	// that body (the anchor's parent), as at the top level.
	it('AC5 recursive start.where body resolves the typed path from the anchor', () => {
		const result = createPgCompileOnlyAdapter().compileRecursive(
			planRecursive(walk(exists('parent', { where: L() })), nodeDb.model),
			nodeDb.model,
		);
		expect(result.sql).toBe(
			'WITH RECURSIVE tree AS (SELECT __n.id AS id, 1 AS __depth, ARRAY[__n.id] AS __visited FROM nodes AS __n WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE __n.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $1) UNION ALL SELECT __n.id AS id, tree.__depth + 1 AS __depth, tree.__visited || __n.id AS __visited FROM tree JOIN nodes AS __n ON __n.parent_id = tree.id WHERE tree.__depth < 2 AND __n.id <> ALL (tree.__visited)) SELECT tree.id AS id FROM tree',
		);
		expect(result.parameters).toEqual(['x']);
	});

	it('a typed path of another table is refused in a recursive start.where (#1939)', () => {
		const { leaves } = createOrm({
			schema: schema({
				nodes: { id: { type: 'integer', primaryKey: true }, label: 'text' },
				leaves: {
					id: { type: 'integer', primaryKey: true },
					parent_id: ref('nodes', { as: 'parent' }),
				},
			}),
			adapter: createPgCompileOnlyAdapter(),
		}).tables;
		expect(() =>
			planRecursive(walk(eq(leaves.parent.label, 'x')), nodeDb.model),
		).toThrow(
			new Error(
				"ColumnRef 'parent.label' starts at table 'leaves', which no query in scope reads. The query reads '__n'.",
			),
		);
	});

	it('AC30 top-level-unchanged recursive start.where', () => {
		const result = createPgCompileOnlyAdapter().compileRecursive(
			planRecursive(walk(L()), nodeDb.model),
			nodeDb.model,
		);
		expect(result.sql).toBe(
			'WITH RECURSIVE tree AS (SELECT __n.id AS id, 1 AS __depth, ARRAY[__n.id] AS __visited FROM nodes AS __n WHERE EXISTS (SELECT 1 FROM nodes AS nodes_exists_0 WHERE __n.parent_id = nodes_exists_0.id AND nodes_exists_0.label = $1) UNION ALL SELECT __n.id AS id, tree.__depth + 1 AS __depth, tree.__visited || __n.id AS __visited FROM tree JOIN nodes AS __n ON __n.parent_id = tree.id WHERE tree.__depth < 2 AND __n.id <> ALL (tree.__visited)) SELECT tree.id AS id FROM tree',
		);
		expect(result.parameters).toEqual(['x']);
	});
});

describe('hand-built recursive reports (#1027)', () => {
	const linked = schema(
		{
			users: {
				id: { type: 'integer', primaryKey: true },
				parentId: { type: 'integer', nullable: true },
			},
			posts: {
				id: { type: 'integer', primaryKey: true },
				authorId: ref('users', { as: 'author', inverse: 'authored' }),
				parentId: { type: 'integer', nullable: true },
			},
			tags: { id: { type: 'integer', primaryKey: true } },
			postTags: { postId: ref('posts'), tagId: ref('tags') },
		},
		undefined,
		{
			relations: {
				posts: {
					tags: manyToMany('tags', {
						through: 'postTags',
						inverse: 'posts',
						sourceForeignKey: ['postId'],
						targetForeignKey: ['tagId'],
					}),
				},
			},
		},
	);
	const local = createPgCompileOnlyAdapter({ model: linked.model });
	// A report issued by planRecursive resolves start.where in core; one without
	// recursiveFilters keeps the adapter's direct anchor compile.
	function handBuilt(table: 'users' | 'posts', where: WhereIntent) {
		const issued = planRecursive(
			{
				type: 'recursive',
				cteName: 'tree',
				start: {
					from: table,
					nodeIdExpr: { kind: 'column', name: 'id' },
					where: eq('id', 1),
				},
				traversal: {
					kind: 'adjacency',
					nodeTable: table,
					nodeId: 'id',
					parentId: 'parentId',
					direction: 'descendants',
				},
				maxDepth: 2,
			},
			linked.model,
		);
		const { recursiveFilters: _resolved, ...report } = issued;
		return {
			...report,
			intent: { ...report.intent, start: { ...report.intent.start, where } },
		} as typeof issued;
	}
	it('AC2 hand-built-anchors: a hand-built anchor is refused before its many-to-many check (#1105)', () => {
		expect(() =>
			local.compileRecursive(handBuilt('posts', exists('tags')), linked.model),
		).toThrow(
			"A recursive report's start.where reached the adapter without core's resolution; plan it with planRecursive() or the ORM.",
		);
		expect(() =>
			local.compileRecursive(
				handBuilt(
					'users',
					exists('authored', { include: { tags: { join: 'inner' } } }),
				),
				linked.model,
			),
		).toThrow(
			"A recursive report's start.where reached the adapter without core's resolution; plan it with planRecursive() or the ORM.",
		);
	});
});

describe('recursive emit is refused, not ignored (#1009)', () => {
	const refusal = (key: string) =>
		`RecursiveIntent.emit (${key}) is not compiled; remove it or filter the result with a query over the recursive CTE`;
	const withEmit = (emit: unknown): RecursiveIntent =>
		({ ...intent(eq('id', 1), true), emit }) as RecursiveIntent;
	const join = [{ table: 'posts', on: { left: 'id', right: 'authorId' } }];
	const order = [{ field: 'id', direction: 'desc' as const }];
	it.each([
		['where', { where: eq('score', 1) }, 'where'],
		['select', { select: ['id'] }, 'select'],
		['empty select', { select: [] }, 'select'],
		['empty orderBy', { orderBy: [] }, 'orderBy'],
		['empty joinWith', { joinWith: [] }, 'joinWith'],
		['distinct', { distinct: true }, 'distinct'],
		['distinct false', { distinct: false }, 'distinct'],
		['orderBy', { orderBy: order }, 'orderBy'],
		['joinWith', { joinWith: join }, 'joinWith'],
		[
			'priority select',
			{
				distinct: true,
				joinWith: join,
				orderBy: order,
				where: eq('id', 1),
				select: ['id'],
			},
			'select',
		],
		[
			'priority where',
			{ distinct: true, joinWith: join, orderBy: order, where: eq('id', 1) },
			'where',
		],
		[
			'priority orderBy',
			{ distinct: true, joinWith: join, orderBy: order },
			'orderBy',
		],
		['priority joinWith', { distinct: true, joinWith: join }, 'joinWith'],
	] as const)('refuses a non-empty recursive emit: %s', (_name, emit, key) => {
		expect(() => planRecursive(withEmit(emit), db.model)).toThrow(refusal(key));
	});
	it('refuses a non-empty recursive emit: inherited getter', () => {
		class Emit {
			get where(): WhereIntent {
				return eq('id', 1);
			}
		}
		expect(() => planRecursive(withEmit(new Emit()), db.model)).toThrow(
			refusal('where'),
		);
	});
	it('refuses a non-empty recursive emit: before the edge-table filter check', () => {
		const filtered = schema(
			{
				users: columns,
				edges: {
					id: { type: 'integer', primaryKey: true },
					from_id: { type: 'integer' },
					to_id: { type: 'integer' },
				},
			},
			undefined,
			{ defaultFilters: { edges: eq('id', 1) } },
		);
		const edgeIntent = intent(eq('id', 1));
		expect(() =>
			planRecursive(edgeIntent, filtered.model, {
				defaultFilters: filtered.defaultFilters,
			}),
		).toThrow(
			"Default filter for table 'edges' is not supported at recursive.traversal.edgeTable.",
		);
		expect(() =>
			planRecursive(
				{ ...edgeIntent, emit: { where: eq('id', 1) } },
				filtered.model,
				{
					defaultFilters: filtered.defaultFilters,
				},
			),
		).toThrow(refusal('where'));
	});
	it.each([
		// An inherited accessor, as at the planner (EM-REFUSE inherited-getter).
		[
			'where',
			new (class {
				get where(): WhereIntent {
					return eq('id', 999);
				}
			})(),
		],
		['select', { select: ['id'] }],
		['orderBy', { orderBy: order }],
		['joinWith', { joinWith: join }],
		['distinct', { distinct: false }],
	] as const)('refuses emit on a report compiled directly: %s', (key, emit) => {
		const report = planRecursive(intent(eq('id', 1), true), db.model);
		expect(() =>
			adapter.compileRecursive(
				{ ...report, intent: { ...report.intent, emit } as RecursiveIntent },
				db.model,
			),
		).toThrow(refusal(key));
	});
	it('plans an absent or empty emit', () => {
		const sql = (emit: unknown) =>
			adapter.compileRecursive(
				planRecursive(
					emit === 'absent' ? intent(eq('id', 1), true) : withEmit(emit),
					db.model,
				),
				db.model,
			).sql;
		const today = sql('absent');
		expect(today).toBe(
			'WITH RECURSIVE tree AS (SELECT __n.id AS id, 1 AS __depth, ARRAY[__n.id] AS __visited FROM users AS __n WHERE __n.id = $1 UNION ALL SELECT __n.id AS id, tree.__depth + 1 AS __depth, tree.__visited || __n.id AS __visited FROM tree JOIN users AS __n ON __n.score = tree.id WHERE tree.__depth < 2 AND __n.id <> ALL (tree.__visited)) SELECT tree.id AS id FROM tree',
		);
		expect(sql({})).toBe(today);
		// A JavaScript boundary case: exactOptionalPropertyTypes refuses it as a typed literal.
		expect(sql({ select: undefined } as unknown)).toBe(today);
	});
});
