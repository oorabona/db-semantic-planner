import type { ColumnIR, EnumIR } from '@dbsp/types';
import type { SchemaTranslationAnswers } from '@dbsp/types/internal';
import {
	dbTypesEqual,
	enumReferenceKind,
	renderColumnDbType,
	splitDbType,
	stripDbTypeSchema,
} from './db-type.js';
import { generateCreateIndex } from './ddl/ddl-generator.js';
import { createEnumSQL } from './ddl/phases/enum-types.js';
import { formatSqlDefault, quoteIdent } from './ddl/phases/utils.js';
import { mapColumnType } from './ddl/type-mapping.js';
import {
	pgDatabaseName,
	pgPrimaryKeyName,
	pgUniqueConstraintName,
} from './physical-model/index.js';
import { validateCheckExpression, validateIdentifier } from './validate.js';

/** The message of what `emit` throws, or nothing. */
function refusalOf(emit: () => unknown): string | undefined {
	try {
		emit();
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

function columnType(column: ColumnIR, enums: readonly EnumIR[]) {
	const { name, type, nullable, autoIncrement, originalDbTypeSchema } = column;
	if (column.originalDbType === undefined) return {};
	const short: ColumnIR = {
		name,
		type,
		nullable,
		...(autoIncrement &&
			column.default === undefined && { autoIncrement: true }),
	};
	const dbType = renderColumnDbType(column);
	let rendered = '';
	const refusal = refusalOf(() => {
		rendered = mapColumnType({ ...short, originalDbType: dbType });
	});
	if (refusal !== undefined) return { refusal };
	if (dbTypesEqual(rendered, mapColumnType(short))) return {};
	const { originalDbType } = column;
	for (const item of originalDbTypeSchema === undefined ? [] : enums) {
		const kind = enumReferenceKind(
			originalDbType,
			item.name,
			item.schema,
			originalDbTypeSchema,
		);
		if (kind !== null)
			return {
				dbType: {
					enum: item.name,
					...(kind === 'array' && { array: true as const }),
				},
			};
	}
	return {
		dbType,
		...(originalDbTypeSchema !== undefined && {
			missing: `${originalDbTypeSchema}.${splitDbType(stripDbTypeSchema(originalDbType)).base}`,
		}),
	};
}

/** What core asks PostgreSQL's adapter to translate an introspected model. */
export const pgSchemaTranslationAnswers: SchemaTranslationAnswers = {
	databaseName: pgDatabaseName,
	primaryKeyName: pgPrimaryKeyName,
	uniqueConstraintName: pgUniqueConstraintName,
	indexRefusal: (table, index) =>
		refusalOf(() => generateCreateIndex(table, index, undefined)),
	columnType,
	sequenceRefusal: (name) => refusalOf(() => quoteIdent(name, 'table')),
	enumRefusal: (value) => refusalOf(() => createEnumSQL(value)),
	// The text of a declaration is validated; the one read from PostgreSQL is not.
	defaultRefusal: (value) =>
		refusalOf(() =>
			formatSqlDefault(
				typeof value === 'object' && value !== null ? { ...value } : value,
			),
		),
	checkRefusal: (name, expression) =>
		refusalOf(() => {
			validateIdentifier(name, 'alias');
			validateCheckExpression(
				`CHECK (${expression})`,
				'check constraint expression',
			);
		}),
};
