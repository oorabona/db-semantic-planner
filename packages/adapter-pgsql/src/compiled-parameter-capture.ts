import nodeTypes, { isDate, isProxy } from 'node:util/types';
import { InvalidOperationError } from '@dbsp/core';
import {
	CAPTURED_ARRAY_SOURCE,
	inheritValueMarks,
	isNqlBindingRef,
	issuedValueMark,
	issueValue,
} from '@dbsp/types/internal';
import type { AssignmentInput } from './param-ref.js';

let guardedArrays = new WeakMap<unknown[], unknown[][]>();
const capturedJsonWrappers = new WeakSet<object>();
const jsonWrapperSources = new WeakMap<object, object>();
const pendingSnapshots = new WeakMap<readonly unknown[], readonly unknown[]>();
const compiledSnapshots = new WeakMap<object, readonly unknown[]>();
const assignmentArrays = new WeakSet<object>();
const capturedArrays = new WeakSet<object>();
const assignmentJsonSources = new WeakMap<unknown[], unknown[]>();
const pendingAssignmentAdmissions = new WeakMap<object, () => void>();
const nativeShapeKeys = new WeakMap<object, readonly PropertyKey[]>();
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
	getterOnly = false,
): boolean {
	if (!getterOnly && !canDetectProxy) return !Array.isArray(value);
	for (
		let current: object | null = value;
		current !== null;
		current = Object.getPrototypeOf(current)
	) {
		if (!getterOnly && isProxy(current)) return !Array.isArray(value);
		const descriptor = Object.getOwnPropertyDescriptor(current, key);
		if (descriptor !== undefined)
			return 'value' in descriptor
				? typeof descriptor.value === 'function'
				: !getterOnly || typeof descriptor.get === 'function';
	}
	return false;
}

function serializerWithReceiver(value: object, serializer: unknown): unknown {
	return typeof serializer === 'function'
		? (...args: unknown[]) => Reflect.apply(serializer, value, args)
		: serializer;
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

/**
 * Whether this module created the array as part of a private snapshot. False for
 * an application array kept as it is, and for an assignment array.
 */
export function isCapturedArray(array: object): boolean {
	return capturedArrays.has(array);
}

/** Preserve the visible object shape without re-reading an accessor for the driver. */
function publishedShape(
	value: unknown,
	seen: WeakMap<object, unknown>,
	preserveNativeData = false,
	detachAccessors = false,
): unknown {
	if (value === null || typeof value !== 'object' || isProxy(value))
		return value;
	const prior = seen.get(value);
	if (prior !== undefined) return prior;
	const array = Array.isArray(value);
	const prototype = Object.getPrototypeOf(value);
	// The compile-only browser playground supplies a subset of the Node predicates.
	const boxed = preserveNativeData && nodeTypes.isBoxedPrimitive?.(value);
	let copy: object;
	let native = false;
	let inheritedJson = array;
	if (array) {
		copy = new Array<unknown>(value.length);
		Object.setPrototypeOf(copy, prototype);
	} else if (
		preserveNativeData &&
		(boxed ||
			isDate(value) ||
			ArrayBuffer.isView(value) ||
			value instanceof ArrayBuffer)
	) {
		copy = boxed
			? nodeTypes.isSymbolObject(value)
				? (Object(Symbol.prototype.valueOf.call(value)) as object)
				: structuredClone(value)
			: (captureParameter(value, seen) as object);
		if (copy === value) return value;
		native = true;
		inheritedJson = Object.getPrototypeOf(copy) !== prototype;
		Object.setPrototypeOf(copy, prototype);
	} else {
		if (
			prototype !== null &&
			(isProxy(prototype) || Object.getPrototypeOf(prototype) !== null)
		)
			return value;
		copy = Object.create(prototype) as object;
	}
	seen.set(value, copy);
	const knownKeys = native ? nativeShapeKeys.get(value) : undefined;
	const keys =
		knownKeys ??
		(native
			? Reflect.ownKeys(value).filter((key) => !Object.hasOwn(copy, key))
			: Reflect.ownKeys(value));
	if (native && knownKeys === undefined) nativeShapeKeys.set(copy, keys);
	for (const key of keys) {
		// Array length and typed-array indices already describe the copied data.
		if (Object.hasOwn(copy, key)) continue;
		const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
		const serializer = key === 'toJSON' || key === 'toPostgres';
		const get = descriptor.get;
		if (preserveNativeData && get !== undefined) {
			descriptor.get = () => {
				const observed = Reflect.apply(get, value, []);
				if (serializer) return serializerWithReceiver(value, observed);
				return detachAccessors
					? publishedShape(observed, seen, true, true)
					: observed;
			};
		} else if (
			preserveNativeData &&
			serializer &&
			typeof descriptor.value === 'function'
		) {
			descriptor.value = serializerWithReceiver(value, descriptor.value);
		} else if ('value' in descriptor)
			descriptor.value = publishedShape(
				descriptor.value,
				seen,
				preserveNativeData,
				detachAccessors,
			);
		Object.defineProperty(copy, key, descriptor);
	}
	if (preserveNativeData) {
		for (const key of ['toJSON', 'toPostgres'] as const) {
			if (
				(key === 'toPostgres' || inheritedJson) &&
				!Object.hasOwn(value, key) &&
				hasCustomSerializer(value, key, true)
			)
				Object.defineProperty(copy, key, {
					get: () => serializerWithReceiver(value, Reflect.get(value, key)),
				});
		}
	}
	return array ? inheritValueMarks(value, copy) : copy;
}

function publishedCopy(
	value: unknown,
	seen: WeakMap<object, unknown>,
): unknown {
	if (value === null || typeof value !== 'object') return value;
	const prior = seen.get(value);
	if (prior !== undefined) return prior;
	if (assignmentArrays.has(value))
		return publishedShape(value, seen, true, true);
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
	capturedArrays.add(snapshot);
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

/** Detect user code that can change later cells during JSON traversal. */
function hasJsonCallback(value: unknown, seen: WeakSet<object>): boolean {
	if (value === null || typeof value !== 'object' || seen.has(value))
		return false;
	seen.add(value);
	if (isProxy(value) || hasCustomSerializer(value, 'toJSON', true)) return true;
	if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index++) {
			for (
				let owner: object | null = value;
				owner !== null;
				owner = Object.getPrototypeOf(owner)
			) {
				if (isProxy(owner)) return true;
				const descriptor = Object.getOwnPropertyDescriptor(owner, index);
				if (descriptor === undefined) continue;
				if ('value' in descriptor && hasJsonCallback(descriptor.value, seen))
					return true;
				break;
			}
		}
		return false;
	}
	for (const key of Object.keys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor === undefined) continue;
		if ('value' in descriptor) {
			if (hasJsonCallback(descriptor.value, seen)) return true;
		} else if (descriptor.get !== undefined) return true;
	}
	return false;
}

function originalArray(value: unknown[]): unknown[] {
	const source = issuedValueMark(value, CAPTURED_ARRAY_SOURCE);
	return Array.isArray(source) ? source : value;
}

/** Use already observed getters once, reading the other JSON cells from the live array. */
function jsonArrayWithObservedGetters(
	source: unknown[],
	getters: WeakMap<unknown[], Map<PropertyKey, unknown>>,
): unknown[] {
	const views = new WeakMap<unknown[], unknown[]>();
	function view(array: unknown[]): unknown[] {
		const original = originalArray(array);
		const prior = views.get(original);
		if (prior !== undefined) return prior;
		const observed = getters.get(original);
		const proxy = new Proxy<unknown[]>([], {
			get(_target, key) {
				const current = observed?.has(key)
					? observed.get(key)
					: Reflect.get(original, key, original);
				if (key === 'toJSON') return serializerWithReceiver(original, current);
				return Array.isArray(current) ? view(current) : current;
			},
		});
		views.set(original, proxy);
		return proxy;
	}
	return view(source);
}

/** Preserve a native snapshot and the original source for callback-bearing JSON. */
export function captureAssignmentArrayParameter(
	value: unknown[],
	assignment: AssignmentInput,
): unknown[] {
	if (assignmentArrays.has(value)) return value;
	const observed = new WeakMap<object, unknown>();
	const arrays = new WeakMap<unknown[], unknown[]>();
	const sources = new Set<unknown[]>();
	const getters = new WeakMap<unknown[], Map<PropertyKey, unknown>>();
	let getterCallback = false;
	function validateSource(source: unknown[]): void {
		if (hasCustomSerializer(source, 'toPostgres', true))
			throw new InvalidOperationError(
				assignment.operation,
				`column '${assignment.column}': PostgreSQL array binds ignore toPostgres on JavaScript arrays; pass the intended value explicitly`,
			);
	}
	function validateSources(): void {
		for (const source of sources) validateSource(source);
	}
	function rememberGetter(
		source: unknown[],
		index: number,
		cell: unknown,
	): void {
		for (
			let owner: object | null = source;
			owner !== null;
			owner = Object.getPrototypeOf(owner)
		) {
			const descriptor = Object.getOwnPropertyDescriptor(owner, index);
			if (descriptor === undefined) continue;
			if (descriptor.get !== undefined) {
				let cells = getters.get(source);
				if (cells === undefined) {
					cells = new Map();
					getters.set(source, cells);
				}
				cells.set(String(index), cell);
				getterCallback ||= hasJsonCallback(cell, new WeakSet());
			}
			return;
		}
	}
	function snapshot(array: unknown[], deferAccessors = false): unknown[] {
		const previous = arrays.get(array);
		if (previous !== undefined) return previous;
		const source = originalArray(array);
		for (const candidate of [array, source]) {
			if (sources.has(candidate)) continue;
			validateSource(candidate);
			sources.add(candidate);
		}
		const customJson = hasCustomSerializer(source, 'toJSON', true);
		const defer = deferAccessors || customJson;
		const copy = new Array<unknown>(array.length);
		arrays.set(array, copy);
		const cellCopy = (cell: unknown) =>
			Array.isArray(cell)
				? snapshot(cell, defer)
				: publishedShape(cell, observed, true);
		for (let index = 0; index < copy.length; index++) {
			if (!(index in array)) continue;
			const lazy = defer || getterCallback;
			const own = lazy
				? Object.getOwnPropertyDescriptor(array, index)
				: undefined;
			if (lazy && (own === undefined || !('value' in own))) {
				// A JSON serializer can replace the array without reading this index.
				let captured = false;
				let cell: unknown;
				Object.defineProperty(copy, index, {
					enumerable: true,
					get() {
						if (!captured) {
							cell = cellCopy(array[index]);
							validateSources();
							captured = true;
						}
						return cell;
					},
				});
			} else {
				const cell: unknown = array[index];
				if (!lazy) rememberGetter(source, index, cell);
				copy[index] = cellCopy(cell);
			}
		}
		if (customJson) issueValue(copy, CAPTURED_ARRAY_SOURCE, source);
		assignmentArrays.add(copy);
		return copy;
	}
	const source = originalArray(value);
	for (const candidate of [value, source]) {
		if (sources.has(candidate)) continue;
		validateSource(candidate);
		sources.add(candidate);
	}
	const liveJson = hasJsonCallback(source, new WeakSet());
	const copy = snapshot(value, liveJson);
	validateSources();
	if (liveJson) assignmentJsonSources.set(copy, source);
	else if (getterCallback)
		assignmentJsonSources.set(
			copy,
			jsonArrayWithObservedGetters(source, getters),
		);
	pendingAssignmentAdmissions.set(copy, validateSources);
	return copy;
}

/** JSON callbacks can mutate their receiver and sibling cells in the same document. */
export function assignmentJsonSource(value: unknown[]): unknown[] {
	return assignmentJsonSources.get(value) ?? value;
}

/** A neighboring parameter can modify an already observed array's serializer. */
export function validateAssignmentArrayParameter(value: unknown[]): void {
	pendingAssignmentAdmissions.get(value)?.();
	pendingAssignmentAdmissions.delete(value);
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
	if (assignmentArrays.has(value)) return value;
	if (isNqlBindingRef(value)) return value;
	if (
		!(nativeArrays && Array.isArray(value)) &&
		hasCustomPostgresSerializer(value)
	) {
		// The caller holds this value, even an array that an earlier snapshot created.
		capturedArrays.delete(value);
		return value;
	}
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
		capturedArrays.add(copy);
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
