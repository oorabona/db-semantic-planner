import type {
	DDLFeature,
	DialectCapabilities,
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

import {
	DEFAULT_FEATURE_CHECKERS,
	type FeatureChecker,
} from './feature-checkers.js';

export type { FeatureChecker, FeatureUsage } from './feature-checkers.js';
export { DEFAULT_FEATURE_CHECKERS } from './feature-checkers.js';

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
 * Cross-check ModelIR features against DialectCapabilities.
 * Emits warnings or throws based on UnsupportedFeatureBehavior.
 *
 * INV-06: MUST NOT modify the ModelIR.
 * ERR-02: error mode throws on FIRST unsupported feature (fail-fast).
 * ERR-03: warning mode collects ALL warnings.
 *
 * OCP-001: extend by adding FeatureChecker entries to DEFAULT_FEATURE_CHECKERS
 * (or pass a custom checkers array) -- no edits to this function required.
 */
export function negotiateFeatures(
	model: ModelIR,
	capabilities: DialectCapabilities,
	behavior: UnsupportedFeatureBehavior | FeatureBehaviorConfig = 'warning',
	checkers: readonly FeatureChecker[] = DEFAULT_FEATURE_CHECKERS,
): NegotiationResult {
	return applySchemaFeaturePolicy(
		{
			adapter: capabilities.name,
			unsupported: unsupportedSchemaFeatures(model, capabilities, checkers),
		},
		behavior,
	);
}

export function* unsupportedSchemaFeatures(
	model: ModelIR,
	capabilities: DialectCapabilities,
	checkers: readonly FeatureChecker[] = DEFAULT_FEATURE_CHECKERS,
): Iterable<UnsupportedSchemaFeature> {
	for (const checker of checkers) {
		if (capabilities[checker.capability]) continue;
		for (const usage of checker.detectUsage(model)) {
			yield {
				feature: checker.feature,
				get element() {
					return usage.detail;
				},
			};
		}
	}
}

export function applySchemaFeaturePolicy(
	admission: SchemaFeatureAdmission,
	behavior: UnsupportedFeatureBehavior | FeatureBehaviorConfig,
): NegotiationResult {
	const warnings: FeatureWarning[] = [];
	const { adapter, unsupported } = admission;
	for (const usage of unsupported) {
		const { feature } = usage;
		const effectiveBehavior = resolveBehavior(feature, behavior);
		if (effectiveBehavior === 'ignore') continue;
		const { element } = usage;
		if (effectiveBehavior === 'error') {
			throw new UnsupportedFeatureError(feature, adapter, element);
		}
		const message = `Unsupported feature "${feature}" on adapter "${adapter}" for "${element}"`;
		warnings.push({ feature, adapter, element, message });
	}
	return { warnings };
}
