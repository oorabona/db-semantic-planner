/**
 * Each page runs the query again, and PostgreSQL may order equal values
 * differently each time.
 */

import { useResultsStore } from '@/stores/results-store';

export function PageOrderNotice() {
	const morePages = useResultsStore(
		(s) => s.result?.truncated && s.result.cursorId !== undefined,
	);
	if (!morePages) return null;
	return (
		<p className="border-t px-3 py-1 text-xs text-muted-foreground">
			The next pages can repeat or miss rows that have equal sort values. To
			avoid this, add a unique column to the ORDER BY.
		</p>
	);
}
