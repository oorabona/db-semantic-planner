import { readForeignKeyName } from '@dbsp/core/internal';
import type { ModelIR } from '@dbsp/types';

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
}

/** Catalogue constraints that a snapshot carries beside its tables. */
export interface PgObservedConstraints {
	readonly unique: readonly PgObservedUniqueConstraint[];
	readonly temporalForeignKeys: readonly PgObservedTemporalForeignKey[];
}

export const pgObservedConstraints = Symbol('PostgreSQL observed constraints');

/** The observed constraints whose table, columns and foreign key are still in the model. */
export function observedPgConstraints(
	model: ModelIR,
): PgObservedConstraints | undefined {
	const observed = (
		model as ModelIR & { [pgObservedConstraints]?: PgObservedConstraints }
	)[pgObservedConstraints];
	if (observed === undefined) return undefined;
	const tables = new Map(
		[...model.tables.values()].map((table) => [
			table.name,
			{
				columns: new Set(table.columns.map((column) => column.name)),
				foreignKeys: new Set(
					table.foreignKeys.flatMap((fk) => {
						const recorded = readForeignKeyName(fk);
						return recorded?.source === 'catalog' ? [recorded.name] : [];
					}),
				),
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
			tables.get(fk.table)?.foreignKeys.has(fk.name),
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
				Object.freeze({ ...fk, table: map(fk.table) }),
			),
		),
	});
}
