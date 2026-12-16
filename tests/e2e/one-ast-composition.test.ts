/**
 * Composed statements on a real database (ADR 0012): a set operation keeps
 * its grouping, and an orm.recursive depth guard cuts the walk where it says.
 */
import {
	createPgAdapter,
	createPgCompileOnlyAdapter,
} from '@dbsp/adapter-pgsql';
import {
	any,
	caseWhen,
	cast,
	createHookManager,
	createOrm,
	eq,
	exists,
	exprRef,
	fn,
	inSubquery,
	isNull,
	literal,
	op,
	outerRef,
	param,
	planRecursive,
	type QueryHookContext,
	rangeOverlaps,
	rawExists,
	ref,
	schema,
	subquery,
} from '@dbsp/core';
import { compile as compileNql } from '@dbsp/nql';
import type { CompiledNqlQuery, QueryIntent } from '@dbsp/types';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SQLITE_CAPABILITIES } from '../../packages/core/src/dialects/index.js';
import { createMockAdapter } from '../../packages/core/src/dx/test-utils.js';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	execInSchema,
	getTestAdapter,
	getTestPool,
} from './testkit/index.js';

const SCHEMA = 'one_ast_composition_e2e';

const compositionSchema = schema({
	a_values: { id: { type: 'integer', primaryKey: true }, v: 'integer' },
	b_values: { id: { type: 'integer', primaryKey: true }, v: 'integer' },
	c_values: { id: { type: 'integer', primaryKey: true }, v: 'integer' },
	nodes: {
		id: { type: 'integer', primaryKey: true },
		parentId: { type: 'integer', nullable: true },
	},
} as const);

const nodeRelations = schema({
	nodes: {
		id: { type: 'integer', primaryKey: true },
		parentId: ref('nodes', {
			nullable: true,
			roles: { parent: 'parent', children: 'children' },
		}),
	},
});

beforeAll(async () => {
	await dropSchema(SCHEMA);
	await createSchema(SCHEMA);
	await execInSchema(
		SCHEMA,
		`CREATE TABLE a_values (id integer PRIMARY KEY, v integer NOT NULL);
		 CREATE TABLE b_values (id integer PRIMARY KEY, v integer NOT NULL);
		 CREATE TABLE c_values (id integer PRIMARY KEY, v integer NOT NULL);
		 INSERT INTO a_values (id, v) VALUES (1, 1);
		 INSERT INTO b_values (id, v) VALUES (1, 1);
		 INSERT INTO c_values (id, v) VALUES (1, 2);
		 CREATE TABLE nodes (id integer PRIMARY KEY, parent_id integer, hidden timestamp);
		 INSERT INTO nodes (id, parent_id) VALUES
		   (1, NULL), (2, 1), (3, 2), (4, 3), (5, 4), (6, 5);
		 CREATE TABLE chain (id integer PRIMARY KEY, hidden timestamp);
		 CREATE TABLE categories (id integer PRIMARY KEY, title text);
		 INSERT INTO categories VALUES (1, 'warm'), (2, 'cool');
		 CREATE TABLE widgets (id integer PRIMARY KEY, label text, description text, size_id integer, color_id integer);
		 INSERT INTO widgets VALUES (8, 'label-8', 'description-8', 1, 2),
		   (9, 'label-9', 'description-9', 2, 1);
		 CREATE TABLE widget_edges (from_id integer PRIMARY KEY, to_id integer, note text);
		 INSERT INTO widget_edges VALUES (9, 8, 'edge-8');
		 CREATE TABLE widget_archive (id integer PRIMARY KEY);
		 CREATE TABLE visible_categories (category_id integer PRIMARY KEY);
		 INSERT INTO visible_categories VALUES (1);
		 CREATE TABLE range_widgets (id integer PRIMARY KEY, period daterange);
		 INSERT INTO range_widgets VALUES (8, daterange('2026-01-03', '2026-01-09'));
		 CREATE TABLE casing_values (id integer PRIMARY KEY, value_key text, "valueKey" text);
		 INSERT INTO casing_values VALUES (1, 'snake value', 'camel value');`,
	);
});

afterAll(async () => {
	await dropSchema(SCHEMA);
	await closeTestDb();
});

describe('composed statements on PostgreSQL (ADR 0012)', () => {
	describe('builder issuing context', () => {
		const id = { type: 'integer', primaryKey: true } as const;
		const labels = schema({ widgets: { id, label: 'text' } });
		const descriptions = schema({ widgets: { id, description: 'text' } });
		const edges = schema({
			widget_edges: { from_id: id, to_id: 'integer', note: 'text' },
		});
		const categoryModel = (column: 'size_id' | 'color_id') =>
			schema({
				widgets: {
					id,
					size_id:
						column === 'size_id'
							? ref('categories', { as: 'category' })
							: 'integer',
					color_id:
						column === 'color_id'
							? ref('categories', { as: 'category' })
							: 'integer',
				},
				categories: { id, title: 'text' },
			});
		const compileOnly = () =>
			createPgCompileOnlyAdapter({ dbCasing: 'snake_case' });

		async function withBorrowed(
			run: (
				client: PoolClient,
				adapter: ReturnType<typeof createPgAdapter>,
			) => Promise<void>,
		): Promise<void> {
			const client = await (await getTestPool()).connect();
			try {
				await client.query('BEGIN');
				await run(
					client,
					createPgAdapter(client, {
						borrowedClient: true,
						dbCasing: 'snake_case',
					}),
				);
			} finally {
				try {
					await client.query('ROLLBACK');
				} finally {
					client.release();
				}
			}
		}

		it('refuses to assign the surrounding schema to an unqualified body (#1078)', async () => {
			const target = createOrm({
				schema: labels,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const source = createOrm({ schema: labels, adapter: compileOnly() });
			const body = source.select('widgets').where(eq('id', -1));
			expect(() =>
				target.select('widgets').where(rawExists(body)).dump(),
			).toThrow(/schema scope/);
		});

		it('compares constructor schemas with explicit builder scopes', async () => {
			const definition = schema({ widgets: { id }, categories: { id } });
			const root = createOrm({
				schema: definition,
				adapter: await getTestAdapter(),
			});
			const scoped = root.withSchema(SCHEMA);
			const configured = (schemaName: string) =>
				createOrm({
					schema: definition,
					adapter: createPgCompileOnlyAdapter({
						schemaName,
						dbCasing: 'snake_case',
					}),
				});
			const condition = (source: typeof root) =>
				rawExists(source.select('categories').where(eq('id', 1)));
			const query = scoped
				.select('widgets')
				.columns(['id'])
				.where(condition(configured(SCHEMA)))
				.orderBy('id');
			expect(query.dump()).toMatchObject({
				sql: 'SELECT widgets.id FROM one_ast_composition_e2e.widgets WHERE EXISTS (SELECT 1 FROM one_ast_composition_e2e.categories AS categories_sq WHERE categories_sq.id = $1) ORDER BY widgets.id ASC',
				params: [1],
			});
			expect(await query.all()).toStrictEqual([{ id: 8 }, { id: 9 }]);
			expect(() =>
				scoped
					.select('widgets')
					.where(condition(configured('pg_temp')))
					.dump(),
			).toThrow(/schema scope/);
			expect(() =>
				root
					.select('widgets')
					.where(condition(configured(SCHEMA)))
					.dump(),
			).toThrow(/schema scope/);
		});

		it('uses the configured scope after an empty preview override and refuses an invalid configured scope', () => {
			const definition = schema({
				widgets: { id, size_id: 'integer' },
				categories: { id },
			});
			const configured = (schemaName: string) =>
				createOrm({
					schema: definition,
					adapter: createPgCompileOnlyAdapter({ schemaName }),
				});
			const root = configured(SCHEMA);
			const body = root.select('categories').columns(['id']).where(eq('id', 1));
			const update = root
				.update('widgets')
				.set({ size_id: body.asExpr('new_size') })
				.where(eq('id', 8));
			expect(update.dump({ schemaName: '' })).toMatchObject({
				sql: 'UPDATE one_ast_composition_e2e.widgets SET size_id = (SELECT categories.id FROM one_ast_composition_e2e.categories WHERE categories.id = $1) WHERE widgets.id = $2',
				parameters: [1, 8],
			});
			expect(() =>
				configured('').select('categories').columns(['id']).dump(),
			).toThrow('PgPhysicalModel schema must be a non-empty string.');
		});

		it('uses the issuing relation in a JOIN predicate (#1388)', async () => {
			const target = createOrm({
				schema: categoryModel('size_id'),
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const source = createOrm({
				schema: categoryModel('color_id'),
				adapter: compileOnly(),
			});
			const joined = (issuer: typeof source) =>
				target
					.select('widgets')
					.columns(['id'])
					.join('categories', {
						as: 'joined',
						on: inSubquery(
							'widgets.id',
							issuer
								.select('widgets')
								.columns(['id'])
								.where(exists('category', { where: eq('title', 'warm') })),
						),
					});
			expect(await joined(source.withSchema(SCHEMA)).all()).toStrictEqual([
				{ id: 9 },
				{ id: 9 },
			]);
			expect(() => joined(source).dump()).toThrow(/schema scope/);
		});

		it('uses the issuing relation in UPDATE SET and DELETE WHERE (#1388)', async () => {
			await withBorrowed(async (client, adapter) => {
				const target = createOrm({
					schema: categoryModel('size_id'),
					adapter,
				}).withSchema(SCHEMA);
				const source = createOrm({
					schema: categoryModel('color_id'),
					adapter: compileOnly(),
				}).withSchema(SCHEMA);
				const body = source
					.select('widgets')
					.columns(['id'])
					.where(exists('category', { where: eq('title', 'warm') }));
				const update = target
					.update('widgets')
					.set({ size_id: body.limit(1) })
					.where(eq('id', 8))
					.returning(['id', 'size_id']);
				const deleteRows = target
					.delete('widgets')
					.where(inSubquery('id', body))
					.returning(['id']);
				const submitted = vi.spyOn(client, 'query');
				try {
					expect
						.soft(await update.execute())
						.toStrictEqual([{ id: 8, size_id: 9 }]);
					expect.soft(await deleteRows.execute()).toStrictEqual([{ id: 9 }]);
					const statements = submitted.mock.calls.map(
						([request]: readonly unknown[]) =>
							typeof request === 'string'
								? request
								: (request as { text: string }).text,
					);
					expect(statements).toEqual(
						expect.arrayContaining([
							expect.stringMatching(/^UPDATE /),
							expect.stringMatching(/^DELETE /),
						]),
					);
				} finally {
					submitted.mockRestore();
				}
			});
		});

		it('renders a scalar field declared only by the issuing model (#963)', async () => {
			const target = createOrm({
				schema: labels,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const source = createOrm({
				schema: descriptions,
				adapter: compileOnly(),
			}).withSchema(SCHEMA);
			const body = source
				.select('widgets')
				.columns(['description'])
				.where(eq('id', 9));
			expect(
				await target
					.select('widgets')
					.columns([body.asExpr('copy')])
					.where(eq('id', 8))
					.all(),
			).toStrictEqual([{ copy: 'description-9' }]);
			expect(await target.selectExpression(body).execute()).toStrictEqual([
				{ description: 'description-9' },
			]);
		});

		it('keeps operand type metadata from distinct declarations of the same table', async () => {
			const outer = schema({ range_widgets: { id } });
			const inner = schema({
				range_widgets: { id, period: { type: 'daterange' } },
			});
			const target = createOrm({
				schema: outer,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const source = createOrm({
				schema: inner,
				adapter: compileOnly(),
			}).withSchema(SCHEMA);
			const body = source
				.select('range_widgets')
				.where(
					rangeOverlaps('period', { lower: '2026-01-05', upper: '2026-01-06' }),
				);
			const query = target
				.select('range_widgets')
				.columns(['id'])
				.where(eq('id', 8))
				.where(rawExists(body));
			expect(query.dump()).toMatchObject({
				sql: "SELECT range_widgets.id FROM one_ast_composition_e2e.range_widgets WHERE range_widgets.id = $1 AND EXISTS (SELECT 1 FROM one_ast_composition_e2e.range_widgets AS range_widgets_sq WHERE range_widgets_sq.period && daterange($2, $3, '[)'))",
				params: [8, '2026-01-05', '2026-01-06'],
			});
			expect(await query.all()).toStrictEqual([{ id: 8 }]);
		});

		it.each(['missing field', 'scalar star'] as const)(
			'checks %s against the issuer before submission',
			async (form) => {
				await withBorrowed(async (client, adapter) => {
					const source = createOrm({
						schema: descriptions,
						adapter: compileOnly(),
					}).withSchema(SCHEMA);
					const missing = source
						.select('widgets')
						.where(eq('label', 'label-9'));
					const diagnostic =
						form === 'missing field'
							? "Declared column 'widgets.label' is absent from the physical model."
							: 'scalar subquery body projects 2 columns; a scalar subquery yields one value.';
					const query =
						form === 'missing field'
							? createOrm({ schema: labels, adapter })
									.withSchema(SCHEMA)
									.select('widgets')
									.where(rawExists(missing))
							: createOrm({ schema: schema({ widgets: { id } }), adapter })
									.withSchema(SCHEMA)
									.select('widgets')
									.columns([source.select('widgets').limit(1).asExpr('copy')]);
					if (form === 'missing field')
						expect.soft(() => missing.dump()).toThrow(diagnostic);
					const submitted = vi.spyOn(client, 'query');
					try {
						await expect.soft(query.all()).rejects.toThrow(diagnostic);
						expect(submitted).not.toHaveBeenCalled();
					} finally {
						submitted.mockRestore();
					}
				});
			},
		);

		it('uses an issuer-only projection in a supported include filter', async () => {
			const issuingModel = schema({ visible_categories: { category_id: id } });
			const source = createOrm({
				schema: issuingModel,
				adapter: compileOnly(),
			});
			const target = createOrm({
				schema: categoryModel('size_id'),
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const query = (issuer: typeof source) =>
				target
					.select('widgets')
					.columns(['id'])
					.orderBy('id')
					.include('category', {
						join: 'left',
						where: inSubquery(
							'id',
							issuer.select('visible_categories').columns(['category_id']),
						),
					});
			expect(await query(source.withSchema(SCHEMA)).all()).toStrictEqual([
				{ id: 8, category: { id: 1, title: 'warm' } },
			]);
			expect(
				await target
					.select('widgets')
					.columns(['id'])
					.orderBy('id')
					.include('category', { join: 'left' })
					.all(),
			).toStrictEqual([
				{ id: 8, category: { id: 1, title: 'warm' } },
				{ id: 9, category: { id: 2, title: 'cool' } },
			]);
			expect(() => query(source).dump()).toThrow(/schema scope/);
		});

		it('uses the issuing model and scope in a FROM-less SELECT without compiler capture', async () => {
			const executing = createPgAdapter(await getTestPool(), {
				dbCasing: 'snake_case',
				deriveFkColumnName: (table) => `${table}_id`,
			});
			const target = createOrm({
				schema: labels,
				adapter: executing,
			}).withSchema(SCHEMA);
			const issuer = createOrm({
				schema: descriptions,
				adapter: compileOnly(),
			});
			const scalar = (o: typeof issuer) =>
				o.select('widgets').columns(['description']).where(eq('id', 9));
			expect(
				await target
					.selectExpression(scalar(issuer.withSchema(SCHEMA)))
					.execute(),
			).toStrictEqual([{ description: 'description-9' }]);
			expect(() => target.selectExpression(scalar(issuer))).toThrow(
				/schema scope/,
			);
		});

		it('checks the context of a builder below another issued scalar', async () => {
			const target = createOrm({
				schema: labels,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const issuer = createOrm({
				schema: descriptions,
				adapter: compileOnly(),
			});
			const query = (o: typeof issuer) => {
				const inner = o
					.select('widgets')
					.columns(['description'])
					.where(eq('id', 9));
				const middle = target
					.select('widgets')
					.columns([inner.asExpr('description')])
					.where(eq('id', 8));
				return target
					.select('widgets')
					.columns([middle.asExpr('copy')])
					.where(eq('id', 8));
			};
			expect(await query(issuer.withSchema(SCHEMA)).all()).toStrictEqual([
				{ copy: 'description-9' },
			]);
			expect(() => query(issuer).dump()).toThrow(/schema scope/);
		});

		it('preserves the issuing context when the planner rewrites a scalar body', async () => {
			const model = categoryModel('size_id');
			const target = createOrm({
				schema: model,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const issuerModel = schema(
				{
					widgets: { id, size_id: ref('categories', { as: 'category' }) },
					categories: { id, title: 'text' },
				},
				undefined,
				{
					defaultFilters: { categories: eq('title', 'cool') },
				},
			);
			const issuer = createOrm({ schema: issuerModel, adapter: compileOnly() });
			const body = (o: typeof issuer) =>
				o
					.select('categories')
					.columns(['title'])
					.where(
						inSubquery(
							'id',
							subquery('widgets').select('size_id').where(eq('id', 8)),
						),
					)
					.limit(1);
			const control = target.selectExpression(body(issuer.withSchema(SCHEMA)));
			expect(control).toMatchObject({
				sql: 'SELECT (SELECT categories.title FROM one_ast_composition_e2e.categories WHERE categories.title = $1 AND EXISTS (SELECT 1 FROM one_ast_composition_e2e.widgets AS widgets_exists_0 WHERE categories.id = widgets_exists_0.size_id AND widgets_exists_0.id = $2) LIMIT 1)',
				parameters: ['cool', 8],
			});
			expect(await control.execute()).toStrictEqual([{ title: null }]);
			expect(() => target.selectExpression(body(issuer))).toThrow(
				/schema scope/,
			);
		});

		it('keeps an outer reference on the containing model and local fields on the issuing model', async () => {
			await withBorrowed(async (client, adapter) => {
				await client.query(
					'UPDATE one_ast_composition_e2e.widgets SET label = $1 WHERE id = $2',
					['description-9', 8],
				);
				const target = createOrm({ schema: labels, adapter }).withSchema(
					SCHEMA,
				);
				const source = createOrm({
					schema: descriptions,
					adapter: compileOnly(),
				}).withSchema(SCHEMA);
				const body = source
					.select('widgets')
					.columns(['description'])
					.where(eq('description', outerRef('label')));
				const query = target
					.select('widgets')
					.columns(['id', body.asExpr('copy')])
					.orderBy('id');
				expect(await query.all()).toStrictEqual([
					{ id: 8, copy: 'description-9' },
					{ id: 9, copy: null },
				]);
			});
		});

		it.each([true, false])(
			'checks the body accepted by the update hook (matching scope: %s)',
			async (compatible) => {
				await withBorrowed(async (client, adapter) => {
					const model = categoryModel('size_id');
					const issuer = createOrm({ schema: model, adapter: compileOnly() });
					const scopedIssuer = issuer.withSchema(SCHEMA);
					const body = (source: typeof issuer, id: number) =>
						source.select('widgets').columns(['id']).where(eq('id', id));
					const hook = vi.fn();
					const target = createOrm({
						schema: model,
						adapter,
						hooks: createHookManager().beforeMutation((context) => {
							hook(context);
							return {
								...context,
								data: { size_id: body(compatible ? scopedIssuer : issuer, 9) },
							} as typeof context;
						}),
					}).withSchema(SCHEMA);
					const candidate = target
						.update('widgets')
						.set({ size_id: body(compatible ? issuer : scopedIssuer, 8) })
						.where(eq('id', 8))
						.returning(['id', 'size_id']);
					const submitted = vi.spyOn(client, 'query');
					try {
						if (compatible) {
							expect(await candidate.execute()).toStrictEqual([
								{ id: 8, size_id: 9 },
							]);
							expect(submitted).toHaveBeenCalledWith(
								expect.stringMatching(
									/^UPDATE one_ast_composition_e2e.widgets /,
								),
								[9, 8],
							);
						} else {
							await expect(candidate.execute()).rejects.toThrow(/schema scope/);
							expect(submitted).not.toHaveBeenCalled();
						}
						expect(hook).toHaveBeenCalledTimes(1);
					} finally {
						submitted.mockRestore();
					}
				});
			},
		);

		it.each([true, false])(
			'checks the body accepted by the read hook (matching scope: %s)',
			async (compatible) => {
				await withBorrowed(async (client, adapter) => {
					const issuer = createOrm({ schema: labels, adapter: compileOnly() });
					const unqualified = rawExists(
						issuer.select('widgets').where(eq('id', -1)),
					);
					const matching = rawExists(
						issuer.withSchema(SCHEMA).select('widgets').where(eq('id', 8)),
					);
					const hook = vi.fn((context: QueryHookContext) => ({
						...context,
						intent: {
							...context.intent,
							where: compatible ? matching : unqualified,
						},
					}));
					const target = createOrm({
						schema: labels,
						adapter,
						hooks: createHookManager().beforeQuery(hook),
					}).withSchema(SCHEMA);
					const candidate = target
						.select('widgets')
						.columns(['id'])
						.where(compatible ? unqualified : matching)
						.where(eq('id', 8))
						.orderBy('id');
					const submitted = vi.spyOn(client, 'query');
					try {
						if (compatible) {
							expect(await candidate.all()).toStrictEqual([
								{ id: 8 },
								{ id: 9 },
							]);
						} else {
							await expect(candidate.all()).rejects.toThrow(/schema scope/);
							expect(submitted).not.toHaveBeenCalled();
						}
						expect(hook).toHaveBeenCalledTimes(1);
					} finally {
						submitted.mockRestore();
					}
				});
			},
		);

		it.each([true, false])(
			'keeps policy only for an issued body retained by the hook (shallow copy: %s)',
			async (shallow) => {
				const tables = {
					widgets: { id },
					categories: { id, title: 'text' },
				} as const;
				const source = createOrm({
					schema: schema(tables, undefined, {
						defaultFilters: { categories: eq('title', 'warm') },
					}),
					adapter: compileOnly(),
				}).withSchema(SCHEMA);
				const hook = vi.fn((context: QueryHookContext) => ({
					...context,
					intent: shallow
						? { ...context.intent }
						: structuredClone(context.intent),
				}));
				const target = createOrm({
					schema: schema(tables, undefined, {
						defaultFilters: { categories: eq('title', 'cool') },
					}),
					adapter: await getTestAdapter(),
					hooks: createHookManager().beforeQuery(hook),
				}).withSchema(SCHEMA);
				const body = source.select('categories').where(eq('id', 1));
				const rows = await target
					.select('widgets')
					.columns(['id'])
					.where(eq('id', 8))
					.where(rawExists(body))
					.all();
				expect(rows).toStrictEqual(shallow ? [{ id: 8 }] : []);
				expect(hook).toHaveBeenCalledTimes(1);
			},
		);

		it('checks the CTE body of a chain that closes with an INSERT', async () => {
			await withBorrowed(async (client, adapter) => {
				const model = schema({ widgets: { id }, widget_archive: { id } });
				const issuer = createOrm({ schema: model, adapter: compileOnly() });
				const target = createOrm({ schema: model, adapter }).withSchema(SCHEMA);
				const body = issuer
					.select('widgets')
					.columns(['id'])
					.where(eq('id', 8));
				const mutation = target
					.withCte('candidate')
					.as(body)
					.query((db) =>
						db.insert('widget_archive').from('candidate', { columns: ['id'] }),
					);
				const submitted = vi.spyOn(client, 'query');
				try {
					await expect(mutation.execute()).rejects.toThrow(/schema scope/);
					expect(submitted).not.toHaveBeenCalled();
				} finally {
					submitted.mockRestore();
				}
			});
		});

		it('uses each recursive arm’s issuing model (#1134)', async () => {
			const target = createOrm({
				schema: labels,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const anchor = createOrm({
				schema: descriptions,
				adapter: compileOnly(),
			}).withSchema(SCHEMA);
			const step = createOrm({
				schema: edges,
				adapter: compileOnly(),
			}).withSchema(SCHEMA);
			const query = target
				.recursive('tree', {
					base: anchor
						.select('widgets')
						.columns(['id', 'description'])
						.where(eq('id', 9)),
					step: step
						.select('widget_edges')
						.columns([
							exprRef('widget_edges.to_id').as('id'),
							exprRef('widget_edges.note').as('description'),
						])
						.join('tree', {
							on: eq('widget_edges.from_id', exprRef('tree.id')),
						}),
				})
				.orderBy('id');
			expect(await query.all()).toStrictEqual([
				{ id: 8, description: 'edge-8' },
				{ id: 9, description: 'description-9' },
			]);
		});

		it('uses the issuing relation in a planned recursive start predicate', async () => {
			await withBorrowed(async (_, adapter) => {
				const model = categoryModel('size_id').model;
				const source = createOrm({
					schema: categoryModel('color_id'),
					adapter: compileOnly(),
				}).withSchema(SCHEMA);
				const body = source
					.select('widgets')
					.columns(['id'])
					.where(exists('category', { where: eq('title', 'warm') }));
				const report = planRecursive(
					{
						type: 'recursive',
						cteName: 'tree',
						start: {
							from: 'widgets',
							nodeIdExpr: { kind: 'column', name: 'id' },
							where: inSubquery('id', body),
						},
						traversal: {
							kind: 'adjacency',
							nodeTable: 'widgets',
							nodeId: 'id',
							parentId: 'size_id',
							direction: 'descendants',
						},
						maxDepth: 1,
					},
					model,
				);
				const compiled = adapter.compileRecursive(report, model, {
					schemaName: SCHEMA,
				});
				expect(await adapter.execute(compiled)).toStrictEqual([{ id: 9 }]);
			});
		});

		it('compiles an issued binding under its own declared model', async () => {
			const issuer = createOrm({
				schema: descriptions,
				adapter: compileOnly(),
			}).withSchema(SCHEMA);
			const { intent } = issuer
				.withCte('body')
				.as(issuer.select('widgets').columns(['description']))
				.query((db) => db.select('body'))
				.dump();
			const body = intent.ctes[0];
			if (body?.kind !== 'simpleCte')
				throw new Error('Expected the issued CTE body.');
			const adapter = await getTestAdapter();
			const program: CompiledNqlQuery = {
				bindings: new Map([['body', body.query]]),
				query: {
					type: 'select',
					from: 'body',
					select: { type: 'fields', fields: ['description'] },
					orderBy: [{ field: 'description', direction: 'asc' }],
				},
			};
			expect(() =>
				adapter.compile(program, {
					model: labels.model,
					schemaName: 'pg_temp',
				}),
			).toThrow(
				'the issued builder schema scope must match the statement schema scope',
			);
			const compiled = adapter.compile(program, {
				model: labels.model,
				schemaName: SCHEMA,
			});
			expect(await adapter.execute(compiled)).toStrictEqual([
				{ description: 'description-8' },
				{ description: 'description-9' },
			]);
		});

		it.each([
			'binding',
			'descriptors',
			'resolved descriptor',
			'direct',
			'same model',
			'alias',
			'unnest',
		] as const)(
			'uses the producing composite through %s (#1441)',
			async (route) => {
				await withBorrowed(async (client, adapter) => {
					await client.query(`
					CREATE TYPE pg_temp.exact_pair AS (n int4, amount numeric);
					CREATE TYPE pg_temp.rounded_pair AS (n int4, amount numeric(3,0));
					CREATE TEMP TABLE read_pairs (id int4, pair pg_temp.exact_pair) ON COMMIT DROP;
					CREATE TEMP TABLE read_widgets (id int4) ON COMMIT DROP;
					INSERT INTO read_pairs VALUES (1, '(7,1.4)'), (2, '(7,2.1)');
					INSERT INTO read_widgets VALUES (8), (9);
				`);
					const definition = (dbType: string) =>
						({
							read_pairs: {
								id,
								pair: { type: 'text', dbType, dbTypeKind: 'composite' },
							},
							read_widgets: { id },
							bound_pair: { pair: 'text' },
						}) as const;
					const producer = createOrm({
						schema: schema(definition('pg_temp.exact_pair')),
						adapter,
					});
					const consumerSchema = schema({
						...definition('pg_temp.rounded_pair'),
						aliased_pair: { projected_pair: 'text' },
					});
					const consumer = createOrm({ schema: consumerSchema, adapter });
					if (route === 'direct' || route === 'same model') {
						const predicateOrm = route === 'direct' ? consumer : producer;
						const query = producer
							.withCte('read_body')
							.as(producer.select('read_pairs').columns(['pair']))
							.query(
								producer
									.select('read_widgets')
									.columns(['id'])
									.where(
										rawExists(
											predicateOrm
												.select('read_body' as never)
												.where(eq('pair', param('(7,1.4)'))),
										),
									)
									.orderBy('id'),
							);
						expect(query.dump()).toMatchObject({
							sql: 'WITH read_body AS (SELECT read_pairs.pair FROM read_pairs) SELECT read_widgets.id FROM read_widgets WHERE EXISTS (SELECT 1 FROM read_body AS read_body_sq WHERE read_body_sq.pair = CAST($1 AS pg_temp.exact_pair)) ORDER BY read_widgets.id ASC',
							params: ['(7,1.4)'],
						});
						expect(await query.all()).toStrictEqual([{ id: 8 }, { id: 9 }]);
						return;
					}
					if (route === 'alias' || route === 'unnest') {
						const projected =
							route === 'alias'
								? producer
										.withCte('read_body')
										.as(producer.select('read_pairs').columns(['pair']))
										.withCte('aliased_pair')
										.as((db) =>
											db
												.select('read_body')
												.columns([exprRef('pair').as('projected_pair')]),
										)
								: producer
										.withCte('aliased_pair')
										.fromUnnest(
											{ projected_pair: ['(7,1.4)'] },
											{ projected_pair: 'pg_temp.exact_pair' },
										);
						const query = projected.query(
							producer
								.select('read_widgets')
								.columns(['id'])
								.where(
									rawExists(
										consumer
											.select('aliased_pair')
											.where(eq('projected_pair', param('(7,1.4)'))),
									),
								)
								.orderBy('id'),
						);
						if (route === 'alias') {
							expect(query.dump()).toMatchObject({
								sql: 'WITH read_body AS (SELECT read_pairs.pair FROM read_pairs), aliased_pair AS (SELECT pair AS projected_pair FROM read_body) SELECT read_widgets.id FROM read_widgets WHERE EXISTS (SELECT 1 FROM aliased_pair AS aliased_pair_sq WHERE aliased_pair_sq.projected_pair = CAST($1 AS pg_temp.exact_pair)) ORDER BY read_widgets.id ASC',
								params: ['(7,1.4)'],
							});
						}
						expect(await query.all()).toStrictEqual([{ id: 8 }, { id: 9 }]);
						return;
					}
					const { intent } = producer
						.withCte('read_body')
						.as(producer.select('read_pairs').columns(['pair']))
						.query((db) => db.select('read_body'))
						.dump();
					const binding = intent.ctes[0];
					if (binding?.kind !== 'simpleCte')
						throw new Error('Expected the issued CTE body.');
					const program: CompiledNqlQuery = {
						bindings: new Map([['bound_pair', binding.query]]),
						...((route === 'descriptors' ||
							route === 'resolved descriptor') && {
							bindingOutputSchemas: new Map([
								[
									'bound_pair',
									{
										columns: ['pair'],
										declaredOutputs: [
											{
												outputKey: 'pair',
												source:
													route === 'resolved descriptor'
														? {
																kind: 'modelColumn',
																table: 'read_pairs',
																column: 'pair',
															}
														: {
																kind: 'unresolved',
																reason: 'Unresolved static lineage',
															},
												shape:
													route === 'resolved descriptor'
														? { kind: 'scalar', cardinality: 'one' }
														: {
																kind: 'unknown',
																reason: 'Unresolved static lineage',
															},
											},
										],
									},
								],
							]),
						}),
						query: {
							type: 'select',
							from: 'read_widgets',
							select: { type: 'fields', fields: ['id'] },
							where: rawExists(
								consumer
									.select('bound_pair')
									.where(eq('pair', param('(7,1.4)'))),
							),
							orderBy: [{ field: 'id', direction: 'asc' }],
						},
					};
					const compiled = adapter.compile(program, {
						model: consumerSchema.model,
					});
					expect
						.soft([compiled.sql, compiled.parameters])
						.toStrictEqual([
							'WITH bound_pair AS (SELECT read_pairs.pair FROM read_pairs) SELECT read_widgets.id FROM read_widgets WHERE EXISTS (SELECT 1 FROM bound_pair AS bound_pair_sq WHERE bound_pair_sq.pair = CAST($1 AS pg_temp.exact_pair)) ORDER BY read_widgets.id ASC',
							['(7,1.4)'],
						]);
					expect(await adapter.execute(compiled)).toStrictEqual([
						{ id: 8 },
						{ id: 9 },
					]);
				});
			},
		);

		it('guards SQL NULL cells using the issued array producer through static descriptors (#1441)', async () => {
			await withBorrowed(async (client, adapter) => {
				await client.query(`
					CREATE TEMP TABLE read_arrays (id int4, tags text[]) ON COMMIT DROP;
					INSERT INTO read_arrays VALUES
						(1, ARRAY['blue', NULL]), (2, ARRAY['red', 'green']), (3, NULL);
				`);
				const definition = (dbType: string) =>
					schema({
						read_arrays: { id, tags: { type: 'text', dbType } },
						bound_arrays: { id, tags: { type: 'text', dbType } },
					});
				const producer = createOrm({
					schema: definition('text[]'),
					adapter: compileOnly(),
				});
				const consumer = definition('int4[]');
				const source = producer
					.select('read_arrays')
					.columns(['id', 'tags'])
					.asExpr('read');
				if (source.intent.kind !== 'subquery')
					throw new Error('Expected the issued read.');
				const parsed = compileNql(
					'bound_arrays | select id, coalesce(tags, :fallback) as v | order by id',
					consumer.model,
					undefined,
					{ params: { fallback: ['fallback', null] } },
				);
				if (!parsed.success || parsed.ast?.query === undefined)
					throw new Error(JSON.stringify(parsed.errors));
				const compiled = adapter.compile(
					{
						query: parsed.ast.query,
						bindings: new Map([['bound_arrays', source.intent.query]]),
						bindingOutputSchemas: new Map([
							[
								'bound_arrays',
								{
									columns: ['id', 'tags'],
									declaredOutputs: ['tags', 'id'].map((outputKey) => ({
										outputKey,
										source: {
											kind: 'unresolved',
											reason: 'Unresolved static lineage',
										},
										shape: {
											kind: 'unknown',
											reason: 'Unresolved static lineage',
										},
									})),
								},
							],
						]),
					},
					{ model: consumer.model },
				);
				expect
					.soft([compiled.sql, compiled.parameters])
					.toStrictEqual([
						"WITH bound_arrays AS (SELECT read_arrays.id, read_arrays.tags FROM read_arrays) SELECT bound_arrays.id, COALESCE(bound_arrays.tags, CASE WHEN CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('coalesce: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END) AS v FROM bound_arrays ORDER BY bound_arrays.id ASC",
						[['fallback', null]],
					]);
				expect(await adapter.execute(compiled)).toStrictEqual([
					{ id: 1, v: ['blue', null] },
					{ id: 2, v: ['red', 'green'] },
					{ id: 3, v: ['fallback', null] },
				]);
				const consumingOrm = createOrm({ schema: consumer, adapter });
				const matching = adapter.compile(
					{
						bindings: new Map([['bound_arrays', source.intent.query]]),
						query: {
							type: 'select',
							from: 'read_arrays',
							select: { type: 'fields', fields: ['id'] },
							where: rawExists(
								consumingOrm
									.select('bound_arrays')
									.where(eq('tags', param(['blue', null]))),
							),
							orderBy: [{ field: 'id', direction: 'asc' }],
						},
					},
					{ model: consumer.model },
				);
				expect(await adapter.execute(matching)).toStrictEqual([
					{ id: 1 },
					{ id: 2 },
					{ id: 3 },
				]);
				const fluent = createOrm({
					schema: schema({
						read_arrays: { id, tags: { type: 'text', dbType: 'text[]' } },
					}),
					adapter,
				});
				const cteQuery = fluent
					.withCte('bound_arrays')
					.as(fluent.select('read_arrays').columns(['tags']))
					.query(
						fluent
							.select('read_arrays')
							.columns(['id'])
							.where(
								rawExists(
									consumingOrm
										.select('bound_arrays')
										.where(eq('tags', param(['blue', null]))),
								),
							)
							.orderBy('id'),
					);
				expect(await cteQuery.all()).toStrictEqual([
					{ id: 1 },
					{ id: 2 },
					{ id: 3 },
				]);
				await client.query('SET LOCAL array_nulls = off');
				await expect(adapter.execute(compiled)).rejects.toThrow(
					'coalesce: SQL NULL cells were bound as text; array_nulls must be on; array length 2',
				);
				const comparison =
					'comparison: SQL NULL cells were bound as text; array_nulls must be on; array length 2';
				await expect(adapter.execute(matching)).rejects.toThrow(comparison);
				await expect(cteQuery.all()).rejects.toThrow(comparison);
			});
		});

		it('retains a forward binding’s declared output type once it is available (#1450)', async () => {
			await withBorrowed(async (client, adapter) => {
				await client.query(`
					CREATE TEMP TABLE visible_rows (id int4, tags text[]) ON COMMIT DROP;
					INSERT INTO visible_rows VALUES (1, ARRAY['blue', NULL]), (2, NULL);
				`);
				const cols = { id, tags: { type: 'text', dbType: 'text[]' } } as const;
				const definition = schema({
					visible_rows: cols,
					later: cols,
					early: cols,
				});
				const issuer = createOrm({
					schema: definition,
					adapter: compileOnly(),
				});
				const reproject = issuer.select('later').columns(['id', 'tags']);
				const early = reproject.asExpr('read');
				const earlierPredicate = reproject
					.where(eq('tags', param(['blue', null])))
					.asExpr('read');
				const later = issuer
					.select('visible_rows')
					.columns(['id', 'tags'])
					.asExpr('read');
				if (
					early.intent.kind !== 'subquery' ||
					later.intent.kind !== 'subquery' ||
					earlierPredicate.intent.kind !== 'subquery'
				)
					throw new Error('Expected the issued reads.');
				const parsed = compileNql(
					'early | select id, coalesce(tags, :fallback) as v | order by id',
					definition.model,
					undefined,
					{ params: { fallback: ['fallback', null] } },
				);
				if (!parsed.success || parsed.ast?.query === undefined)
					throw new Error(JSON.stringify(parsed.errors));
				const ids = (from: string): QueryIntent => ({
					type: 'select',
					from,
					select: { type: 'fields', fields: ['id'] },
				});
				const ctes = [
					{
						kind: 'rawCte',
						name: 'walk',
						base: ids('visible_rows'),
						step: ids('walk'),
						unionAll: false,
					},
				] as const;
				const compiled = adapter.compile(
					{
						bindings: new Map([
							['early', early.intent.query],
							['later', later.intent.query],
						]),
						cteQuery: { kind: 'cteQuery', ctes, query: parsed.ast.query },
					},
					{ model: definition.model },
				);
				expect(compiled.parameters).toStrictEqual([['fallback', null]]);
				expect(await adapter.execute(compiled)).toStrictEqual([
					{ id: 1, v: ['blue', null] },
					{ id: 2, v: ['fallback', null] },
				]);
				await client.query('SET LOCAL array_nulls = off');
				await expect
					.soft(adapter.execute(compiled))
					.rejects.toThrow(
						'coalesce: SQL NULL cells were bound as text; array_nulls must be on; array length 2',
					);
				const unbuilt: CompiledNqlQuery = {
					bindings: new Map([
						['early', earlierPredicate.intent.query],
						['later', later.intent.query],
					]),
					cteQuery: { kind: 'cteQuery', ctes, query: ids('early') },
				};
				const sent = vi.spyOn(client, 'query');
				try {
					await expect
						.soft(
							(async () =>
								adapter.execute(
									adapter.compile(unbuilt, { model: definition.model }),
								))(),
						)
						.rejects.toThrow(
							"producer type for recursive binding 'later.tags' is unavailable before its projection is built",
						);
					expect.soft(sent).not.toHaveBeenCalled();
				} finally {
					sent.mockRestore();
				}
			});
		});

		it.each([
			{
				leftType: 'text[]',
				rightType: 'TEXT[]',
				fallback: 'fallback',
				sample: 'blue',
			},
			{ leftType: 'int2[]', rightType: 'int4[]', fallback: 65536, sample: 1 },
		])(
			'retains only established positional array proof for $leftType and $rightType (#1451)',
			async ({ leftType, rightType, fallback, sample }) => {
				await withBorrowed(async (client, adapter) => {
					if (leftType === 'text[]') {
						await client.query(`
						CREATE TEMP TABLE review_left (id int4, tags text[]) ON COMMIT DROP;
						CREATE TEMP TABLE review_right (id int4, tags text[]) ON COMMIT DROP;
						INSERT INTO review_left VALUES (1, ARRAY['blue', NULL]);
					`);
					} else {
						await client.query(`
						CREATE TEMP TABLE review_left (id int4, tags int2[]) ON COMMIT DROP;
						CREATE TEMP TABLE review_right (id int4, tags int4[]) ON COMMIT DROP;
						INSERT INTO review_left VALUES (1, ARRAY[1, NULL]::int2[]);
					`);
					}
					await client.query('INSERT INTO review_right VALUES (2, NULL)');
					const definition = schema({
						review_left: { id, tags: { type: 'text', dbType: leftType } },
						review_right: { id, tags: { type: 'text', dbType: rightType } },
						merged: { id, tags: { type: 'text', dbType: 'int2[]' } },
					});
					const issuer = createOrm({
						schema: definition,
						adapter: compileOnly(),
					});
					const left = issuer
						.select('review_left')
						.columns(['id', 'tags'])
						.asExpr('read');
					const right = issuer
						.select('review_right')
						.columns(['id', 'tags'])
						.asExpr('read');
					if (
						left.intent.kind !== 'subquery' ||
						right.intent.kind !== 'subquery'
					)
						throw new Error('Expected the issued arms.');
					const parsed = compileNql(
						'merged | select id, coalesce(tags, :fallback) as v | order by id',
						definition.model,
						undefined,
						{ params: { fallback: [fallback, null] } },
					);
					if (!parsed.success || parsed.ast?.query === undefined)
						throw new Error(JSON.stringify(parsed.errors));
					const compiled = adapter.compile(
						{
							cteQuery: {
								kind: 'cteQuery',
								ctes: [
									{
										kind: 'rawCte',
										name: 'merged',
										base: left.intent.query,
										step: right.intent.query,
										unionAll: true,
									},
								],
								query: parsed.ast.query,
							},
						},
						{ model: definition.model },
					);
					expect(compiled.parameters).toStrictEqual([[fallback, null]]);
					expect(await adapter.execute(compiled)).toStrictEqual([
						{ id: 1, v: [sample, null] },
						{ id: 2, v: [fallback, null] },
					]);
					if (leftType === 'text[]') {
						await client.query('SET LOCAL array_nulls = off');
						await expect(adapter.execute(compiled)).rejects.toThrow(
							'coalesce: SQL NULL cells were bound as text; array_nulls must be on; array length 2',
						);
					}
				});
			},
		);

		it('uses the projected declaration for a local range constructor (#1441)', async () => {
			await withBorrowed(async (client, adapter) => {
				await client.query(`
					CREATE TEMP TABLE range_items (id int4, span daterange) ON COMMIT DROP;
					INSERT INTO range_items VALUES
						(1, '[2026-01-03,2026-01-08)'), (2, '[2026-03-03,2026-03-08)');
				`);
				const definition = (dbType: string) =>
					schema({
						range_items: { id, span: { type: 'text', dbType } },
					});
				const producer = createOrm({
					schema: definition('daterange'),
					adapter: compileOnly(),
				});
				const source = producer
					.select('range_items')
					.columns(['span'])
					.asExpr('read');
				if (source.intent.kind !== 'subquery')
					throw new Error('Expected the issued range.');
				const compiled = adapter.compile(
					{
						bindings: new Map([['bound_ranges', source.intent.query]]),
						query: {
							type: 'select',
							from: 'bound_ranges',
							select: { type: 'fields', fields: ['span'] },
							where: rangeOverlaps('span', {
								lower: '2026-01-05',
								upper: '2026-01-06',
							}),
						},
					},
					{ model: definition('tsrange').model },
				);
				expect
					.soft([compiled.sql, compiled.parameters])
					.toStrictEqual([
						"WITH bound_ranges AS (SELECT range_items.span FROM range_items) SELECT bound_ranges.span FROM bound_ranges WHERE bound_ranges.span && daterange($1, $2, '[)')",
						['2026-01-05', '2026-01-06'],
					]);
				expect(await adapter.execute(compiled)).toStrictEqual([
					{ span: '[2026-01-03,2026-01-08)' },
				]);
			});
		});

		it('uses the producer type for an issued write source ANY predicate (#1441)', async () => {
			await withBorrowed(async (client, adapter) => {
				await client.query(`
					CREATE TEMP TABLE write_items (id int4, title text) ON COMMIT DROP;
					CREATE TEMP TABLE write_target (id int4 PRIMARY KEY, title text) ON COMMIT DROP;
					CREATE TEMP TABLE unused_uuid (id int4, title uuid) ON COMMIT DROP;
					INSERT INTO write_items VALUES (1, 'warm'), (2, 'cool');
					INSERT INTO unused_uuid VALUES (3, '00000000-0000-0000-0000-000000000001');
				`);
				const producer = createOrm({
					schema: schema({
						write_items: { id, title: 'text' },
						unused_uuid: {
							id,
							title: { type: 'uuid', dbType: 'pg_catalog.uuid' },
						},
					}),
					adapter: compileOnly(),
				});
				const consumer = schema({
					write_items: {
						id,
						title: { type: 'uuid', dbType: 'pg_catalog.uuid' },
					},
					write_target: { id, title: 'text' },
				});
				const read = producer
					.select('write_items')
					.columns(['id', 'title'])
					.asExpr('read');
				if (read.intent.kind !== 'subquery')
					throw new Error('Expected the issued read.');
				const compiled = adapter.compile(
					{
						mutation: {
							type: 'insert_from',
							table: 'write_target',
							source: 'bridge',
							sourceQuery: read.intent.query,
							columns: ['id', 'title'],
							where: any('title', ['warm']),
						},
					},
					{ model: consumer.model },
				);
				expect
					.soft([compiled.sql, compiled.parameters])
					.toStrictEqual([
						'WITH __dbsp_write_source_1 AS (SELECT write_items.id, write_items.title FROM write_items) INSERT INTO write_target (id, title) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.title AS title FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.title = ANY ($1)',
						[['warm']],
					]);
				await adapter.execute(compiled);
				expect(
					(await client.query('SELECT id, title FROM write_target ORDER BY id'))
						.rows,
				).toStrictEqual([{ id: 1, title: 'warm' }]);
				const source = read.intent.query;
				const unused = producer
					.select('unused_uuid')
					.columns(['id', 'title'])
					.asExpr('read');
				if (unused.intent.kind !== 'subquery')
					throw new Error('Expected the issued fallback.');
				const ids = (from: string): QueryIntent => ({
					type: 'select',
					from,
					select: { type: 'fields', fields: ['id'] },
				});
				for (const type of ['insert_from', 'upsert_from'] as const) {
					for (const forward of [false, true]) {
						await client.query('DELETE FROM write_target');
						if (type === 'upsert_from')
							await client.query("INSERT INTO write_target VALUES (1, 'old')");
						const bindings = new Map([['written', source]]);
						if (forward) bindings.set('bridge', source);
						const mutation = {
							table: 'write_target',
							source: 'bridge',
							sourceQuery: forward ? unused.intent.query : source,
							columns: ['id', 'title'],
							where: any('title', ['warm']),
							returning: ['id'],
						};
						const compiled = adapter.compile(
							{
								bindings,
								mutationBindings: new Map([
									[
										'written',
										type === 'insert_from'
											? { ...mutation, type }
											: { ...mutation, type, conflictColumns: ['id'] },
									],
								]),
								cteQuery: {
									kind: 'cteQuery',
									ctes: [
										{
											kind: 'rawCte',
											name: 'walk',
											base: ids('write_items'),
											step: ids('walk'),
											unionAll: false,
										},
									],
									query: ids('written'),
								},
							},
							{ model: consumer.model },
						);
						expect.soft(compiled.parameters).toStrictEqual([['warm']]);
						expect(await adapter.execute(compiled)).toStrictEqual([{ id: 1 }]);
						expect(
							(
								await client.query(
									'SELECT id, title FROM write_target ORDER BY id',
								)
							).rows,
						).toStrictEqual([{ id: 1, title: 'warm' }]);
					}
				}
			});
		});

		it.each(['insert_from', 'upsert_from'] as const)(
			'uses the chosen %s source in final WITH scope (#1442)',
			async (operation) => {
				await withBorrowed(async (client, adapter) => {
					await client.query(`
					CREATE TEMP TABLE eligible_items (id int4, title text) ON COMMIT DROP;
					CREATE TEMP TABLE scope_seeds (id int4, title text) ON COMMIT DROP;
					CREATE TEMP TABLE scope_audit (id int4 PRIMARY KEY, title text) ON COMMIT DROP;
					INSERT INTO eligible_items VALUES (8, 'physical'), (9, 'filtered physical');
					INSERT INTO scope_seeds VALUES (1, 'local one'), (2, 'local two');
				`);
					const issuerSchema = schema(
						{ eligibleItems: { id, title: 'text' } },
						undefined,
						{
							defaultFilters: { eligibleItems: eq('id', 8) },
						},
					);
					const consumerTables = {
						scope_seeds: { id, title: 'text' },
						scope_audit: { id, title: 'text' },
					} as const;
					const consumer = schema({
						...consumerTables,
						eligibleItems: { id, title: 'text' },
					});
					const consumerWithoutTitle = schema({
						...consumerTables,
						eligibleItems: { id },
					});
					const issuer = createOrm({
						schema: issuerSchema,
						adapter: compileOnly(),
					});
					const read = (from: string, fields: string[]): QueryIntent => ({
						type: 'select',
						from,
						select: { type: 'fields', fields },
					});
					const ids = ['id'];
					const cols = ['id', 'title'];
					const local = [
						{ id: 1, title: 'local one' },
						{ id: 2, title: 'local two' },
					];
					const physical = [{ id: 8, title: 'physical' }];
					const modes = [
						{
							binding: 'eligibleItems',
							early: true,
							recursive: false,
							rows: local,
							params: [],
						},
						{
							binding: 'eligibleItems',
							early: false,
							recursive: true,
							rows: local,
							params: [],
						},
						{
							binding: 'eligibleItems',
							early: false,
							recursive: false,
							rows: physical,
							params: [8],
						},
						{
							binding: undefined,
							early: false,
							recursive: false,
							rows: physical,
							params: [8],
						},
						{
							binding: 'bridge',
							early: true,
							recursive: false,
							incompatible: true,
							rows: [{ id: 2, title: 'local two' }],
							params: ['local two'],
						},
						{
							binding: undefined,
							early: false,
							recursive: false,
							incompatible: true,
						},
						{
							binding: undefined,
							early: false,
							recursive: false,
							optOut: true,
							rows: [...physical, { id: 9, title: 'filtered physical' }],
							params: [],
						},
						{
							binding: 'eligible_items',
							early: true,
							recursive: true,
							refused: true,
						},
						{
							binding: 'eligible_items',
							early: false,
							recursive: true,
							refused: true,
						},
						{
							binding: 'eligible_items',
							early: false,
							recursive: true,
							schemaName: 'pg_temp',
							rows: physical,
							params: [8],
						},
						{
							binding: undefined,
							early: false,
							recursive: false,
							issuerOnly: true,
							rows: physical,
							params: [8],
						},
					];
					for (const {
						binding,
						early,
						recursive,
						rows,
						params,
						optOut,
						schemaName,
						refused,
						issuerOnly,
						incompatible,
					} of modes) {
						await client.query('DELETE FROM scope_audit');
						if (operation === 'upsert_from')
							await client.query(
								"INSERT INTO scope_audit VALUES (1, 'old'), (8, 'old')",
							);
						const scopeName = incompatible ? 'pg_temp' : schemaName;
						const scoped =
							scopeName === undefined ? issuer : issuer.withSchema(scopeName);
						const builder = scoped.select('eligibleItems').columns(cols);
						const source = (
							optOut ? builder.withoutDefaultFilters() : builder
						).asExpr('read');
						if (source.intent.kind !== 'subquery')
							throw new Error('Expected the issued read.');
						const write: [string, QueryIntent] = [
							'logged',
							source.intent.query,
						];
						const inputs = new Map<string, QueryIntent>([write]);
						if (binding !== undefined) {
							const bindingRead: [string, QueryIntent] = [
								binding,
								read('scope_seeds', cols),
							];
							if (early) {
								inputs.delete(write[0]);
								inputs.set(...bindingRead);
								inputs.set(...write);
							} else inputs.set(...bindingRead);
						}
						const mutation = {
							table: 'scope_audit',
							source: 'bridge',
							sourceQuery: source.intent.query,
							columns: cols,
							returning: ids,
							...(incompatible && { where: eq('title', 'local two') }),
						};
						const program: CompiledNqlQuery = {
							bindings: inputs,
							mutationBindings: new Map([
								[
									'logged',
									operation === 'insert_from'
										? { ...mutation, type: 'insert_from' }
										: {
												...mutation,
												type: 'upsert_from',
												conflictColumns: ids,
											},
								],
							]),
							...(recursive
								? {
										cteQuery: {
											kind: 'cteQuery',
											ctes: [
												{
													kind: 'rawCte',
													name: 'walk',
													base: read('scope_seeds', ids),
													step: read('walk', ids),
													unionAll: false,
												},
											],
											query: read('logged', ids),
										},
									}
								: { query: read('logged', ids) }),
						};
						const compile = () =>
							adapter.compile(program, {
								model: (issuerOnly ? consumerWithoutTitle : consumer).model,
								...(schemaName !== undefined && { schemaName }),
							});
						if (refused) {
							expect
								.soft(compile)
								.toThrow(
									"Declared table 'eligibleItems' emits as 'eligible_items', which is shadowed by bind or CTE 'eligible_items' in scope.",
								);
							continue;
						}
						if (incompatible && binding === undefined) {
							expect
								.soft(compile)
								.toThrow(
									'the issued builder schema scope must match the statement schema scope',
								);
							continue;
						}
						const compiled = compile();
						expect.soft(compiled.parameters).toStrictEqual(params);
						const expectedRows = rows ?? [];
						expect
							.soft(await adapter.execute(compiled))
							.toStrictEqual(expectedRows.map(({ id }) => ({ id })));
						const preexisting =
							operation === 'upsert_from'
								? [
										{ id: 1, title: 'old' },
										{ id: 8, title: 'old' },
									]
								: [];
						const untouched = preexisting.filter(
							({ id }) => !expectedRows.some((row) => row.id === id),
						);
						expect
							.soft(
								(
									await client.query(
										'SELECT id, title FROM scope_audit ORDER BY id',
									)
								).rows,
							)
							.toStrictEqual(
								[...expectedRows, ...untouched].sort((a, b) => a.id - b.id),
							);
					}
				});
			},
		);

		it('refuses a foreign model in the direct CTE closer (#1270)', async () => {
			const target = createOrm({
				schema: labels,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const source = createOrm({
				schema: descriptions,
				adapter: compileOnly(),
			}).withSchema(SCHEMA);
			const chain = target
				.withCte('body')
				.as(target.select('widgets').columns(['id']));
			expect(() =>
				chain.query(source.select('widgets').columns(['id'])).dump(),
			).toThrow(
				"withCte() takes builders from an ORM on the chain's schema() model",
			);
		});

		it('renders each UNION arm’s projected field using its own model (#1378)', async () => {
			const executing = await getTestAdapter();
			const arm = (column: string, adapter: typeof executing, scope = SCHEMA) =>
				createOrm({
					schema: schema({ widgets: { id, [column]: 'text' } }),
					adapter,
				})
					.withSchema(scope)
					.select('widgets')
					.columns([column]);
			const query = arm('label', executing)
				.unionAll(arm('description', compileOnly()))
				.orderBy('label');
			expect(() =>
				arm('label', executing)
					.unionAll(arm('description', compileOnly(), 'pg_temp'))
					.dump(),
			).toThrow(/schema scope/);
			expect(await query.all()).toStrictEqual([
				{ label: 'description-8' },
				{ label: 'description-9' },
				{ label: 'label-8' },
				{ label: 'label-9' },
			]);
		});

		it('rejects a recursive include declared only by the right UNION arm', () => {
			const left = createOrm({
				schema: schema({ nodes: { id, parent_id: 'integer' } }),
				adapter: compileOnly(),
			}).withSchema(SCHEMA);
			const right = createOrm({
				schema: nodeRelations,
				adapter: compileOnly(),
			}).withSchema(SCHEMA);
			const body = right.select('nodes').columns(['id']).include('children', {
				recursive: true,
				direction: 'descendants',
			});
			expect(() =>
				left.select('nodes').columns(['id']).unionAll(body).dump(),
			).toThrow('Recursive include option set operations is not supported');
		});

		it('refuses differing adapter casing even with the same model and schema (#1425)', async () => {
			await withBorrowed(async (client, adapter) => {
				const model = schema({ casing_values: { id, valueKey: 'text' } });
				const source = createOrm({
					schema: model,
					adapter: compileOnly(),
				}).withSchema(SCHEMA);
				const compatible = createOrm({ schema: model, adapter }).withSchema(
					SCHEMA,
				);
				const preserve = createOrm({
					schema: model,
					adapter: createPgAdapter(client, { borrowedClient: true }),
				}).withSchema(SCHEMA);
				const portable = createOrm({
					schema: model,
					adapter: createMockAdapter({
						dialectCapabilities: SQLITE_CAPABILITIES,
					}),
				}).withSchema(SCHEMA);
				const body = (issuer: typeof source) =>
					issuer
						.select('casing_values')
						.columns(['valueKey'])
						.where(eq('id', 1));
				const select = (statement: typeof source, issuer: typeof source) =>
					statement
						.select('casing_values')
						.columns([body(issuer).asExpr('copy')])
						.where(eq('id', 1));

				const scalar = select(compatible, source);
				expect(scalar.dump()).toMatchObject({
					sql: 'SELECT (SELECT casing_values_1.value_key FROM one_ast_composition_e2e.casing_values AS casing_values_1 WHERE casing_values_1.id = $1) AS copy FROM one_ast_composition_e2e.casing_values WHERE casing_values.id = $2',
					params: [1, 1],
				});
				expect(await scalar.all()).toStrictEqual([{ copy: 'snake value' }]);
				expect(await select(compatible, portable).all()).toStrictEqual([
					{ copy: 'snake value' },
				]);

				const submitted = vi.spyOn(client, 'query');
				try {
					await expect(select(preserve, source).all()).rejects.toThrow(
						/casing/,
					);
					expect(submitted).not.toHaveBeenCalled();
				} finally {
					submitted.mockRestore();
				}
			});
		});

		it('keeps both unqualified scans on the executing connection search path', async () => {
			await withBorrowed(async (client, adapter) => {
				await client.query(`
					CREATE TEMP TABLE widgets (id integer PRIMARY KEY) ON COMMIT DROP;
					CREATE TEMP TABLE categories (id integer PRIMARY KEY) ON COMMIT DROP;
					INSERT INTO pg_temp.widgets VALUES (82);
					INSERT INTO pg_temp.categories VALUES (91);
					SET LOCAL search_path TO pg_temp, one_ast_composition_e2e
				`);
				const definition = schema({ widgets: { id }, categories: { id } });
				const target = createOrm({ schema: definition, adapter });
				const source = createOrm({
					schema: definition,
					adapter: compileOnly(),
				});
				const body = source.select('categories').where(eq('id', 91));
				const query = target
					.select('widgets')
					.columns(['id'])
					.where(rawExists(body));
				expect(query.dump()).toMatchObject({
					sql: 'SELECT widgets.id FROM widgets WHERE EXISTS (SELECT 1 FROM categories AS categories_sq WHERE categories_sq.id = $1)',
					params: [91],
				});
				expect(await query.all()).toStrictEqual([{ id: 82 }]);
			});
		});
	});

	it('AC8 real-db-union: A UNION ALL (B UNION C) keeps the duplicate the grouping keeps', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: compositionSchema, adapter }).withSchema(
			SCHEMA,
		);

		const rows = await orm.nql<{
			v: number;
		}>`a_values | select v | union all (b_values | select v | union (c_values | select v))`.all();

		expect(rows.map((row) => row.v).sort((x, y) => x - y)).toEqual([1, 1, 2]);
	});

	it('AC8 real-db-recursive: an orm.recursive walk longer than maxDepth stops at the cut-off', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({
			model: compositionSchema.model,
			adapter,
		}).withSchema(SCHEMA) as any;

		const rows = await orm
			.recursive('chain', {
				base: orm
					.select('nodes')
					.columns(['id', literal(1).as('depth')])
					.where(eq('id', 1)),
				step: orm
					.select('nodes')
					.join('chain', {
						on: eq('nodes.parentId', exprRef('chain.id')),
						as: 'chain',
					})
					.columns([
						'id',
						op('+', exprRef('chain.depth'), literal(1)).as('depth'),
					]),
				maxDepth: 3,
			})
			.orderBy('id')
			.all();

		expect(rows).toEqual([
			{ id: 1, depth: 1 },
			{ id: 2, depth: 2 },
			{ id: 3, depth: 3 },
		]);
	});

	it('filters the completed recursive walk with an outer comparison predicate', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: compositionSchema, adapter }).withSchema(
			SCHEMA,
		);
		const query = orm
			.recursive('chain', {
				base: orm.select('nodes').columns(['id']).where(eq('id', 1)),
				step: orm
					.select('nodes')
					.join('chain', {
						on: eq('nodes.parentId', exprRef('chain.id')),
						as: 'chain',
					})
					.columns(['id']),
			})
			.where(op('>', exprRef('id'), param(4)))
			.orderBy('id');

		const { sql, params } = query.dump();
		expect({ sql, params }).toEqual({
			sql: 'WITH RECURSIVE chain AS (SELECT nodes.id FROM one_ast_composition_e2e.nodes WHERE nodes.id = $1 UNION ALL SELECT nodes.id FROM one_ast_composition_e2e.nodes JOIN chain AS chain ON nodes.parent_id = chain.id) SELECT chain.* FROM chain WHERE chain.id > $2 ORDER BY chain.id ASC',
			params: [1, 4],
		});
		expect(await query.all()).toEqual([{ id: 5 }, { id: 6 }]);
	});

	it('filters the root row after a beforeQuery hook copies the include predicate', async () => {
		let copies = 0;
		const orm = createOrm({
			schema: nodeRelations,
			adapter: await getTestAdapter(),
			hooks: createHookManager().beforeQuery((context) => {
				copies++;
				return {
					...context,
					intent: { ...structuredClone(context.intent), limit: 2 },
				};
			}),
		}).withSchema(SCHEMA);

		const rows = await orm
			.select('nodes')
			.include('parent', {
				join: 'left',
				where: op('=', exprRef('nodes.id'), param(2)),
			})
			.all();

		expect(copies).toBe(1);
		expect(rows.map((row) => row.id)).toEqual([2]);
	});

	it('filters a self-join by the written root qualifier in an include comparison', async () => {
		const orm = createOrm({
			schema: nodeRelations,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);

		const rows = await orm
			.select('nodes')
			.columns(['id'])
			.include('parent', {
				join: 'left',
				select: { type: 'fields', fields: ['id'] },
				where: fn('abs', exprRef('nodes.id')).eq(2),
			})
			.all();

		expect(rows).toEqual([{ id: 2, parent: { id: 1 } }]);
	});

	it('a step that joins its own CTE filters the table it scans, not the CTE named like a filtered table', async () => {
		const adapter = await getTestAdapter();
		const hidden = { type: 'timestamp', nullable: true } as const;
		const filtered = schema(
			{
				nodes: {
					id: { type: 'integer', primaryKey: true },
					parentId: { type: 'integer', nullable: true },
					hidden,
				},
				chain: { id: { type: 'integer', primaryKey: true }, hidden },
			},
			undefined,
			{ defaultFilters: { nodes: isNull('hidden'), chain: isNull('hidden') } },
		);
		const orm = createOrm({ schema: filtered, adapter }).withSchema(SCHEMA);
		const walk = (o: typeof orm) =>
			o
				.recursive('chain', {
					base: o.select('nodes').columns(['id']).where(eq('id', 1)),
					step: o
						.select('nodes')
						.join('chain', {
							on: eq('nodes.parentId', exprRef('chain.id')),
							as: 'chain',
						})
						.columns(['id']),
					unionAll: false,
				})
				.orderBy('id');
		expect(walk(orm).dump().sql).toBe(
			`WITH RECURSIVE chain AS (SELECT nodes.id FROM ${SCHEMA}.nodes WHERE nodes.hidden IS NULL AND nodes.id = $1 UNION SELECT nodes.id FROM ${SCHEMA}.nodes JOIN chain AS chain ON nodes.parent_id = chain.id WHERE nodes.hidden IS NULL) SELECT chain.* FROM chain ORDER BY chain.id ASC`,
		);
		await execInSchema(
			SCHEMA,
			"UPDATE nodes SET hidden = '2026-01-01' WHERE id = 3",
		);
		try {
			expect(
				(await walk(orm).all()).map((row) => (row as { id: number }).id),
			).toEqual([1, 2]);
			expect(
				(await walk(orm.withoutDefaultFilters() as typeof orm).all()).map(
					(row) => (row as { id: number }).id,
				),
			).toEqual([1, 2, 3, 4, 5, 6]);
		} finally {
			await execInSchema(SCHEMA, 'UPDATE nodes SET hidden = NULL WHERE id = 3');
		}
	});
});

describe('ordering, limiting and offsetting a set operation on PostgreSQL (#271)', () => {
	const setopSchema = schema({
		setop_calls: {
			id: { type: 'integer', primaryKey: true },
			path: 'text',
			line: 'integer',
			verified: 'boolean',
		},
		setop_ranked: {
			id: { type: 'integer', primaryKey: true },
			path: 'text',
			line: 'integer',
			verified: 'boolean',
		},
	} as const);

	beforeAll(async () => {
		await execInSchema(
			SCHEMA,
			`CREATE TABLE setop_calls (id integer PRIMARY KEY, path text NOT NULL, line integer NOT NULL, verified boolean NOT NULL);
			 INSERT INTO setop_calls VALUES (1,'p1',2,true),(3,'p1',2,true),(5,'p2',1,true),(2,'p1',2,false),(4,'p0',5,false),(6,'p2',9,false);
			 CREATE TABLE setop_ranked (id integer PRIMARY KEY, path text NOT NULL, line integer NOT NULL, verified boolean NOT NULL);
			 INSERT INTO setop_ranked VALUES (1,'p1',2,true),(3,'p1',2,true),(8,'p1',5,true),(2,'p1',2,false),(4,'p0',5,false);`,
		);
	});

	const ormWith = async (hooks?: ReturnType<typeof createHookManager>) =>
		createOrm({
			schema: setopSchema,
			adapter: await getTestAdapter(),
			...(hooks !== undefined && { hooks }),
		}).withSchema(SCHEMA);
	type Orm = Awaited<ReturnType<typeof ormWith>>;
	const arm = (orm: Orm, verified: boolean) =>
		orm
			.select('setop_calls')
			.where(eq('verified', verified))
			.columns(['id', 'path', 'line']);

	it('orders, caps and offsets the combined rows of a set operation (#271)', async () => {
		const orm = await ormWith();
		const capped = await arm(orm, true)
			.unionAll(arm(orm, false))
			.orderBy('line', 'desc')
			.limit(2)
			.all();
		expect(capped.map((row) => row.line)).toEqual([9, 5]);
		const offset = await arm(orm, true)
			.unionAll(arm(orm, false))
			.orderBy('id')
			.limit(2)
			.offset(1)
			.all();
		expect(offset.map((row) => row.id)).toEqual([2, 3]);
	});

	it('first() returns the first row of an ordered set operation (#271)', async () => {
		const sqls: string[] = [];
		const hooks = createHookManager().afterQuery((ctx, rows) => {
			if (ctx.sql !== undefined) sqls.push(ctx.sql);
			return rows;
		});
		const orm = await ormWith(hooks);
		const lowest = await arm(orm, false)
			.unionAll(arm(orm, true))
			.orderBy('line')
			.first();
		expect(lowest).toEqual({ id: 5, path: 'p2', line: 1 });
		const highest = await arm(orm, true)
			.unionAll(arm(orm, false))
			.orderBy('line', 'desc')
			.first();
		expect(highest).toEqual({ id: 6, path: 'p2', line: 9 });
		expect(sqls).toHaveLength(2);
		expect(sqls[1]?.endsWith('ORDER BY line DESC')).toBe(true);
		// first() reads the ordered rows as asked: no LIMIT in either arm.
		for (const sql of sqls) expect(sql).not.toContain('LIMIT');
	});

	it("passes the ordered set operation's SQL to afterQuery (#271)", async () => {
		const sqls: string[] = [];
		const hooks = createHookManager().afterQuery((ctx, rows) => {
			if (ctx.sql !== undefined) sqls.push(ctx.sql);
			return rows;
		});
		const orm = await ormWith(hooks);
		await arm(orm, true)
			.unionAll(arm(orm, false))
			.orderBy('line', 'desc')
			.limit(2)
			.all();
		expect(sqls).toHaveLength(1);
		expect(sqls[0]?.endsWith('ORDER BY line DESC LIMIT 2')).toBe(true);
		const paged = arm(orm, true)
			.unionAll(arm(orm, false))
			.orderBy('line', 'desc')
			.limit(2)
			.offset(1);
		expect((await paged.all()).map((row) => row.line)).toEqual([5, 2]);
		expect((await paged.first())?.line).toBe(5);
		expect(sqls).toHaveLength(3);
		for (const sql of sqls.slice(1))
			expect(sql.endsWith('ORDER BY line DESC LIMIT 2 OFFSET 1')).toBe(true);
	});

	it('orders by an aliased expression of the first arm, whatever the second arm calls that column (#271)', async () => {
		const orm = await ormWith();
		const first = () =>
			orm
				.select('setop_ranked')
				.columns([
					caseWhen(eq('verified', true), literal(0))
						.else(literal(1))
						.as('rank'),
					'path',
					'line',
					'id',
				]);
		const second = (rank: unknown) =>
			orm
				.select('setop_ranked')
				.where(eq('id', 2))
				.columns([rank, 'path', 'line', 'id'] as never);
		const order = [
			{ column: 'rank' },
			{ column: 'path' },
			{ column: 'line' },
			{ column: 'id', direction: 'desc' as const },
		];
		for (const rank of [
			literal(0).as('rank'),
			literal(0).as('other'),
			literal(0),
		]) {
			const query = first().unionAll(second(rank)).orderBy(order);
			expect(
				query
					.dump()
					.sql.endsWith('ORDER BY rank ASC, path ASC, line ASC, id DESC'),
			).toBe(true);
			expect((await query.all()).map((row) => row.id)).toEqual([
				3, 2, 1, 8, 4, 2,
			]);
		}
	});

	it('leaves an ambiguous ORDER BY name to PostgreSQL (#271)', async () => {
		const orm = await ormWith();
		const query = orm
			.select('setop_calls')
			.columns([
				exprRef('setop_calls.id').as('int4'),
				cast(param(7), 'integer'),
			])
			.unionAll(orm.select('setop_calls').columns(['id', 'line'] as never))
			.orderBy('int4');
		expect(query.dump().sql.endsWith('ORDER BY int4 ASC')).toBe(true);
		await expect(query.all()).rejects.toThrow('ORDER BY "int4" is ambiguous');
	});
});

describe('outer clauses on a recursive caller walk (#1319)', () => {
	const graph = schema({
		symbols: { id: { type: 'bigint', js: 'bigint', primaryKey: true } },
		calls: {
			callerId: { type: 'bigint', js: 'bigint', primaryKey: true },
			calleeId: { type: 'bigint', js: 'bigint', primaryKey: true },
		},
	} as const);

	beforeAll(async () => {
		await execInSchema(
			SCHEMA,
			`
			CREATE TABLE symbols (id bigint PRIMARY KEY);
			CREATE TABLE calls (
				caller_id bigint NOT NULL,
				callee_id bigint NOT NULL,
				PRIMARY KEY (caller_id, callee_id)
			);
			INSERT INTO symbols (id) VALUES (1), (3), (4), (5), (42);
			INSERT INTO calls (caller_id, callee_id) VALUES
				(1, 42), (3, 42), (3, 1), (4, 3), (5, 4);
		`,
		);
	});

	async function walkFactory(hooks?: ReturnType<typeof createHookManager>) {
		const orm = createOrm({
			schema: graph,
			adapter: await getTestAdapter(),
			...(hooks !== undefined && { hooks }),
		}).withSchema(SCHEMA);
		return () =>
			orm.recursive<{ id: bigint; depth?: number }>('walk', {
				base: orm
					.select('symbols')
					.where(eq('id', 42n))
					.columns(['id', literal(0).as('depth')]),
				step: orm
					.select('calls')
					.join('walk', {
						as: 'walk',
						on: eq('calls.calleeId', exprRef('walk.id')),
					})
					.columns([
						'callerId',
						op('+', exprRef('walk.depth'), literal(1)).as('depth'),
					]),
				maxDepth: 3,
				unionAll: false,
			});
	}

	async function withStatementCount(
		run: (count: () => number) => Promise<void>,
	) {
		const { default: pg } = await import('pg');
		const { vi } = await import('vitest');
		// Count statements sent through a real client, including clients leased from the pool.
		const send = vi.spyOn(pg.Client.prototype, 'query');
		try {
			await run(() => send.mock.calls.length);
		} finally {
			send.mockRestore();
		}
	}

	it('AC10 real-db-recursive-distinct: an orm.recursive walk returns each reached id once', async () => {
		const walk = await walkFactory();
		expect(await walk().columns(['id']).orderBy('id').all()).toEqual([
			{ id: 1n },
			{ id: 3n },
			{ id: 3n },
			{ id: 4n },
			{ id: 4n },
			{ id: 5n },
			{ id: 42n },
		]);
		expect(await walk().columns(['id']).orderBy('id').distinct().all()).toEqual(
			[{ id: 1n }, { id: 3n }, { id: 4n }, { id: 5n }, { id: 42n }],
		);
		expect(
			await walk()
				.columns(['id', 'depth'])
				.orderBy('id')
				.orderBy('depth')
				.distinctOn('id')
				.all(),
		).toEqual([
			{ id: 1n, depth: 1 },
			{ id: 3n, depth: 1 },
			{ id: 4n, depth: 2 },
			{ id: 5n, depth: 3 },
			{ id: 42n, depth: 0 },
		]);
		expect(
			await walk().columns(['id']).orderBy('id').groupBy(['id']).all(),
		).toEqual([{ id: 1n }, { id: 3n }, { id: 4n }, { id: 5n }, { id: 42n }]);
		expect(
			await walk()
				.columns(['id'])
				.orderBy('id')
				.limit(2)
				.offset(1)
				.distinct()
				.all(),
		).toEqual([{ id: 3n }, { id: 4n }]);
	});

	it('AC9 real-db-recursive-distinct: a read started before a builder change keeps its keys', async () => {
		const { setImmediate } = await import('node:timers/promises');
		let reportEntry!: (event: 'entered') => void;
		const entered = new Promise<'entered'>((resolve) => {
			reportEntry = resolve;
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const before: (boolean | undefined)[] = [];
		const after: (readonly string[] | undefined)[] = [];
		const hooks = createHookManager()
			.beforeQuery(async (context) => {
				before.push(context.intent.distinct);
				reportEntry('entered');
				await gate;
				return context;
			})
			.afterQuery(({ intent }, rows) => {
				after.push(intent.distinctOn);
				return intent.distinctOn && Array.isArray(rows)
					? (rows.slice(1) as typeof rows)
					: rows;
			});
		const walk = await walkFactory(hooks);
		const builder = walk().columns(['id']).orderBy('id');
		await withStatementCount(async (count) => {
			const pending = builder.all();
			let settled = false;
			const finished = pending.then(
				() => {
					settled = true;
					return 'completed before hook';
				},
				() => {
					settled = true;
					return 'failed before hook';
				},
			);
			try {
				expect(await Promise.race([entered, finished])).toBe('entered');
				builder.distinct();
				await setImmediate();
				expect(count()).toBe(0);
				expect(settled).toBe(false);
			} finally {
				release();
				await finished;
			}
			expect(await pending).toEqual([
				{ id: 1n },
				{ id: 3n },
				{ id: 3n },
				{ id: 4n },
				{ id: 4n },
				{ id: 5n },
				{ id: 42n },
			]);
		});
		expect(await builder.all()).toEqual([
			{ id: 1n },
			{ id: 3n },
			{ id: 4n },
			{ id: 5n },
			{ id: 42n },
		]);
		expect(
			await walk().columns(['id']).orderBy('id').distinctOn('id').execute(),
		).toEqual([{ id: 3n }, { id: 4n }, { id: 5n }, { id: 42n }]);
		expect(before).toEqual([undefined, true, undefined]);
		expect(after).toEqual([undefined, undefined, ['id']]);
	});

	it.each([false, true])(
		'AC9 real-db-recursive-distinct: waits for a paused hook before sending SQL (distinct: %s)',
		async (distinct) => {
			const { setImmediate } = await import('node:timers/promises');
			let reportEntry!: (event: 'entered') => void;
			const entered = new Promise<'entered'>((resolve) => {
				reportEntry = resolve;
			});
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const failure = new Error('hook refused after release');
			const walk = await walkFactory(
				createHookManager().beforeQuery(async () => {
					reportEntry('entered');
					await gate;
					throw failure;
				}),
			);
			await withStatementCount(async (count) => {
				const builder = walk().columns(['id']);
				if (distinct) builder.distinct();
				const outcome = builder.all().then(
					() => 'completed before hook',
					(error: unknown) => error,
				);
				try {
					expect(await Promise.race([entered, outcome])).toBe('entered');
					await setImmediate();
					expect(count()).toBe(0);
				} finally {
					release();
					await outcome;
				}
				expect(await outcome).toBe(failure);
				expect(count()).toBe(0);
			});
		},
	);

	it('RT4b real-db-recursive-distinct: a refused name does not send the recursive statement', async () => {
		const { default: pg } = await import('pg');
		const walk = await walkFactory();
		const withRefusingHook = await walkFactory(
			createHookManager().beforeQuery(() => {
				throw new Error('hook refused first');
			}),
		);
		const originalQuery = pg.Client.prototype.query;
		await withStatementCount(async (count) => {
			const message =
				"Local relation 'walk' does not project expression column 'nope'.";
			await expect(
				walk().columns(['id']).distinctOn('nope').all(),
			).rejects.toMatchObject({ message });
			expect(count()).toBe(0);
			await expect(
				walk().columns(['id']).groupBy(['nope']).all(),
			).rejects.toMatchObject({ message });
			expect(count()).toBe(0);
			await expect(
				withRefusingHook().columns(['id']).distinctOn('nope').all(),
			).rejects.toThrow(/^hook refused first$/);
			expect(count()).toBe(0);
			expect(
				await walk().columns(['id']).orderBy('id').distinct().all(),
			).toEqual([{ id: 1n }, { id: 3n }, { id: 4n }, { id: 5n }, { id: 42n }]);
			expect(count()).toBe(1);
		});
		expect(pg.Client.prototype.query).toBe(originalQuery);
	});

	it('RT4b restores the client when the statement count check throws', async () => {
		const { default: pg } = await import('pg');
		const originalQuery = pg.Client.prototype.query;
		const failure = new Error('statement count check failed');
		await expect(
			withStatementCount(async () => {
				throw failure;
			}),
		).rejects.toBe(failure);
		expect(pg.Client.prototype.query).toBe(originalQuery);
	});
});
