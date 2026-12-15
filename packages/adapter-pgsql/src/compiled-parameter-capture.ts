const guardedArrays = new WeakMap<unknown[], unknown[]>();

/** Freeze the array observation used to choose SQL guard positions. */
export function capturedGuardArray(value: unknown[]): unknown[] {
	guardedArrays.delete(value);
	const copy = captureParameter(
		value,
		new WeakMap<object, unknown>(),
	) as unknown[];
	guardedArrays.set(value, copy);
	return copy;
}

/** Capture one parameter without changing node-postgres custom conversion. */
export function captureParameter(
	value: unknown,
	seen: WeakMap<object, unknown>,
): unknown {
	if (value === null || typeof value !== 'object') return value;
	const prior = seen.get(value);
	if (prior !== undefined) return prior;
	if (Array.isArray(value)) {
		const guarded = guardedArrays.get(value);
		if (guarded !== undefined) {
			guardedArrays.delete(value);
			seen.set(value, guarded);
			return guarded;
		}
	}
	if (Buffer.isBuffer(value)) {
		const copy = Buffer.from(value);
		seen.set(value, copy);
		return copy;
	}
	if (value instanceof Date) {
		const copy = new Date(value.getTime());
		seen.set(value, copy);
		return copy;
	}
	if (ArrayBuffer.isView(value) && value.buffer instanceof SharedArrayBuffer) {
		const bytes = new ArrayBuffer(value.byteLength);
		new Uint8Array(bytes).set(
			new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
		);
		const copy =
			value instanceof DataView
				? new DataView(bytes)
				: new (
						Object.getPrototypeOf(value).constructor as new (
							buffer: ArrayBuffer,
						) => ArrayBufferView
					)(bytes);
		seen.set(value, copy);
		return copy;
	}
	if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
		const copy = structuredClone(value);
		seen.set(value, copy);
		return copy;
	}
	if (Array.isArray(value)) {
		const copy = new Array<unknown>(value.length);
		seen.set(value, copy);
		for (let index = 0; index < value.length; index++) {
			if (index in value) copy[index] = captureParameter(value[index], seen);
		}
		return copy;
	}
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return value;
	const toPostgres = Object.getOwnPropertyDescriptor(value, 'toPostgres');
	if (toPostgres !== undefined) {
		if (!('value' in toPostgres) || typeof toPostgres.value === 'function')
			return value;
	}
	const toJSON = Object.getOwnPropertyDescriptor(value, 'toJSON');
	if (toJSON !== undefined) {
		if (!('value' in toJSON)) return value;
		if (typeof toJSON.value === 'function') {
			const serialized = JSON.stringify(value);
			if (serialized === undefined) return value;
			return {
				toPostgres: () => serialized,
				toJSON: () => JSON.parse(serialized),
			};
		}
	}
	const copy = Object.create(prototype) as Record<PropertyKey, unknown>;
	seen.set(value, copy);
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor === undefined) continue;
		if (!('value' in descriptor)) {
			Object.defineProperty(copy, key, descriptor);
			continue;
		}
		Object.defineProperty(copy, key, {
			configurable: true,
			enumerable: descriptor.enumerable ?? false,
			writable: true,
			value: captureParameter(descriptor.value, seen),
		});
	}
	return copy;
}
