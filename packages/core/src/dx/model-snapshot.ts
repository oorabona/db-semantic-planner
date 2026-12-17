import { isProxy } from 'node:util/types';
import { copyForeignKeyName } from '../foreign-key-name.js';
import { ModelIRImpl } from '../model-impl.js';
import type { ModelIR } from '../model-ir.js';
import { cacheCounters } from './compile-cache-observation.js';

const sourcePrototype = ModelIRImpl.prototype;
const helpers = Object.entries(
	Object.getOwnPropertyDescriptors(sourcePrototype),
);
const ownedPrototype: object = Object.freeze(
	Object.create(
		null,
		Object.fromEntries(helpers.filter(([name]) => name !== 'constructor')),
	),
);
const snapshots = new WeakMap<ModelIR, ModelIR>();
const inProgress = new WeakMap<
	ModelIR,
	{ snapshot: ModelIR; owners: number }
>();
const mapForEach = Map.prototype.forEach;
const setForEach = Set.prototype.forEach;

class RefusedModel extends Error {}

class SnapshotMap<K, V> implements ReadonlyMap<K, V> {
	readonly #backing: Map<K, V>;
	constructor(backing: Map<K, V>) {
		this.#backing = backing;
		Object.freeze(this);
	}
	get size() {
		return this.#backing.size;
	}
	get(key: K) {
		return this.#backing.get(key);
	}
	has(key: K) {
		return this.#backing.has(key);
	}
	keys() {
		return this.#backing.keys();
	}
	values() {
		return this.#backing.values();
	}
	entries() {
		return this.#backing.entries();
	}
	[Symbol.iterator]() {
		return this.entries();
	}
	forEach(
		callback: (value: V, key: K, map: ReadonlyMap<K, V>) => void,
		receiver?: unknown,
	): void {
		mapForEach.call(this.#backing, (value, key) => {
			callback.call(receiver, value, key, this);
		});
	}
}

class SnapshotSet<V> implements ReadonlySet<V> {
	readonly #backing: Set<V>;
	constructor(backing: Set<V>) {
		this.#backing = backing;
		Object.freeze(this);
	}
	get size() {
		return this.#backing.size;
	}
	has(value: V) {
		return this.#backing.has(value);
	}
	keys() {
		return this.#backing.keys();
	}
	values() {
		return this.#backing.values();
	}
	entries() {
		return this.#backing.entries();
	}
	[Symbol.iterator]() {
		return this.values();
	}
	forEach(
		callback: (value: V, key: V, set: ReadonlySet<V>) => void,
		receiver?: unknown,
	): void {
		setForEach.call(this.#backing, (value) => {
			callback.call(receiver, value, value, this);
		});
	}
}

Object.freeze(SnapshotMap.prototype);
Object.freeze(SnapshotSet.prototype);

function copyModel(source: ModelIR): ModelIR | undefined {
	if (isProxy(source) || Object.getPrototypeOf(source) !== sourcePrototype)
		return;
	if (Reflect.ownKeys(sourcePrototype).length !== helpers.length) return;
	for (const [name, original] of helpers) {
		const actual = Object.getOwnPropertyDescriptor(sourcePrototype, name);
		if (
			!actual ||
			!('value' in actual) ||
			actual.value !== original.value ||
			Object.hasOwn(source, name)
		)
			return;
	}
	const copies = new WeakMap<object, object>();
	const copy = (value: unknown): unknown => {
		if (typeof value === 'function') throw new RefusedModel();
		if (typeof value !== 'object' || value === null) return value;
		if (isProxy(value)) throw new RefusedModel();
		const copied = copies.get(value);
		if (copied) return copied;
		const proto = Object.getPrototypeOf(value) as object | null;
		const keys = Reflect.ownKeys(value);
		if (proto === Map.prototype && keys.length === 0) {
			const backing = new Map();
			const view = new SnapshotMap(backing);
			copies.set(value, view);
			mapForEach.call(value, (entry, key) =>
				backing.set(copy(key), copy(entry)),
			);
			return view;
		}
		if (proto === Set.prototype && keys.length === 0) {
			const backing = new Set();
			const view = new SnapshotSet(backing);
			copies.set(value, view);
			setForEach.call(value, (entry) => backing.add(copy(entry)));
			return view;
		}
		const array = Array.isArray(value);
		if (
			array
				? proto !== Array.prototype
				: value !== source && proto !== Object.prototype && proto !== null
		)
			throw new RefusedModel();
		const result: object = array
			? []
			: Object.create(value === source ? ownedPrototype : proto);
		copies.set(value, result);
		for (const key of keys) {
			if (typeof key === 'symbol') throw new RefusedModel();
			if (array && key === 'length') continue;
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (!descriptor || !('value' in descriptor)) throw new RefusedModel();
			Object.defineProperty(result, key, {
				...descriptor,
				value: copy(descriptor.value),
			});
		}
		if (array) (result as unknown[]).length = value.length;
		else copyForeignKeyName(value, result);
		return Object.freeze(result);
	};
	try {
		return copy(source) as ModelIR;
	} catch (error) {
		if (
			!(
				error instanceof RefusedModel ||
				error instanceof RangeError ||
				error instanceof TypeError
			)
		)
			throw error;
		return undefined;
	}
}

/** Stage copies for both roles until the ORM has been constructed successfully. */
export function stageModelSnapshots() {
	let pending: Map<ModelIR, { snapshot: ModelIR; owners: number }> | undefined;
	let released = false;
	return {
		capture(source: ModelIR): ModelIR | undefined {
			if (released) return;
			const existing = snapshots.get(source) ?? pending?.get(source)?.snapshot;
			if (existing) return existing;
			let staged = inProgress.get(source);
			if (!staged) {
				const snapshot = copyModel(source);
				if (!snapshot) return;
				staged = { snapshot, owners: 0 };
				inProgress.set(source, staged);
				const counters = cacheCounters();
				if (counters) counters.captures++;
			}
			staged.owners++;
			pending ??= new Map();
			pending.set(source, staged);
			return staged.snapshot;
		},
		publish(): void {
			if (!pending) return;
			for (const [source, { snapshot }] of pending) {
				if (!snapshots.has(source)) snapshots.set(source, snapshot);
			}
		},
		release(): void {
			if (pending) {
				for (const [source, staged] of pending) {
					if (--staged.owners === 0) inProgress.delete(source);
				}
				pending = undefined;
			}
			released = true;
		},
	};
}
