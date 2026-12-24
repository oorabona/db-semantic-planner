import {
	and,
	caseWhen,
	createOrm,
	eq,
	existsSubquery,
	exprRef,
	fn,
	fullTextSearch,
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

		describe('an include written with its table name', () => {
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

			it.each([
				['its key, taken as an alias by a nested include', 'files', 'file'],
				[
					'its relation, taken as an alias by a nested include',
					'file',
					'file_1',
				],
			])('resolves %s', (_name, nested, alias) => {
				const { sql, params } = ormWith(nested)
					.select('uses')
					.columns(['id'])
					.include('definition', {
						join: 'left',
						select: id,
						include: [{ relation: nested, join: 'left', select: id }],
					})
					.include('files' as 'file', {
						join: 'left',
						select: id,
						where: eq(`${nested}.path`, 'a'),
					})
					.dump();
				expect({ sql, params }).toEqual({
					sql: `SELECT uses.id, definition.id AS "definition.id", definition.id AS __dbsp_presence_definition, ${nested}.id AS "definition.${nested}.id", ${nested}.id AS "__dbsp_presence_definition.${nested}", ${alias}.id AS "files.id", ${alias}.id AS __dbsp_presence_files FROM uses LEFT JOIN definitions AS definition ON uses."defId" = definition.id LEFT JOIN files AS ${nested} ON definition."fileId" = ${nested}.id LEFT JOIN files AS ${alias} ON uses."fileId" = ${alias}.id WHERE ${alias}.path = $1`,
					params: ['a'],
				});
			});

			it.each([
				['its relation', 'file.path', {}, 'files'],
				[
					'the relation it names with via',
					'file.path',
					{ via: 'file' },
					'file',
				],
				['its alias, which no relation declares', 'file_1.path', {}, 'files'],
			] as const)(
				'resolves %s in the filter of a sibling',
				(_name, field, options, key) => {
					const { sql, params } = ormWith('file')
						.select('uses')
						.columns(['id'])
						.include('definition', {
							join: 'left',
							select: id,
							where: eq(field, 'a'),
							include: [{ relation: 'file', join: 'left', select: id }],
						})
						.include('files' as 'file', {
							join: 'left',
							select: id,
							...options,
						})
						.dump();
					expect({ sql, params }).toEqual({
						sql: `SELECT uses.id, definition.id AS "definition.id", definition.id AS __dbsp_presence_definition, file.id AS "definition.file.id", file.id AS "__dbsp_presence_definition.file", file_1.id AS "${key}.id", file_1.id AS __dbsp_presence_${key} FROM uses LEFT JOIN definitions AS definition ON uses."defId" = definition.id LEFT JOIN files AS file ON definition."fileId" = file.id LEFT JOIN files AS file_1 ON uses."fileId" = file_1.id WHERE file_1.path = $1`,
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
					.include('files' as 'file', {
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
					sql: 'SELECT uses.id, file.id AS "files.id", file.id AS __dbsp_presence_files FROM uses LEFT JOIN files AS file ON uses."fileId" = file.id WHERE EXISTS (SELECT 1 FROM files AS files_sq WHERE files_sq.path = $1)',
					params: ['a'],
				});
			});

			it('leaves the table name to a nested include that reads the same table', () => {
				const { sql, params } = ormWith('file')
					.select('uses')
					.columns(['id'])
					.include('files' as 'file', { join: 'left', select: id })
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
					sql: 'SELECT uses.id, file.id AS "files.id", file.id AS __dbsp_presence_files, definition.id AS "definition.id", definition.id AS __dbsp_presence_definition, file_1.id AS "definition.file.id", file_1.id AS "__dbsp_presence_definition.file" FROM uses LEFT JOIN files AS file ON uses."fileId" = file.id LEFT JOIN definitions AS definition ON uses."defId" = definition.id LEFT JOIN files AS file_1 ON definition."fileId" = file_1.id WHERE file_1.path = $1',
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

		it('reads a typed path from a nested include written with its table name', () => {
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
					include: [{ relation: 'files', join: 'left', select: id }],
				})
				.dump();
			expect({ sql, params }).toEqual({
				sql: 'SELECT uses.id, file.id AS "file.id", file.id AS __dbsp_presence_file, definition.id AS "definition.id", definition.id AS __dbsp_presence_definition, file_1.id AS "definition.files.id", file_1.id AS "__dbsp_presence_definition.files" FROM uses LEFT JOIN files AS file ON uses."fileId" = file.id LEFT JOIN definitions AS definition ON uses."defId" = definition.id LEFT JOIN files AS file_1 ON definition."fileId" = file_1.id WHERE file_1.path = $1',
				params: ['a'],
			});
		});

		it('keeps a manual join alias ahead of the relation of an include', () => {
			const tables = schema({
				files: { id: { type: 'integer', primaryKey: true } },
				audit: { id: { type: 'integer', primaryKey: true } },
				uses: {
					id: { type: 'integer', primaryKey: true },
					fileId: ref('files', { as: 'file', inverse: 'uses' }),
				},
			});
			const db = createOrm({
				schema: tables,
				adapter: createPgCompileOnlyAdapter({ model: tables.model }),
			});
			const dump = (where: Where) => {
				const { sql, params } = db
					.select('uses')
					.columns(['id'])
					.join('audit', { as: 'file', on: eq('uses.id', exprRef('file.id')) })
					.include('files' as 'file', {
						join: 'left',
						select: id,
						where,
					})
					.dump();
				return { sql, params };
			};
			const expected = {
				sql: 'SELECT uses.id, file_1.id AS "files.id", file_1.id AS __dbsp_presence_files FROM uses JOIN audit AS file ON uses.id = file.id LEFT JOIN files AS file_1 ON uses."fileId" = file_1.id WHERE file.id = $1',
				params: [5],
			};
			expect(dump(eq('file.id', 5))).toEqual(expected);
			expect(dump(eq(db.tables.uses.file.id, 5))).toEqual(expected);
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

			it('reads a typed path in the first of two other branches', () => {
				const mentor = { relation: 'mentor', ...left };
				const { sql, params } = query()
					.include('manager', { ...left, include: [mentor] })
					.include('employees', { ...left, include: [mentor] })
					.include('team', {
						...left,
						where: eq(staff.tables.employees.mentor.id, 5),
					})
					.dump();
				expect({ sql, params }).toEqual({
					sql: 'SELECT employees.id, manager.id AS "manager.id", manager.id AS __dbsp_presence_manager, mentor.id AS "manager.mentor.id", mentor.id AS "__dbsp_presence_manager.mentor", employees_1.id AS "employees.id", employees_1.id AS __dbsp_presence_employees, mentor_1.id AS "employees.mentor.id", mentor_1.id AS "__dbsp_presence_employees.mentor", team.id AS "team.id", team.id AS __dbsp_presence_team FROM employees LEFT JOIN employees AS manager ON employees."managerId" = manager.id LEFT JOIN employees AS mentor ON manager."mentorId" = mentor.id LEFT JOIN employees AS employees_1 ON employees."selfId" = employees_1.id LEFT JOIN employees AS mentor_1 ON employees_1."mentorId" = mentor_1.id LEFT JOIN teams AS team ON employees."teamId" = team.id WHERE mentor.id = $1',
					params: [5],
				});
			});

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
				['employees', 'text', eq('employees.id', 5)],
				['mentor', 'text', eq('employees.id', 5)],
				['mentor', 'a typed path', eq(staff.tables.employees.employees.id, 5)],
			] as const)(
				'keeps the root ahead of an include with its name, in a filter of %s written as %s',
				(filtered, _form, predicate) => {
					const where = { where: predicate };
					const { sql, params } = query()
						.include('employees', {
							...left,
							...(filtered === 'employees' && where),
						})
						.include('mentor', { ...left, ...(filtered === 'mentor' && where) })
						.dump();
					expect({ sql, params }).toEqual({
						sql: 'SELECT employees.id, employees_1.id AS "employees.id", employees_1.id AS __dbsp_presence_employees, mentor.id AS "mentor.id", mentor.id AS __dbsp_presence_mentor FROM employees LEFT JOIN employees AS employees_1 ON employees."selfId" = employees_1.id LEFT JOIN employees AS mentor ON employees."mentorId" = mentor.id WHERE employees.id = $1',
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
