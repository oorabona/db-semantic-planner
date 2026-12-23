import type { WhereIntent } from '@dbsp/types';
import {
	inheritValueMarks,
	issuedValueMark,
	issueValue,
} from '@dbsp/types/internal';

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

/** Marks the occurrence of a default filter that a builder adds; holds the filter. */
const INJECTED_DEFAULT_FILTER = Symbol.for(
	'dbsp:brand:injected-default-filter:v1',
);

/**
 * The occurrence of a default filter a builder adds to a root WHERE. It is a
 * copy: the caller may write the filter object itself as a condition of its own.
 */
export function injectDefaultFilter(filter: WhereIntent): WhereIntent {
	const occurrence = Object.create(
		Object.getPrototypeOf(filter),
		Object.getOwnPropertyDescriptors(filter),
	) as WhereIntent;
	return issueValue(
		inheritValueMarks(filter, occurrence),
		INJECTED_DEFAULT_FILTER,
		filter,
	);
}

/** Whether a builder added this condition as an occurrence of `filter`. */
export function isInjectedDefaultFilter(
	condition: WhereIntent | undefined,
	filter: WhereIntent | undefined,
): boolean {
	return (
		filter !== undefined &&
		issuedValueMark(condition, INJECTED_DEFAULT_FILTER) === filter
	);
}
