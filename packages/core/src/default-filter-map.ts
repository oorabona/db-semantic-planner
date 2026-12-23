import type { WhereIntent } from '@dbsp/types';
import { inheritValueMarks } from '@dbsp/types/internal';

type FilterMap = Readonly<Record<string, WhereIntent>>;

/** Copy only own entries, retaining a null prototype after range exclusions. */
export function copyDefaultFilters(
	filters: FilterMap,
	keep: (table: string) => boolean = () => true,
): Record<string, WhereIntent> {
	const result = Object.create(null) as Record<string, WhereIntent>;
	for (const [table, filter] of Object.entries(filters)) {
		if (keep(table)) result[table] = filter;
	}
	return result;
}

/** Prototype properties never designate a physical scan policy. */
export function getDefaultFilter(
	filters: FilterMap | undefined,
	table: string,
): WhereIntent | undefined {
	return filters && Object.hasOwn(filters, table) ? filters[table] : undefined;
}

/**
 * The occurrences builders added to a root WHERE, each with the filter it
 * copies. Copies of this module that run on the same `globalThis` share it: an
 * intent one of them built may be planned by another.
 */
const INJECTED_FILTERS = Symbol.for('@dbsp/core/injected-default-filters:v1');
const registryHost = globalThis as typeof globalThis & {
	[INJECTED_FILTERS]?: WeakMap<object, WhereIntent>;
};
const injectedDefaultFilters =
	registryHost[INJECTED_FILTERS] ?? new WeakMap<object, WhereIntent>();
if (registryHost[INJECTED_FILTERS] === undefined)
	Object.defineProperty(registryHost, INJECTED_FILTERS, {
		value: injectedDefaultFilters,
	});

/**
 * The occurrence of a default filter a builder adds to a root WHERE. It is a
 * copy: the caller may write the filter object itself as a condition of its own.
 */
export function injectDefaultFilter(filter: WhereIntent): WhereIntent {
	const occurrence = Object.create(
		Object.getPrototypeOf(filter),
		Object.getOwnPropertyDescriptors(filter),
	) as WhereIntent;
	injectedDefaultFilters.set(occurrence, filter);
	return inheritValueMarks(filter, occurrence);
}

/** Whether a builder added this condition as an occurrence of `filter`. */
export function isInjectedDefaultFilter(
	condition: WhereIntent | undefined,
	filter: WhereIntent | undefined,
): boolean {
	return (
		condition !== undefined &&
		filter !== undefined &&
		injectedDefaultFilters.get(condition) === filter
	);
}
