import type { ModelIR, TableIR, UniqueConstraintIR } from '@dbsp/types';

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

/** The options of a primary key, or of a UNIQUE constraint on one column, that a schema cannot declare. */
export interface PgObservedKeyOptions {
	readonly table: string;
	readonly name: string;
	/** The column of the UNIQUE constraint; absent for the primary key. */
	readonly column?: string;
	readonly options: string;
	/** The columns of `INCLUDE`, which `options` only names. */
	readonly include: readonly string[];
}

/** The columns that a CHECK constraint names, without those of a whole row. PostgreSQL removes it with any of them. */
export interface PgObservedCheckColumns {
	readonly table: string;
	readonly name: string;
	readonly columns: readonly string[];
}

/** Catalogue constraints that a snapshot carries beside its tables. */
export interface PgObservedConstraints {
	readonly unique: readonly PgObservedUniqueConstraint[];
	/** The UNIQUE constraints on one column, which the model has as `ColumnIR.unique`. */
	readonly columnUnique?: readonly PgObservedUniqueConstraint[];
	readonly keyOptions?: readonly PgObservedKeyOptions[];
	readonly checks?: readonly PgObservedCheckColumns[];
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
export function assertPgKeyConstraintName(
	kind: 'PRIMARY KEY' | 'UNIQUE',
	table: string,
	name: string,
): void {
	assertCatalogueName(
		`${kind} constraint ${JSON.stringify(name)} on table ${JSON.stringify(table)}`,
		name,
	);
}

/** The same rule for the name of any object that is used as written. */
export function assertCatalogueName(subject: string, name: string): void {
	const refuse = (reason: string): never => {
		throw new Error(`${subject} ${reason}`);
	};
	if (name.length === 0) refuse('needs a name');
	if (new TextEncoder().encode(name).byteLength > 63)
		refuse('has a name longer than 63 bytes');
	if (/[\0\p{Surrogate}]/u.test(name))
		refuse('has a name that PostgreSQL cannot store');
}

export const pgObservedConstraints = Symbol('PostgreSQL observed constraints');

/** The observed UNIQUE constraints of each table that has some, as a table would declare them. */
export function observedPgUniqueConstraintsByTable(
	model: ModelIR,
): ReadonlyMap<string, readonly UniqueConstraintIR[]> {
	const byTable = groupPgUniqueConstraintsByTable(
		observedPgConstraints(model)?.unique ?? [],
	);
	return new Map(
		[...byTable].map(([table, constraints]) => [
			table,
			constraints.map((constraint) => ({
				name: constraint.name,
				columns: constraint.columns,
				...(constraint.include.length > 0 && { include: constraint.include }),
				...(constraint.nullsNotDistinct && { nullsNotDistinct: true }),
				...(constraint.deferrable && { deferrable: true }),
				...(constraint.initiallyDeferred && { initiallyDeferred: true }),
			})),
		]),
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

function recordedConstraints(
	model: ModelIR,
): PgObservedConstraints | undefined {
	return (
		model as ModelIR & { [pgObservedConstraints]?: PgObservedConstraints }
	)[pgObservedConstraints];
}

function columnNames(model: ModelIR): ReadonlyMap<string, ReadonlySet<string>> {
	return new Map(
		[...model.tables.values()].map((table) => [
			table.name,
			new Set(table.columns.map((column) => column.name)),
		]),
	);
}

/** The options of the keys whose table and column are still in the model. */
export function observedPgKeyOptions(
	model: ModelIR,
): readonly PgObservedKeyOptions[] {
	const keyOptions = recordedConstraints(model)?.keyOptions;
	if (!keyOptions?.length) return [];
	const columnsOf = columnNames(model);
	return keyOptions.filter(({ table, column }) => {
		const columns = columnsOf.get(table);
		return (
			columns !== undefined && (column === undefined || columns.has(column))
		);
	});
}

/** The observed UNIQUE constraints on one column. */
export function observedPgColumnUnique(
	model: ModelIR,
): readonly PgObservedUniqueConstraint[] {
	return recordedConstraints(model)?.columnUnique ?? [];
}

/** The columns of the observed CHECK constraints. */
export function observedPgCheckColumns(
	model: ModelIR,
): readonly PgObservedCheckColumns[] {
	return recordedConstraints(model)?.checks ?? [];
}

/** The observed UNIQUE constraints whose table and columns are still in the model. */
export function observedPgConstraints(
	model: ModelIR,
): Pick<PgObservedConstraints, 'unique'> | undefined {
	const observed = recordedConstraints(model);
	if (observed === undefined || observed.unique.length === 0) {
		return undefined;
	}
	const columnsOf = columnNames(model);
	return {
		unique: observed.unique.filter((constraint) => {
			const columns = columnsOf.get(constraint.table);
			return (
				columns !== undefined &&
				[...constraint.columns, ...constraint.include].every((column) =>
					columns.has(column),
				)
			);
		}),
	};
}

/** Follow the tables and columns of a model to their physical names. */
export function physicalizeObservedPgConstraints(
	model: ModelIR,
	map: (name: string) => string,
): PgObservedConstraints | undefined {
	const observed = observedPgConstraints(model);
	const keyOptions = observedPgKeyOptions(model);
	const checks = observedPgCheckColumns(model);
	const columnUnique = observedPgColumnUnique(model);
	if (
		observed === undefined &&
		keyOptions.length === 0 &&
		checks.length === 0 &&
		columnUnique.length === 0
	)
		return undefined;
	return Object.freeze({
		columnUnique: Object.freeze(
			columnUnique.map((constraint) =>
				Object.freeze({
					...constraint,
					table: map(constraint.table),
					columns: Object.freeze(constraint.columns.map(map)),
					include: Object.freeze(constraint.include.map(map)),
				}),
			),
		),
		checks: Object.freeze(
			checks.map((check) =>
				Object.freeze({
					...check,
					table: map(check.table),
					columns: Object.freeze(check.columns.map(map)),
				}),
			),
		),
		keyOptions: Object.freeze(
			keyOptions.map((key) =>
				Object.freeze({
					...key,
					table: map(key.table),
					...(key.column !== undefined && { column: map(key.column) }),
					include: Object.freeze(key.include.map(map)),
				}),
			),
		),
		unique: Object.freeze(
			(observed?.unique ?? []).map((constraint) =>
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
	});
}
