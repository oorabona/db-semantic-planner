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

/**
 * Refuse an adapter that still says with flags which features of a schema it
 * has. Without its report, `unsupportedFeatures: 'error'` would refuse nothing.
 */
export function refuseFlagsWithoutAdmission(adapter: object): void {
	const { dialectCapabilities, schemaFeatureAdmission } = adapter as {
		readonly dialectCapabilities?: unknown;
		readonly schemaFeatureAdmission?: unknown;
	};
	if (dialectCapabilities !== undefined && !schemaFeatureAdmission)
		throw new InvalidOperationError(
			'createOrm adapter',
			'its property dialectCapabilities no longer decides. Write schemaFeatureAdmission(model), which reports the features that the adapter does not have; unsupportedSchemaFeatures() of @dbsp/core finds their uses.',
		);
}
