import type { IncludePayloadShape, PlanReport } from '@dbsp/types';
import type {
	BoundResultSlot,
	NestedIncludeSlot,
} from './result-projection.js';

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function own(
	target: Record<string, unknown>,
	key: string,
	value: unknown,
): void {
	Object.defineProperty(target, key, {
		value,
		enumerable: true,
		configurable: true,
		writable: true,
	});
}

function claim(
	owners: Map<string, string>,
	shape: IncludePayloadShape,
	key: string,
	owner: string,
): void {
	const previous = owners.get(key);
	if (previous !== undefined && previous !== owner)
		throw new Error(
			`Include payload '${shape.path}' has conflicting public key '${key}'.`,
		);
	owners.set(key, owner);
}

function normalizeItem(item: unknown, shape: IncludePayloadShape): unknown {
	if (!isRecord(item) && !Array.isArray(item)) return item;
	const wrapped =
		Array.isArray(item) &&
		item.length === 2 &&
		isRecord(item[0]) &&
		isRecord(item[1]);
	if (!wrapped) {
		if (!isRecord(item)) return item;
		for (const child of shape.children)
			if (Object.hasOwn(item, child.publicKey))
				own(
					item,
					child.publicKey,
					normalizeValue(item[child.publicKey], child),
				);
		return item;
	}
	const raw = item[0] as Record<string, unknown>;
	const overlay = item[1] as Record<string, unknown>;
	const owners = new Map<string, string>();
	const value: Record<string, unknown> = {};
	for (const [key, cell] of Object.entries(raw)) {
		claim(owners, shape, key, `column:${key}`);
		own(value, key, cell);
	}
	for (const column of shape.columns) {
		const physical = column.physicalName;
		const key = column.publicKey;
		if (!Object.hasOwn(raw, physical)) continue;
		if (physical !== key) {
			const prior = owners.get(key);
			if (prior !== undefined && prior !== `column:${physical}`)
				claim(owners, shape, key, `column:${physical}`);
			if (
				!shape.columns.some(
					(other) =>
						other.physicalName === physical && other.publicKey === physical,
				)
			) {
				delete value[physical];
				owners.delete(physical);
			}
		}
		claim(owners, shape, key, `column:${physical}`);
		own(value, key, overlay[key]);
	}
	for (const child of shape.children) {
		if (!Object.hasOwn(overlay, child.publicKey)) continue;
		claim(owners, shape, child.publicKey, `relation:${child.path}`);
		own(
			value,
			child.publicKey,
			normalizeValue(overlay[child.publicKey], child),
		);
	}
	return value;
}

function normalizeValue(value: unknown, shape: IncludePayloadShape): unknown {
	if (typeof value === 'string') {
		let parsed: unknown;
		try {
			parsed = JSON.parse(value);
		} catch {
			return value;
		}
		const items = Array.isArray(parsed) ? parsed : [parsed];
		if (
			!items.some(
				(item) =>
					Array.isArray(item) &&
					item.length === 2 &&
					isRecord(item[0]) &&
					isRecord(item[1]),
			)
		)
			return value;
		value = parsed;
	}
	if (Array.isArray(value))
		return value.map((item) => normalizeItem(item, shape));
	return normalizeItem(value, shape);
}

/** Restore server-owned fields before core hydrates the public include object. */
export function normalizeOpenLocalJsonPayloads(
	rows: readonly unknown[],
	plan: PlanReport | undefined,
): void {
	for (const row of rows) {
		if (!isRecord(row)) continue;
		for (const shape of plan?.includePayloads ?? []) {
			if (
				shape.strategy !== 'json_agg' ||
				!Object.hasOwn(row, shape.outputLabel)
			)
				continue;
			own(
				row,
				shape.outputLabel,
				normalizeValue(row[shape.outputLabel], shape),
			);
		}
	}
}

function nestedOpenRanges(slots: readonly BoundResultSlot[]): readonly {
	readonly publicPrefix: string;
	readonly nestedPublicKey: string;
	readonly presenceName?: string;
	readonly nestedChildren?: readonly NestedIncludeSlot[];
	readonly namedOutputKeys?: readonly string[];
	readonly keys: readonly string[];
}[] {
	const ranges = new Map<
		string,
		{
			publicPrefix: string;
			nestedPublicKey: string;
			presenceName?: string;
			nestedChildren?: readonly NestedIncludeSlot[];
			namedOutputKeys?: readonly string[];
			keys: string[];
		}
	>();
	for (const slot of slots) {
		const nested = slot.nestedRange;
		if (nested === undefined) continue;
		const identity = `${nested.publicPrefix}\0${nested.nestedPublicKey}`;
		let range = ranges.get(identity);
		if (range === undefined) {
			range = { ...nested, keys: [] };
			ranges.set(identity, range);
		}
		if (slot.key.startsWith(nested.publicPrefix)) range.keys.push(slot.key);
	}
	return [...ranges.values()];
}

/** Child labels are compiler-owned targets, so only these positions enter the parent. */
function takeNestedChild(
	row: Record<string, unknown>,
	child: NestedIncludeSlot,
): unknown {
	const value: Record<string, unknown> = {};
	let owned = false;
	let present = false;
	for (const column of child.columns) {
		if (!Object.hasOwn(row, column.outputLabel)) continue;
		owned = true;
		const cell = row[column.outputLabel];
		if (cell !== null && cell !== undefined) present = true;
		own(value, column.publicKey, cell);
		delete row[column.outputLabel];
	}
	for (const nested of child.children) {
		const cell = takeNestedChild(row, nested);
		if (cell === undefined) continue;
		if (Object.hasOwn(value, nested.publicKey))
			throw new Error(
				`Include payload has conflicting public key '${nested.publicKey}'.`,
			);
		owned = true;
		if (cell !== null) present = true;
		own(value, nested.publicKey, cell);
	}
	if (child.presenceName !== undefined) {
		if (!Object.hasOwn(row, child.presenceName))
			throw new Error(
				`Missing include presence marker '${child.presenceName}'.`,
			);
		const marker = row[child.presenceName];
		delete row[child.presenceName];
		return marker === null ? null : value;
	}
	return owned ? (present ? value : null) : undefined;
}

/** Assemble an open JOIN row from the positional keys before core hydrates known columns. */
export function normalizeOpenLocalFlatPayloads(
	rows: readonly unknown[],
	slots: readonly BoundResultSlot[],
): void {
	const ranges = [...nestedOpenRanges(slots)].sort(
		(a, b) => b.publicPrefix.length - a.publicPrefix.length,
	);
	for (const row of rows) {
		if (!isRecord(row)) continue;
		const assembled = new Set<string>();
		for (const range of ranges) {
			const prefix = range.publicPrefix;
			const keys = [...range.keys, ...(range.namedOutputKeys ?? [])].filter(
				(key) => Object.hasOwn(row, key),
			);
			const presence = range.presenceName;
			if (
				keys.length === 0 &&
				(presence === undefined || !Object.hasOwn(row, presence))
			)
				continue;
			const path = prefix.slice(0, -1);
			const parent = path.lastIndexOf('.');
			const key =
				parent < 0
					? range.nestedPublicKey
					: `${path.slice(0, parent)}.${range.nestedPublicKey}`;
			if (Object.hasOwn(row, key))
				throw new Error(
					`Include hydration would overwrite public key ${JSON.stringify(key)}.`,
				);
			const value: Record<string, unknown> = {};
			let hasValue = false;
			for (const key of keys) {
				const cell = row[key];
				if (cell !== null && cell !== undefined) hasValue = true;
				own(value, key.slice(prefix.length), cell);
				delete row[key];
			}
			for (const child of range.nestedChildren ?? []) {
				const childKey = `${path}.${child.publicKey}`;
				const fromOpenRange = assembled.has(childKey);
				const cell = fromOpenRange
					? row[childKey]
					: takeNestedChild(row, child);
				if (cell === undefined) continue;
				if (Object.hasOwn(value, child.publicKey))
					throw new Error(
						`Include payload has conflicting public key '${child.publicKey}'.`,
					);
				if (fromOpenRange) {
					delete row[childKey];
					assembled.delete(childKey);
				}
				if (cell !== null) hasValue = true;
				own(value, child.publicKey, cell);
			}
			const present =
				presence !== undefined && Object.hasOwn(row, presence)
					? row[presence] !== null
					: hasValue;
			if (presence !== undefined) delete row[presence];
			own(row, key, present ? value : null);
			assembled.add(key);
		}
	}
}
