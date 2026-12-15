let guardedArrays = new WeakMap<unknown[], unknown[][]>();
const capturedJsonWrappers = new WeakSet<object>();
const jsonWrapperSources = new WeakMap<object, object>();
const pendingSnapshots = new WeakMap<readonly unknown[], readonly unknown[]>();
const compiledSnapshots = new WeakMap<object, readonly unknown[]>();
const objectTag = (value: object): string =>
	Object.prototype.toString.call(value);

/** Discard observations abandoned by an earlier failed compilation. */
export function beginGuardCapture(): void {
	guardedArrays = new WeakMap<unknown[], unknown[][]>();
}

export function hasCustomPostgresSerializer(value: object): boolean {
	for (
		let current: object | null = value;
		current !== null;
		current = Object.getPrototypeOf(current)
	) {
		const descriptor = Object.getOwnPropertyDescriptor(current, 'toPostgres');
		if (descriptor !== undefined)
			return !('value' in descriptor) || typeof descriptor.value === 'function';
	}
	return false;
}

/** Attach the private observation to the SDK query without retaining its source. */
export function rememberCompiledCapture(
	query: object,
	published: readonly unknown[],
): void {
	const snapshot = pendingSnapshots.get(published);
	if (snapshot !== undefined) {
		compiledSnapshots.set(query, snapshot);
		pendingSnapshots.delete(published);
	}
}

export function compiledCaptureFor(
	query: object,
): readonly unknown[] | undefined {
	return compiledSnapshots.get(query);
}

/** Preserve the visible object shape without re-reading an accessor for the driver. */
function publishedShape(
	value: unknown,
	seen: WeakMap<object, unknown>,
): unknown {
	if (value === null || typeof value !== 'object') return value;
	const prior = seen.get(value);
	if (prior !== undefined) return prior;
	if (Array.isArray(value)) {
		const copy = new Array<unknown>(value.length);
		if (Object.getPrototypeOf(value) !== Array.prototype)
			Object.setPrototypeOf(copy, Object.getPrototypeOf(value));
		seen.set(value, copy);
		for (const key of Reflect.ownKeys(value)) {
			if (key === 'length') continue;
			const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
			if ('value' in descriptor)
				descriptor.value = publishedShape(descriptor.value, seen);
			Object.defineProperty(copy, key, descriptor);
		}
		return copy;
	}
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== null && Object.getPrototypeOf(prototype) !== null)
		return captureParameter(value, seen, false);
	const copy = Object.create(prototype) as Record<PropertyKey, unknown>;
	seen.set(value, copy);
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
		if ('value' in descriptor)
			descriptor.value = publishedShape(descriptor.value, seen);
		Object.defineProperty(copy, key, descriptor);
	}
	return copy;
}

/** Keep adapter control symbols visible to the compile-time refusal. */
function captureSymbolicObject(
	value: object,
	seen: WeakMap<object, unknown>,
	consumeGuardObservations: boolean,
): object {
	const copy = Object.create(Object.getPrototypeOf(value)) as Record<
		PropertyKey,
		unknown
	>;
	seen.set(value, copy);
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
		const leaf =
			'value' in descriptor ? descriptor.value : Reflect.get(value, key);
		Object.defineProperty(copy, key, {
			value: captureParameter(leaf, seen, consumeGuardObservations),
			enumerable: descriptor.enumerable ?? false,
			writable: true,
			configurable: true,
		});
	}
	return copy;
}

function publishedCopy(
	value: unknown,
	seen: WeakMap<object, unknown>,
): unknown {
	if (value === null || typeof value !== 'object') return value;
	const prior = seen.get(value);
	if (prior !== undefined) return prior;
	if (capturedJsonWrappers.has(value)) {
		const copy = publishedShape(jsonWrapperSources.get(value), seen);
		jsonWrapperSources.delete(value);
		seen.set(value, copy);
		return copy;
	}
	if (Array.isArray(value)) {
		const copy = new Array<unknown>(value.length);
		if (Object.getPrototypeOf(value) !== Array.prototype)
			Object.setPrototypeOf(copy, Object.getPrototypeOf(value));
		seen.set(value, copy);
		for (let index = 0; index < value.length; index++)
			if (index in value) copy[index] = publishedCopy(value[index], seen);
		return copy;
	}
	return captureParameter(value, seen, false);
}

/** Detach the public view before a CompiledQuery is frozen by the adapter SDK. */
export function detachedPublishedParameters(
	parameters: readonly unknown[],
): readonly unknown[] {
	const observed = new WeakMap<object, unknown>();
	const snapshot = parameters.map((value) => captureParameter(value, observed));
	const publicCopy = new WeakMap<object, unknown>();
	const published = snapshot.map((value) => publishedCopy(value, publicCopy));
	pendingSnapshots.set(published, snapshot);
	return published;
}

/** Freeze the array observation used to choose SQL guard positions. */
export function capturedGuardArray(value: unknown[]): unknown[] {
	const copy = captureParameter(
		value,
		new WeakMap<object, unknown>(),
		false,
	) as unknown[];
	const observations = guardedArrays.get(value) ?? [];
	observations.push(copy);
	guardedArrays.set(value, observations);
	return copy;
}

/** Capture one parameter without changing node-postgres custom conversion. */
export function captureParameter(
	value: unknown,
	seen: WeakMap<object, unknown>,
	consumeGuardObservations = true,
): unknown {
	if (value === null || typeof value !== 'object') return value;
	if (hasCustomPostgresSerializer(value)) return value;
	if (consumeGuardObservations && Array.isArray(value)) {
		const observations = guardedArrays.get(value);
		if (observations?.length) {
			const copy = observations.shift()!;
			if (observations.length === 0) guardedArrays.delete(value);
			seen.set(value, copy);
			return copy;
		}
	}
	const prior = seen.get(value);
	if (prior !== undefined) return prior;
	if (Buffer.isBuffer(value)) {
		const copy = Buffer.allocUnsafeSlow(value.length);
		value.copy(copy);
		seen.set(value, copy);
		return copy;
	}
	if (objectTag(value) === '[object Date]') {
		const copy = new Date(Date.prototype.getTime.call(value));
		seen.set(value, copy);
		return copy;
	}
	if (
		ArrayBuffer.isView(value) &&
		objectTag(value.buffer) === '[object SharedArrayBuffer]'
	) {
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
			if (index in value)
				copy[index] = captureParameter(
					value[index],
					seen,
					consumeGuardObservations,
				);
		}
		return copy;
	}
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== null && Object.getPrototypeOf(prototype) !== null)
		return value;
	const toPostgres = Object.getOwnPropertyDescriptor(value, 'toPostgres');
	if (toPostgres !== undefined) {
		if (!('value' in toPostgres) || typeof toPostgres.value === 'function')
			return value;
	}
	if (Object.getOwnPropertySymbols(value).length > 0)
		return captureSymbolicObject(value, seen, consumeGuardObservations);
	// PostgreSQL serializes an ordinary object as one JSON value. Capture that
	// whole value so nested toJSON(key) calls keep their parent property name.
	const serialized = JSON.stringify(value);
	const copy = Object.freeze({
		toPostgres: () => serialized,
		toJSON: () =>
			serialized === undefined ? undefined : JSON.parse(serialized),
	});
	capturedJsonWrappers.add(copy);
	jsonWrapperSources.set(copy, value);
	seen.set(value, copy);
	return copy;
}
