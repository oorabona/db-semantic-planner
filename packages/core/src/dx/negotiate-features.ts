import type {
	DDLFeature,
	FeatureBehaviorConfig,
	FeatureWarning,
	ModelIR,
	SchemaFeatureAdmission,
	UnsupportedFeatureBehavior,
	UnsupportedSchemaFeature,
} from '@dbsp/types';

/** Error thrown when behavior = 'error' and unsupported feature detected */
export class UnsupportedFeatureError extends Error {
	constructor(
		readonly feature: string,
		readonly adapter: string,
		readonly element: string,
	) {
		super(
			`Unsupported feature "${feature}" on adapter "${adapter}" for "${element}"`,
		);
		this.name = 'UnsupportedFeatureError';
	}
}

import { DEFAULT_FEATURE_CHECKERS } from './feature-checkers.js';

export interface NegotiationResult {
	readonly warnings: readonly FeatureWarning[];
}

/** Resolve effective behavior for a specific feature */
function resolveBehavior(
	feature: DDLFeature,
	config: UnsupportedFeatureBehavior | FeatureBehaviorConfig,
): UnsupportedFeatureBehavior {
	if (typeof config === 'string') return config;
	return config.overrides?.[feature] ?? config.default;
}

/**
 * The uses of the given features in a schema, for `schemaFeatureAdmission()`
 * of an adapter. The order is the one of dbsp, not the one of the list.
 *
 * @example
 * ```typescript
 * schemaFeatureAdmission: (model) => ({
 *   adapter: 'mydb',
 *   unsupported: unsupportedSchemaFeatures(model, ['extension', 'sequence']),
 * })
 * ```
 */
export function* unsupportedSchemaFeatures(
	model: ModelIR,
	features: readonly DDLFeature[],
): Iterable<UnsupportedSchemaFeature> {
	for (const { feature, detectUsage } of DEFAULT_FEATURE_CHECKERS)
		if (features.includes(feature))
			for (const { detail } of detectUsage(model))
				yield { feature, element: detail };
}

function recordFeatureDiagnostic(
	warnings: FeatureWarning[],
	adapter: string,
	feature: DDLFeature,
	element: string,
	behavior: 'warning' | 'error',
): void {
	if (behavior === 'error')
		throw new UnsupportedFeatureError(feature, adapter, element);
	const message = `Unsupported feature "${feature}" on adapter "${adapter}" for "${element}"`;
	warnings.push({ feature, adapter, element, message });
}

export function applySchemaFeaturePolicy(
	admission: SchemaFeatureAdmission,
	behavior: UnsupportedFeatureBehavior | FeatureBehaviorConfig,
): NegotiationResult {
	const warnings: FeatureWarning[] = [];
	if (behavior === 'ignore') return { warnings };
	const { adapter, unsupported } = admission;
	for (const usage of unsupported) {
		const { feature } = usage;
		const effectiveBehavior = resolveBehavior(feature, behavior);
		if (effectiveBehavior === 'ignore') continue;
		recordFeatureDiagnostic(
			warnings,
			adapter,
			feature,
			usage.element,
			effectiveBehavior,
		);
	}
	return { warnings };
}
