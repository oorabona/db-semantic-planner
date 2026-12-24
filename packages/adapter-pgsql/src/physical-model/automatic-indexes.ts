import { readForeignKeyName, recordForeignKeyName } from '@dbsp/core/internal';
import type { IndexIR, ModelIR, TableIR } from '@dbsp/types';
import { shouldEmitAutoFkIndex } from '../ddl/fk-index-coverage.js';

export interface PgAutomaticIndex {
	readonly table: string;
	readonly column: string;
	readonly foreignKey: number;
	readonly logicalName: string;
	readonly index: IndexIR & { readonly name: string };
	readonly retained: boolean;
}

export interface PgIndexFact {
	readonly schema: string;
	readonly table: string;
	readonly name: string;
	readonly oid: string;
	readonly tableOid: string;
	readonly definition: string;
	readonly predicate: string | null;
	readonly predicateTree?: string;
	readonly keyColumn: string | null;
	readonly tablespace: string;
	readonly automatic: boolean;
	readonly restorable: boolean;
	readonly dependencyColumns: readonly string[];
}

export interface PgIndexInventory {
	readonly schema: string;
	readonly names: ReadonlySet<string>;
	readonly indexes: ReadonlyMap<string, PgIndexFact>;
	readonly partitionLookupKeys: ReadonlySet<string>;
	/** Unattached indexes that back no constraint on ordinary tables outside a partition hierarchy. */
	readonly standaloneIndexNames?: ReadonlySet<string>;
	/** Indexes of a partition that are part of an index of its parent. */
	readonly attachedIndexNames?: ReadonlySet<string>;
}

export const pgIndexInventory = Symbol('PostgreSQL index inventory');

export function pgIndexAddressKey(table: string, name: string): string {
	return JSON.stringify([table, name]);
}

export function observedPgIndexes(
	model: ModelIR,
): PgIndexInventory | undefined {
	return (model as ModelIR & { [pgIndexInventory]?: PgIndexInventory })[
		pgIndexInventory
	];
}

export function truncatePgIdentifier(value: string, maximum = 63): string {
	let bytes = 0;
	let result = '';
	for (const character of value) {
		bytes += Buffer.byteLength(character);
		if (bytes > maximum) break;
		result += character;
	}
	return result;
}

function stem(table: string, column: string): string {
	return `idx_${table}_${column}`;
}

function suffix(ordinal: number): string {
	return ordinal < 0 ? '' : `_fk${ordinal || ''}`;
}

function spelledName(base: string, ending: string): string {
	return truncatePgIdentifier(base, 63 - ending.length) + ending;
}

function nameOrdinal(base: string, name: string): number | undefined {
	if (name === spelledName(base, '')) return -1;
	const ending = /_fk(?:[1-9][0-9]*)?$/.exec(name)?.[0];
	if (ending === undefined || name !== spelledName(base, ending)) return;
	const ordinal = Number(ending.slice(3));
	return Number.isSafeInteger(ordinal) ? ordinal : undefined;
}

export function isPgAutomaticIndexName(
	table: string,
	column: string,
	name: string,
): boolean {
	return nameOrdinal(stem(table, column), name) !== undefined;
}

export function isPlainFkLookup(index: IndexIR, column: string): boolean {
	return (
		index.columns.length === 1 &&
		index.columns[0] === column &&
		index.unique !== true &&
		index.valid !== false &&
		index.ready !== false &&
		(index.method === undefined || index.method === 'btree') &&
		index.where === undefined &&
		!index.expressions?.length &&
		!index.include?.length &&
		Object.keys(index.opclass ?? {}).length === 0 &&
		Object.keys(index.with ?? {}).length === 0
	);
}

interface AutomaticIndexRequest {
	readonly table: TableIR;
	readonly position: number;
	readonly column: string;
	readonly physicalStem: string;
	readonly logicalStem: string;
	readonly carried: ReadonlySet<string> | undefined;
}

export interface PgAutomaticIndexOptions {
	readonly enabled: boolean;
	readonly desired: ReadonlyMap<string, TableIR>;
	readonly authored?: ReadonlyMap<string, TableIR>;
	readonly occupied: ReadonlySet<string>;
	readonly observed?: ReadonlyMap<string, TableIR>;
	readonly facts?: PgIndexInventory;
	readonly withdrawn?: ReadonlySet<string>;
	readonly skipExistingCreates?: boolean;
}

export function allocatePgAutomaticIndexes(
	options: PgAutomaticIndexOptions,
): readonly PgAutomaticIndex[] {
	if (!options.enabled) return [];
	const requests: AutomaticIndexRequest[] = [];
	const logicalNames = new Map<string, Set<string>>();
	for (const table of options.desired.values()) {
		const authored = options.authored?.get(table.name) ?? table;
		logicalNames.set(
			table.name,
			new Set(
				authored.indexes.map(
					(index) => index.name ?? stem(authored.name, index.columns.join('_')),
				),
			),
		);
		const seen = new Set<string>();
		const carriedByColumn = new Map<string, Set<string>>();
		for (const fk of table.foreignKeys) {
			const [column] = fk.columns;
			if (fk.columns.length !== 1 || column === undefined || !fk.autoIndexName)
				continue;
			const candidates = carriedByColumn.get(column) ?? new Set<string>();
			candidates.add(fk.autoIndexName);
			carriedByColumn.set(column, candidates);
		}
		for (const [position, fk] of table.foreignKeys.entries()) {
			const [column] = fk.columns;
			if (fk.columns.length !== 1 || column === undefined || seen.has(column))
				continue;
			seen.add(column);
			requests.push({
				table,
				position,
				column,
				physicalStem: stem(table.name, column),
				logicalStem: stem(
					authored.name,
					authored.foreignKeys[position]?.columns[0] ?? column,
				),
				carried: carriedByColumn.get(column),
			});
		}
	}
	const reserved = new Set(options.occupied);
	const occupied = new Set([...reserved, ...(options.facts?.names ?? [])]);
	const lookups = new Map<string, string[]>();
	for (const table of options.observed?.values() ?? []) {
		occupied.add(table.name);
		for (const index of table.indexes) {
			const { name } = index;
			if (!name) continue;
			occupied.add(name);
			const column = index.columns[0];
			if (column === undefined || !isPlainFkLookup(index, column)) continue;
			const fact = options.facts?.indexes.get(name);
			if (
				options.facts &&
				(!fact?.automatic ||
					fact.table !== table.name ||
					fact.keyColumn !== column)
			)
				continue;
			if (options.withdrawn?.has(pgIndexAddressKey(table.name, name))) continue;
			const key = pgIndexAddressKey(table.name, column);
			const candidates = lookups.get(key) ?? [];
			candidates.push(name);
			lookups.set(key, candidates);
		}
	}
	const result = new Map<AutomaticIndexRequest, PgAutomaticIndex>();
	function logicalNameFor(request: AutomaticIndexRequest, name: string) {
		const ordinal =
			nameOrdinal(request.physicalStem, name) ??
			nameOrdinal(request.logicalStem, name);
		return ordinal === undefined ? name : request.logicalStem + suffix(ordinal);
	}
	function claim(
		request: AutomaticIndexRequest,
		name: string,
		retained: boolean,
	) {
		const { table, position, column } = request;
		const logicalName = logicalNameFor(request, name);
		reserved.add(name);
		occupied.add(name);
		logicalNames.get(table.name)!.add(logicalName);
		result.set(
			request,
			Object.freeze({
				table: table.name,
				column,
				foreignKey: position,
				logicalName,
				index: Object.freeze({
					name,
					columns: Object.freeze([column]),
					unique: false,
				}),
				retained,
			}),
		);
	}
	// Reserve every retained address before a new request can take it.
	for (const request of requests) {
		const { table, column, carried, physicalStem, logicalStem } = request;
		const candidates = (
			lookups.get(pgIndexAddressKey(table.name, column)) ?? []
		).flatMap((name) => {
			if (reserved.has(name)) return [];
			// PostgreSQL named the part of a parent's index, and keeps it.
			if (options.facts?.attachedIndexNames?.has(name))
				return [{ name, priority: 0, ordinal: 0 }];
			const physical = nameOrdinal(physicalStem, name);
			const legacy = nameOrdinal(logicalStem, name);
			if (physical !== undefined)
				return [{ name, priority: 1, ordinal: physical }];
			if (legacy !== undefined) return [{ name, priority: 2, ordinal: legacy }];
			return carried?.has(name) ? [{ name, priority: 3, ordinal: 0 }] : [];
		});
		const validCarried = candidates.filter(({ name }) => carried?.has(name));
		if (validCarried.length === 1) {
			claim(request, validCarried[0]!.name, true);
			continue;
		}
		candidates.sort(
			(left, right) =>
				left.priority - right.priority ||
				left.ordinal - right.ordinal ||
				(left.name < right.name ? -1 : Number(left.name > right.name)),
		);
		if (candidates[0] && candidates[0].priority !== 3)
			claim(request, candidates[0].name, true);
	}
	const nextOrdinal = new Map<string, number>();
	for (const request of requests) {
		const { table, column, carried, physicalStem } = request;
		if (result.has(request) || !shouldEmitAutoFkIndex(table, column)) continue;
		if (options.skipExistingCreates && options.observed?.has(table.name))
			continue;
		const takenLogical = logicalNames.get(table.name)!;
		const preferred =
			carried?.size === 1 ? carried.values().next().value : undefined;
		if (
			preferred &&
			!occupied.has(preferred) &&
			!takenLogical.has(logicalNameFor(request, preferred))
		) {
			claim(request, preferred, false);
			continue;
		}
		const reservationKey = spelledName(physicalStem, '');
		let next = nextOrdinal.get(reservationKey) ?? -1;
		for (let ordinal = next; ; ordinal += 1) {
			const candidate = spelledName(physicalStem, suffix(ordinal));
			if (occupied.has(candidate)) {
				if (ordinal === next) next += 1;
				continue;
			}
			if (takenLogical.has(logicalNameFor(request, candidate))) continue;
			nextOrdinal.set(reservationKey, ordinal === next ? next + 1 : next);
			claim(request, candidate, false);
			break;
		}
	}
	return requests.flatMap((request) => result.get(request) ?? []);
}

export function applyPgAutomaticIndexProjection(
	tables: Map<string, TableIR>,
	indexes: readonly PgAutomaticIndex[],
): void {
	const byTable = new Map<string, Map<number, string>>();
	for (const entry of indexes) {
		const positions = byTable.get(entry.table) ?? new Map<number, string>();
		positions.set(entry.foreignKey, entry.index.name);
		byTable.set(entry.table, positions);
	}
	for (const [name, table] of tables) {
		const positions = byTable.get(table.name);
		if (
			!positions &&
			table.foreignKeys.every((fk) => fk.autoIndexName === undefined)
		)
			continue;
		tables.set(
			name,
			Object.freeze({
				...table,
				foreignKeys: Object.freeze(
					table.foreignKeys.map((original, position) => {
						const { autoIndexName: _prior, ...fk } = original;
						const autoIndexName = positions?.get(position);
						return recordForeignKeyName(
							Object.freeze({
								...fk,
								...(autoIndexName === undefined ? {} : { autoIndexName }),
							}),
							readForeignKeyName(original),
						);
					}),
				),
			}),
		);
	}
}

export function withPgAutomaticIndexEntries(
	model: ModelIR,
	indexes: readonly PgAutomaticIndex[],
): ModelIR {
	if (indexes.length === 0) return model;
	const tables = new Map(model.tables);
	for (const { table: name, index } of indexes) {
		const table = tables.get(name)!;
		tables.set(name, { ...table, indexes: [...table.indexes, index] });
	}
	return {
		...model,
		tables,
		getTable: (name) => tables.get(name),
		getRelation: (name) => model.getRelation(name),
		getRelationsFrom: (name) => model.getRelationsFrom(name),
		getRelationsTo: (name) => model.getRelationsTo(name),
		isAmbiguous: (source, target) => model.isAmbiguous(source, target),
	};
}
