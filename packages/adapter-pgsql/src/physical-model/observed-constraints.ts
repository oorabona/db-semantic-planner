import { readForeignKeyName } from '@dbsp/core/internal';
import type { ForeignKeyIR, ModelIR } from '@dbsp/types';

/** A multi-column UNIQUE constraint read from the catalogue. */
export interface PgObservedUniqueConstraint {
	readonly table: string;
	readonly name: string;
	readonly columns: readonly string[];
	readonly include: readonly string[];
	readonly nullsNotDistinct: boolean;
	readonly deferrable: boolean;
	readonly initiallyDeferred: boolean;
}

/** A `PERIOD` foreign key, which `ForeignKeyIR` cannot tell from an ordinary one. */
export interface PgObservedTemporalForeignKey {
	readonly table: string;
	/** The table's catalogue name, kept when `table` is mapped to a physical name. */
	readonly catalogTable: string;
	readonly name: string;
	readonly columns: readonly string[];
	readonly references: {
		readonly schema?: string;
		readonly table: string;
		readonly columns: readonly string[];
	};
}

/** Catalogue constraints that a snapshot carries beside its tables. */
export interface PgObservedConstraints {
	readonly unique: readonly PgObservedUniqueConstraint[];
	readonly temporalForeignKeys: readonly PgObservedTemporalForeignKey[];
}

function sameNames(left: readonly string[], right: readonly string[]): boolean {
	return (
		left.length === right.length &&
		left.every((name, index) => name === right[index])
	);
}

export const pgObservedConstraints = Symbol('PostgreSQL observed constraints');

/**
 * A foreign key copied by a caller loses its recorded name, so its columns and
 * reference identify it. An ordinary key copied from the same columns to the
 * same reference looks the same and is refused too.
 */
function isObservedForeignKey(
	fk: ForeignKeyIR,
	observed: PgObservedTemporalForeignKey,
): boolean {
	const recorded = readForeignKeyName(fk);
	if (recorded !== undefined) {
		return recorded.source === 'catalog' && recorded.name === observed.name;
	}
	return (
		fk.references.schema === observed.references.schema &&
		fk.references.table === observed.references.table &&
		sameNames(fk.columns, observed.columns) &&
		sameNames(fk.references.columns, observed.references.columns)
	);
}

/** The observed constraints whose table, columns and foreign key are still in the model. */
export function observedPgConstraints(
	model: ModelIR,
): PgObservedConstraints | undefined {
	const observed = (
		model as ModelIR & { [pgObservedConstraints]?: PgObservedConstraints }
	)[pgObservedConstraints];
	if (
		observed === undefined ||
		observed.unique.length + observed.temporalForeignKeys.length === 0
	) {
		return undefined;
	}
	const tables = new Map(
		[...model.tables.values()].map((table) => [
			table.name,
			{
				columns: new Set(table.columns.map((column) => column.name)),
				foreignKeys: table.foreignKeys,
			},
		]),
	);
	return {
		unique: observed.unique.filter((constraint) => {
			const columns = tables.get(constraint.table)?.columns;
			return (
				columns !== undefined &&
				[...constraint.columns, ...constraint.include].every((column) =>
					columns.has(column),
				)
			);
		}),
		temporalForeignKeys: observed.temporalForeignKeys.filter((fk) =>
			tables
				.get(fk.table)
				?.foreignKeys.some((candidate) => isObservedForeignKey(candidate, fk)),
		),
	};
}

/** Follow the tables and columns of a model to their physical names. */
export function physicalizeObservedPgConstraints(
	model: ModelIR,
	map: (name: string) => string,
): PgObservedConstraints | undefined {
	const observed = observedPgConstraints(model);
	if (observed === undefined) return undefined;
	return Object.freeze({
		unique: Object.freeze(
			observed.unique.map((constraint) =>
				Object.freeze({
					...constraint,
					table: map(constraint.table),
					columns: Object.freeze(constraint.columns.map(map)),
					include: Object.freeze(constraint.include.map(map)),
				}),
			),
		),
		temporalForeignKeys: Object.freeze(
			observed.temporalForeignKeys.map((fk) =>
				Object.freeze({
					...fk,
					table: map(fk.table),
					columns: Object.freeze(fk.columns.map(map)),
					references: Object.freeze({
						...fk.references,
						table: map(fk.references.table),
						columns: Object.freeze(fk.references.columns.map(map)),
					}),
				}),
			),
		),
	});
}
