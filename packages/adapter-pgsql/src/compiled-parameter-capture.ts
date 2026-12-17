import { isDate, isProxy } from 'node:util/types';
import { isNqlBindingRef } from '@dbsp/types/internal';

let guardedArrays = new WeakMap<unknown[], unknown[][]>();
const capturedJsonWrappers = new WeakSet<object>();
const jsonWrapperSources = new WeakMap<object, object>();
const pendingSnapshots = new WeakMap<readonly unknown[], readonly unknown[]>();
const compiledSnapshots = new WeakMap<object, readonly unknown[]>();
const objectTag = (value: object): string =>
	Object.prototype.toString.call(value);
const canDetectProxy = Function.prototype.toString
	.call(isProxy)
	.includes('[native code]');

/** Discard observations abandoned by an earlier failed compilation. */
export function beginGuardCapture(): void {
	guardedArrays = new WeakMap<unknown[], unknown[][]>();
}

export function hasCustomPostgresSerializer(value: object): boolean {
	return hasCustomSerializer(value, 'toPostgres');
}

function hasCustomSerializer(
	value: object,
	key: 'toJSON' | 'toPostgres',
): boolean {
	if (!canDetectProxy) return !Array.isArray(value);
	for (
		let current: object | null = value;
		current !== null;
		current = Object.getPrototypeOf(current)
	) {
		if (isProxy(current)) return !Array.isArray(value);
		const descriptor = Object.getOwnPropertyDescriptor(current, key);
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
	if (value === null || typeof value !== 'object' || isProxy(value))
		return value;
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
	if (prototype !== null && isProxy(prototype)) return value;
	if (prototype !== null && Object.getPrototypeOf(prototype) !== null)
		return value;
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

function publishedCopy(
	value: unknown,
	seen: WeakMap<object, unknown>,
): unknown {
	if (value === null || typeof value !== 'object') return value;
	const prior = seen.get(value);
	if (prior !== undefined) return prior;
	if (capturedJsonWrappers.has(value)) {
		const copy = publishedShape(jsonWrapperSources.get(value), seen);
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
	deferJsonSerializer = false,
): readonly unknown[] {
	const observed = new WeakMap<object, unknown>();
	const snapshot = parameters.map((value) =>
		captureParameter(value, observed, true, deferJsonSerializer),
	);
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

/** Snapshot native cells for a guarded bind. The driver visits array cells before object serializers. */
export function captureNativeArrayParameter(value: unknown[]): unknown[] {
	return captureParameter(
		value,
		new WeakMap(),
		false,
		false,
		true,
	) as unknown[];
}

/** Capture one parameter without changing node-postgres custom conversion. */
export function captureParameter(
	value: unknown,
	seen: WeakMap<object, unknown>,
	consumeGuardObservations = true,
	deferJsonSerializer = false,
	nativeArrays = false,
): unknown {
	if (value === null || typeof value !== 'object') return value;
	if (isNqlBindingRef(value)) return value;
	if (
		!(nativeArrays && Array.isArray(value)) &&
		hasCustomPostgresSerializer(value)
	)
		return value;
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
	if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
		const copy = Buffer.allocUnsafeSlow(value.length);
		value.copy(copy);
		seen.set(value, copy);
		return copy;
	}
	if (isDate(value)) {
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
					deferJsonSerializer,
					nativeArrays,
				);
		}
		return copy;
	}
	const deferred = deferJsonSerializer && hasCustomSerializer(value, 'toJSON');
	const prototype = Object.getPrototypeOf(value);
	if (
		!deferred &&
		prototype !== null &&
		Object.getPrototypeOf(prototype) !== null
	)
		return value;
	// PostgreSQL serializes an ordinary object as one JSON value. Capture that
	// whole value so nested toJSON(key) calls keep their parent property name.
	let serialized = deferred ? undefined : JSON.stringify(value);
	let captured = !deferred;
	const json = () => {
		if (!captured) {
			serialized = JSON.stringify(value);
			captured = true;
		}
		return serialized;
	};
	const copy = Object.freeze({
		toPostgres: json,
		toJSON: () => {
			const captured = json();
			return captured === undefined ? undefined : JSON.parse(captured);
		},
	});
	capturedJsonWrappers.add(copy);
	jsonWrapperSources.set(copy, value);
	seen.set(value, copy);
	return copy;
}
