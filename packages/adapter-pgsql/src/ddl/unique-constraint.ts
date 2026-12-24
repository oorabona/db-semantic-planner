/**
 * UNIQUE constraints over several columns: rendering, and comparison of the
 * declared ones with those of the database.
 *
 * @module ddl/unique-constraint
 */

import type { IndexIR, TableIR } from '@dbsp/types';
import {
	declaredPgUniqueConstraints,
	type PgObservedUniqueConstraint,
} from '../physical-model/observed-constraints.js';
import { quoteCatalogIdentifier } from './index-operations.js';
import type { IndexRenderSpec } from './index-render.js';
import { sameColumnSet } from './key-column-set.js';
import { qualifyTableIdent, quoteIdent } from './phases/utils.js';

/** Quotes a name of the database for a message: it can be one that dbsp does not accept in SQL. */
function quoteForMessage(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

/** Two constraints have the same definition when their clauses are equal. */
function uniqueConstraintClause(
	constraint: PgObservedUniqueConstraint,
	quote: (name: string) => string = quoteForMessage,
): string {
	const columnList = (names: readonly string[]) =>
		names.map((name) => quote(name)).join(', ');
	return `UNIQUE${constraint.nullsNotDistinct ? ' NULLS NOT DISTINCT' : ''} (${columnList(constraint.columns)})${constraint.include.length > 0 ? ` INCLUDE (${columnList(constraint.include)})` : ''}${constraint.deferrable ? ' DEFERRABLE' : ''}${constraint.initiallyDeferred ? ' INITIALLY DEFERRED' : ''}`;
}

export function addUniqueConstraintSQL(
	constraint: PgObservedUniqueConstraint,
	schemaName: string | undefined,
): string {
	return `ALTER TABLE ${qualifyTableIdent(constraint.table, schemaName)} ADD CONSTRAINT ${quoteCatalogIdentifier(constraint.name)} ${uniqueConstraintClause(constraint, quoteIdent)};`;
}

export function dropUniqueConstraintSQL(
	constraint: PgObservedUniqueConstraint,
	schemaName: string | undefined,
): string {
	return `ALTER TABLE ${qualifyTableIdent(constraint.table, schemaName)} DROP CONSTRAINT IF EXISTS ${quoteCatalogIdentifier(constraint.name)};`;
}

/** The index a constraint builds, for the capability check of its options. */
export function uniqueConstraintIndexSpec(
	constraint: PgObservedUniqueConstraint,
): IndexRenderSpec {
	return {
		name: constraint.name,
		table: constraint.table,
		unique: true,
		keys: constraint.columns.map((column) => ({ column })),
		include: constraint.include,
		nullsNotDistinct: constraint.nullsNotDistinct,
	};
}

export type UniqueConstraintChange = {
	readonly kind:
		| 'add_unique_constraint'
		| 'drop_unique_constraint'
		| 'unique_constraint_mismatch';
	readonly table: string;
	readonly destructive: boolean;
	readonly details: string;
	readonly meta: { readonly uniqueConstraint: PgObservedUniqueConstraint };
};

function change(
	kind: UniqueConstraintChange['kind'],
	constraint: PgObservedUniqueConstraint,
	details: string,
): UniqueConstraintChange {
	return {
		kind,
		table: constraint.table,
		destructive: kind === 'drop_unique_constraint',
		details,
		meta: { uniqueConstraint: constraint },
	};
}

function mismatch(
	constraint: PgObservedUniqueConstraint,
	fact: string,
): UniqueConstraintChange {
	return change(
		'unique_constraint_mismatch',
		constraint,
		`UNIQUE constraint ${quoteForMessage(constraint.name)} on ${quoteForMessage(constraint.table)} is declared as ${uniqueConstraintClause(constraint)}; the database has ${fact}`,
	);
}

export function addUniqueConstraintChange(
	constraint: PgObservedUniqueConstraint,
): UniqueConstraintChange {
	return change(
		'add_unique_constraint',
		constraint,
		`Add UNIQUE constraint ${quoteForMessage(constraint.name)}: ${uniqueConstraintClause(constraint)}`,
	);
}

function dropUniqueConstraintChange(
	constraint: PgObservedUniqueConstraint,
): UniqueConstraintChange {
	return change(
		'drop_unique_constraint',
		constraint,
		`Drop UNIQUE constraint ${quoteForMessage(constraint.name)}: ${uniqueConstraintClause(constraint)}`,
	);
}

/**
 * The constraints a model wants: those its tables declare, and those a snapshot
 * carries beside its tables. A partition that exists gets its copies from a
 * parent of the same schema; a table to create is not attached to a parent.
 */
export function desiredUniqueConstraints(
	tables: Iterable<TableIR>,
	observed: readonly PgObservedUniqueConstraint[] = [],
	exists: (table: string) => boolean = () => true,
): readonly PgObservedUniqueConstraint[] {
	const declared = [...tables].flatMap(declaredPgUniqueConstraints);
	const addresses = new Set(declared.map(uniqueConstraintAddress));
	return [
		...declared,
		...observed.filter(
			(constraint) =>
				(constraint.inheritedFrom === undefined ||
					constraint.inheritedFrom.schema !== undefined ||
					!exists(constraint.table)) &&
				!addresses.has(uniqueConstraintAddress(constraint)),
		),
	];
}

export function uniqueConstraintAddress(constraint: {
	readonly table: string;
	readonly name: string;
}): string {
	return JSON.stringify([constraint.table, constraint.name]);
}

/** The copies that partitions, at any level, have of a constraint: its removal removes them. */
export function uniqueConstraintCopies(
	live: Iterable<PgObservedUniqueConstraint>,
): (
	constraint: PgObservedUniqueConstraint,
) => readonly PgObservedUniqueConstraint[] {
	const byParent = new Map<string, PgObservedUniqueConstraint[]>();
	for (const constraint of live) {
		const parent = constraint.inheritedFrom;
		if (parent === undefined || parent.schema !== undefined) continue;
		const address = uniqueConstraintAddress(parent);
		const copies = byParent.get(address);
		if (copies === undefined) byParent.set(address, [constraint]);
		else copies.push(constraint);
	}
	const copiesOf = (
		constraint: PgObservedUniqueConstraint,
	): readonly PgObservedUniqueConstraint[] =>
		(byParent.get(uniqueConstraintAddress(constraint)) ?? []).flatMap(
			(copy) => [copy, ...copiesOf(copy)],
		);
	return copiesOf;
}

/** Removing the constraint would remove a copy that its partition declares. */
export function declaredCopyMismatch(
	constraint: PgObservedUniqueConstraint,
	copies: readonly PgObservedUniqueConstraint[],
	desired: (table: string) => readonly PgObservedUniqueConstraint[],
): UniqueConstraintChange | undefined {
	const kept = copies.find((copy) =>
		desired(copy.table).some(
			(wanted) =>
				wanted.name === copy.name ||
				uniqueConstraintClause(wanted) === uniqueConstraintClause(copy),
		),
	);
	return (
		kept &&
		change(
			'unique_constraint_mismatch',
			constraint,
			`UNIQUE constraint ${quoteForMessage(constraint.name)} on ${quoteForMessage(constraint.table)} is not declared, but partition ${quoteForMessage(kept.table)} declares its copy ${quoteForMessage(kept.name)}: declare it on ${quoteForMessage(constraint.table)}, or on neither`,
		)
	);
}

/**
 * The desired constraints of a table against the database's. `missing` holds
 * those that no database constraint has the name or the definition of, and
 * `undeclared` the removal of each database constraint that no desired one has
 * the name or the definition of.
 */
export function compareUniqueConstraints(
	declared: readonly PgObservedUniqueConstraint[],
	live: readonly PgObservedUniqueConstraint[],
): {
	readonly mismatches: readonly UniqueConstraintChange[];
	readonly missing: readonly PgObservedUniqueConstraint[];
	readonly undeclared: readonly UniqueConstraintChange[];
} {
	const liveByName = new Map(live.map((item) => [item.name, item]));
	const satisfied = new Set(
		declared.flatMap((constraint) => {
			const namesake = liveByName.get(constraint.name);
			return namesake !== undefined &&
				uniqueConstraintClause(namesake) === uniqueConstraintClause(constraint)
				? [namesake]
				: [];
		}),
	);
	const mismatches: UniqueConstraintChange[] = [];
	const missing: PgObservedUniqueConstraint[] = [];
	const reported = new Set(satisfied);
	for (const constraint of declared) {
		const namesake = liveByName.get(constraint.name);
		if (namesake !== undefined) {
			reported.add(namesake);
			if (satisfied.has(namesake)) continue;
			mismatches.push(
				mismatch(
					constraint,
					`that name on ${uniqueConstraintClause(namesake)}`,
				),
			);
		}
		const clause = uniqueConstraintClause(constraint);
		const twin = live.find(
			(item) => !satisfied.has(item) && uniqueConstraintClause(item) === clause,
		);
		if (namesake !== undefined) {
			// The name is taken, so only this one holds the declared definition.
			if (twin !== undefined) reported.add(twin);
			continue;
		}
		if (twin === undefined) missing.push(constraint);
		else {
			reported.add(twin);
			mismatches.push(
				mismatch(
					constraint,
					`that definition under the name ${quoteForMessage(twin.name)}`,
				),
			);
		}
	}
	return {
		mismatches,
		missing,
		undeclared: live
			.filter((item) => item.inheritedFrom === undefined && !reported.has(item))
			.map(dropUniqueConstraintChange),
	};
}

/** Whether an index has the constraint's key columns, in any order: PostgreSQL lets an index repeat one. */
export function uniqueIndexHolds(
	index: IndexIR,
	constraint: PgObservedUniqueConstraint,
): boolean {
	return (
		index.unique === true &&
		!index.expressions?.length &&
		sameColumnSet([...new Set(index.columns)], constraint.columns)
	);
}

export function uniqueIndexMismatch(
	constraint: PgObservedUniqueConstraint,
	indexes: readonly IndexIR[],
): UniqueConstraintChange {
	const describe = (index: IndexIR) => {
		const facts = [
			...(index.where === undefined ? [] : [`partial, WHERE ${index.where}`]),
			...(index.valid === false ? ['invalid'] : []),
			...(index.ready === false ? ['not ready'] : []),
		];
		return `${index.name === undefined ? 'an unnamed one' : quoteForMessage(index.name)} on (${index.columns.map(quoteForMessage).join(', ')})${facts.length > 0 ? ` (${facts.join('; ')})` : ''}`;
	};
	return mismatch(
		constraint,
		`no such constraint but ${indexes.length === 1 ? 'a unique index' : 'unique indexes'} on these columns: ${indexes.map(describe).join(', ')}`,
	);
}

export function uniqueConstraintForChange(change: {
	readonly meta?: Readonly<Record<string, unknown>>;
}): PgObservedUniqueConstraint | undefined {
	return change.meta?.uniqueConstraint as
		| PgObservedUniqueConstraint
		| undefined;
}
