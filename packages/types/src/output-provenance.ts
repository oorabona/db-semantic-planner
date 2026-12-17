import type { ColumnJsReadType, ColumnReadFamily } from './model-ir.js';

export type OutputValueShape =
	| { readonly kind: 'scalar'; readonly cardinality: 'one' }
	| {
			readonly kind: 'array';
			readonly cardinality: 'many';
			readonly aggregate?: 'json_agg' | 'array_agg';
	  }
	| {
			readonly kind: 'object';
			readonly cardinality: 'one';
			readonly aggregate?: 'json_agg';
	  }
	| { readonly kind: 'aggregate-scalar'; readonly aggregate: string }
	| { readonly kind: 'unknown'; readonly reason: string };

export type OutputSource =
	| {
			readonly kind: 'modelColumn';
			readonly table: string;
			readonly column: string;
			readonly js?: ColumnJsReadType;
			readonly readFamily?: ColumnReadFamily;
	  }
	| {
			readonly kind: 'expression';
			readonly reason: string;
			/** Exact PostgreSQL element type of a declared column-array source. */
			readonly declaredType?: string;
	  }
	| { readonly kind: 'ambiguous'; readonly reason: string }
	| { readonly kind: 'unresolved'; readonly reason: string };

export type OutputDescriptor = {
	readonly outputKey: string;
	/** Logical result key when outputKey is an emitted SQL identifier. */
	readonly logicalKey?: string;
	readonly source: OutputSource;
	readonly shape: OutputValueShape;
};

export type OutputReadHandling =
	| {
			readonly kind: 'scalarConvert';
			readonly table: string;
			readonly column: string;
			readonly js: ColumnJsReadType;
			readonly readFamily?: ColumnReadFamily;
	  }
	| {
			readonly kind: 'nestedTransform';
			readonly table: string;
			readonly column: string;
			readonly js: ColumnJsReadType;
			readonly readFamily?: ColumnReadFamily;
			/** Emitted nested JSON key; absent metadata keeps legacy column lookup. */
			readonly outputKey?: string;
	  }
	| { readonly kind: 'none' };

export type NestedOutputReadHandling = Extract<
	OutputReadHandling,
	{ readonly kind: 'nestedTransform' }
>;

export function resolveOutputReadHandling(
	descriptor: OutputDescriptor,
): OutputReadHandling {
	const { source } = descriptor;
	if (source.kind !== 'modelColumn' || source.js === undefined) {
		return { kind: 'none' };
	}

	switch (descriptor.shape.kind) {
		case 'scalar':
			return {
				kind: 'scalarConvert',
				table: source.table,
				column: source.column,
				js: source.js,
				...(source.readFamily !== undefined && {
					readFamily: source.readFamily,
				}),
			};
		case 'array':
		case 'object':
			return {
				kind: 'nestedTransform',
				table: source.table,
				column: source.column,
				js: source.js,
				...(source.readFamily !== undefined && {
					readFamily: source.readFamily,
				}),
			};
		case 'aggregate-scalar':
		case 'unknown':
			return { kind: 'none' };
	}
}
