/**
 * Internal helpers for batch mode. Not part of the public API surface.
 *
 * Imported via relative path from the REPL engine, batch.ts and test files. NOT
 * re-exported from the package barrel.
 */

/** One statement of a batch, as it is submitted to the engine. */
export interface BatchStatement {
	text: string;
	/** Why the statement cannot be read. */
	error?: string;
}

/** Error for a statement whose last line announces a line that does not follow. */
export function unfinishedStatementError(followedBy: string): string {
	return `Unfinished statement: its last line ends with "\\", then ${followedBy}.`;
}

/**
 * Remove the blank lines and the `#` lines that precede a statement.
 * The result is empty when the text holds nothing else.
 */
export function dropLeadingComments(text: string): string {
	const lines = text.trim().split('\n');
	const first = lines.findIndex((line) => {
		const trimmed = line.trim();
		return trimmed !== '' && !trimmed.startsWith('#');
	});
	return first === -1 ? '' : lines.slice(first).join('\n').trim();
}

/** Whether the statement ends the batch. */
function isExitCommand(text: string): boolean {
	return /^\.(exit|quit)(\s|$)/i.test(text);
}

/**
 * Split the input of a batch into statements.
 *
 * Each entry is a line of a file, or a whole text such as the value of `--eval`.
 *   - an entry ending in `\` continues on the next one
 *   - blank entries and comments (starting with `#`) separate statements; one that
 *     cuts a started statement, like the end of the input, makes it unfinished
 *   - what follows `.exit` never runs, so it is not checked
 */
export function readStatements(entries: readonly string[]): BatchStatement[] {
	const statements: BatchStatement[] = [];
	let started: string | undefined;
	let exited = false;

	const cut = (followedBy: string): void => {
		if (started === undefined) return;
		statements.push({
			text: started.trim(),
			...(!exited && { error: unfinishedStatementError(followedBy) }),
		});
		started = undefined;
	};

	for (const entry of entries) {
		const text = dropLeadingComments(entry);
		if (!text) {
			cut(entry.trim() ? 'a comment follows' : 'a blank line follows');
			continue;
		}
		const merged = started === undefined ? text : `${started}\n${text}`;
		if (text.endsWith('\\')) {
			started = merged.slice(0, -1);
			continue;
		}
		started = undefined;
		statements.push({ text: merged });
		exited ||= isExitCommand(merged);
	}
	cut('the input ends');
	return statements;
}
