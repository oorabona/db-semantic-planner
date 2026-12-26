/**
 * Redact sensitive values in a query dump's `params` array before logging.
 *
 * Defense-in-depth helper: when application code may have inserted PII as
 * literal parameter values (e.g. an email in a WHERE clause), this replaces
 * any string value matching a configured pattern with the `replacement`
 * placeholder. Non-string values are passed through unchanged.
 *
 * The rows of an NQL bind are one JSON parameter. It is replaced as a whole
 * when one of its cells matches. A JSON text is also compared as
 * `JSON.stringify` writes it, without the spaces that PostgreSQL keeps or adds.
 */

export type RedactionPattern = string | RegExp;

export type RedactionConfig = {
	/** Patterns to match against string param values. String = substring (case-insensitive); RegExp = `.test()`. */
	readonly patterns: ReadonlyArray<RedactionPattern>;
	/** Placeholder substituted for matched values. Default `'[REDACTED]'`. */
	readonly replacement?: string;
};

/**
 * Curated regex set for common PII shapes. Match against the value itself
 * (not the column name), so they detect data shaped like an email / token /
 * credit-card / SSN regardless of which `$N` slot it landed in.
 *
 * @stable Adding entries is non-breaking; removing one is a semver-major change
 *   because callers may rely on a specific shape being redacted.
 */
export const DEFAULT_REDACTION_PATTERNS: ReadonlyArray<RegExp> = Object.freeze([
	/^[^@\s]+@[^@\s]+\.[^@\s]+$/, // email
	/^Bearer\s+[A-Za-z0-9._-]+$/i, // bearer token
	/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, // JWT
	/^\d{3}-\d{2}-\d{4}$/, // US SSN
	/^\d(?:[ -]?\d){12,18}$/, // credit card (13-19 digits, optional spaces/dashes between)
	/^sk-[A-Za-z0-9]{20,}$/, // OpenAI-style API key
]);

const DEFAULT_REPLACEMENT = '[REDACTED]';

/**
 * Returns a NEW array of params with sensitive string values replaced.
 * The input array is never mutated. Non-string values pass through unchanged.
 */
export function redactParams(
	params: readonly unknown[],
	config: RedactionConfig,
): readonly unknown[] {
	const replacement = config.replacement ?? DEFAULT_REPLACEMENT;
	return params.map((value) =>
		matchesAnyPattern(value, config.patterns) ||
		boundCells(value).some((cell) => matchesAnyPattern(cell, config.patterns))
			? replacement
			: value,
	);
}

/** The cells of a parameter that has the form of the rows of an NQL bind. */
function boundCells(value: unknown): string[] {
	if (typeof value !== 'string' || !value.startsWith('[{"c0":')) return [];
	let rows: unknown;
	try {
		rows = JSON.parse(value);
	} catch {
		return [];
	}
	const cells: string[] = [];
	let width: number | undefined;
	for (const row of rows as unknown[]) {
		if (row === null || typeof row !== 'object') return [];
		const entries = Object.entries(row);
		width ??= entries.length;
		if (entries.length !== width) return [];
		for (const [index, [key, cell]] of entries.entries()) {
			if (key !== `c${index}`) return [];
			if (typeof cell === 'string') cells.push(cell, ...compactJson(cell));
			else if (isArrayCell(cell)) {
				cells.push(JSON.stringify(cell));
				if (cell[0] !== null)
					cells.push(Buffer.from(cell[0], 'base64').toString());
			} else if (cell !== null) return [];
		}
	}
	return cells;
}

/** An array travels as its text, its binary form and the encoding. */
function isArrayCell(cell: unknown): cell is [string | null, string, string] {
	return (
		Array.isArray(cell) &&
		cell.length === 3 &&
		(cell[0] === null || typeof cell[0] === 'string') &&
		typeof cell[1] === 'string' &&
		typeof cell[2] === 'string'
	);
}

function compactJson(text: string): string[] {
	if (!/^\s*(?:[[{"\d-]|(?:true|false|null)\s*$)/.test(text)) return [];
	try {
		return [JSON.stringify(JSON.parse(text))];
	} catch {
		return [];
	}
}

function matchesAnyPattern(
	value: unknown,
	patterns: ReadonlyArray<RedactionPattern>,
): boolean {
	if (typeof value !== 'string') return false;
	const lowerValue = value.toLowerCase();
	for (const pattern of patterns) {
		if (typeof pattern === 'string') {
			if (pattern.length > 0 && lowerValue.includes(pattern.toLowerCase()))
				return true;
		} else {
			const re =
				pattern.global || pattern.sticky
					? new RegExp(pattern.source, pattern.flags)
					: pattern;
			if (re.test(value)) return true;
		}
	}
	return false;
}
