import type { CompiledNqlQuery } from '@dbsp/types';
import {
	issuedValueMark,
	NQL_QUERY_NAMES,
	tableNameTakenMessage,
} from '@dbsp/types/internal';
import type { DeclaredNameResolver } from './declared-name-resolver.js';

/** Refuse a query name that is a table's, in the schema or in the database. */
export function assertQueryNamesFree(
	names: Iterable<string>,
	tables: DeclaredNameResolver | undefined,
): void {
	if (tables === undefined) return;
	for (const name of names) {
		const table =
			tables.table(name) === undefined ? tables.logicalTable(name) : name;
		if (table !== undefined)
			throw new Error(tableNameTakenMessage(name, table));
	}
}

/**
 * The names that an NQL program gives to its queries: those that its compiler
 * read in the text, also where the query itself is not kept, and those of a
 * bundle made by hand.
 */
export function nqlQueryNames(bundle: CompiledNqlQuery): ReadonlySet<string> {
	const names = new Set(
		issuedValueMark(bundle, NQL_QUERY_NAMES) as readonly string[] | undefined,
	);
	for (const source of [
		bundle.bindings,
		bundle.mutationBindings,
		bundle.runtimeBindings,
	])
		for (const name of source?.keys() ?? []) names.add(name);
	for (const { name } of bundle.cteQuery?.ctes ?? []) names.add(name);
	for (const { bindName } of bundle.nqlProgramSequence ?? [])
		if (bindName !== undefined) names.add(bindName);
	return names;
}
