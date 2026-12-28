import { ModelIRImpl } from '@dbsp/core';
import { readForeignKeyName, recordForeignKeyName } from '@dbsp/core/internal';
import type { ForeignKeyIR, ModelIR, TableIR } from '@dbsp/types';
import type { SqliteIntrospectedModel } from './introspect.js';

export function captureModelData(model: ModelIR) {
	const tables = new Map<string, TableIR>();
	const foreignKeyNames = new Map<
		ForeignKeyIR,
		NonNullable<ReturnType<typeof readForeignKeyName>>
	>();
	for (const [tableName, table] of model.tables) {
		const columns = table.columns.map((column) => {
			const value = column.default;
			return value !== null && typeof value === 'object' && 'sql' in value
				? { ...column, default: { sql: value.sql } }
				: column;
		});
		tables.set(tableName, { ...table, columns });
		for (const key of table.foreignKeys) {
			const name = readForeignKeyName(key);
			if (name) foreignKeyNames.set(key, name);
		}
	}
	return structuredClone({
		tables,
		relations: new Map(model.relations),
		enums: model.enums && new Map(model.enums),
		extensions: model.extensions,
		sequences: model.sequences && new Map(model.sequences),
		externalTables: new Set(model.externalTables),
		boundTo: model.boundTo,
		foreignKeyNames,
	});
}

export type SqliteModelData = ReturnType<typeof captureModelData>;

export function restoreModelData(data: SqliteModelData): ModelIRImpl {
	for (const [key, name] of data.foreignKeyNames)
		recordForeignKeyName(key, name);
	return new ModelIRImpl(
		data.tables,
		data.relations,
		data.enums,
		data.extensions,
		data.sequences,
		data.externalTables,
		data.boundTo,
	);
}

export function captureCatalogueData(model: SqliteIntrospectedModel) {
	const { sqlite, warnings, objects, foreignKeyReferences } = model;
	return {
		model: captureModelData(model),
		sqlite,
		warnings,
		objects,
		foreignKeyReferences,
	};
}

export function restoreCatalogueData({
	model,
	...facts
}: ReturnType<typeof captureCatalogueData>): SqliteIntrospectedModel {
	return Object.assign(restoreModelData(model), facts);
}
