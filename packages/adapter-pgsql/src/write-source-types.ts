import type { ColumnIR, ModelIR } from '@dbsp/types';
import {
	normalizeIdentifierForComparison,
	splitDbType,
	splitQualifiedIdentifier,
} from './db-type.js';
import {
	type ProjectionEnvelope,
	sourceOutputKey,
} from './projection-envelope.js';

export function isCatalogUuidDeclaration(type: string | undefined): boolean {
	if (type === undefined) return false;
	const { base, isArray, modifier } = splitDbType(type);
	const qualified = splitQualifiedIdentifier(base);
	return (
		!isArray &&
		modifier === undefined &&
		qualified !== null &&
		normalizeIdentifierForComparison(qualified.schema) === 'pg_catalog' &&
		normalizeIdentifierForComparison(qualified.name) === 'uuid'
	);
}

export function isCatalogUuidColumn(column: ColumnIR | undefined): boolean {
	return (
		column?.originalPgCatalogTypeName === 'uuid' ||
		isCatalogUuidDeclaration(column?.originalDbType)
	);
}

export function writeSourceUuidType(
	source: ProjectionEnvelope | undefined,
	column: string,
	_model: ModelIR,
): 'pg_catalog.uuid' | undefined {
	if (source?.projection.kind !== 'known') return undefined;
	const key = sourceOutputKey(source, column);
	if (source.effectiveUuidOutputs !== undefined)
		return source.effectiveUuidOutputs.has(key) ? 'pg_catalog.uuid' : undefined;
	const descriptor = source.projection.outputs.get(key);
	if (descriptor?.shape.kind !== 'scalar') return undefined;
	if (descriptor.source.kind === 'expression')
		return isCatalogUuidDeclaration(descriptor.source.declaredType)
			? 'pg_catalog.uuid'
			: undefined;
	return descriptor.source.kind === 'modelColumn' &&
		isCatalogUuidColumn(descriptor.producerColumn)
		? 'pg_catalog.uuid'
		: undefined;
}
