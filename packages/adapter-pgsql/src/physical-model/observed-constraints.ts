import { readForeignKeyName } from '@dbsp/core/internal';
import type { ForeignKeyIR, ModelIR, TableIR } from '@dbsp/types';

/** A multi-column UNIQUE constraint with each option written out, read from the catalogue or declared. */
export interface PgObservedUniqueConstraint {
	readonly table: string;
	readonly name: string;
	readonly columns: readonly string[];
	readonly include: readonly string[];
	readonly nullsNotDistinct: boolean;
	readonly deferrable: boolean;
	readonly initiallyDeferred: boolean;
	/** The constraint of the partitioned parent it is a copy of, which alone can remove it. */
	readonly inheritedFrom?: {
		/** Absent when the parent is in the schema of its partition. */
		readonly schema?: string;
		readonly table: string;
		readonly name: string;
	};
}

/** A `PERIOD` foreign key, which `ForeignKeyIR` cannot tell from an ordinary one. */
export interface PgObservedTemporalForeignKey {
	readonly table: string;
	/** The table's catalogue name, kept when `table` is mapped to a physical name. */
	readonly catalogTable: string;
	readonly name: string;
	readonly columns: readonly string[];
	readonly references: {
		readonly table: string;
		readonly columns: readonly string[];
	};
}

/** Catalogue constraints that a snapshot carries beside its tables. */
export interface PgObservedConstraints {
	readonly unique: readonly PgObservedUniqueConstraint[];
	readonly temporalForeignKeys: readonly PgObservedTemporalForeignKey[];
}

/** The constraints that a table declares, in the form the catalogue's are read in. */
export function declaredPgUniqueConstraints(
	table: TableIR,
): readonly PgObservedUniqueConstraint[] {
	return (table.uniqueConstraints ?? []).map((constraint) => ({
		table: table.name,
		name: constraint.name,
		columns: constraint.columns,
		include: constraint.include ?? [],
		nullsNotDistinct: constraint.nullsNotDistinct === true,
		deferrable:
			constraint.deferrable === true || constraint.initiallyDeferred === true,
		initiallyDeferred: constraint.initiallyDeferred === true,
	}));
}

/** PostgreSQL would truncate a longer name, and cannot store the other ones. */
export function assertPgUniqueConstraintName(
	table: string,
	name: string,
): void {
	const refuse = (reason: string): never => {
		throw new Error(
			`UNIQUE constraint ${JSON.stringify(name)} on table ${JSON.stringify(table)} ${reason}`,
		);
	};
	if (name.length === 0) refuse('needs a name');
	if (new TextEncoder().encode(name).byteLength > 63)
		refuse('has a name longer than 63 bytes');
	if (/[\0\p{Surrogate}]/u.test(name))
		refuse('has a name that PostgreSQL cannot store');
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
 * the table and columns it references identify it. An ordinary key copied with
 * the same ones is refused too, in whatever schema its target is: a copy can
 * name the schema of the same target.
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
		fk.references.table === observed.references.table &&
		sameNames(fk.columns, observed.columns) &&
		sameNames(fk.references.columns, observed.references.columns)
	);
}

/** The observed UNIQUE constraints of each table that has some, in catalogue order. */
export function observedPgUniqueConstraintsByTable(
	model: ModelIR,
): ReadonlyMap<string, readonly PgObservedUniqueConstraint[]> {
	return groupPgUniqueConstraintsByTable(
		observedPgConstraints(model)?.unique ?? [],
	);
}

export function groupPgUniqueConstraintsByTable(
	constraints: Iterable<PgObservedUniqueConstraint>,
): ReadonlyMap<string, readonly PgObservedUniqueConstraint[]> {
	const byTable = new Map<string, PgObservedUniqueConstraint[]>();
	for (const constraint of constraints) {
		const group = byTable.get(constraint.table);
		if (group === undefined) byTable.set(constraint.table, [constraint]);
		else group.push(constraint);
	}
	return byTable;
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
					...(constraint.inheritedFrom === undefined
						? {}
						: {
								inheritedFrom: Object.freeze({
									...constraint.inheritedFrom,
									table: map(constraint.inheritedFrom.table),
								}),
							}),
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
