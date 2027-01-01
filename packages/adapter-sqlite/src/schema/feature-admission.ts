import { DEFAULT_FEATURE_CHECKERS } from '@dbsp/core/internal';
import type {
	CheckConstraintIR,
	ForeignKeyIR,
	IndexIR,
	ModelIR,
	UnsupportedSchemaFeature,
} from '@dbsp/types';
import { bindSqliteEnum, sqliteEnumType } from '../values/enum.js';
import { sqliteName } from './sql.js';

export function unsupportedCollation(collation: string | undefined): boolean {
	return collation !== undefined && sqliteName(collation) !== 'binary';
}

export function unsupportedCheckOptions(check: CheckConstraintIR): boolean {
	return Boolean(check.notValid || check.requiresEnumLabels?.length);
}

export function unsupportedIndexMethod(method: string | undefined): boolean {
	return method !== undefined && sqliteName(method) !== 'btree';
}

export function hasIndexStorageOptions(index: IndexIR): boolean {
	return Object.keys(index.with ?? {}).length > 0;
}

export function unsupportedForeignKeyAction(
	action: string | undefined,
): boolean {
	return (
		action !== undefined &&
		!['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'].includes(
			action,
		)
	);
}

const matchFullProblem = 'SQLite treats MATCH FULL as MATCH SIMPLE';

export function foreignKeyOptionProblem(fk: ForeignKeyIR): string | undefined {
	if (fk.match === 'FULL') return matchFullProblem;
	if (
		fk.references.schema !== undefined &&
		sqliteName(fk.references.schema) !== 'main'
	)
		return 'SQLite foreign keys must reference main';
	if (
		fk.match ||
		fk.deferrable ||
		fk.deferred ||
		fk.notEnforced ||
		fk.notValid ||
		fk.period
	)
		return 'unsupported SQLite foreign-key option';
	if (fk.onDeleteColumns !== undefined) {
		const changed = new Set(fk.onDeleteColumns.map(sqliteName));
		if (
			(fk.onDelete !== 'SET NULL' && fk.onDelete !== 'SET DEFAULT') ||
			fk.onDeleteColumns.length !== fk.columns.length ||
			fk.columns.some((column) => !changed.has(sqliteName(column)))
		) {
			return 'SQLite ON DELETE SET NULL or SET DEFAULT must change the entire foreign key';
		}
	}
}

type ShapeDependentFeature =
	| 'checkConstraint'
	| 'onUpdateFK'
	| 'collation'
	| 'indexMethod'
	| 'partialIndex';

function* unsupportedDeclarations(
	model: ModelIR,
	feature: ShapeDependentFeature,
): Iterable<string> {
	for (const [tableName, table] of model.tables ?? []) {
		switch (feature) {
			case 'checkConstraint':
				for (const check of table.checkConstraints ?? []) {
					if (unsupportedCheckOptions(check))
						yield `${tableName}.${check.name}`;
				}
				break;
			case 'onUpdateFK':
				for (const fk of table.foreignKeys) {
					if (fk.match === 'FULL' && fk.columns.length > 1) {
						yield `${tableName} FK → ${fk.references.table} (${matchFullProblem})`;
					} else if (
						fk.onUpdate &&
						fk.onUpdate !== 'NO ACTION' &&
						(unsupportedForeignKeyAction(fk.onUpdate) ||
							unsupportedForeignKeyAction(fk.onDelete) ||
							foreignKeyOptionProblem(fk))
					) {
						yield `${tableName} FK → ${fk.references.table}`;
					}
				}
				break;
			case 'collation':
				for (const column of table.columns) {
					if (unsupportedCollation(column.collation))
						yield `${tableName}.${column.name}`;
				}
				break;
			case 'indexMethod':
				for (const index of table.indexes) {
					if (
						unsupportedIndexMethod(index.method) ||
						(index.method &&
							index.method !== 'btree' &&
							hasIndexStorageOptions(index))
					)
						yield index.name ?? `idx on ${tableName}`;
				}
				break;
			case 'partialIndex':
				for (const index of table.indexes) {
					if (index.where && hasIndexStorageOptions(index))
						yield index.name ?? `idx on ${tableName}`;
				}
				break;
		}
	}
}

export function* unsupportedSqliteSchemaFeatures(
	model: ModelIR,
): Iterable<UnsupportedSchemaFeature> {
	for (const checker of DEFAULT_FEATURE_CHECKERS) {
		const { feature } = checker;
		switch (feature) {
			case 'enum': {
				const used = new Set<string>();
				for (const table of model.tables.values()) {
					for (const column of table.columns) {
						if (column.originalDbTypeSchemaScope !== 'target') continue;
						const valid = sqliteEnumType(
							bindSqliteEnum(column, model.enums, false),
						);
						if (valid) used.add(valid.name);
						else yield { feature, element: `${table.name}.${column.name}` };
					}
				}
				for (const name of model.enums?.keys() ?? []) {
					if (!used.has(name)) yield { feature, element: name };
				}
				break;
			}
			case 'checkConstraint':
			case 'onUpdateFK':
			case 'collation':
			case 'indexMethod':
			case 'partialIndex':
				for (const element of unsupportedDeclarations(model, feature)) {
					yield { feature, element };
				}
				break;
			default:
				for (const usage of checker.detectUsage(model)) {
					yield { feature, element: usage.detail };
				}
		}
	}
}
