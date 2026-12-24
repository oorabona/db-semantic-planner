/**
 * Internal helpers for batch mode. Not part of the public API surface.
 *
 * Imported via relative path from batch.ts and from test files. NOT re-exported
 * from the package barrel — the package's public API does not include these
 * helpers, and they may be removed or refactored without notice.
 */

/**
 * Join a line to the text that a backslash left open before it.
 *
 * A query keeps the line break. A dot command reads as one line: it keeps the
 * spaces typed before the backslash, which can belong to a file path, and gets
 * one space when there are none.
 */
export function joinContinuation(pending: string, line: string): string {
	if (!pending) return line;
	if (!pending.startsWith('.')) return `${pending}\n${line}`;
	return /\s$/.test(pending) ? pending + line : `${pending} ${line}`;
}

/**
 * Coalesce backslash-continuation lines into single logical query strings,
 * mirroring ReplEngine.submit() semantics:
 *   - Lines ending in '\' are joined to the next non-continuation line by
 *     `joinContinuation`
 *   - Blank lines and comment lines (starting with '#') flush the continuation
 *     buffer and are dropped from the output
 *   - Trailing pending text at EOF is emitted as a final entry (so malformed
 *     input ending on a continuation is still observable to validators)
 *
 * Used by batch mode to count distinct executable queries before passing them
 * to engine.submit() so that assertion validation counts match what the
 * engine actually executes.
 */
export function coalesceContinuations(lines: string[]): string[] {
	const result: string[] = [];
	let pending = '';
	for (const q of lines) {
		const trimmed = q.trim();

		// Blank or comment — flush continuation buffer (separator) and skip
		if (!trimmed || trimmed.startsWith('#')) {
			pending = '';
			continue;
		}

		// Backslash continuation — accumulate and wait for next line
		if (trimmed.endsWith('\\')) {
			const joined = joinContinuation(pending, trimmed.slice(0, -1));
			pending = joined.startsWith('.') ? joined : joined.trimEnd();
			continue;
		}

		// Merge pending + current
		result.push(joinContinuation(pending, trimmed));
		pending = '';
	}
	// EOF flush — only emit if there's accumulated text (matches engine: dangling
	// continuation buffer at end-of-input has nothing to merge with, but we keep
	// its content available so callers can detect malformed input.)
	if (pending) result.push(pending);
	return result;
}
