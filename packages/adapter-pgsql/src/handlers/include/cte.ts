/**
 * CTE Include Strategy Handler
 *
 * A recursive include reads its relation through a `WITH RECURSIVE` CTE.
 * An ordinary include with the 'cte' strategy has no data path and is refused
 * (#1776); core refuses it first, at planning.
 */

import { compileRecursiveInclude } from '../../recursive/include-compiler.js';
import type {
	CompilerContext,
	CompilerState,
	Decision,
	IncludeHandler,
	IncludeResult,
} from '../types.js';

export const cteIncludeHandler: IncludeHandler = {
	strategy: 'cte',

	compile(
		decision: Decision,
		ctx: CompilerContext,
		state: CompilerState,
	): IncludeResult {
		if (decision.recursiveInclude)
			return compileRecursiveInclude(decision, ctx, state);
		throw new Error(
			`Include '${decision.relation ?? decision.targetTable ?? '?'}' cannot use 'cte': only a recursive include reads its relation through a CTE. Use json_agg, or join or lateral for a to-one relation.`,
		);
	},
};
