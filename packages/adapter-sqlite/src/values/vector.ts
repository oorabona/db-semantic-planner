export const MAX_SQLITE_VECTOR_DIMENSIONS = 16_000;

export function vectorDimensions(
	declaration: string,
	stored = false,
): number | undefined {
	const pattern = stored
		? /^vector_blob\s*\(\s*(?:\+\s*)?(\d+)\s*\)$/i
		: /^vector\s*\(\s*(\d+)\s*\)$/i;
	const match = pattern.exec(declaration);
	if (!match) return;
	const dimensions = Number(match[1]);
	if (dimensions >= 1 && dimensions <= MAX_SQLITE_VECTOR_DIMENSIONS)
		return dimensions;
}

export function encodeSqliteVector(
	value: unknown,
	dimensions: number,
): Uint8Array | undefined {
	if (
		!Array.isArray(value) ||
		dimensions < 1 ||
		dimensions > MAX_SQLITE_VECTOR_DIMENSIONS ||
		value.length !== dimensions
	)
		return;
	const bytes = Buffer.alloc(dimensions * 4);
	for (let index = 0; index < dimensions; index++) {
		const property = Object.getOwnPropertyDescriptor(value, index);
		if (!property || !('value' in property)) return;
		const input: unknown = property.value;
		if (typeof input !== 'number') return;
		const component = Math.fround(input);
		if (!Number.isFinite(component)) return;
		bytes.writeFloatLE(component, index * 4);
	}
	return bytes;
}

export function decodeSqliteVector(
	value: unknown,
	dimensions: number,
): number[] | undefined {
	if (!(value instanceof Uint8Array) || value.byteLength !== dimensions * 4)
		return;
	const storage = new DataView(
		value.buffer,
		value.byteOffset,
		value.byteLength,
	);
	const vector: number[] = [];
	for (let index = 0; index < dimensions; index++) {
		const component = storage.getFloat32(index * 4, true);
		if (!Number.isFinite(component)) return;
		vector.push(component);
	}
	return vector;
}
