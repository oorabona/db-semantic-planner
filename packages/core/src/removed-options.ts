import { InvalidOperationError } from './dx/errors.js';

/**
 * Refuse the option `dialectCapabilities`, which no longer exists. A caller in
 * JavaScript would otherwise believe that it still has an effect.
 */
export function refuseDialectCapabilities(
	options: unknown,
	operation: string,
	instead: string,
): void {
	if (
		typeof options === 'object' &&
		options !== null &&
		(options as { readonly dialectCapabilities?: unknown })
			.dialectCapabilities !== undefined
	)
		throw new InvalidOperationError(
			operation,
			`the option dialectCapabilities no longer exists. ${instead}`,
		);
}
