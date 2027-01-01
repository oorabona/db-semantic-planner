import { isDeepStrictEqual } from 'node:util';
import type { ColumnIR } from '@dbsp/types';
import { unsupportedCollation } from './schema/feature-admission.js';
import { classifySqliteColumn } from './values/column-type.js';

export function compoundOutput<
	Output extends { column: ColumnIR; js?: ColumnIR['js'] },
>(output: Output) {
	const type = classifySqliteColumn(output.column);
	const js = output.js ?? output.column.js;
	const read =
		type.kind === 'decimal'
			? (js ?? 'string')
			: type.kind === 'integer' && type.bits === 64
				? (js ?? 'bigint')
				: undefined;
	return {
		output,
		type,
		read,
		nonBinary: unsupportedCollation(output.column.collation),
	};
}

type CompoundOutput = ReturnType<typeof compoundOutput>;

export function matchingCompoundType(
	left: CompoundOutput,
	right: CompoundOutput | undefined,
): boolean {
	return (
		right !== undefined &&
		isDeepStrictEqual(left.type, right.type) &&
		left.read === right.read
	);
}
