/**
 * Error-path tests for raw.ts expression handlers.
 *
 * Covers: rawHandler, sqlFunctionHandler, literalHandler
 * Focus: error branches and edge cases only.
 */

import { param } from '@dbsp/core';
import { describe, expect, it, vi } from 'vitest';
import { makeCtx } from '../../__tests__/helpers/test-context.js';
import type { Decision } from '../types.js';
import { createCompilerState } from '../types.js';
import { literalHandler, rawHandler, sqlFunctionHandler } from './raw.js';

// ============================================================================
// rawHandler errors
// ============================================================================

describe('rawHandler errors', () => {
	const ctx = makeCtx();

	it('throws when value is a number', () => {
		const state = createCompilerState();
		const decision = { type: 'raw', value: 123 } as unknown as Decision;
		expect(() => rawHandler.compile(decision, ctx, state)).toThrow(
			'Raw expression requires a string SQL value',
		);
	});

	it('throws when value is null', () => {
		const state = createCompilerState();
		const decision = { type: 'raw', value: null } as Decision;
		expect(() => rawHandler.compile(decision, ctx, state)).toThrow(
			'Raw expression requires a string SQL value',
		);
	});

	it('throws when value is undefined', () => {
		const state = createCompilerState();
		const decision = { type: 'raw' } as Decision;
		expect(() => rawHandler.compile(decision, ctx, state)).toThrow(
			'Raw expression requires a string SQL value',
		);
	});

	it('throws when value is an object', () => {
		const state = createCompilerState();
		const decision = { type: 'raw', value: { sql: 'SELECT 1' } } as Decision;
		expect(() => rawHandler.compile(decision, ctx, state)).toThrow(
			'Raw expression requires a string SQL value',
		);
	});

	it('throws when value is an empty string', () => {
		const state = createCompilerState();
		const decision = { type: 'raw', value: '' } as Decision;
		expect(() => rawHandler.compile(decision, ctx, state)).toThrow(
			'Raw expression cannot be empty',
		);
	});

	it('calls ctx.onRawSQL callback when present', () => {
		const onRawSQL = vi.fn();
		const ctxWithCallback = makeCtx({ onRawSQL });
		const state = createCompilerState();
		const decision = { type: 'raw', value: 'NOW()' } as Decision;

		rawHandler.compile(decision, ctxWithCallback, state);

		expect(onRawSQL).toHaveBeenCalledOnce();
		expect(onRawSQL).toHaveBeenCalledWith('NOW()');
	});

	it('does not crash when ctx.onRawSQL is absent', () => {
		const ctxNoCallback = makeCtx();
		const state = createCompilerState();
		const decision = { type: 'raw', value: 'NOW()' } as Decision;

		expect(() =>
			rawHandler.compile(decision, ctxNoCallback, state),
		).not.toThrow();
	});
});

// ============================================================================
// sqlFunctionHandler errors
// ============================================================================

describe('sqlFunctionHandler errors', () => {
	it('binds raw documents whole and unwraps only issued parameter arguments', () => {
		const state = createCompilerState();
		const document = { kind: 'param', value: { nested: 1 }, kept: true };
		const decision = {
			type: 'sqlFunction',
			function: 'jsonb_build_array',
			args: [document, param(document)],
		} as unknown as Decision;
		expect(sqlFunctionHandler.compile(decision, makeCtx(), state)).toEqual({
			FuncCall: {
				funcname: [{ String: { sval: 'jsonb_build_array' } }],
				args: [{ ParamRef: { number: 1 } }, { ParamRef: { number: 2 } }],
			},
		});
		expect(state.parameters).toEqual([
			{ kind: 'param', value: { nested: 1 }, kept: true },
			{ kind: 'param', value: { nested: 1 }, kept: true },
		]);
	});

	const ctx = makeCtx();

	it('throws when function name is missing', () => {
		const state = createCompilerState();
		const decision = { type: 'sqlFunction' } as Decision;
		expect(() => sqlFunctionHandler.compile(decision, ctx, state)).toThrow(
			'SQL function requires function name',
		);
	});

	it('throws when function name is empty string', () => {
		const state = createCompilerState();
		const decision = {
			type: 'sqlFunction',
			function: '',
		} as unknown as Decision;
		expect(() => sqlFunctionHandler.compile(decision, ctx, state)).toThrow(
			'SQL function requires function name',
		);
	});

	it('throws when function name starts with a digit', () => {
		const state = createCompilerState();
		const decision = {
			type: 'sqlFunction',
			function: '123func',
		} as Decision;
		expect(() => sqlFunctionHandler.compile(decision, ctx, state)).toThrow(
			'Invalid function name: 123func',
		);
	});

	it('throws when function name contains a space', () => {
		const state = createCompilerState();
		const decision = {
			type: 'sqlFunction',
			function: 'func name',
		} as Decision;
		expect(() => sqlFunctionHandler.compile(decision, ctx, state)).toThrow(
			'Invalid function name: func name',
		);
	});

	it('escapes a newline in an invalid function name', () => {
		const state = createCompilerState();
		const decision = {
			type: 'sqlFunction',
			function: 'func\nFAKE',
		} as Decision;
		expect(() => sqlFunctionHandler.compile(decision, ctx, state)).toThrow(
			'Invalid function name: func\\nFAKE',
		);
	});

	it('throws when function name contains a semicolon (injection attempt)', () => {
		const state = createCompilerState();
		const decision = {
			type: 'sqlFunction',
			function: 'func;',
		} as Decision;
		expect(() => sqlFunctionHandler.compile(decision, ctx, state)).toThrow(
			'Invalid function name: func;',
		);
	});

	it('throws when function name contains SQL comment syntax', () => {
		const state = createCompilerState();
		const decision = {
			type: 'sqlFunction',
			function: 'func--',
		} as Decision;
		expect(() => sqlFunctionHandler.compile(decision, ctx, state)).toThrow(
			'Invalid function name: func--',
		);
	});

	it('throws on SQL injection attempt with DROP TABLE', () => {
		const state = createCompilerState();
		const decision = {
			type: 'sqlFunction',
			function: '; DROP TABLE users',
		} as Decision;
		expect(() => sqlFunctionHandler.compile(decision, ctx, state)).toThrow(
			'Invalid function name:',
		);
	});

	it('does not crash when args is undefined', () => {
		const state = createCompilerState();
		const decision = {
			type: 'sqlFunction',
			function: 'now',
		} as Decision;

		expect(() =>
			sqlFunctionHandler.compile(decision, ctx, state),
		).not.toThrow();
	});

	it('does not crash when args is an empty array', () => {
		const state = createCompilerState();
		const decision = {
			type: 'sqlFunction',
			function: 'now',
			args: [],
		} as unknown as Decision;

		const result = sqlFunctionHandler.compile(decision, ctx, state);
		expect(result).toBeDefined();
	});
});

// ============================================================================
// literalHandler edge cases
// ============================================================================

describe('literalHandler edge cases', () => {
	const ctx = makeCtx();

	it('produces isnull for null value', () => {
		const state = createCompilerState();
		const decision = { type: 'literal', value: null } as Decision;
		const result = literalHandler.compile(decision, ctx, state);
		expect(result).toEqual({ A_Const: { isnull: true } });
	});

	it('produces isnull for undefined value', () => {
		const state = createCompilerState();
		const decision = { type: 'literal' } as Decision;
		const result = literalHandler.compile(decision, ctx, state);
		expect(result).toEqual({ A_Const: { isnull: true } });
	});

	it('produces boolval for true', () => {
		const state = createCompilerState();
		const decision = { type: 'literal', value: true } as Decision;
		const result = literalHandler.compile(decision, ctx, state);
		expect(result).toEqual({ A_Const: { boolval: { boolval: true } } });
	});

	it('produces boolval for false', () => {
		const state = createCompilerState();
		const decision = { type: 'literal', value: false } as Decision;
		const result = literalHandler.compile(decision, ctx, state);
		expect(result).toEqual({ A_Const: { boolval: { boolval: false } } });
	});

	it('produces ival for integer', () => {
		const state = createCompilerState();
		const decision = { type: 'literal', value: 42 } as unknown as Decision;
		const result = literalHandler.compile(decision, ctx, state);
		expect(result).toEqual({ A_Const: { ival: { ival: 42 } } });
	});

	it('produces fval for float', () => {
		const state = createCompilerState();
		const decision = { type: 'literal', value: 3.14 } as unknown as Decision;
		const result = literalHandler.compile(decision, ctx, state);
		expect(result).toEqual({ A_Const: { fval: { fval: '3.14' } } });
	});

	it('produces sval for string', () => {
		const state = createCompilerState();
		const decision = { type: 'literal', value: 'hello' } as Decision;
		const result = literalHandler.compile(decision, ctx, state);
		expect(result).toEqual({ A_Const: { sval: { sval: 'hello' } } });
	});

	it('stringifies object to sval', () => {
		const state = createCompilerState();
		const decision = {
			type: 'literal',
			value: { foo: 'bar' },
		} as Decision;
		const result = literalHandler.compile(decision, ctx, state);
		expect(result).toEqual({
			A_Const: { sval: { sval: '[object Object]' } },
		});
	});

	it('stringifies array to sval', () => {
		const state = createCompilerState();
		const decision = {
			type: 'literal',
			value: [1, 2, 3],
		} as unknown as Decision;
		const result = literalHandler.compile(decision, ctx, state);
		expect(result).toEqual({ A_Const: { sval: { sval: '1,2,3' } } });
	});
});
