import { ModelIRImpl } from '@dbsp/core';
import type { ColumnIR, EnumIR, ModelIR, TableIR } from '@dbsp/types';
import { isWellFormedText } from './json.js';

const enumType = Symbol('SQLite declared enum');
type EnumColumn = ColumnIR & { readonly [enumType]?: EnumIR };
const enumModels = new WeakMap<ModelIR, ModelIR>();
const sourceModels = new WeakMap<ModelIR, ModelIR>();

function portableText(value: string): boolean {
	return (
		typeof value === 'string' &&
		isWellFormedText(value) &&
		Buffer.byteLength(value) <= 63
	);
}

export function validSqliteEnum({ name, schema, values }: EnumIR): boolean {
	const distinct = new Set(values);
	return (
		schema === undefined &&
		portableText(name) &&
		name.length !== 0 &&
		values.length > 0 &&
		distinct.size === values.length &&
		[...distinct].every(portableText)
	);
}

export function sqliteEnumType(column: ColumnIR): EnumIR | undefined {
	return (column as EnumColumn)[enumType];
}

export function withSqliteEnum(column: ColumnIR, type: EnumIR): ColumnIR {
	const bound: EnumColumn = { ...column, [enumType]: type };
	return bound;
}

export function enumDeclaration(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

export function bindSqliteEnum(
	column: ColumnIR,
	enums: ModelIR['enums'],
	required = true,
): ColumnIR {
	if (column.originalDbTypeSchemaScope !== 'target') return column;
	const declared = /^"((?:[^"]|"")*)"$/.exec(column.originalDbType ?? '');
	const name = declared?.[1]?.replaceAll('""', '"');
	const type = name === undefined ? undefined : enums?.get(name);
	if (
		type === undefined ||
		type.name !== name ||
		column.originalDbTypeSchema !== undefined ||
		!validSqliteEnum(type)
	) {
		if (!required) return column;
		throw new TypeError(
			`SQLite column "${column.name}" needs a declared scalar enum with unique labels and valid names and labels of at most 63 UTF-8 bytes.`,
		);
	}
	return withSqliteEnum(column, type);
}

export function bindSqliteEnumColumns(
	table: TableIR,
	enums: ModelIR['enums'],
	required = true,
): TableIR {
	if (
		!table.columns.some(
			({ originalDbTypeSchemaScope }) => originalDbTypeSchemaScope === 'target',
		)
	)
		return table;
	return {
		...table,
		columns: table.columns.map((column) =>
			bindSqliteEnum(column, enums, required),
		),
	};
}

export function sourceSqliteModel(model: ModelIR): ModelIR {
	return sourceModels.get(model) ?? model;
}

/** The SQLite compiler's view preserves enum identity through column lookup. */
export function sqliteEnumModel(model: ModelIR): ModelIR {
	if (!model.enums?.size) return model;
	if (sourceModels.has(model)) return model;
	const previous = enumModels.get(model);
	if (previous) return previous;
	const tables = new Map<string, TableIR>();
	for (const [name, table] of model.tables) {
		const bound = bindSqliteEnumColumns(table, model.enums, false);
		if (bound === table) {
			tables.set(name, table);
			continue;
		}
		const columns = bound.columns.map((column): ColumnIR => {
			if (!sqliteEnumType(column)) return column;
			// The shared mutation compiler sees the SQLite transport type.
			const { originalDbTypeSchemaScope: _scope, ...fields } = column;
			return { ...fields, type: 'text', originalDbType: 'text' };
		});
		tables.set(name, { ...bound, columns });
	}
	const view = new ModelIRImpl(
		tables,
		new Map(model.relations),
		new Map(model.enums),
		model.extensions,
		model.sequences && new Map(model.sequences),
		model.externalTables,
		model.boundTo,
	);
	enumModels.set(model, view);
	sourceModels.set(view, model);
	return view;
}
