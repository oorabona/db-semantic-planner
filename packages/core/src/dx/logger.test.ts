/**
 * E10: Logger Tests
 *
 * Tests for the injectable logger module.
 */

import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
	defaultLogger,
	emitWarning,
	getLogger,
	type Logger,
	resetLogger,
	setLogger,
	silentLogger,
} from './logger.js';

describe('Logger', () => {
	afterEach(() => {
		resetLogger();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	describe('defaultLogger', () => {
		it('should call console.warn', () => {
			const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
			defaultLogger.warn('test message');
			expect(spy).toHaveBeenCalledWith('test message');
		});
	});

	describe('silentLogger', () => {
		it('should not call console.warn', () => {
			const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
			silentLogger.warn('test message');
			expect(spy).not.toHaveBeenCalled();
		});
	});

	describe('getLogger/setLogger', () => {
		it('should return defaultLogger by default', () => {
			expect(getLogger()).toBe(defaultLogger);
		});

		it('should return custom logger after setLogger', () => {
			const customLogger = { warn: vi.fn() };
			setLogger(customLogger);
			expect(getLogger()).toBe(customLogger);
		});

		it('should use custom logger for warnings', () => {
			const customLogger = { warn: vi.fn() };
			setLogger(customLogger);
			getLogger().warn('custom warning');
			expect(customLogger.warn).toHaveBeenCalledWith('custom warning');
		});
	});

	describe('resetLogger', () => {
		it('should reset to defaultLogger', () => {
			const customLogger = { warn: vi.fn() };
			setLogger(customLogger);
			expect(getLogger()).toBe(customLogger);
			resetLogger();
			expect(getLogger()).toBe(defaultLogger);
		});
	});

	describe('Logger backward-compat (#159)', () => {
		it('a 1-arg custom logger keeps compiling and receives the message unchanged via emitWarning', () => {
			const calls: string[] = [];
			const customLogger: Logger = {
				warn: (message: string) => {
					calls.push(message);
				},
			};
			setLogger(customLogger);
			emitWarning('custom warning');
			expect(calls).toEqual(['custom warning']);
		});
	});

	describe('emitWarning (#159)', () => {
		it('sends the message as the only argument and reports it as emitted', () => {
			const warnSpy = vi.fn();
			setLogger({ warn: warnSpy });

			expect(emitWarning('a warning')).toBe(true);

			expect(warnSpy.mock.calls).toEqual([['a warning']]);
		});

		it('reports nothing emitted when the global logger is silentLogger', () => {
			const spy = vi.spyOn(silentLogger, 'warn');
			setLogger(silentLogger);
			expect(emitWarning('a warning')).toBe(false);
			expect(spy).not.toHaveBeenCalled();
		});

		it('takes the message only, and ignores the removed controls', () => {
			vi.stubEnv('DBSP_SUPPRESS_DX_WARNINGS', '1');
			const warnSpy = vi.fn();
			setLogger({ warn: warnSpy });

			expectTypeOf(emitWarning).parameters.toEqualTypeOf<[message: string]>();
			expect(emitWarning('message')).toBe(true);
			// @ts-expect-error A warning has no category.
			expect(emitWarning('category', 'dx')).toBe(true);
			expect(
				// @ts-expect-error A warning takes no options.
				emitWarning('options', 'dx', { suppress: ['dx'] }),
			).toBe(true);

			expect(warnSpy.mock.calls).toEqual([
				['message'],
				['category'],
				['options'],
			]);
		});

		it('calls a custom logger that does nothing', () => {
			const customNoop = { warn: vi.fn() };
			setLogger(customNoop);
			expect(emitWarning('a warning')).toBe(true);
			expect(customNoop.warn.mock.calls).toEqual([['a warning']]);
		});
	});
});
