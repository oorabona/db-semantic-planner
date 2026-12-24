// @ts-nocheck — coverage test: runtime assertions on AST nodes
/**
 * Coverage tests for utils.ts WHERE handler utilities.
 *
 * Covers: expressionNamedColumnRef, buildParamRef, compileValue, compileValueOrFieldRef
 * Focus: all utility function branches, parameter handling, FieldRef resolution.
 */

import { describe, expect, it } from 'vitest';
import { withRootRange } from '../../__tests__/helpers/test-context.js';
import { identityNaming } from '../../naming-plugin.js';
import type { CompilerContext } from '../types.js';
import { createCompilerState, expressionNamedColumnRef } from '../types.js';
import { compileValue } from './utils.js';

function makeCtx(overrides: Partial<CompilerContext> = {}): CompilerContext {
	return withRootRange({
		naming: identityNaming,
		rootTable: 'posts',
		maxRecursiveDepth: 100,
		...overrides,
	}) as CompilerContext;
}

// ============================================================================
// expressionNamedColumnRef
// ============================================================================

describe('expressionNamedColumnRef', () => {
	it('builds column ref using rootTable when no currentAlias', () => {
		const ctx = makeCtx();
		const node = expressionNamedColumnRef('title', ctx);

		expect(node).toHaveProperty('ColumnRef');
		expect(node.ColumnRef?.fields).toHaveLength(2);
		expect(node.ColumnRef?.fields?.[0]?.String?.sval).toBe('posts');
		expect(node.ColumnRef?.fields?.[1]?.String?.sval).toBe('title');
	});

	it('builds column ref using currentAlias when available', () => {
		const ctx = makeCtx({ currentAlias: 'p' });
		const node = expressionNamedColumnRef('title', ctx);

		expect(node).toHaveProperty('ColumnRef');
		expect(node.ColumnRef?.fields?.[0]?.String?.sval).toBe('p');
		expect(node.ColumnRef?.fields?.[1]?.String?.sval).toBe('title');
	});

	it('does not include schema in column ref', () => {
		const ctx = makeCtx({ schema: 'public' });
		const node = expressionNamedColumnRef('title', ctx);

		// Should only have table + column, no schema
		expect(node.ColumnRef?.fields).toHaveLength(2);
	});

	it('does not consult a naming plugin at the typed WHERE boundary', () => {
		const ctx = makeCtx({
			naming: {
				toDatabase: (name) => name.toUpperCase(),
				fromDatabase: (name) => name.toLowerCase(),
			},
		});
		const node = expressionNamedColumnRef('title', ctx);

		expect(node.ColumnRef?.fields?.[0]?.String?.sval).toBe('posts');
		expect(node.ColumnRef?.fields?.[1]?.String?.sval).toBe('title');
	});
});

// ============================================================================
// buildParamRef
// ============================================================================

// ============================================================================
// compileValue
// ============================================================================

describe('compileValue', () => {
	it('returns null const for null value', () => {
		const state = createCompilerState();
		const node = compileValue(null, state);

		expect(node).toHaveProperty('A_Const');
		expect(node.A_Const?.isnull).toBe(true);
		expect(state.parameters).toEqual([]);
	});

	it('returns null const for undefined value', () => {
		const state = createCompilerState();
		const node = compileValue(undefined, state);

		expect(node).toHaveProperty('A_Const');
		expect(node.A_Const?.isnull).toBe(true);
		expect(state.parameters).toEqual([]);
	});

	it('handles ParamRef with pre-assigned index', () => {
		const state = createCompilerState();
		const paramRef = { paramIndex: 3, value: 'assigned' };

		const node = compileValue(paramRef, state);

		expect(node).toHaveProperty('ParamRef');
		expect(node.ParamRef?.number).toBe(3);
		expect(state.parameters).toEqual(['assigned']);
		expect(state.paramIndex).toBe(0);
	});

	it('creates param ref for regular values', () => {
		const state = createCompilerState();

		const node1 = compileValue('hello', state);
		expect(node1.ParamRef?.number).toBe(1);

		const node2 = compileValue(42, state);
		expect(node2.ParamRef?.number).toBe(2);

		expect(state.parameters).toEqual(['hello', 42]);
		expect(state.paramIndex).toBe(2);
	});

	it('handles boolean values', () => {
		const state = createCompilerState();
		const node = compileValue(true, state);

		expect(node.ParamRef?.number).toBe(1);
		expect(state.parameters).toEqual([true]);
	});

	it('handles object values', () => {
		const state = createCompilerState();
		const obj = { key: 'value' };
		const node = compileValue(obj, state);

		expect(node.ParamRef?.number).toBe(1);
		expect(state.parameters).toEqual([obj]);
	});
});

// ============================================================================
// compileValueOrFieldRef
// ============================================================================
