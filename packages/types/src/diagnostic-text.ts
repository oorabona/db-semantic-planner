/**
 * Preserve hostile diagnostic text as one printable line without losing which
 * control character was supplied. This is for diagnostics only, never SQL.
 */
export function escapeDiagnosticText(value: string): string {
	return value.replace(/[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => {
		switch (character) {
			case '\\':
				return '\\\\';
			case '\n':
				return '\\n';
			case '\r':
				return '\\r';
			case '\t':
				return '\\t';
			default:
				return `\\u${character.codePointAt(0)?.toString(16).padStart(4, '0')}`;
		}
	});
}

/** What a query reads columns from, under the name its declaration gives it. */
export type ColumnSource = {
	readonly kind: 'table' | 'cte' | 'batch';
	readonly name: string;
};

/** The one sentence for a column name that its source does not have. */
export function unknownColumnMessage(
	source: ColumnSource,
	column: string,
): string {
	const name = escapeDiagnosticText(source.name);
	const missing = escapeDiagnosticText(column);
	switch (source.kind) {
		case 'table':
			return `Table '${name}' has no column '${missing}'.`;
		case 'cte':
			return `CTE '${name}' does not project column '${missing}'.`;
		case 'batch':
			return `Batch '${name}' has no column '${missing}'.`;
	}
}
