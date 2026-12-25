/* biome-ignore-all lint/style/noNonNullAssertion: NQL AST node access requires non-null assertions on validated parse tree */
/**
 * @module compiler/compile-cte
 * Compiles NQL WITH/CTE syntax to CteQueryIntent.
 */

import {
	type CteQueryIntent,
	NotYetSupportedError,
	type QueryIntent,
	type SimpleCteIntent,
} from '@dbsp/types';
import { NqlErrorCodes, NqlSemanticException } from '../errors/index.js';
import type { NqlWithQuery } from '../parser/ast.js';
import { compileNestedQuery, compileQuery } from './compile-query.js';
import type { CompileResult, CompilerContext, CompilerFns } from './types.js';

/** The names a compiled query reads as sources, subqueries included. */
function sourceNames(node: unknown, names = new Set<string>()): Set<string> {
	if (node === null || typeof node !== 'object') return names;
	const intent = node as Record<string, unknown>;
	if (intent.kind === 'param') return names;
	if (intent.type === 'select' && typeof intent.from === 'string')
		names.add(intent.from);
	for (const value of Object.values(intent)) sourceNames(value, names);
	return names;
}

/**
 * The bound queries a WITH makes unreadable, each with the name it takes. In
 * SQL a CTE name is visible in the whole statement, so a bound query cannot be
 * read there once a CTE has its name, directly or through another bound query.
 */
function hiddenQueries(
	bound: ReadonlyMap<string, QueryIntent>,
	cteNames: ReadonlySet<string>,
): ReadonlyMap<string, string> {
	const hidden = new Map<string, string>();
	if (![...cteNames].some((name) => bound.has(name))) return hidden;
	for (const [name, query] of bound) {
		// Only the queries bound before this one are in `hidden` here: the same
		// word in an earlier query is a table.
		const taken = cteNames.has(name)
			? name
			: [...sourceNames(query)]
					.map((source) => hidden.get(source))
					.find((source) => source !== undefined);
		if (taken !== undefined) hidden.set(name, taken);
	}
	return hidden;
}

/**
 * Compile an NQL WITH query (CTE syntax) to a CteQueryIntent.
 *
 * Algorithm:
 * 1. Collect CTE names, validate no duplicates.
 * 2. Register CTE names in validator to bypass table existence check.
 * 3. Compile each CTE body to QueryIntent (a set operation there is not yet supported, #1080).
 * 4. Compile outer query (CTE names are now known tables).
 * 5. Clear CTE names from validator.
 * 6. Return CteQueryIntent.
 */
export function compileWithQuery(
	astNode: NqlWithQuery,
	ctx: CompilerContext,
	fns: CompilerFns,
): CompileResult {
	// 1. Validate no duplicate CTE names
	const cteNames = new Set<string>();
	for (const cte of astNode.ctes) {
		if (cteNames.has(cte.name)) {
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_DUPLICATE_BINDING,
				`Duplicate CTE name: '${cte.name}'. Each CTE must have a unique name.`,
			);
		}
		cteNames.add(cte.name);
	}

	const enclosing = ctx.validator?.knownCteTableSnapshot() ?? new Set<string>();
	const visible = new Set(enclosing);
	const enclosingQueries = ctx.namedQueries;
	const namedQueries = new Map(enclosingQueries);
	ctx.namedQueries = namedQueries;
	const hidden = hiddenQueries(enclosingQueries, cteNames);
	const defined = new Set<string>();
	const refuseHiddenRead = (query: unknown): void => {
		if (hidden.size === 0) return;
		for (const source of sourceNames(query)) {
			const name = defined.has(source) ? undefined : hidden.get(source);
			if (name !== undefined)
				throw new NqlSemanticException(
					NqlErrorCodes.SEM_DUPLICATE_BINDING,
					`The with clause names a query '${name}', and this statement still reads the bound query '${name}'. Give one of them another name.`,
				);
		}
	};

	try {
		// 3. Compile each CTE body
		const ctes: SimpleCteIntent[] = [];
		for (const cte of astNode.ctes) {
			ctx.validator?.replaceKnownCteTables(visible);
			const bodyResult = compileNestedQuery(cte.query, ctx, fns);
			if ('kind' in bodyResult && bodyResult.kind === 'setOperation') {
				throw new NotYetSupportedError(
					`a set operation (CTE '${cte.name}')`,
					'CTE body',
					1080,
				);
			}
			refuseHiddenRead(bodyResult);
			ctes.push({
				kind: 'simpleCte',
				name: cte.name,
				query: bodyResult as QueryIntent,
			});
			visible.add(cte.name);
			defined.add(cte.name);
			namedQueries.set(cte.name, bodyResult as QueryIntent);
		}

		// 4. Compile outer query (CTE names are registered as known tables)
		ctx.validator?.replaceKnownCteTables(visible);
		const outerResult = compileQuery(astNode.query, ctx, fns);
		if ('kind' in outerResult && outerResult.kind === 'setOperation') {
			throw new NotYetSupportedError(
				'a set operation',
				'WITH clause outer query',
				1080,
			);
		}

		refuseHiddenRead(outerResult);

		const cteQueryIntent: CteQueryIntent = {
			kind: 'cteQuery',
			ctes,
			query: outerResult as QueryIntent,
		};

		return { cteQuery: cteQueryIntent };
	} finally {
		// 5. Always clear CTE names to avoid state leakage between compilations
		ctx.validator?.replaceKnownCteTables(enclosing);
		ctx.namedQueries = enclosingQueries;
	}
}
