import type { DeclaredNameResolver } from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import type { ModelIR } from '@dbsp/types';

const resolvers = new WeakMap<ModelIR, DeclaredNameResolver>();

export function foldSqliteIdentifier(name: string): string {
	return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export function isSqliteBooleanIdentifier(name: string): boolean {
	const folded = foldSqliteIdentifier(name);
	return folded === 'true' || folded === 'false';
}

export function requireSqliteNestedOutputName(name: string): void {
	if (!isSqliteBooleanIdentifier(name)) return;
	throw new InvalidOperationError(
		'SQLite named output',
		`Boolean keyword "${name}" as a named output is not supported. Choose another name for the output.`,
	);
}

function namesByPhysicalIdentity(
	names: Iterable<string>,
	location: string,
): Map<string, string> {
	const byIdentity = new Map<string, string>();
	for (const name of names) {
		const identity = foldSqliteIdentifier(name);
		const previous = byIdentity.get(identity);
		if (previous !== undefined) {
			throw new Error(
				`SQLite names "${previous}" and "${name}" collide in ${location}.`,
			);
		}
		byIdentity.set(identity, name);
	}
	return byIdentity;
}

export function sqliteDeclaredNames(model: ModelIR): DeclaredNameResolver {
	const existing = resolvers.get(model);
	if (existing) return existing;
	namesByPhysicalIdentity(model.tables.keys(), 'main');
	const columns = new Map(
		[...model.tables].map(([table, declaration]) => [
			table,
			namesByPhysicalIdentity(
				declaration.columns.map(({ name }) => name),
				table,
			),
		]),
	);
	const resolver: DeclaredNameResolver = {
		table: (name) => (model.tables.has(name) ? name : undefined),
		logicalTable: (physicalName) =>
			model.tables.has(physicalName) ? physicalName : undefined,
		column: (table, name) =>
			columns.get(table)?.get(foldSqliteIdentifier(name)) === name
				? name
				: undefined,
		logicalColumn: (table, physicalName) =>
			columns.get(table)?.get(foldSqliteIdentifier(physicalName)),
		index: () => undefined,
		constraint: () => undefined,
		isPrimaryKey: () => false,
		enum: () => undefined,
		uniqueIndex: () => undefined,
	};
	resolvers.set(model, resolver);
	return resolver;
}
