import {
	type ColumnIR,
	type NestedOutputReadHandling,
	type OutputDescriptor,
	type OutputValueShape,
	type RelationType,
	resolveOutputReadHandling,
} from '@dbsp/types';
import { modelColumnReadSource } from './read-policy.js';

export function jsonAggContainerShape(
	relationType: RelationType | undefined,
): Extract<OutputValueShape, { readonly kind: 'array' | 'object' }> {
	if (relationType === 'belongsTo' || relationType === 'hasOne') {
		return { kind: 'object', cardinality: 'one', aggregate: 'json_agg' };
	}
	return { kind: 'array', cardinality: 'many', aggregate: 'json_agg' };
}

export function jsonAggColumnDescriptor(
	tableName: string,
	column: ColumnIR,
	shape: Extract<OutputValueShape, { readonly kind: 'array' | 'object' }>,
): OutputDescriptor {
	return {
		outputKey: column.name,
		source: modelColumnReadSource(tableName, column),
		shape,
	};
}

export function resolveJsonAggColumnReadHandling(
	tableName: string,
	column: ColumnIR,
	shape: Extract<OutputValueShape, { readonly kind: 'array' | 'object' }>,
): NestedOutputReadHandling | undefined {
	const handling = resolveOutputReadHandling(
		jsonAggColumnDescriptor(tableName, column, shape),
	);
	return handling.kind === 'nestedTransform' ? handling : undefined;
}
