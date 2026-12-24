import {
	and,
	batchValues,
	caseWhen,
	createOrm,
	eq,
	existsSubquery,
	exprRef,
	fn,
	fullTextSearch,
	inSubquery,
	isNull,
	literal,
	plan as nativePlan,
	op,
	outerRef,
	POSTGRESQL_CAPABILITIES,
	type PredicateExpressionRef,
	param,
	ref,
	SubqueryExpression,
	schema,
	subquery,
} from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';
/**
 * INCLUDE-WHERE-SCOPE regression tests.
 *
 * Bug: include({ join: 'inner', where: eq('project_id', 42) }) did not filter
 * root rows because the WHERE conditions from the include intent were dropped
 * in toJoinIncludeDecision() (plan-decision-extractor.ts).
 *
 * Fix: resolved include lowering retains the include WHERE and scopes it to
 * the joined range before SQL emission folds it into the root WHERE.
 */

import type { PlanReport, WhereIntent } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import { normalizeSQL } from '../ast-helpers.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const compileModel = schema({
	symbols: {
		id: 'integer',
		name: 'text',
		type: 'text',
		file_id: ref('files', { as: 'file' }),
	},
	files: { id: 'integer', project_id: 'integer' },
	posts: { id: 'integer', user_id: ref('users', { as: 'author' }) },
	users: { id: 'integer', active: 'boolean' },
}).model;

function compile(plan: PlanReport): {
	sql: string;
	parameters: readonly unknown[];
} {
	return createPgCompileOnlyAdapter({ model: compileModel }).compile(plan);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('INCLUDE-WHERE-SCOPE: include({ join, where }) filters root rows', () => {
	const employees = schema({
		users: {
			id: { type: 'integer', primaryKey: true },
			managerId: ref('users', {
				nullable: true,
				roles: { parent: 'manager', children: 'reports' },
			}),
		},
		posts: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('users', { as: 'author' }),
			reviewerId: ref('users', { as: 'reviewer' }),
		},
		audit: { id: 'integer' },
	});
	const employeeAdapter = createPgCompileOnlyAdapter({
		model: employees.model,
	});
	const employeeOrm = createOrm({
		schema: employees,
		adapter: employeeAdapter,
	});
	const employeesJoin =
		'SELECT users.*, manager.id AS "manager.id", manager."managerId" AS "manager.managerId", manager.id AS __dbsp_presence_manager FROM users LEFT JOIN users AS manager ON users."managerId" = manager.id';

	it.each([
		['a field comparison', eq('users.id', 5), 'users.id = $1', [5]],
		[
			'a function comparison',
			fn('abs', exprRef('users.id')).eq(5),
			'abs(users.id) = $1',
			[5],
		],
		[
			'a qualified right operand',
			eq('id', exprRef('users.id')),
			'manager.id = users.id',
			[],
		],
		[
			'a qualified right operand of a function comparison',
			fn('abs', exprRef('id')).eq(exprRef('users.id')),
			'abs(manager.id) = users.id',
			[],
		],
		[
			'a qualified null check',
			isNull('users.managerId'),
			'users."managerId" IS NULL',
			[],
		],
	] as const)(
		'resolves %s to the emitted root rather than the include table name',
		(_name, where, filter, parameters) => {
			const { sql, params } = employeeOrm
				.select('users')
				.include('manager', { join: 'left', where })
				.dump();

			expect({ sql, params }).toEqual({
				sql: `${employeesJoin} WHERE ${filter}`,
				params: parameters,
			});
		},
	);

	it.each(['users', 'audit'] as const)(
		'uses the visible manual join %s AS users in a nested include',
		(table) => {
			const { sql, params } = employeeOrm
				.select('posts')
				.columns(['id'])
				.join(table, {
					as: 'users',
					on: eq('posts.reviewerId', exprRef('users.id')),
				})
				.include('author', {
					join: 'left',
					select: { type: 'fields', fields: ['id'] },
					include: [
						{
							relation: 'manager',
							join: 'left',
							select: { type: 'fields', fields: ['id'] },
							where: eq('users.id', exprRef('id')),
						},
					],
				})
				.dump();

			expect({ sql, params }).toEqual({
				sql: `SELECT posts.id, author.id AS "author.id", author.id AS __dbsp_presence_author, manager.id AS "author.manager.id", manager.id AS "__dbsp_presence_author.manager" FROM posts JOIN ${table} AS users ON posts."reviewerId" = users.id LEFT JOIN users AS author ON posts."authorId" = author.id LEFT JOIN users AS manager ON author."managerId" = manager.id WHERE users.id = manager.id`,
				params: [],
			});
		},
	);

	it.each([
		[
			'a qualified comparison',
			op('=', exprRef('users.id'), param(5)),
			'users.id = $1',
			[5],
		],
		[
			'fullTextSearch',
			fullTextSearch({
				query: 'Ada',
				tableAlias: 'users',
				fields: [{ name: 'id', boost: 1 }],
			}),
			"users.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(1, paradedb.parse(field => 'id', query_string => $1))])",
			['Ada'],
		],
	] as const)(
		'resolves %s against the authored range of a self-join',
		(_name, where, filter, parameters) => {
			const { sql, params } = employeeOrm
				.select('users')
				.include('manager', { join: 'left', where })
				.dump();

			expect({ sql, params }).toEqual({
				sql: `${employeesJoin} WHERE ${filter}`,
				params: parameters,
			});
		},
	);

	it('keeps both qualified operands of a copied include predicate', () => {
		const query = employeeOrm.select('users').include('manager', {
			join: 'left',
			where: op(
				'AND',
				op('=', exprRef('users.id'), param(5)),
				op('=', exprRef('manager.id'), param(6)),
			),
		});
		const intent = { ...structuredClone(query.plan().intent), limit: 2 };
		const { sql, parameters } = employeeAdapter.compile(
			nativePlan(intent, employees.model),
		);

		expect({ sql, parameters }).toEqual({
			sql: `${employeesJoin} WHERE users.id = $1 AND manager.id = $2 LIMIT 2`,
			parameters: [5, 6],
		});
	});

	it('keeps the existing qualifier rule for a standalone intent without a scope', () => {
		const predicate = op('=', exprRef('users.id'), param(5));
		const { sql, params } = employeeOrm
			.select('users')
			.include('manager', {
				join: 'left',
				where: { kind: 'expression', expr: predicate.intent },
			})
			.dump();

		expect({ sql, params }).toEqual({
			sql: `${employeesJoin} WHERE manager.id = $1`,
			params: [5],
		});
	});

	it('inherits visible scope inside a marked CASE and restores scope for each sibling', () => {
		const unmarked = (id: number) => ({
			kind: 'expression' as const,
			expr: op('=', exprRef('users.id'), param(id)).intent,
		});
		const { sql, params } = employeeOrm
			.select('users')
			.include('manager', {
				join: 'left',
				where: and(
					op('=', caseWhen(unmarked(5), literal(1)).else(literal(0)), param(1)),
					unmarked(6),
					fn('abs', exprRef('users.id')).eq(7),
				),
			})
			.dump();

		expect({ sql, params }).toEqual({
			sql: `${employeesJoin} WHERE CASE WHEN users.id = $1 THEN 1 ELSE 0 END = $2 AND manager.id = $3 AND abs(users.id) = $4`,
			params: [5, 1, 6, 7],
		});
	});

	it.each([
		[
			'a comparison with a qualified operand',
			eq('id', exprRef('users.id')),
			'manager.id = users.id THEN users.id ELSE 0 END = $1 AND abs(users.id) = $2',
			[5, 6],
		],
		[
			'a comparison with a nested function',
			fn('abs', exprRef('users.id')).eq(1),
			'abs(users.id) = $1 THEN users.id ELSE 0 END = $2 AND abs(users.id) = $3',
			[1, 5, 6],
		],
	] as const)(
		'resolves the written root in %s inside CASE and in its sibling',
		(_name, when, condition, parameters) => {
			const { sql, params } = employeeOrm
				.select('users')
				.include('manager', {
					join: 'left',
					where: and(
						op(
							'=',
							caseWhen(when, exprRef('users.id')).else(literal(0)),
							param(5),
						),
						fn('abs', exprRef('users.id')).eq(6),
					),
				})
				.dump();

			expect({ sql, params }).toEqual({
				sql: `${employeesJoin} WHERE CASE WHEN ${condition}`,
				params: parameters,
			});
		},
	);

	it('resolves a logical table name to its sole visible include range', () => {
		const { sql, params } = employeeOrm
			.select('posts')
			.columns(['id'])
			.include('author', {
				join: 'left',
				select: { type: 'fields', fields: ['id'] },
				where: op('=', exprRef('users.id'), param(5)),
			})
			.dump();
		expect({ sql, params }).toEqual({
			sql: 'SELECT posts.id, author.id AS "author.id", author.id AS __dbsp_presence_author FROM posts LEFT JOIN users AS author ON posts."authorId" = author.id WHERE author.id = $1',
			params: [5],
		});
	});

	it('uses the include table fallback for comparisons even when another include reads the same table', () => {
		const fields = { type: 'fields', fields: ['id'] } as const;
		const { sql, params } = employeeOrm
			.select('posts')
			.columns(['id'])
			.include('author', {
				join: 'left',
				select: fields,
				where: eq('users.id', 5),
			})
			.include('reviewer', { join: 'left', select: fields })
			.dump();

		expect({ sql, params }).toEqual({
			sql: 'SELECT posts.id, author.id AS "author.id", author.id AS __dbsp_presence_author, reviewer.id AS "reviewer.id", reviewer.id AS __dbsp_presence_reviewer FROM posts LEFT JOIN users AS author ON posts."authorId" = author.id LEFT JOIN users AS reviewer ON posts."reviewerId" = reviewer.id WHERE author.id = $1',
			params: [5],
		});
	});

	it('uses the logical name of another table joined under one alias', () => {
		const { sql, params } = employeeOrm
			.select('posts')
			.columns(['id'])
			.join('audit', {
				as: 'review_log',
				on: eq('posts.reviewerId', exprRef('review_log.id')),
			})
			.include('author', {
				join: 'left',
				select: { type: 'fields', fields: ['id'] },
				where: eq('audit.id', 5),
			})
			.dump();

		expect({ sql, params }).toEqual({
			sql: 'SELECT posts.id, author.id AS "author.id", author.id AS __dbsp_presence_author FROM posts JOIN audit AS review_log ON posts."reviewerId" = review_log.id LEFT JOIN users AS author ON posts."authorId" = author.id WHERE review_log.id = $1',
			params: [5],
		});
	});

	it('rejects the logical name of another table joined under two aliases', () => {
		const query = employeeOrm
			.select('posts')
			.join('audit', {
				as: 'a1',
				on: eq('posts.authorId', exprRef('a1.id')),
			})
			.join('audit', {
				as: 'a2',
				on: eq('posts.reviewerId', exprRef('a2.id')),
			})
			.include('author', { join: 'left', where: eq('audit.id', 5) });

		expect(() => query.dump()).toThrow(
			new Error("WHERE qualifier 'audit' is ambiguous between 'a1', 'a2'."),
		);
	});

	it('reports invisible and ambiguous qualifiers in include predicates', () => {
		const author = (where: PredicateExpressionRef) =>
			employeeOrm.select('posts').include('author', {
				join: 'left',
				where,
			});
		for (const makePredicate of [
			(column: string) => op('=', exprRef(column), param(5)),
			(column: string) =>
				op(
					'=',
					caseWhen(eq('id', exprRef(column)), literal(1)).else(literal(0)),
					literal(1),
				),
		]) {
			expect(() => author(makePredicate('audit.id')).dump()).toThrow(
				/^WHERE qualifier 'audit' is not visible in this query\.$/,
			);
			expect(() =>
				author(makePredicate('users.id'))
					.include('reviewer', { join: 'left' })
					.dump(),
			).toThrow(
				/^WHERE qualifier 'users' is ambiguous between 'author', 'reviewer'\.$/,
			);
		}
	});

	describe('an include key keeps its include when a generated alias equals it (#1593)', () => {
		const db = schema({
			files: { id: { type: 'integer', primaryKey: true }, path: 'string' },
			definitions: {
				id: { type: 'integer', primaryKey: true },
				fileId: ref('files', { as: 'file', inverse: 'definitions' }),
			},
			uses: {
				id: { type: 'integer', primaryKey: true },
				defId: ref('definitions', { as: 'definition', inverse: 'uses' }),
				fileId: ref('files', { as: 'file', inverse: 'uses' }),
				altFileId: ref('files', { as: 'file_1', inverse: 'altUses' }),
			},
		});
		const orm = createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter({ model: db.model }),
		});
		type Where = WhereIntent;
		const id = { type: 'fields', fields: ['id'] } as const;
		// The nested file takes the alias `file`, so the root `file` becomes `file_1`
		// and the root `file_1` becomes `file_1_1`.
		const read = (wheres: { nested?: Where; file?: Where; file1?: Where }) => {
			const { sql, params } = orm
				.select('uses')
				.columns(['id'])
				.include('definition', {
					join: 'left',
					select: id,
					include: [
						{
							relation: 'file',
							join: 'left',
							select: id,
							...(wheres.nested && { where: wheres.nested }),
						},
					],
				})
				.include('file', {
					join: 'left',
					select: id,
					...(wheres.file && { where: wheres.file }),
				})
				.include('file_1', {
					join: 'left',
					select: id,
					...(wheres.file1 && { where: wheres.file1 }),
				})
				.dump();
			return { sql, params };
		};
		const joined =
			'SELECT uses.id, definition.id AS "definition.id", definition.id AS __dbsp_presence_definition, file.id AS "definition.file.id", file.id AS "__dbsp_presence_definition.file", file_1.id AS "file.id", file_1.id AS __dbsp_presence_file, file_1_1.id AS "file_1.id", file_1_1.id AS __dbsp_presence_file_1 FROM uses LEFT JOIN definitions AS definition ON uses."defId" = definition.id LEFT JOIN files AS file ON definition."fileId" = file.id LEFT JOIN files AS file_1 ON uses."fileId" = file_1.id LEFT JOIN files AS file_1_1 ON uses."altFileId" = file_1_1.id';

		it.each([
			[
				'its own key',
				{ file: eq('file.path', 'a') },
				'file_1.path = $1',
				['a'],
			],
			[
				'its own key in an expression',
				{ file: op('=', exprRef('file.path'), param('a')) },
				'file_1.path = $1',
				['a'],
			],
			[
				'its own key in a function',
				{ file: fn('lower', exprRef('file.path')).eq('a') },
				'lower(file_1.path) = $1',
				['a'],
			],
			[
				'its own key in a standalone expression',
				{
					file: {
						kind: 'expression',
						expr: op('=', exprRef('file.path'), param('a')).intent,
					},
				},
				'file_1.path = $1',
				['a'],
			],
			[
				'its own key as a full-text row',
				{
					file: fullTextSearch({
						query: 'a',
						tableAlias: 'file',
						fields: [{ name: 'path', boost: 1 }],
					}),
				},
				"file_1.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(1, paradedb.parse(field => 'path', query_string => $1))])",
				['a'],
			],
			[
				'its own key in a CASE',
				{
					file: op(
						'=',
						caseWhen(eq('file.path', 'a'), literal('y')).else(literal('n')),
						literal('y'),
					),
				},
				"CASE WHEN file_1.path = $1 THEN 'y' ELSE 'n' END = 'y'",
				['a'],
			],
			[
				'its own key, equal to the alias of another include',
				{ file1: eq('file_1.path', 'a') },
				'file_1_1.path = $1',
				['a'],
			],
			[
				'a sibling key',
				{ file1: eq('file.path', 'a') },
				'file_1.path = $1',
				['a'],
			],
			[
				'a sibling key on the right',
				{ file1: eq('id', exprRef('file.id')) },
				'file_1_1.id = file_1.id',
				[],
			],
			[
				'its own key when nested',
				{ nested: eq('file.path', 'a') },
				'file.path = $1',
				['a'],
			],
			[
				'the key of an enclosing level when nested',
				{ nested: eq('file_1.path', 'a') },
				'file_1_1.path = $1',
				['a'],
			],
		] as const)('resolves %s', (_name, wheres, filter, params) => {
			expect(read(wheres as Parameters<typeof read>[0])).toEqual({
				sql: `${joined} WHERE ${filter}`,
				params,
			});
		});

		describe('an include of a table that a nested include reads too', () => {
			// `nested` names the relation from definitions to files.
			const ormWith = (nested: string) => {
				const tables = schema({
					files: { id: { type: 'integer', primaryKey: true }, path: 'string' },
					definitions: {
						id: { type: 'integer', primaryKey: true },
						fileId: ref('files', { as: nested, inverse: 'definitions' }),
					},
					uses: {
						id: { type: 'integer', primaryKey: true },
						defId: ref('definitions', { as: 'definition', inverse: 'uses' }),
						fileId: ref('files', { as: 'file', inverse: 'uses' }),
					},
				});
				return createOrm({
					schema: tables,
					adapter: createPgCompileOnlyAdapter({ model: tables.model }),
				});
			};

			it('resolves its relation, taken as an alias by a nested include', () => {
				const { sql, params } = ormWith('file')
					.select('uses')
					.columns(['id'])
					.include('definition', {
						join: 'left',
						select: id,
						include: [{ relation: 'file', join: 'left', select: id }],
					})
					.include('file', {
						join: 'left',
						select: id,
						where: eq('file.path', 'a'),
					})
					.dump();
				expect({ sql, params }).toEqual({
					sql: 'SELECT uses.id, definition.id AS "definition.id", definition.id AS __dbsp_presence_definition, file.id AS "definition.file.id", file.id AS "__dbsp_presence_definition.file", file_1.id AS "file.id", file_1.id AS __dbsp_presence_file FROM uses LEFT JOIN definitions AS definition ON uses."defId" = definition.id LEFT JOIN files AS file ON definition."fileId" = file.id LEFT JOIN files AS file_1 ON uses."fileId" = file_1.id WHERE file_1.path = $1',
					params: ['a'],
				});
			});

			it.each([
				['its relation', 'file.path', {}],
				['the relation it names with via', 'file.path', { via: 'file' }],
				['its alias, which no relation declares', 'file_1.path', {}],
			] as const)(
				'resolves %s in the filter of a sibling',
				(_name, field, options) => {
					const { sql, params } = ormWith('file')
						.select('uses')
						.columns(['id'])
						.include('definition', {
							join: 'left',
							select: id,
							where: eq(field, 'a'),
							include: [{ relation: 'file', join: 'left', select: id }],
						})
						.include('file', {
							join: 'left',
							select: id,
							...options,
						})
						.dump();
					expect({ sql, params }).toEqual({
						sql: `SELECT uses.id, definition.id AS "definition.id", definition.id AS __dbsp_presence_definition, file.id AS "definition.file.id", file.id AS "__dbsp_presence_definition.file", file_1.id AS "file.id", file_1.id AS __dbsp_presence_file FROM uses LEFT JOIN definitions AS definition ON uses."defId" = definition.id LEFT JOIN files AS file ON definition."fileId" = file.id LEFT JOIN files AS file_1 ON uses."fileId" = file_1.id WHERE file_1.path = $1`,
						params: ['a'],
					});
				},
			);

			it('keeps the table name of a standalone expression, taken as an alias by a nested include', () => {
				const { sql, params } = ormWith('files')
					.select('uses')
					.columns(['id'])
					.include('definition', {
						join: 'left',
						select: id,
						include: [{ relation: 'files', join: 'left', select: id }],
					})
					.include('file', {
						join: 'left',
						select: id,
						where: {
							kind: 'expression',
							expr: op('=', exprRef('files.path'), param('a')).intent,
						},
					})
					.dump();
				expect({ sql, params }).toEqual({
					sql: 'SELECT uses.id, definition.id AS "definition.id", definition.id AS __dbsp_presence_definition, files.id AS "definition.files.id", files.id AS "__dbsp_presence_definition.files", file.id AS "file.id", file.id AS __dbsp_presence_file FROM uses LEFT JOIN definitions AS definition ON uses."defId" = definition.id LEFT JOIN files AS files ON definition."fileId" = files.id LEFT JOIN files AS file ON uses."fileId" = file.id WHERE file.path = $1',
					params: ['a'],
				});
			});

			it('leaves the table name to a subquery that reads the table', () => {
				const { sql, params } = ormWith('file')
					.select('uses')
					.columns(['id'])
					.include('file', {
						join: 'left',
						select: id,
						where: existsSubquery(
							new SubqueryExpression({
								type: 'select',
								from: 'files',
								where: eq('files.path', 'a'),
							}),
						),
					})
					.dump();
				expect({ sql, params }).toEqual({
					sql: 'SELECT uses.id, file.id AS "file.id", file.id AS __dbsp_presence_file FROM uses LEFT JOIN files AS file ON uses."fileId" = file.id WHERE EXISTS (SELECT 1 FROM files AS files_sq WHERE files_sq.path = $1)',
					params: ['a'],
				});
			});

			it('leaves the table name to a nested include that reads the same table', () => {
				const { sql, params } = ormWith('file')
					.select('uses')
					.columns(['id'])
					.include('file', { join: 'left', select: id })
					.include('definition', {
						join: 'left',
						select: id,
						include: [
							{
								relation: 'file',
								join: 'left',
								select: id,
								where: eq('files.path', 'a'),
							},
						],
					})
					.dump();
				expect({ sql, params }).toEqual({
					sql: 'SELECT uses.id, file.id AS "file.id", file.id AS __dbsp_presence_file, definition.id AS "definition.id", definition.id AS __dbsp_presence_definition, file_1.id AS "definition.file.id", file_1.id AS "__dbsp_presence_definition.file" FROM uses LEFT JOIN files AS file ON uses."fileId" = file.id LEFT JOIN definitions AS definition ON uses."defId" = definition.id LEFT JOIN files AS file_1 ON definition."fileId" = file_1.id WHERE file_1.path = $1',
					params: ['a'],
				});
			});
		});

		it('refuses a sibling key in outerRef()', () => {
			expect(() => read({ file1: eq('id', outerRef('file.id')) })).toThrow(
				"outerRef qualifier 'file' is not visible in an enclosing query.",
			);
		});

		const { uses: usesRef, definitions: definitionsRef } = orm.tables;
		it.each([
			['uses', 'the include', eq(usesRef.file.path, 'a'), 'file', 'file_1'],
			[
				'definitions',
				'the nested include',
				eq(definitionsRef.file.path, 'a'),
				'file_1',
				'file',
			],
		] as const)(
			'reads a typed path that starts at %s from %s, whichever include it filters',
			(_table, _range, where, rootFirst, rootLast) => {
				const file = { join: 'left', select: id } as const;
				const dump = (first: 'file' | 'definition', filtered: string) => {
					const root = { ...file, ...(filtered === 'file' && { where }) };
					const definition = {
						...file,
						include: [
							{
								relation: 'file',
								...file,
								...(filtered === 'definition.file' && { where }),
							},
						],
					};
					const query = orm.select('uses').columns(['id']);
					const { sql, params } = (
						first === 'file'
							? query.include('file', root).include('definition', definition)
							: query.include('definition', definition).include('file', root)
					).dump();
					return { sql, params };
				};
				for (const filtered of ['file', 'definition.file']) {
					expect(dump('file', filtered)).toEqual({
						sql: `SELECT uses.id, file.id AS "file.id", file.id AS __dbsp_presence_file, definition.id AS "definition.id", definition.id AS __dbsp_presence_definition, file_1.id AS "definition.file.id", file_1.id AS "__dbsp_presence_definition.file" FROM uses LEFT JOIN files AS file ON uses."fileId" = file.id LEFT JOIN definitions AS definition ON uses."defId" = definition.id LEFT JOIN files AS file_1 ON definition."fileId" = file_1.id WHERE ${rootFirst}.path = $1`,
						params: ['a'],
					});
					expect(dump('definition', filtered)).toEqual({
						sql: `SELECT uses.id, definition.id AS "definition.id", definition.id AS __dbsp_presence_definition, file.id AS "definition.file.id", file.id AS "__dbsp_presence_definition.file", file_1.id AS "file.id", file_1.id AS __dbsp_presence_file FROM uses LEFT JOIN definitions AS definition ON uses."defId" = definition.id LEFT JOIN files AS file ON definition."fileId" = file.id LEFT JOIN files AS file_1 ON uses."fileId" = file_1.id WHERE ${rootLast}.path = $1`,
						params: ['a'],
					});
				}
			},
		);

		it('reads a typed path from a nested include', () => {
			const { sql, params } = orm
				.select('uses')
				.columns(['id'])
				.include('file', {
					join: 'left',
					select: id,
					where: eq(definitionsRef.file.path, 'a'),
				})
				.include('definition', {
					join: 'left',
					select: id,
					include: [{ relation: 'file', join: 'left', select: id }],
				})
				.dump();
			expect({ sql, params }).toEqual({
				sql: 'SELECT uses.id, file.id AS "file.id", file.id AS __dbsp_presence_file, definition.id AS "definition.id", definition.id AS __dbsp_presence_definition, file_1.id AS "definition.file.id", file_1.id AS "__dbsp_presence_definition.file" FROM uses LEFT JOIN files AS file ON uses."fileId" = file.id LEFT JOIN definitions AS definition ON uses."defId" = definition.id LEFT JOIN files AS file_1 ON definition."fileId" = file_1.id WHERE file_1.path = $1',
				params: ['a'],
			});
		});

		it('reads a manual join by its alias, never by the typed path of a relation of that name', () => {
			const tables = schema({
				files: { id: { type: 'integer', primaryKey: true } },
				audit: { id: { type: 'integer', primaryKey: true } },
				uses: {
					id: { type: 'integer', primaryKey: true },
					fileId: ref('files', { as: 'file', inverse: 'uses' }),
				},
				links: {
					id: { type: 'integer', primaryKey: true },
					useId: ref('uses', { as: 'use', inverse: 'links' }),
				},
			});
			const db = createOrm({
				schema: tables,
				adapter: createPgCompileOnlyAdapter({ model: tables.model }),
			});
			const dump = (where: Where) => {
				const { sql, params } = db
					.select('links')
					.columns(['id'])
					.join('audit', { as: 'file', on: eq('links.id', exprRef('file.id')) })
					.include('use', { join: 'left', select: id, where })
					.dump();
				return { sql, params };
			};
			expect(dump(eq('file.id', 5))).toEqual({
				sql: 'SELECT links.id, use.id AS "use.id", use.id AS __dbsp_presence_use FROM links JOIN audit AS file ON links.id = file.id LEFT JOIN uses AS use ON links."useId" = use.id WHERE file.id = $1',
				params: [5],
			});
			expect(() => dump(eq(db.tables.uses.file.id, 5))).toThrow(
				new Error(
					"WHERE path 'file.id' starts at table 'uses', from which this query joins no 'file'. Include 'file' to read it.",
				),
			);
			// A join of the relation gives the typed path a row to read.
			for (const [where, alias] of [
				[eq('file.id', 5), 'file'],
				[eq(db.tables.uses.file.id, 5), 'f'],
			] as const)
				expect(
					db
						.select('links')
						.columns(['id'])
						.join('audit', {
							as: 'file',
							on: eq('links.id', exprRef('file.id')),
						})
						.join('use.file', { as: ['u', 'f'] })
						.include('use', { join: 'left', select: id, where })
						.dump(),
				).toMatchObject({
					sql: `SELECT links.id, use.id AS "use.id", use.id AS __dbsp_presence_use FROM links JOIN audit AS file ON links.id = file.id JOIN uses AS u ON links."useId" = u.id JOIN files AS f ON u."fileId" = f.id LEFT JOIN uses AS use ON links."useId" = use.id WHERE ${alias}.id = $1`,
					params: [5],
				});
		});

		it('refuses a manual join alias that is also the key of an include', () => {
			expect(() =>
				orm
					.select('uses')
					.join('definitions', { as: 'file', on: eq('id', 1) })
					.include('file', { join: 'left' })
					.dump(),
			).toThrow("Join alias 'file' conflicts with include 'file'.");
		});

		it('keeps the table name of an include beside a relation of that name', () => {
			const tables = schema({
				profiles: { id: { type: 'integer', primaryKey: true } },
				addresses: { id: { type: 'integer', primaryKey: true } },
				employees: {
					id: { type: 'integer', primaryKey: true },
					profileId: ref('profiles', { as: 'profile', inverse: 'employees' }),
					addressId: ref('addresses', { as: 'profiles', inverse: 'staff' }),
				},
			});
			const { sql, params } = createOrm({
				schema: tables,
				adapter: createPgCompileOnlyAdapter({ model: tables.model }),
			})
				.select('employees')
				.columns(['id'])
				.include('profile', {
					join: 'left',
					select: id,
					where: eq('profiles.id', 5),
				})
				.include('profiles', { join: 'left', select: id })
				.dump();
			expect({ sql, params }).toEqual({
				sql: 'SELECT employees.id, profile.id AS "profile.id", profile.id AS __dbsp_presence_profile, profiles_1.id AS "profiles.id", profiles_1.id AS __dbsp_presence_profiles FROM employees LEFT JOIN profiles AS profile ON employees."profileId" = profile.id LEFT JOIN addresses AS profiles_1 ON employees."addressId" = profiles_1.id WHERE profile.id = $1',
				params: [5],
			});
		});

		describe('on a table that references itself', () => {
			const tree = schema({
				teams: {
					id: { type: 'integer', primaryKey: true },
					mentorId: ref('employees', { as: 'mentor', inverse: 'mentored' }),
				},
				employees: {
					id: { type: 'integer', primaryKey: true },
					teamId: ref('teams', { as: 'team', inverse: 'members' }),
					managerId: ref('employees', {
						nullable: true,
						roles: { parent: 'manager', children: 'reports' },
					}),
					mentorId: ref('employees', {
						nullable: true,
						roles: {
							parent: 'mentor',
							children: 'mentees',
							ancestors: 'mentorAncestors',
							descendants: 'mentorDescendants',
						},
					}),
					selfId: ref('employees', {
						nullable: true,
						roles: {
							parent: 'employees',
							children: 'copies',
							ancestors: 'copyAncestors',
							descendants: 'copyDescendants',
						},
					}),
				},
			});
			const staff = createOrm({
				schema: tree,
				adapter: createPgCompileOnlyAdapter({ model: tree.model }),
			});
			const left = { join: 'left', select: id } as const;
			const query = () => staff.select('employees').columns(['id']);
			const managers =
				'LEFT JOIN employees AS manager ON employees."managerId" = manager.id LEFT JOIN employees AS manager_1 ON manager."managerId" = manager_1.id';
			const managerColumns =
				'manager.id AS "manager.id", manager.id AS __dbsp_presence_manager, manager_1.id AS "manager.manager.id", manager_1.id AS "__dbsp_presence_manager.manager"';

			it('resolves the nested include of a repeated relation', () => {
				const { sql, params } = query()
					.include('manager', {
						...left,
						include: [
							{ relation: 'manager', ...left, where: eq('manager.id', 5) },
						],
					})
					.dump();
				expect({ sql, params }).toEqual({
					sql: `SELECT employees.id, ${managerColumns} FROM employees ${managers} WHERE manager_1.id = $1`,
					params: [5],
				});
			});

			it.each([
				[
					'a typed path from the root',
					eq(staff.tables.employees.manager.id, 5),
					'manager.id = $1',
					[5],
				],
				[
					'outerRef() from the enclosing include',
					eq('id', outerRef('manager.id')),
					'manager_1.id = manager.id',
					[],
				],
			] as const)(
				'reads %s, not the nested include of the same relation',
				(_name, where, filter, parameters) => {
					const { sql, params } = query()
						.include('manager', {
							...left,
							include: [{ relation: 'manager', ...left, where }],
						})
						.dump();
					expect({ sql, params }).toEqual({
						sql: `SELECT employees.id, ${managerColumns} FROM employees ${managers} WHERE ${filter}`,
						params: parameters,
					});
				},
			);

			it.each(['one call', 'two calls'])(
				'resolves a sibling ahead of an enclosing include, written in %s',
				(calls) => {
					const manager = { relation: 'manager', ...left };
					const mentor = {
						relation: 'mentor',
						...left,
						where: eq('manager.id', 5),
					};
					const { sql, params } = (
						calls === 'one call'
							? query().include('manager', {
									...left,
									include: [manager, mentor],
								})
							: query()
									.include('manager', { ...left, include: [manager] })
									.include('manager', { ...left, include: [mentor] })
					).dump();
					expect({ sql, params }).toEqual({
						sql: `SELECT employees.id, ${managerColumns}, mentor.id AS "manager.mentor.id", mentor.id AS "__dbsp_presence_manager.mentor" FROM employees ${managers} LEFT JOIN employees AS mentor ON manager."mentorId" = mentor.id WHERE manager_1.id = $1`,
						params: [5],
					});
				},
			);

			it('reads a typed path in the branch of the filter, when two branches have the relation', () => {
				const { sql, params } = query()
					.include('manager', {
						...left,
						include: [{ relation: 'mentor', ...left }],
					})
					.include('employees', {
						...left,
						include: [
							{
								relation: 'mentor',
								...left,
								where: eq(staff.tables.employees.mentor.id, 5),
							},
						],
					})
					.dump();
				expect({ sql, params }).toEqual({
					sql: 'SELECT employees.id, manager.id AS "manager.id", manager.id AS __dbsp_presence_manager, mentor.id AS "manager.mentor.id", mentor.id AS "__dbsp_presence_manager.mentor", employees_1.id AS "employees.id", employees_1.id AS __dbsp_presence_employees, mentor_1.id AS "employees.mentor.id", mentor_1.id AS "__dbsp_presence_employees.mentor" FROM employees LEFT JOIN employees AS manager ON employees."managerId" = manager.id LEFT JOIN employees AS mentor ON manager."mentorId" = mentor.id LEFT JOIN employees AS employees_1 ON employees."selfId" = employees_1.id LEFT JOIN employees AS mentor_1 ON employees_1."mentorId" = mentor_1.id WHERE mentor_1.id = $1',
					params: [5],
				});
			});

			it('reads a typed path in another branch, past a source that does not join the relation', () => {
				const mentor = { relation: 'mentor', ...left };
				const { sql, params } = query()
					.include('team', { ...left, include: [mentor] })
					.include('manager', { ...left, include: [mentor] })
					.include('employees', {
						...left,
						where: eq(staff.tables.employees.mentor.id, 5),
					})
					.dump();
				expect({ sql, params }).toEqual({
					sql: 'SELECT employees.id, team.id AS "team.id", team.id AS __dbsp_presence_team, mentor.id AS "team.mentor.id", mentor.id AS "__dbsp_presence_team.mentor", manager.id AS "manager.id", manager.id AS __dbsp_presence_manager, mentor_1.id AS "manager.mentor.id", mentor_1.id AS "__dbsp_presence_manager.mentor", employees_1.id AS "employees.id", employees_1.id AS __dbsp_presence_employees FROM employees LEFT JOIN teams AS team ON employees."teamId" = team.id LEFT JOIN employees AS mentor ON team."mentorId" = mentor.id LEFT JOIN employees AS manager ON employees."managerId" = manager.id LEFT JOIN employees AS mentor_1 ON manager."mentorId" = mentor_1.id LEFT JOIN employees AS employees_1 ON employees."selfId" = employees_1.id WHERE mentor_1.id = $1',
					params: [5],
				});
			});

			it('reads a typed path from the filtered include to its own child', () => {
				const mentor = { relation: 'mentor', ...left };
				const team = { ...left, include: [mentor] };
				const { sql, params } = query()
					.include('mentor', {
						...left,
						include: [{ relation: 'team', ...team }],
					})
					.include('team', {
						...team,
						where: eq(staff.tables.teams.mentor.id, 5),
					})
					.dump();
				expect({ sql, params }).toEqual({
					sql: 'SELECT employees.id, mentor.id AS "mentor.id", mentor.id AS __dbsp_presence_mentor, team.id AS "mentor.team.id", team.id AS "__dbsp_presence_mentor.team", mentor_1.id AS "mentor.team.mentor.id", mentor_1.id AS "__dbsp_presence_mentor.team.mentor", team_1.id AS "team.id", team_1.id AS __dbsp_presence_team, mentor_2.id AS "team.mentor.id", mentor_2.id AS "__dbsp_presence_team.mentor" FROM employees LEFT JOIN employees AS mentor ON employees."mentorId" = mentor.id LEFT JOIN teams AS team ON mentor."teamId" = team.id LEFT JOIN employees AS mentor_1 ON team."mentorId" = mentor_1.id LEFT JOIN teams AS team_1 ON employees."teamId" = team_1.id LEFT JOIN employees AS mentor_2 ON team_1."mentorId" = mentor_2.id WHERE mentor_2.id = $1',
					params: [5],
				});
			});

			it('refuses a typed path that two other branches join', () => {
				const mentor = { relation: 'mentor', ...left };
				const read = query()
					.include('manager', { ...left, include: [mentor] })
					.include('employees', { ...left, include: [mentor] })
					.include('team', {
						...left,
						where: eq(staff.tables.employees.mentor.id, 5),
					});
				expect(() => read.dump()).toThrow(
					new Error(
						"WHERE qualifier 'mentor' is joined by several includes. Write the path of one: 'employees.mentor', 'manager.mentor'. Their aliases are 'mentor', 'mentor_1'.",
					),
				);
			});

			describe.each([
				['manager', 'employees'],
				['employees', 'manager'],
			] as const)(
				'two branches join mentor, %s then %s (#1439)',
				(...order) => {
					const JOIN = {
						manager: 'employees."managerId" = manager.id',
						employees: 'employees."selfId" = employees_1.id',
					};
					const ALIAS = { manager: 'manager', employees: 'employees_1' };
					// The first branch written takes the alias `mentor`.
					const mentorOf = (branch: 'manager' | 'employees') =>
						branch === order[0] ? 'mentor' : 'mentor_1';
					const bare = {
						join: 'left',
						select: { type: 'fields', fields: [] },
					} as const;
					const read = (where: Where | PredicateExpressionRef) =>
						query()
							.include(order[0], {
								...bare,
								include: [{ relation: 'mentor', ...bare }],
							})
							.include(order[1], {
								...bare,
								include: [{ relation: 'mentor', ...bare }],
							})
							.include('team', { ...bare, where })
							.dump();
					const sql = (filter: string) => {
						const presence = order.map(
							(branch) =>
								`, ${ALIAS[branch]}.id AS __dbsp_presence_${branch}, ${mentorOf(branch)}.id AS "__dbsp_presence_${branch}.mentor"`,
						);
						const joins = order.map(
							(branch) =>
								` LEFT JOIN employees AS ${ALIAS[branch]} ON ${JOIN[branch]} LEFT JOIN employees AS ${mentorOf(branch)} ON ${ALIAS[branch]}."mentorId" = ${mentorOf(branch)}.id`,
						);
						return `SELECT employees.id${presence.join('')}, team.id AS __dbsp_presence_team FROM employees${joins.join('')} LEFT JOIN teams AS team ON employees."teamId" = team.id WHERE ${filter}`;
					};
					const FORMS: readonly [
						string,
						(name: string) => Where | PredicateExpressionRef,
						(column: string) => string,
						readonly unknown[],
					][] = [
						['a field', (name) => eq(name, 5), (c) => `${c} = $1`, [5]],
						[
							'an operand',
							(name) => eq('id', exprRef(name)),
							(c) => `team.id = ${c}`,
							[],
						],
						[
							'the field of a CASE test',
							(name) =>
								op(
									'=',
									caseWhen(eq(name, 5), literal(1)).else(literal(0)),
									literal(1),
								),
							(c) => `CASE WHEN ${c} = $1 THEN 1 ELSE 0 END = 1`,
							[5],
						],
						[
							'the operand of a CASE test',
							(name) =>
								op(
									'=',
									caseWhen(eq(exprRef(name), 5), literal(1)).else(literal(0)),
									literal(1),
								),
							(c) => `CASE WHEN ${c} = $1 THEN 1 ELSE 0 END = 1`,
							[5],
						],
					];

					it.each(FORMS)(
						'reads the path of each as %s',
						(_n, where, filter, params) => {
							for (const branch of order)
								expect(read(where(`${branch}.mentor.id`))).toMatchObject({
									sql: sql(filter(`${mentorOf(branch)}.id`)),
									params,
								});
						},
					);

					it.each(FORMS)('refuses the bare relation as %s', (_n, where) => {
						expect(() => read(where('mentor.id'))).toThrow(
							new Error(
								"WHERE qualifier 'mentor' is joined by several includes. Write the path of one: 'employees.mentor', 'manager.mentor'.",
							),
						);
					});

					it('refuses the typed path', () => {
						expect(() => read(eq(staff.tables.employees.mentor.id, 5))).toThrow(
							new Error(
								"WHERE qualifier 'mentor' is joined by several includes. Write the path of one: 'employees.mentor', 'manager.mentor'. Their aliases are 'mentor', 'mentor_1'.",
							),
						);
					});
				},
			);

			it('resolves a sibling written in a later call', () => {
				const { sql, params } = query()
					.include('manager', {
						...left,
						include: [
							{ relation: 'mentor', ...left, where: eq('manager.id', 5) },
						],
					})
					.include('manager', {
						...left,
						include: [{ relation: 'manager', ...left }],
					})
					.dump();
				expect({ sql, params }).toEqual({
					sql: 'SELECT employees.id, manager.id AS "manager.id", manager.id AS __dbsp_presence_manager, mentor.id AS "manager.mentor.id", mentor.id AS "__dbsp_presence_manager.mentor", manager_1.id AS "manager.manager.id", manager_1.id AS "__dbsp_presence_manager.manager" FROM employees LEFT JOIN employees AS manager ON employees."managerId" = manager.id LEFT JOIN employees AS mentor ON manager."mentorId" = mentor.id LEFT JOIN employees AS manager_1 ON manager."managerId" = manager_1.id WHERE manager_1.id = $1',
					params: [5],
				});
			});

			it('resolves the nearest of two enclosing includes', () => {
				const { sql, params } = query()
					.include('manager', {
						...left,
						include: [
							{
								relation: 'manager',
								...left,
								include: [
									{ relation: 'mentor', ...left, where: eq('manager.id', 5) },
								],
							},
						],
					})
					.dump();
				expect({ sql, params }).toEqual({
					sql: `SELECT employees.id, ${managerColumns}, mentor.id AS "manager.manager.mentor.id", mentor.id AS "__dbsp_presence_manager.manager.mentor" FROM employees ${managers} LEFT JOIN employees AS mentor ON manager_1."mentorId" = mentor.id WHERE manager_1.id = $1`,
					params: [5],
				});
			});

			it.each([
				['the root', 'employees', 'text', eq('employees.id', 5), 'employees'],
				['the root', 'mentor', 'text', eq('employees.id', 5), 'employees'],
				[
					'the include',
					'mentor',
					'a typed path',
					eq(staff.tables.employees.employees.id, 5),
					'employees_1',
				],
			] as const)(
				'reads %s, when both have the name, in a filter of %s written as %s',
				(_read, filtered, _form, predicate, range) => {
					const where = { where: predicate };
					const { sql, params } = query()
						.include('employees', {
							...left,
							...(filtered === 'employees' && where),
						})
						.include('mentor', { ...left, ...(filtered === 'mentor' && where) })
						.dump();
					expect({ sql, params }).toEqual({
						sql: `SELECT employees.id, employees_1.id AS "employees.id", employees_1.id AS __dbsp_presence_employees, mentor.id AS "mentor.id", mentor.id AS __dbsp_presence_mentor FROM employees LEFT JOIN employees AS employees_1 ON employees."selfId" = employees_1.id LEFT JOIN employees AS mentor ON employees."mentorId" = mentor.id WHERE ${range}.id = $1`,
						params: [5],
					});
				},
			);
		});

		it.each([false, true])(
			'still accepts a generated alias that no join include declares (json_agg include of that name: %s)',
			(aggregated) => {
				const base = orm
					.select('uses')
					.withPlanOptions({ defaultIncludeStrategy: 'json_agg' })
					.columns(['id'])
					.include('definition', {
						join: 'left',
						select: id,
						include: [{ relation: 'file', join: 'left', select: id }],
					})
					.include('file', {
						join: 'left',
						select: id,
						where: eq('file_1.path', 'a'),
					});
				const { sql, params } = (
					aggregated ? base.include('file_1', { select: id }) : base
				).dump();
				expect({ sql, params }).toEqual({
					sql: `SELECT uses.id, definition.id AS "definition.id", definition.id AS __dbsp_presence_definition, file.id AS "definition.file.id", file.id AS "__dbsp_presence_definition.file", file_1.id AS "file.id", file_1.id AS __dbsp_presence_file${aggregated ? `, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id) ORDER BY __t__.id ASC NULLS LAST) FROM files AS __t__ WHERE __t__.id = uses."altFileId"), '[]'::json) AS file_1_json` : ''} FROM uses LEFT JOIN definitions AS definition ON uses."defId" = definition.id LEFT JOIN files AS file ON definition."fileId" = file.id LEFT JOIN files AS file_1 ON uses."fileId" = file_1.id WHERE file_1.path = $1`,
					params: ['a'],
				});
			},
		);
	});

	it('names include WHERE for invalid direct and nested predicate arguments', () => {
		const brand = Symbol.for('dbsp.predicate.v1');
		const predicate = op('=', exprRef('id'), param(5));
		const foreign = {
			[brand]: Reflect.get(predicate, brand),
			intent: 'foreign',
		};
		const query = employeeOrm.select('users');
		for (const include of [
			(where: never) => query.include('manager', { join: 'left', where }),
			(where: never) =>
				query.include('reports', {
					join: 'left',
					include: [{ relation: 'manager', join: 'left', where }],
				}),
		]) {
			expect(() => include(exprRef('id') as never)).toThrowError(
				expect.objectContaining({
					name: 'InvalidOperationError',
					message:
						'Invalid include where: expected a PredicateRef; use unsafeAsPredicate() to assert a deliberate boolean expression',
				}),
			);
			expect(() => include(foreign as never)).toThrowError(
				expect.objectContaining({
					name: 'InvalidOperationError',
					message:
						"Invalid include where: predicate belongs to another @dbsp/core copy; reconstruct it with this copy's predicate factories",
				}),
			);
		}
	});

	it('uses the CTE output names and types in include predicates', () => {
		const db = schema({
			users: {
				id: { type: 'integer', primaryKey: true },
				scoreValue: 'integer',
				status: { type: 'text', dbType: 'profile_state' },
				managerId: ref('users', {
					nullable: true,
					roles: { parent: 'manager', children: 'reports' },
				}),
			},
			posts: {
				id: { type: 'integer', primaryKey: true },
				authorId: ref('users', { as: 'author' }),
			},
		});
		const orm = createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter({
				model: db.model,
				dbCasing: 'snake_case',
			}),
		});
		const { sql, params } = orm
			.withCte('users')
			.fromUnnest(
				{
					id: [5],
					scoreValue: [8],
					score_value: [9],
					status: ['active'],
				},
				{ id: 'int4', scoreValue: 'int4', score_value: 'int4', status: 'text' },
			)
			.query(
				orm.select('posts').include('author', {
					join: 'left',
					where: and(
						op('=', exprRef('author.scoreValue'), param(8)),
						eq('author.status', 'active'),
					),
				}),
			)
			.dump();

		expect({ sql, params }).toEqual({
			sql: 'WITH users AS (SELECT t.id AS id, t."scoreValue" AS "scoreValue", t.score_value AS score_value, t.status AS status FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS "scoreValue", pg_catalog.unnest(CAST($3 AS int4[])) AS score_value, pg_catalog.unnest(CAST($4 AS text[])) AS status) AS t) SELECT posts.*, author.id AS "author.id", author."scoreValue" AS "author.scoreValue", author.score_value AS "author.score_value", author.status AS "author.status", author.id AS __dbsp_presence_author FROM posts LEFT JOIN users AS author ON posts.author_id = author.id WHERE author."scoreValue" = $5 AND author.status = $6',
			params: [[5], [8], [9], ['active'], 8, 'active'],
		});
	});

	describe('over a query-local source with the name of a table (#1439)', () => {
		const db = schema({
			users: { id: { type: 'integer', primaryKey: true }, score: 'integer' },
			posts: {
				id: { type: 'integer', primaryKey: true },
				authorId: ref('users', { as: 'author' }),
			},
		});
		const orm = createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter({ model: db.model }),
		});
		const author = (where: WhereIntent) =>
			({
				join: 'left',
				select: { type: 'fields', fields: [] },
				where,
			}) as const;
		const presence = 'posts.id, author.id AS __dbsp_presence_author FROM posts';

		const ranked = (where: WhereIntent) =>
			orm
				.withCte('users')
				.fromUnnest({ id: [1], rank: [7] }, { id: 'int4', rank: 'int4' })
				.query(
					orm.select('posts').columns(['id']).include('author', author(where)),
				)
				.dump();
		const rankedSql = (filter: string) =>
			`WITH users AS (SELECT t.id AS id, t.rank AS rank FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS rank) AS t) SELECT ${presence} LEFT JOIN users AS author ON posts."authorId" = author.id WHERE ${filter}`;

		it.each([
			['its column', eq('rank', 7), 'author.rank = $3', [7]],
			['its qualified column', eq('author.rank', 7), 'author.rank = $3', [7]],
			[
				'its column in an IN body',
				inSubquery('id', subquery('users').select('rank')),
				'author.id = ANY (SELECT users_subq_1.rank FROM users AS users_subq_1)',
				[],
			],
		] as const)('reads %s', (_name, where, filter, parameters) => {
			expect(ranked(where)).toMatchObject({
				sql: rankedSql(filter),
				params: [[1], [7], ...parameters],
			});
		});

		it('refuses a column that only the table has', () => {
			expect(() => ranked(eq('score', 7))).toThrow(
				new Error(
					"Local relation 'author' does not project expression column 'score'.",
				),
			);
			expect(() =>
				ranked(inSubquery('id', subquery('users').select('score'))),
			).toThrow(
				new Error(
					"Local relation 'users_subq_1' does not project expression column 'score'.",
				),
			);
		});

		it('refuses in plan() a column that the declared table lacks', () => {
			expect(() =>
				orm
					.select('posts')
					.columns(['id'])
					.include('author', author(eq('rank', 7)))
					.plan(),
			).toThrow(
				new Error(
					"Declared column 'users.rank' is absent from the physical model.",
				),
			);
		});

		it('sends the column of a joined SELECT * as written', () => {
			for (const column of ['score', 'unknown'])
				expect(
					orm
						.withCte('star')
						.as((q) => q.select('users'))
						.query((q) =>
							q
								.select('posts')
								.columns(['id'])
								.join('star', { on: eq('posts.id', exprRef('star.id')) })
								.include('author', author(eq(`star.${column}`, 7))),
						)
						.dump(),
				).toMatchObject({
					sql: `WITH star AS (SELECT users.* FROM users) SELECT ${presence} JOIN star AS star ON posts.id = star.id LEFT JOIN users AS author ON posts."authorId" = author.id WHERE star.${column} = $1`,
					params: [7],
				});
		});

		it('keeps the case of a column that a joined SELECT * may return', () => {
			const snake = createOrm({
				schema: db,
				adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
			});
			expect(
				snake
					.withCte('star')
					.as((q) => q.select('users'))
					.query((q) =>
						q
							.select('posts')
							.columns(['id'])
							.join('star', { on: eq('posts.id', exprRef('star.id')) })
							.include('author', author(eq('star.camelValue', 7))),
					)
					.dump(),
			).toMatchObject({
				sql: `WITH star AS (SELECT users.* FROM users) SELECT ${presence} JOIN star AS star ON posts.id = star.id LEFT JOIN users AS author ON posts.author_id = author.id WHERE star."camelValue" = $1`,
				params: [7],
			});
		});

		it('reads the output of a joined batch and refuses another', () => {
			const read = (where: WhereIntent) =>
				orm
					.select('posts')
					.columns(['id'])
					.join(
						batchValues([[1], [7]], ['id', 'rank'], ['int4', 'int4'], {
							alias: 'batch',
						}),
						{ on: eq('posts.id', exprRef('batch.id')) },
					)
					.include('author', author(where))
					.dump();
			expect(read(eq('batch.rank', 7))).toMatchObject({
				sql: `SELECT ${presence} JOIN (SELECT pg_catalog.unnest(CAST($2 AS int4[])) AS id, pg_catalog.unnest(CAST($3 AS int4[])) AS rank) AS batch ON posts.id = batch.id LEFT JOIN users AS author ON posts."authorId" = author.id WHERE batch.rank = $1`,
				params: [7, [1], [7]],
			});
			expect(() => read(eq('batch.score', 7))).toThrow(
				new Error(
					"Local relation 'batch' does not project expression column 'score'.",
				),
			);
		});
	});

	describe('a typed path names a relation, never the root (#1813)', () => {
		const db = schema({
			sites: {
				id: { type: 'integer', primaryKey: true },
				departmentId: ref('department', { as: 'department', inverse: 'sites' }),
			},
			department: {
				id: { type: 'integer', primaryKey: true },
				name: 'string',
				leadId: ref('employees', { as: 'lead', inverse: 'leads' }),
				deputyId: ref('employees', { as: 'deputy', inverse: 'deputizes' }),
			},
			employees: {
				id: { type: 'integer', primaryKey: true },
				departmentId: ref('department', {
					as: 'department',
					inverse: 'head',
					unique: true,
				}),
				homeId: ref('department', { as: 'home', inverse: 'residents' }),
				siteId: ref('sites', { as: 'site', inverse: 'staff' }),
				mateId: ref('employees', {
					nullable: true,
					roles: { parent: 'mate', children: 'mates' },
				}),
			},
		});
		const orm = createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter({ model: db.model }),
		});
		const none = {
			join: 'left',
			select: { type: 'fields', fields: [] },
		} as const;
		const { employees } = orm.tables;
		const typed = { where: eq(employees.department.name, 'x') };
		const text = { where: eq('department.name', 'x') };
		const departments = () => orm.select('department').columns(['id']);
		const staff = () => orm.select('employees').columns(['id']);
		const inner = { relation: 'department', ...none } as const;
		const dumped = (query: { dump(): { sql: string; params: unknown } }) => {
			const { sql, params } = query.dump();
			return { sql, params };
		};
		const reads = (sql: string) => ({ sql, params: ['x'] });
		const MATE = 'LEFT JOIN employees AS mate ON employees."mateId" = mate.id';
		const NONE =
			"WHERE path 'department.name' starts at table 'employees', from which this query joins no 'department'. Include 'department' to read it.";
		const ROOT =
			" To read the root of the query, write 'department.name' as a string.";
		const SEVERAL =
			"WHERE qualifier 'department' is joined by several includes. Write the path of one: 'deputy.department', 'lead.department'. Their aliases are 'department_1', 'department_2'.";

		it('reads the department joined by the include itself', () => {
			expect(
				departments()
					.include('lead', {
						...none,
						include: [{ ...inner, ...typed }],
					})
					.dump(),
			).toMatchObject({
				sql: 'SELECT department.id, lead.id AS __dbsp_presence_lead, department_1.id AS "__dbsp_presence_lead.department" FROM department LEFT JOIN employees AS lead ON department."leadId" = lead.id LEFT JOIN department AS department_1 ON lead."departmentId" = department_1.id WHERE department_1.name = $1',
				params: ['x'],
			});
		});

		it('reads the only one that another branch joins', () => {
			expect(
				departments()
					.include('lead', { ...none, include: [inner] })
					.include('deputy', { ...none, ...typed })
					.dump(),
			).toMatchObject({
				sql: 'SELECT department.id, lead.id AS __dbsp_presence_lead, department_1.id AS "__dbsp_presence_lead.department", deputy.id AS __dbsp_presence_deputy FROM department LEFT JOIN employees AS lead ON department."leadId" = lead.id LEFT JOIN department AS department_1 ON lead."departmentId" = department_1.id LEFT JOIN employees AS deputy ON department."deputyId" = deputy.id WHERE department_1.name = $1',
				params: ['x'],
			});
		});

		it('refuses two other branches, also beside a join', () => {
			const read = (q: ReturnType<typeof departments>) =>
				q
					.include('lead', { ...none, include: [inner] })
					.include('deputy', { ...none, include: [inner] })
					.include('head', { ...none, ...typed });
			expect(() => read(departments()).dump()).toThrow(new Error(SEVERAL));
			expect(() =>
				read(
					departments().join('lead.department', {
						as: ['l', 'd'],
					}) as unknown as ReturnType<typeof departments>,
				).dump(),
			).toThrow(new Error(SEVERAL));
		});

		it('refuses a relation that nothing joins, the one-to-one inverse included', () => {
			for (const [relation, on] of [
				['lead', 'department."leadId" = lead.id'],
				['head', 'department.id = head."departmentId"'],
			] as const) {
				expect(() =>
					departments()
						.include(relation, { ...none, ...typed })
						.dump(),
				).toThrow(new Error(NONE + ROOT));
				expect(
					dumped(departments().include(relation, { ...none, ...text })),
				).toEqual(
					reads(
						`SELECT department.id, ${relation}.id AS __dbsp_presence_${relation} FROM department LEFT JOIN employees AS ${relation} ON ${on} WHERE department.name = $1`,
					),
				);
			}
			// The root is not named like the relation: only an include reads it.
			expect(() =>
				staff()
					.include('mate', { ...none, ...typed })
					.dump(),
			).toThrow(new Error(NONE));
		});

		it.each([
			[
				'an include',
				`SELECT employees.id, department.id AS __dbsp_presence_department, mate.id AS __dbsp_presence_mate FROM employees LEFT JOIN department AS department ON employees."departmentId" = department.id ${MATE} WHERE department.name = $1`,
			],
			[
				'a relation join',
				`SELECT employees.id, mate.id AS __dbsp_presence_mate FROM employees JOIN department AS dep ON employees."departmentId" = dep.id ${MATE} WHERE dep.name = $1`,
			],
			[
				'a join with on',
				`SELECT employees.id, mate.id AS __dbsp_presence_mate FROM employees JOIN department AS department ON employees."departmentId" = department.id ${MATE} WHERE department.name = $1`,
			],
			[
				'a join with on under another alias',
				`SELECT employees.id, mate.id AS __dbsp_presence_mate FROM employees JOIN department AS dep ON employees."departmentId" = dep.id ${MATE} WHERE dep.name = $1`,
			],
		] as const)('reads %s from the root employees', (join, sql) => {
			const query = {
				'an include': (where: object) =>
					staff()
						.include('department', none)
						.include('mate', { ...none, ...where }),
				'a relation join': (where: object) =>
					staff()
						.join('department', { as: 'dep' })
						.include('mate', { ...none, ...where }),
				'a join with on': (where: object) =>
					staff()
						.join('department', {
							as: 'department',
							on: eq('employees.departmentId', exprRef('department.id')),
						})
						.include('mate', { ...none, ...where }),
				'a join with on under another alias': (where: object) =>
					staff()
						.join('department', {
							as: 'dep',
							on: eq('employees.departmentId', exprRef('dep.id')),
						})
						.include('mate', { ...none, ...where }),
			}[join];
			expect(dumped(query(typed))).toEqual(reads(sql));
			expect(dumped(query(text))).toEqual(reads(sql));
		});

		it('reads the include beside a join of the same relation, in both orders', () => {
			const include = (q: ReturnType<typeof staff>) =>
				q.include('department', none).include('mate', { ...none, ...typed });
			const join = (q: ReturnType<typeof staff>) =>
				q.join('department', { as: 'dep' }) as unknown as typeof q;
			const both = reads(
				`SELECT employees.id, department.id AS __dbsp_presence_department, mate.id AS __dbsp_presence_mate FROM employees JOIN department AS dep ON employees."departmentId" = dep.id LEFT JOIN department AS department ON employees."departmentId" = department.id ${MATE} WHERE department.name = $1`,
			);
			expect(dumped(include(join(staff())))).toEqual(both);
			expect(dumped(join(include(staff()) as never))).toEqual(both);
			// The include of another branch also comes before the join.
			expect(
				dumped(
					join(staff())
						.include('mate', { ...none, include: [inner] })
						.include('home', { ...none, ...typed }),
				),
			).toEqual(
				reads(
					`SELECT employees.id, mate.id AS __dbsp_presence_mate, department.id AS "__dbsp_presence_mate.department", home.id AS __dbsp_presence_home FROM employees JOIN department AS dep ON employees."departmentId" = dep.id ${MATE} LEFT JOIN department AS department ON mate."departmentId" = department.id LEFT JOIN department AS home ON employees."homeId" = home.id WHERE department.name = $1`,
				),
			);
		});

		it('reads the department on the line from the root although another branch joins one', () => {
			expect(
				dumped(
					staff()
						.include('mate', { ...none, include: [inner] })
						.include('department', { ...none, ...typed }),
				),
			).toEqual(
				reads(
					`SELECT employees.id, mate.id AS __dbsp_presence_mate, department.id AS "__dbsp_presence_mate.department", department_1.id AS __dbsp_presence_department FROM employees ${MATE} LEFT JOIN department AS department ON mate."departmentId" = department.id LEFT JOIN department AS department_1 ON employees."departmentId" = department_1.id WHERE department_1.name = $1`,
				),
			);
		});

		it('reads the branch that starts from its table, beside one from another', () => {
			const read = (...order: ('mate' | 'site')[]) => {
				let query = staff();
				for (const relation of order)
					query = query.include(relation, {
						...none,
						include: [inner],
					}) as typeof query;
				return dumped(query.include('home', { ...none, ...typed }));
			};
			expect(read('mate', 'site')).toEqual(
				reads(
					`SELECT employees.id, mate.id AS __dbsp_presence_mate, department.id AS "__dbsp_presence_mate.department", site.id AS __dbsp_presence_site, department_1.id AS "__dbsp_presence_site.department", home.id AS __dbsp_presence_home FROM employees ${MATE} LEFT JOIN department AS department ON mate."departmentId" = department.id LEFT JOIN sites AS site ON employees."siteId" = site.id LEFT JOIN department AS department_1 ON site."departmentId" = department_1.id LEFT JOIN department AS home ON employees."homeId" = home.id WHERE department.name = $1`,
				),
			);
			expect(read('site', 'mate')).toEqual(
				reads(
					`SELECT employees.id, site.id AS __dbsp_presence_site, department.id AS "__dbsp_presence_site.department", mate.id AS __dbsp_presence_mate, department_1.id AS "__dbsp_presence_mate.department", home.id AS __dbsp_presence_home FROM employees LEFT JOIN sites AS site ON employees."siteId" = site.id LEFT JOIN department AS department ON site."departmentId" = department.id ${MATE} LEFT JOIN department AS department_1 ON mate."departmentId" = department_1.id LEFT JOIN department AS home ON employees."homeId" = home.id WHERE department_1.name = $1`,
				),
			);
		});

		it('reads a join with on beside an include that starts from another table', () => {
			const query = staff().join('department', {
				as: 'dep',
				on: eq('employees.departmentId', exprRef('dep.id')),
			});
			expect(
				dumped(
					query
						.include('site', { ...none, include: [inner] })
						.include('mate', { ...none, ...typed }),
				),
			).toEqual(
				reads(
					`SELECT employees.id, site.id AS __dbsp_presence_site, department.id AS "__dbsp_presence_site.department", mate.id AS __dbsp_presence_mate FROM employees JOIN department AS dep ON employees."departmentId" = dep.id LEFT JOIN sites AS site ON employees."siteId" = site.id LEFT JOIN department AS department ON site."departmentId" = department.id ${MATE} WHERE dep.name = $1`,
				),
			);
		});

		it('keeps the refusals of two joins or includes that claim one name', () => {
			const mate = { ...none, ...typed };
			expect(() =>
				staff()
					.join('department')
					.include('department', none)
					.include('mate', mate)
					.dump(),
			).toThrow(
				new Error(
					"Join alias 'department' conflicts with include 'department'. Choose a different join alias.",
				),
			);
			expect(() =>
				staff()
					.join('department', { as: 'd' })
					.join('home', { as: 'd' })
					.include('mate', mate)
					.dump(),
			).toThrow(new Error("Query scope already binds qualifier 'd'."));
			expect(() =>
				staff()
					.join('department', { as: 'a' })
					.join('department', { as: 'b' })
					.include('mate', mate)
					.dump(),
			).toThrow(
				new Error(
					"WHERE qualifier 'department' is ambiguous between 'a', 'b'.",
				),
			);
		});

		it('reads a join with on by the name of the relation, not by its table', () => {
			const home = (as: string) =>
				staff()
					.join('department', {
						as,
						on: eq('employees.homeId', exprRef(`${as}.id`)),
					})
					.include('mate', {
						...none,
						where: eq(employees.home.name, 'x'),
					});
			expect(dumped(home('home'))).toEqual(
				reads(
					`SELECT employees.id, mate.id AS __dbsp_presence_mate FROM employees JOIN department AS home ON employees."homeId" = home.id ${MATE} WHERE home.name = $1`,
				),
			);
			expect(() => home('dep').dump()).toThrow(
				new Error(
					"WHERE path 'home.name' starts at table 'employees', from which this query joins no 'home'. Include 'home' to read it.",
				),
			);
		});
	});

	it.each([
		[
			op('=', exprRef('userProfiles.id'), param(5)),
			'user_profiles.id = $1',
			[5],
		],
		[
			fullTextSearch({
				query: 'Ada',
				tableAlias: 'userProfiles',
				fields: [{ name: 'id', boost: 1 }],
			}),
			"user_profiles.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(1, paradedb.parse(field => 'id', query_string => $1))])",
			['Ada'],
		],
	] as const)(
		'uses the emitted snake-case root qualifier in an include WHERE',
		(condition, filter, parameters) => {
			const profiles = schema({
				userProfiles: {
					id: { type: 'integer', primaryKey: true },
					managerId: ref('userProfiles', {
						nullable: true,
						roles: { parent: 'manager', children: 'reports' },
					}),
				},
			});
			const orm = createOrm({
				schema: profiles,
				adapter: createPgCompileOnlyAdapter({
					model: profiles.model,
					dbCasing: 'snake_case',
				}),
			});
			const { sql, params } = orm
				.select('userProfiles')
				.include('manager', { join: 'left', where: condition })
				.dump();

			expect({ sql, params }).toEqual({
				sql: `SELECT user_profiles.*, manager.id AS "manager.id", manager.manager_id AS "manager.managerId", manager.id AS __dbsp_presence_manager FROM user_profiles LEFT JOIN user_profiles AS manager ON user_profiles.manager_id = manager.id WHERE ${filter}`,
				params: parameters,
			});
		},
	);

	it('compiles WHERE clause from include with join:inner and simple eq condition', () => {
		// Reproduces: orm.select('symbols')
		//   .include('file', { join: 'inner', where: eq('project_id', 42) })
		const plan: PlanReport = nativePlan(
			{
				type: 'select',
				from: 'symbols',
				select: { type: 'fields', fields: ['id', 'name'] },
				include: [
					{
						relation: 'file',
						join: 'inner',
						where: {
							kind: 'comparison',
							field: 'project_id',
							operator: 'eq',
							value: 42,
						},
					},
				],
			},
			compileModel,
			{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
		);

		const result = compile(plan);
		const sql = normalizeSQL(result.sql);

		// Must have a JOIN on the files table (deparser renders INNER JOIN as 'JOIN')
		expect(sql).toMatch(/\bjoin\b/i);
		expect(sql).not.toMatch(/left join/i); // must not be LEFT JOIN
		expect(sql).toMatch(/file/i);

		// Must have a WHERE clause filtering by project_id on the joined alias
		expect(sql).toMatch(/where/i);
		expect(sql).toMatch(/project_id\s*=\s*\$1/i); // single parameter, no double-consume
		expect(result.parameters).toContain(42);
	});

	it('compiles WHERE clause from include with join:left and eq condition', () => {
		const plan: PlanReport = nativePlan(
			{
				type: 'select',
				from: 'posts',
				select: { type: 'all' },
				include: [
					{
						relation: 'author',
						join: 'left',
						where: {
							kind: 'comparison',
							field: 'active',
							operator: 'eq',
							value: true,
						},
					},
				],
			},
			compileModel,
			{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
		);

		const result = compile(plan);
		const sql = normalizeSQL(result.sql);

		// WHERE clause with active = $1
		expect(sql).toMatch(/where/i);
		expect(sql).toMatch(/active\s*=\s*\$1/i);
		expect(result.parameters).toContain(true);
	});

	it('produces no WHERE clause when include has no where condition', () => {
		const plan: PlanReport = nativePlan(
			{
				type: 'select',
				from: 'posts',
				select: { type: 'all' },
				include: [
					{
						relation: 'author',
						join: 'inner',
						// No where
					},
				],
			},
			compileModel,
			{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
		);

		const result = compile(plan);
		const sql = normalizeSQL(result.sql);

		// JOIN present but no WHERE clause (join itself is the filter)
		expect(sql).toMatch(/join/i);
		expect(sql).not.toMatch(/\bwhere\b/i);
		expect(result.parameters).toHaveLength(0);
	});

	it('combines root-level WHERE and include WHERE correctly', () => {
		const plan: PlanReport = nativePlan(
			{
				type: 'select',
				from: 'symbols',
				select: { type: 'all' },
				where: {
					kind: 'comparison',
					field: 'type',
					operator: 'eq',
					value: 'function',
				},
				include: [
					{
						relation: 'file',
						join: 'inner',
						where: {
							kind: 'comparison',
							field: 'project_id',
							operator: 'eq',
							value: 7,
						},
					},
				],
			},
			compileModel,
			{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
		);

		const result = compile(plan);
		const sql = normalizeSQL(result.sql);

		// Both conditions must appear
		expect(sql).toMatch(/project_id\s*=\s*\$/i);
		expect(sql).toMatch(/type\s*=\s*\$/i);
		// Both parameter values present
		expect(result.parameters).toContain(7);
		expect(result.parameters).toContain('function');
	});
});
