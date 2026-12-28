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
	const warnings: FeatureWarning[] = [];
	for (const { feature, usages } of unsupportedFeatureUsages(
		model,
		capabilities,
		checkers,
	)) {
		const effective = resolveBehavior(feature, behavior);
		if (effective === 'ignore') continue;
		for (const usage of usages) {
			recordFeatureDiagnostic(
				warnings,
				capabilities.name,
				feature,
				usage.detail,
				effective,
			);
		}
	}
	return { warnings };
}

function* unsupportedFeatureUsages(
	model: ModelIR,
	capabilities: DialectCapabilities,
	checkers: readonly FeatureChecker[],
) {
	for (const checker of checkers) {
		if (capabilities[checker.capability]) continue;
		const usages = checker.detectUsage(model);
		if (usages.length) yield { feature: checker.feature, usages };
	}
}

export function* unsupportedSchemaFeatures(
	model: ModelIR,
	capabilities: DialectCapabilities,
): Iterable<UnsupportedSchemaFeature> {
	for (const { feature, usages } of unsupportedFeatureUsages(
		model,
		capabilities,
		DEFAULT_FEATURE_CHECKERS,
	)) {
		for (const usage of usages) {
			yield {
				feature,
				get element() {
					return usage.detail;
				},
			};
		}
	}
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
