import { format } from 'node:util';

/** Shared CLI JSON boundary. Keep every machine-readable document here. */
export function serializeCliJson(value: unknown): string {
	const serialized = JSON.stringify(value, null, 2);
	if (serialized === undefined)
		throw new Error('CLI JSON output must be a JSON-serializable document');
	return serialized;
}

export function printCliJson(value: unknown): void {
	console.log(serializeCliJson(value));
}

/**
 * Text that a terminal shows and does not obey: the control characters have the
 * form `\u001b`, which JSON reads as the same character. Tabs and line ends stay.
 */
export function terminalText(text: string): string {
	return text.replace(
		/(?!\r\n)[^\P{Cc}\n\t]/gu,
		(character) =>
			`\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
	);
}

/** Print through `terminalText` where the console writes to a terminal, not to a file or a pipe. */
export function protectTerminal(): void {
	for (const [stream, names] of [
		[process.stdout, ['log', 'info']],
		[process.stderr, ['warn', 'error']],
	] as const) {
		if (!stream.isTTY) continue;
		for (const name of names) {
			const print = console[name];
			console[name] = (...values: unknown[]) =>
				print(terminalText(format(...values)));
		}
	}
}
