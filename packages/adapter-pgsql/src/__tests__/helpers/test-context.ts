/**
 * Shared test helper — CompilerContext factory.
 *
 * Used by handler error-path tests that need a minimal CompilerContext
 * with a fixed rootTable and optional per-call overrides.
 */

import { relationBinding } from '../../binding-registry.js';
import type { CompilerContext } from '../../handlers/types.js';
import { identityNaming } from '../../naming-plugin.js';
import { MAX_DEPTH_LIMIT } from '../../recursive/cte-compiler.js';
import { queryLocal } from '../../sql-identifier.js';
import { StatementRanges } from '../../statement-ranges.js';

/**
 * Give a hand-built context the statement a compiler builds for its root, and
 * for the relations it joins: `{ path: alias }`.
 */
export function withRootRange<
	T extends { readonly rootTable: string; readonly currentAlias?: string },
>(
	ctx: T,
	joined: Readonly<Record<string, string>> = {},
): T & Pick<CompilerContext, 'statementRanges'> {
	const declared = (alias: string, logicalTable: string) =>
		relationBinding({
			qualifier: queryLocal(alias),
			kind: 'declared-table',
			logicalTable,
		});
	return {
		...ctx,
		statementRanges: new StatementRanges([
			{
				binding: declared(ctx.currentAlias ?? ctx.rootTable, ctx.rootTable),
				written: [ctx.rootTable],
			},
			...Object.entries(joined).map(([path, alias]) => ({
				binding: declared(alias, path),
				written: [alias],
				path,
			})),
		]),
	};
}

/**
 * Build a minimal CompilerContext for unit tests.
 *
 * Defaults: rootTable='test_table', maxRecursiveDepth={@link MAX_DEPTH_LIMIT}, identityNaming.
 * Pass `overrides` to customise specific fields per test case.
 */
export function makeCtx(
	overrides: Partial<CompilerContext> = {},
): CompilerContext {
	return withRootRange({
		naming: identityNaming,
		rootTable: 'test_table',
		maxRecursiveDepth: MAX_DEPTH_LIMIT,
		...overrides,
	}) as CompilerContext;
}
