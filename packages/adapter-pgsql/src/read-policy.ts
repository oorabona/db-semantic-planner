import type { ColumnIR, ColumnJsReadType, ColumnReadFamily } from '@dbsp/types';
import type { OutputSource } from '@dbsp/types/internal';
import { canonicalDbTypeParts } from './db-type.js';

export type DeclaredNumericReadPolicy = {
	readonly js: ColumnJsReadType;
	readonly readFamily: ColumnReadFamily;
};

/** Only an established exact storage type receives a default read policy. */
export function declaredNumericReadPolicy(
	column: ColumnIR,
): DeclaredNumericReadPolicy | undefined {
	if (column.type !== 'bigint' && column.type !== 'decimal') return undefined;
	const type =
		column.originalDbType ?? (column.type === 'bigint' ? 'bigint' : 'numeric');
	const storage = canonicalDbTypeParts(type);
	if (storage.isArray) return undefined;
	if (column.type === 'bigint') {
		if (storage.base !== 'bigint' && column.js === undefined) return undefined;
		return { js: column.js ?? 'bigint', readFamily: 'bigint' };
	}
	if (storage.base !== 'numeric') return undefined;
	return { js: column.js ?? 'string', readFamily: 'decimal' };
}

export function modelColumnReadSource(
	table: string,
	column: ColumnIR,
): Extract<OutputSource, { readonly kind: 'modelColumn' }> {
	const policy = declaredNumericReadPolicy(column);
	return {
		kind: 'modelColumn',
		table,
		column: column.name,
		...(policy ?? {}),
	};
}
