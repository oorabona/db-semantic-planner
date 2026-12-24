import { InvalidOperationError } from './dx/errors.js';

/** Inspect enumerable own keys without consulting model metadata. */
export function inspectMutationRows(
	rows: readonly Record<string, unknown>[],
	options: {
		operation: 'insert' | 'upsert' | 'update';
		homogeneous?: boolean;
		requiredKeys?: readonly string[];
	},
): {
	columns: string[];
	heterogeneous: boolean;
	rowKeys: ReadonlySet<string>[];
} {
	let firstKeys: string[] = [];
	let firstRowKeys: ReadonlySet<string> = new Set();
	// Rows of a bulk write mostly list the same keys: they share one set.
	const rowKeys = rows.map((row, index) => {
		const keys = Object.keys(row);
		if (index === 0) {
			firstKeys = keys;
			firstRowKeys = new Set(keys);
			return firstRowKeys;
		}
		return keys.length === firstKeys.length &&
			keys.every((key, position) => key === firstKeys[position])
			? firstRowKeys
			: new Set(keys);
	});
	const columns = [...firstKeys];
	const seen = new Set(columns);
	let heterogeneous = false;
	for (const [index, keys] of rowKeys.entries()) {
		if (index > 0 && keys === firstRowKeys) continue;
		for (const key of heterogeneous ? [] : firstKeys) {
			if (!keys.has(key)) {
				heterogeneous = true;
				if (options.homogeneous)
					throw new InvalidOperationError(
						options.operation,
						`${options.operation}: row ${index} lacks key '${key}' present in row 0`,
					);
			}
		}
		for (const key of keys) {
			if (!heterogeneous && !rowKeys[0]?.has(key)) {
				heterogeneous = true;
				if (options.homogeneous)
					throw new InvalidOperationError(
						options.operation,
						`${options.operation}: row ${index} has key '${key}' that row 0 does not`,
					);
			}
			if (!seen.has(key)) {
				seen.add(key);
				columns.push(key);
			}
		}
		for (const key of options.requiredKeys ?? []) {
			if (!keys.has(key))
				throw new InvalidOperationError(
					options.operation,
					`${options.operation}: row ${index} lacks required match key '${key}'`,
				);
		}
	}
	return { columns, heterogeneous, rowKeys };
}
