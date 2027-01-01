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

/** What follows a statement cut by a blank line or by the end of its text. */
export const NO_LINE = 'a blank line or the end of the text follows';

/** Error for a statement whose last line announces a line that does not follow. */
export function unfinishedStatementError(followedBy: string): string {
	return `Unfinished statement: its last line ends with "\\", then ${followedBy}.`;
}

/**
 * Join a line to the text that a backslash left open before it.
 *
 * A query keeps the line break. A dot command reads as one line: it keeps the
 * spaces typed before the backslash, which can belong to a file path, and gets
 * one space when there are none.
 */
function joinContinuation(pending: string, line: string): string {
	if (!pending.startsWith('.')) return `${pending}\n${line}`;
	return /\s$/.test(pending) ? pending + line : `${pending} ${line}`;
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

/** SQLite can use other Unicode space characters inside unquoted identifiers. */
export function trimSqliteSql(sql: string): string {
	const whitespace = '\t\n\f\r ';
	let start = 0;
	let end = sql.length;
	while (start < end && whitespace.includes(sql.charAt(start))) start++;
	while (end > start && whitespace.includes(sql.charAt(end - 1))) end--;
	return sql.slice(start, end);
}

/** Skip REPL comment lines without changing line endings inside native SQL. */
export function dropLeadingSqliteComments(sql: string): string {
	const statement = trimSqliteSql(sql);
	const comments = /(?:#[^\r\n]*(?:\r\n|[\r\n]|$)[\t\n\f\r ]*)*/y;
	return statement.slice(comments.exec(statement)?.[0].length ?? 0);
}

/** Whether the statement ends the batch. */
export function isExitCommand(text: string): boolean {
	return /^\.(exit|quit)(\s|$)/i.test(text.trim());
}

/** Whether the text starts a `.dump` or a `.load`. */
export function isTransferCommand(text: string): boolean {
	return /^\.(dump|load)\s/i.test(text.trim());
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
			cut(entry.trim() ? 'a comment follows' : NO_LINE);
			continue;
		}
		const merged =
			started === undefined ? text : joinContinuation(started, text);
		if (text.endsWith('\\')) {
			started = merged.slice(0, -1);
			continue;
		}
		started = undefined;
		statements.push({ text: merged });
		exited ||= isExitCommand(merged);
	}
	cut(NO_LINE);
	return statements;
}

/**
 * Split a pasted text into the statements to submit.
 * One that is cut is submitted alone, with its `\`, for the engine to refuse it:
 * submitting the others could execute its second half on its own.
 */
export function readPastedStatements(text: string): string[] {
	const statements = readStatements(text.split(/\r\n|\r|\n/));
	const cut = statements.find(({ error }) => error !== undefined);
	return cut ? [`${cut.text} \\`] : statements.map(({ text }) => text);
}
