/**
 * Error-path tests for cte.ts include handler.
 *
 * Covers: cteIncludeHandler
 * Focus: error branches and edge cases only.
 */

import { describe, expect, it } from 'vitest';
import { identityNaming } from '../../naming-plugin.js';
import type { CompilerContext, Decision } from '../types.js';
import { createCompilerState } from '../types.js';
import { cteIncludeHandler } from './cte.js';

describe('cteIncludeHandler errors', () => {
	it('refuses a decision that is not a recursive include (#1776)', () => {
		const ctx = {
			naming: identityNaming,
			rootTable: 'users',
			maxRecursiveDepth: 100,
		} as CompilerContext;
		const decision = {
			type: 'includeStrategy',
			relation: 'posts',
			targetTable: 'posts',
			sourceColumn: 'id',
			targetColumn: 'user_id',
			strategy: 'cte',
		} as Decision;
		expect(() =>
			cteIncludeHandler.compile(decision, ctx, createCompilerState()),
		).toThrow(
			"Include 'posts' cannot use 'cte': only a recursive include reads its relation through a CTE. Use json_agg, or join or lateral for a to-one relation.",
		);
	});
});
