/**
 * Pseudo-Column and Relation Expression Handler Tests
 */

import { schema } from '@dbsp/core';
import { deparseSync } from 'pgsql-deparser';
import { describe, expect, it } from 'vitest';
import { normalizeSQL } from '../ast-helpers.js';
import { queryScope, relationBinding } from '../binding-registry.js';
import {
	createDeclaredNameResolver,
	getCachedPgPhysicalModel,
} from '../declared-name-resolver.js';
import {
	chainedPseudoHandler,
	prefixedRelationColumnHandler,
	pseudoColumnHandler,
	relationAliasHandler,
	relationColumnHandler,
	relationStarHandler,
	singleHopPseudoHandler,
} from '../handlers/expression/index.js';
import {
	type CompilerContext,
	createCompilerState,
} from '../handlers/types.js';
import { CamelCaseNamingPlugin } from '../naming-plugin.js';
import { queryLocal } from '../sql-identifier.js';
import { StatementRanges } from '../statement-ranges.js';
import { withRootRange } from './helpers/test-context.js';

describe('Pseudo-Column Handlers', () => {
	const naming = new CamelCaseNamingPlugin();
	const pseudoModel = schema({
		posts: { id: 'integer', authorId: 'integer' },
		authors: { id: 'integer', name: 'string' },
	}).model;
	const declaredNames = createDeclaredNameResolver(
		getCachedPgPhysicalModel(pseudoModel, 'public', 'snake_case'),
	);
	const baseCtx: CompilerContext = withRootRange({
		rootTable: 'employees',
		maxRecursiveDepth: 100,
	});

	describe('pseudoColumnHandler', () => {
		it('should be registered for correct types', () => {
			expect(pseudoColumnHandler.types).toContain('pseudoColumn');
			expect(pseudoColumnHandler.types).toContain('pseudo');
			expect(pseudoColumnHandler.types).toContain('hierarchy');
		});

		it('should compile ascendant traversal to scalar subquery', () => {
			const state = createCompilerState();
			const decision = {
				type: 'pseudoColumn',
				traversal: 'ascendant',
				column: 'name',
				table: 'employees',
				fkColumn: 'parent_id',
				pkColumn: 'id',
			};

			const result = pseudoColumnHandler.compile(
				decision,
				baseCtx,
				state,
			) as any;

			// Should produce a SubLink (scalar subquery)
			expect(result).toHaveProperty('SubLink');
			expect(result.SubLink).toHaveProperty('subLinkType', 'EXPR_SUBLINK');
			expect(result.SubLink).toHaveProperty('subselect');

			// The subselect should contain a WITH RECURSIVE
			const subselect = result.SubLink.subselect;
			expect(subselect).toHaveProperty('SelectStmt');
			expect(subselect.SelectStmt).toHaveProperty('withClause');
			expect(subselect.SelectStmt.withClause).toHaveProperty('recursive', true);
		});

		it('should compile descendant traversal to scalar subquery', () => {
			const state = createCompilerState();
			const decision = {
				type: 'pseudoColumn',
				traversal: 'descendant',
				column: 'id',
				table: 'employees',
				pkColumn: 'id',
			};

			const result = pseudoColumnHandler.compile(
				decision,
				baseCtx,
				state,
			) as any;

			expect(result).toHaveProperty('SubLink');
			expect(result.SubLink.subLinkType).toBe('EXPR_SUBLINK');
		});

		it('should throw without traversal', () => {
			const state = createCompilerState();
			const decision = {
				type: 'pseudoColumn',
				column: 'name',
				pkColumn: 'id',
			};

			expect(() => {
				pseudoColumnHandler.compile(decision, baseCtx, state);
			}).toThrow('requires traversal');
		});
	});

	describe('singleHopPseudoHandler', () => {
		it('should be registered for correct types', () => {
			expect(singleHopPseudoHandler.types).toContain('singleHopPseudo');
			expect(singleHopPseudoHandler.types).toContain('parentPseudo');
		});

		it('should compile parent traversal to scalar subquery', () => {
			const state = createCompilerState();
			const decision = {
				type: 'singleHopPseudo',
				traversal: 'parent',
				column: 'name',
				table: 'employees',
				pkColumn: 'id',
			};

			const result = singleHopPseudoHandler.compile(
				decision,
				baseCtx,
				state,
			) as any;

			expect(result).toHaveProperty('SubLink');
			expect(result.SubLink.subLinkType).toBe('EXPR_SUBLINK');

			// Should have a simple SELECT with LIMIT 1
			const subselect = result.SubLink.subselect;
			expect(subselect).toHaveProperty('SelectStmt');
			expect(subselect.SelectStmt).toHaveProperty('limitCount');
		});

		it('should compile child traversal with LIMIT 1', () => {
			const state = createCompilerState();
			const decision = {
				type: 'singleHopPseudo',
				traversal: 'child',
				column: 'name',
				table: 'employees',
				pkColumn: 'id',
			};

			const result = singleHopPseudoHandler.compile(
				decision,
				baseCtx,
				state,
			) as any;

			expect(result).toHaveProperty('SubLink');
			const subselect = result.SubLink.subselect;
			// limitCount should be an integer node
			expect(subselect.SelectStmt.limitCount).toBeDefined();
		});

		it('keeps a visible CTE target unqualified while the outer table is schema-qualified', () => {
			const state = createCompilerState();
			const result = singleHopPseudoHandler.compile(
				{
					type: 'singleHopPseudo',
					traversal: 'parent',
					column: 'name',
					table: 'authors',
					pkColumn: 'id',
					fkColumn: 'authorId',
				},
				{
					...withRootRange({ rootTable: 'posts', currentAlias: 'posts' }),
					maxRecursiveDepth: 100,
					schema: 'tenant_42',
					bindingNames: new Set(['authors']),
					declaredNames,
				},
				state,
			);
			const sql = normalizeSQL(
				deparseSync({
					SelectStmt: {
						targetList: [{ ResTarget: { val: result } }],
						fromClause: [
							{
								RangeVar: {
									schemaname: 'tenant_42',
									relname: 'posts',
									inh: true,
									relpersistence: 'p',
								},
							},
						],
					},
				}),
			);

			expect(sql).toBe(
				'select (select __p.name from tenant_42.authors as __p where __p.id = posts.author_id limit 1) from tenant_42.posts',
			);
		});

		it('keeps a camel-case CTE outer qualifier verbatim in recursive, single-hop, and chained traversal', () => {
			const activeCategories = queryLocal('activeCategories');
			const outputs = new Map([
				[
					queryLocal('id'),
					{
						outputKey: queryLocal('id'),
						logicalKey: 'id',
					} as any,
				],
				[
					queryLocal('authorId'),
					{
						outputKey: queryLocal('authorId'),
						logicalKey: 'authorId',
					} as any,
				],
			]);
			const root = relationBinding({
				qualifier: activeCategories,
				kind: 'cte-bind',
				outputs,
			});
			const ctx: CompilerContext = {
				...baseCtx,
				rootTable: 'activeCategories',
				currentAlias: 'activeCategories',
				declaredNames,
				scope: queryScope([root]),
				statementRanges: StatementRanges.of([root]),
			};
			const decisions = [
				[
					pseudoColumnHandler,
					{
						type: 'pseudoColumn',
						traversal: 'ascendant',
						table: 'posts',
						column: 'id',
						pkColumn: 'id',
						fkColumn: 'authorId',
					},
				],
				[
					singleHopPseudoHandler,
					{
						type: 'singleHopPseudo',
						traversal: 'parent',
						table: 'posts',
						column: 'id',
						pkColumn: 'id',
						fkColumn: 'authorId',
					},
				],
				[
					chainedPseudoHandler,
					{
						type: 'chainedPseudo',
						table: 'posts',
						pkColumn: 'id',
						fkColumn: 'authorId',
						traversals: [{ traversal: 'parent', targetColumn: 'id' }],
					},
				],
			] as const;
			for (const [handler, decision] of decisions) {
				const sql = deparseSync({
					SelectStmt: {
						targetList: [
							{
								ResTarget: {
									val: handler.compile(decision, ctx, createCompilerState()),
								},
							},
						],
						fromClause: [
							{
								RangeVar: {
									relname: 'activeCategories',
									inh: true,
									relpersistence: 'p',
								},
							},
						],
					},
				});
				expect(sql).toContain('activeCategories');
				expect(sql).not.toContain('active_categories');
			}
		});
	});

	describe('chainedPseudoHandler', () => {
		it('should be registered for correct types', () => {
			expect(chainedPseudoHandler.types).toContain('chainedPseudo');
			expect(chainedPseudoHandler.types).toContain('multiHopPseudo');
		});

		it('should throw without traversals array', () => {
			const state = createCompilerState();
			const decision = {
				type: 'chainedPseudo',
				column: 'name',
				pkColumn: 'id',
			};

			expect(() => {
				chainedPseudoHandler.compile(decision, baseCtx, state);
			}).toThrow('requires traversals array');
		});

		it('should compile chained traversals to nested subqueries', () => {
			const state = createCompilerState();
			const decision = {
				type: 'chainedPseudo',
				table: 'employees',
				pkColumn: 'id',
				traversals: [
					{ traversal: 'parent' },
					{ traversal: 'parent', targetColumn: 'name' },
				],
			};

			const result = chainedPseudoHandler.compile(
				decision,
				baseCtx,
				state,
			) as any;

			expect(result).toHaveProperty('SubLink');
			expect(result.SubLink.subLinkType).toBe('EXPR_SUBLINK');
		});
	});
});

describe('Relation Expression Handlers', () => {
	const naming = new CamelCaseNamingPlugin();
	const baseCtx: CompilerContext = withRootRange({
		rootTable: 'posts',
		maxRecursiveDepth: 100,
	});

	describe('relationStarHandler', () => {
		it('should be registered for correct types', () => {
			expect(relationStarHandler.types).toContain('relationStar');
			expect(relationStarHandler.types).toContain('relation.*');
		});

		it('should compile relation.* to qualified star', () => {
			const state = createCompilerState();

			const decision = {
				type: 'relationStar',
				relation: 'author',
			};

			const result = relationStarHandler.compile(
				decision,
				withRootRange(baseCtx, { author: 'author_0' }),
				state,
			) as any;

			expect(result).toHaveProperty('ColumnRef');
			expect(result.ColumnRef.fields).toHaveLength(2);
			expect(result.ColumnRef.fields[0]).toHaveProperty('String', {
				sval: 'author_0',
			});
			expect(result.ColumnRef.fields[1]).toHaveProperty('A_Star');
		});

		it('should throw without relation', () => {
			const state = createCompilerState();
			const decision = { type: 'relationStar' };

			expect(() => {
				relationStarHandler.compile(decision, baseCtx, state);
			}).toThrow('requires relation name');
		});
	});

	describe('relationColumnHandler', () => {
		it('should be registered for correct types', () => {
			expect(relationColumnHandler.types).toContain('relationColumn');
			expect(relationColumnHandler.types).toContain('relation.column');
		});

		it('should compile relation.column to qualified column ref', () => {
			const state = createCompilerState();

			const decision = {
				type: 'relationColumn',
				relation: 'author',
				column: 'name',
			};

			const result = relationColumnHandler.compile(
				decision,
				withRootRange(baseCtx, { author: 'users_1' }),
				state,
			) as any;

			expect(result).toHaveProperty('ColumnRef');
			const fields = result.ColumnRef.fields;
			expect(fields).toHaveLength(2);
			expect(fields[0]).toHaveProperty('String', { sval: 'users_1' });
			expect(fields[1]).toHaveProperty('String', { sval: 'name' });
		});
	});

	describe('relationAliasHandler', () => {
		it('should compile relation column with output alias', () => {
			const state = createCompilerState();

			const decision = {
				type: 'relationAlias',
				relation: 'author',
				column: 'name',
				alias: 'authorName',
			};

			const result = relationAliasHandler.compile(
				decision,
				withRootRange(baseCtx, { author: 'users_0' }),
				state,
			) as any;

			expect(result).toHaveProperty('ResTarget');
			expect(result.ResTarget).toHaveProperty('name', 'authorName');
			expect(result.ResTarget).toHaveProperty('val');
			expect(result.ResTarget.val).toHaveProperty('ColumnRef');
		});
	});

	describe('prefixedRelationColumnHandler', () => {
		it('should compile with automatic prefixed alias', () => {
			const state = createCompilerState();

			const decision = {
				type: 'prefixedRelationColumn',
				relation: 'category',
				column: 'name',
			};

			const result = prefixedRelationColumnHandler.compile(
				decision,
				withRootRange(baseCtx, { category: 'categories_0' }),
				state,
			) as any;

			expect(result).toHaveProperty('ResTarget');
			// Should have alias like category_name
			expect(result.ResTarget.name).toBe('category_name');
		});
	});
});
