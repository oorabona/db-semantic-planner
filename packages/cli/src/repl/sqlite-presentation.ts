export function presentSqliteValue(value: unknown): unknown {
	if (typeof value === 'bigint') return value.toString();
	if (value instanceof Uint8Array)
		return `X'${Buffer.from(value).toString('hex')}'`;
	if (typeof value === 'number' && !Number.isFinite(value))
		return String(value);
	if (Array.isArray(value)) return value.map(presentSqliteValue);
	if (value !== null && typeof value === 'object') {
		const prototype: unknown = Object.getPrototypeOf(value);
		if (prototype === Object.prototype || prototype === null)
			return presentSqliteRow(value as Record<string, unknown>);
	}
	return value;
}

export function presentSqliteTerminalCell(value: unknown): unknown {
	const presented = presentSqliteValue(value);
	return presented !== null && typeof presented === 'object'
		? JSON.stringify(presented)
		: presented;
}

export function presentSqliteRow(
	row: Record<string, unknown>,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(row).map(([key, value]) => [key, presentSqliteValue(value)]),
	);
}
export function sqliteErrorMessage(error: unknown): string {
	if (!(error instanceof Error))
		return String(error) || 'SQLite gave no message';
	const detail =
		'errstr' in error && typeof error.errstr === 'string' ? error.errstr : '';
	return error.message || detail || 'SQLite gave no message';
}
