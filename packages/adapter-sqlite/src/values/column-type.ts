import type { ColumnIR, EnumIR } from '@dbsp/types';
import { sqliteEnumType } from './enum.js';
import { vectorDimensions } from './vector.js';

type IntegerType = { kind: 'integer'; bits: 16 | 32 | 64 };
type TextType = { kind: 'text'; maxLength?: number };
type UuidType = { kind: 'uuid' };
type ListElement = IntegerType | { kind: 'text' } | UuidType;
type DecimalType =
	| { kind: 'decimal'; precision?: never; scale?: never }
	| { kind: 'decimal'; precision: number; scale: number };
type TemporalKind = 'time' | 'timestamp' | 'timestamptz';
type PlainKind = 'boolean' | 'float' | 'bytes' | 'date' | 'json' | 'jsonb';

export type SqliteColumnType =
	| IntegerType
	| TextType
	| UuidType
	| DecimalType
	| { kind: 'enum'; definition: EnumIR }
	| { kind: 'list'; element: ListElement }
	| { kind: 'vector'; dimensions: number }
	| { [Kind in TemporalKind]: { kind: Kind; precision: 6 } }[TemporalKind]
	| { [Kind in PlainKind]: { kind: Kind } }[PlainKind];

// SQL aliases can be used unquoted; quoted and qualified spellings name
// actual catalog types, such as "int4" rather than "integer".
const catalogNames = new Set([
	'bool',
	'int2',
	'int4',
	'int8',
	'float8',
	'text',
	'varchar',
	'uuid',
	'bytea',
	'date',
	'time',
	'timestamp',
	'timestamptz',
	'numeric',
	'json',
	'jsonb',
]);

const integers = new Map<string, 16 | 32 | 64>([
	['smallint', 16],
	['int2', 16],
	['int', 32],
	['integer', 32],
	['int4', 32],
	['bigint', 64],
	['int8', 64],
]);

const fallbackDeclarations: Partial<Record<ColumnIR['type'], string>> = {
	string: 'varchar(255)',
	number: 'integer',
	decimal: 'numeric',
	timestamp: 'timestamptz',
	datetime: 'timestamptz',
	json: 'jsonb',
};

function classifyBuiltin(spelling: string): SqliteColumnType | undefined {
	const declaration =
		/^(?:(pg_catalog|"pg_catalog")\s*\.\s*)?("[a-z][a-z0-9]*"|[a-z][a-z0-9]*(?:\s+(?:precision|varying))?)\s*(?:\(\s*(\d+)(?:\s*,\s*((?:-\s*)?\d+))?\s*\))?(?:\s+((?:with|without)\s+time\s+zone))?$/i.exec(
			spelling,
		);
	if (!declaration) return;
	const [, qualifier, name = '', length, second, zone] = declaration;
	const quoted = name.startsWith('"');
	const base = quoted
		? name.slice(1, -1)
		: name.toLowerCase().replace(/\s+/g, ' ');
	if (qualifier?.startsWith('"') && qualifier !== '"pg_catalog"') return;
	if ((quoted || qualifier) && !catalogNames.has(base)) return;
	const modifier = length === undefined ? undefined : Number(length);

	if (base === 'numeric' || base === 'decimal') {
		if (zone) return;
		if (modifier === undefined) return { kind: 'decimal' };
		const scale = second === undefined ? 0 : Number(second.replace(/\s+/g, ''));
		if (modifier >= 1 && modifier <= 1000 && scale >= -1000 && scale <= 1000) {
			return { kind: 'decimal', precision: modifier, scale };
		}
		return;
	}

	if (second !== undefined) return;
	if (base === 'timestamp' || base === 'timestamptz' || base === 'time') {
		if (modifier !== undefined && modifier !== 6) return;
		const withZone = zone !== undefined && /^with\s/i.test(zone);
		if (zone && (qualifier || quoted || base === 'timestamptz')) return;
		if (base === 'time' && withZone) return;
		return { kind: withZone ? 'timestamptz' : base, precision: 6 };
	}

	if (zone) return;
	if (base === 'varchar' || base === 'character varying') {
		if (modifier === undefined) return { kind: 'text' };
		if (modifier >= 1 && modifier <= 10485760)
			return { kind: 'text', maxLength: modifier };
		return;
	}

	if (modifier !== undefined) return;
	const bits = integers.get(base);
	if (bits !== undefined) return { kind: 'integer', bits };
	switch (base) {
		case 'float':
		case 'float8':
		case 'double precision':
			return { kind: 'float' };
		case 'boolean':
		case 'bool':
			return { kind: 'boolean' };
		case 'bytea':
			return { kind: 'bytes' };
		case 'text':
		case 'uuid':
		case 'date':
		case 'json':
		case 'jsonb':
			return { kind: base };
	}
}

export function sqliteColumnDeclaration(column: ColumnIR): string {
	return (
		column.originalDbType ?? fallbackDeclarations[column.type] ?? column.type
	);
}

/** Classify a logical declaration for SQLite storage and assignment. */
export function classifySqliteColumn(column: ColumnIR): SqliteColumnType {
	const definition = sqliteEnumType(column);
	if (definition !== undefined) return { kind: 'enum', definition };
	const declared = sqliteColumnDeclaration(column);
	const spelling = declared.trim();
	const array = /\[\s*\]$/.exec(spelling);
	const base = array ? spelling.slice(0, array.index).trimEnd() : spelling;
	const custom =
		column.originalDbTypeSchemaScope === 'target' ||
		column.originalDbTypeKind === 'composite' ||
		(column.originalDbTypeSchema !== undefined &&
			column.originalDbTypeSchema !== 'pg_catalog');
	if (!custom && column.type === 'json') {
		const dimensions = vectorDimensions(spelling);
		if (dimensions !== undefined) return { kind: 'vector', dimensions };
	}
	const type = custom ? undefined : classifyBuiltin(base);
	if (type && !array) return type;
	if (array && type) {
		if (type.kind === 'integer' || type.kind === 'uuid')
			return { kind: 'list', element: type };
		if (
			type.kind === 'text' &&
			/^((pg_catalog|"pg_catalog")\s*\.\s*)?(text|"text")$/i.test(base)
		) {
			return { kind: 'list', element: { kind: 'text' } };
		}
	}

	const qualified =
		column.originalDbTypeSchema && !declared.includes('.')
			? `${column.originalDbTypeSchema}.${declared}`
			: declared;
	throw new TypeError(
		`Unsupported SQLite type ${qualified} for column "${column.name}"`,
	);
}
