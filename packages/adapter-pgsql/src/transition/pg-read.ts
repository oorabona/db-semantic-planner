/** One read, written once for one object and for several at a time. */
export interface PgRead {
	/** The statement, given how each parameter, counted from 1, is written. */
	readonly statement: (parameter: (position: number) => string) => string;
	/** The type PostgreSQL gives each parameter. */
	readonly types: readonly ('name' | 'text')[];
	readonly values: readonly string[];
}

export function pgReadText(read: PgRead): string {
	return read.statement((position) => `$${position}`);
}
