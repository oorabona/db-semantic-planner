import { InvalidOperationError } from './dx/errors.js';

/**
 * Refuse the option `dialectCapabilities`, which no longer exists. A caller in
 * JavaScript would otherwise believe that it still has an effect. Check the
 * object that the caller gave, first: a copy loses an inherited option.
 */
export function refuseDialectCapabilities(
	options: unknown,
	operation = 'compile',
	instead = 'The adapter decides what it can compile.',
): void {
	if (
		(typeof options === 'object' || typeof options === 'function') &&
		options !== null &&
		(options as { readonly dialectCapabilities?: unknown })
			.dialectCapabilities !== undefined
	)
		throw new InvalidOperationError(
			operation,
			`the option dialectCapabilities no longer exists. ${instead}`,
		);
}
