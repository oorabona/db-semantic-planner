import type { ColumnIR, EnumIR } from '@dbsp/types';
import type { SqliteColumnType } from '../values/column-type.js';
import { validSqliteEnum } from '../values/enum.js';
import { vectorDimensions } from '../values/vector.js';
import {
	type ObservedCheck,
	quoteIdentifier,
	quoteText,
	readCheckTextList,
	sqliteName,
} from './sql.js';

interface Storage {
	readonly declaration: string;
	readonly guard?: string;
}

export function guardName(column: string, type?: SqliteColumnType): string {
	if (type?.kind === 'enum') {
		const encodeName = (name: string) =>
			name.replaceAll('%', '%25').replaceAll(':', '%3A');
		return `dbsp_enum:${encodeName(type.definition.name)}:${encodeName(column)}`;
	}
	return `dbsp_${column}_type`;
}

export function readEnumCheck(
	check: ObservedCheck,
): { column: string; definition: EnumIR } | undefined {
	if (check.originalExpression !== undefined) return;
	const parts = /^dbsp_enum:([^:]+):([^:]+)$/.exec(check.name ?? '');
	if (!parts) return;
	const decode = (value: string) =>
		value.replace(/%25|%3A/g, (code) => (code === '%25' ? '%' : ':'));
	const name = decode(parts[1] ?? '');
	const column = decode(parts[2] ?? '');
	const values = readCheckTextList(check.expression, column);
	if (values === undefined) return;
	const definition = { name, values };
	if (!validSqliteEnum(definition)) return;
	const type = { kind: 'enum', definition } as const;
	if (
		guardName(column, type) === check.name &&
		`CHECK (${columnStorage(type, column).guard})` === check.expression
	)
		return { column, definition };
}

export function columnStorage(type: SqliteColumnType, name: string): Storage {
	const column = quoteIdentifier(name);
	const is = (storage: string) => `typeof(${column}) = '${storage}'`;
	const guarded = (declaration: string, condition: string): Storage => ({
		declaration,
		guard: `${column} IS NULL OR (${condition})`,
	});
	const text = (declaration: string) => guarded(declaration, is('text'));
	const validJson = () =>
		`${is('text')} AND instr(${column}, char(0)) = 0 AND json_valid(${column})`;
	switch (type.kind) {
		case 'integer':
			if (type.bits === 64) return guarded('BIGINT', is('integer'));
			return guarded(
				type.bits === 16 ? 'SMALLINT' : 'INT',
				`${is('integer')} AND ${column} BETWEEN ${-(2 ** (type.bits - 1))} AND ${2 ** (type.bits - 1) - 1}`,
			);
		case 'boolean':
			return guarded(
				'boolean_integer',
				`${is('integer')} AND ${column} IN (0, 1)`,
			);
		case 'text':
			return type.maxLength === undefined
				? { declaration: 'TEXT' }
				: guarded(
						`varchar(${type.maxLength})`,
						`${is('text')} AND instr(${column}, char(0)) = 0 AND length(${column}) <= ${type.maxLength}`,
					);
		case 'enum':
			return {
				declaration: 'TEXT',
				guard: `${column} IN (${type.definition.values.map(quoteText).join(', ')})`,
			};
		case 'float':
			return guarded(
				'REAL',
				`${is('real')} AND abs(${column}) <= 1.7976931348623157e308`,
			);
		case 'bytes':
			return guarded('BLOB', is('blob'));
		case 'vector':
			return guarded(
				`vector_blob(${type.dimensions})`,
				`${is('blob')} AND length(${column}) = ${type.dimensions * 4}`,
			);
		case 'decimal':
			return text(
				type.precision === undefined
					? 'decimal_text'
					: `decimal_text(${type.precision},${type.scale})`,
			);
		case 'json':
		case 'jsonb':
			return guarded(`${type.kind}_text`, validJson());
		case 'list': {
			const element = type.element;
			const elementName =
				element.kind === 'integer' ? `i${element.bits / 8}` : element.kind;
			return guarded(
				`list_text_${elementName}`,
				`${validJson()} AND json_type(${column}) = 'array'`,
			);
		}
		case 'date':
		case 'time':
		case 'timestamp':
		case 'timestamptz':
		case 'uuid':
			return text(`${type.kind}_text`);
	}
}

type ReadType = Pick<ColumnIR, 'type' | 'originalDbType'>;

const READ_TYPES: ReadonlyMap<string, ReadType> = new Map([
	['int', { type: 'integer', originalDbType: 'integer' }],
	['integer', { type: 'integer', originalDbType: 'integer' }],
	['smallint', { type: 'integer', originalDbType: 'smallint' }],
	['bigint', { type: 'bigint', originalDbType: 'bigint' }],
	['boolean_integer', { type: 'boolean', originalDbType: 'boolean' }],
	['text', { type: 'text', originalDbType: 'text' }],
	['varchar', { type: 'string', originalDbType: 'varchar' }],
	['real', { type: 'number', originalDbType: 'double precision' }],
	['blob', { type: 'string', originalDbType: 'bytea' }],
	['decimal_text', { type: 'decimal', originalDbType: 'numeric' }],
	['json_text', { type: 'json', originalDbType: 'json' }],
	['jsonb_text', { type: 'jsonb', originalDbType: 'jsonb' }],
	['uuid_text', { type: 'uuid', originalDbType: 'uuid' }],
	['date_text', { type: 'date', originalDbType: 'date' }],
	['time_text', { type: 'time', originalDbType: 'time' }],
	['timestamp_text', { type: 'timestamp', originalDbType: 'timestamp' }],
	['timestamptz_text', { type: 'timestamp', originalDbType: 'timestamptz' }],
	['list_text_text', { type: 'string', originalDbType: 'text[]' }],
	['list_text_uuid', { type: 'uuid', originalDbType: 'uuid[]' }],
	['list_text_i2', { type: 'integer', originalDbType: 'int2[]' }],
	['list_text_i4', { type: 'integer', originalDbType: 'int4[]' }],
	['list_text_i8', { type: 'bigint', originalDbType: 'int8[]' }],
]);

export function readColumnType(declared: string): ReadType | undefined {
	const name = sqliteName(declared).trim();
	const known = READ_TYPES.get(name);
	if (known !== undefined) return known;
	// SQLite gives INT precedence over TEXT affinity, even when INT appears
	// inside a comment retained in the declared type of these encodings.
	if (name.includes('int')) return undefined;
	const modifiers = name.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, ' ');
	const dimensions = vectorDimensions(modifiers, true);
	if (dimensions !== undefined)
		return { type: 'json', originalDbType: `vector(${dimensions})` };
	const varchar = /^varchar\s*\(\s*(?:\+\s*)?(\d+)\s*\)$/.exec(modifiers);
	if (varchar)
		return { type: 'string', originalDbType: `varchar(${varchar[1]})` };
	const decimal =
		/^decimal_text\s*\(\s*(?:\+\s*)?(\d+)(?:\s*,\s*([+-]?)\s*(\d+))?\s*\)$/.exec(
			modifiers,
		);
	if (decimal) {
		return {
			type: 'decimal',
			originalDbType: `numeric(${decimal[1]},${decimal[2] === '-' ? '-' : ''}${decimal[3] ?? '0'})`,
		};
	}
	return undefined;
}
