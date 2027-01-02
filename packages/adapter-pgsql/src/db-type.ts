import type { ColumnIR, ColumnType } from '@dbsp/types';

export type SplitDbType = {
	base: string;
	modifier: string | undefined;
	isArray: boolean;
	schemaQualified: boolean;
};

// Try each run of whitespace once, including inside non-temporal modifiers.
const TEMPORAL_TZ_SUFFIX = /(?<!\s)\s+with(?:out)?\s+time\s+zone$/i;
const SAFE_LOWERCASE_IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;

/** The other names that PostgreSQL's grammar gives to `varchar`. */
const VARCHAR_SPELLINGS = [
	'char varying',
	'nchar varying',
	'national char varying',
	'national character varying',
] as const;

const MULTIWORD_BASE_TYPES = new Set([
	'timestamp with time zone',
	'timestamp without time zone',
	'time with time zone',
	'time without time zone',
	'double precision',
	'character varying',
	'bit varying',
	...VARCHAR_SPELLINGS,
]);

const TYPE_ALIASES = new Map<string, string>([
	...VARCHAR_SPELLINGS.map((name) => [name, 'varchar'] as const),
	['character varying', 'varchar'],
	['character', 'char'],
	['bpchar', 'char'],
	['bit varying', 'varbit'],
	['timestamp with time zone', 'timestamptz'],
	['timestamp without time zone', 'timestamp'],
	['time with time zone', 'timetz'],
	['time without time zone', 'time'],
	['int', 'integer'],
	['int4', 'integer'],
	['int8', 'bigint'],
	['int2', 'smallint'],
	['float', 'double precision'],
	['float8', 'double precision'],
	['float4', 'real'],
	['bool', 'boolean'],
	['decimal', 'numeric'],
	['dec', 'numeric'],
	['serial', 'integer'],
	['serial4', 'integer'],
	['bigserial', 'bigint'],
	['serial8', 'bigint'],
	['smallserial', 'smallint'],
	['serial2', 'smallint'],
]);

const BUILTIN_BASE_TYPES = new Set([
	...TYPE_ALIASES.keys(),
	...TYPE_ALIASES.values(),
	'bigint',
	'bit',
	'boolean',
	'box',
	'bytea',
	'char',
	'cidr',
	'circle',
	'date',
	'float',
	'inet',
	'integer',
	'interval',
	'json',
	'jsonb',
	'line',
	'lseg',
	'macaddr',
	'macaddr8',
	'money',
	'numeric',
	'path',
	'pg_lsn',
	'point',
	'polygon',
	'real',
	'text',
	'time',
	'timestamp',
	'timetz',
	'timestamptz',
	'tsquery',
	'tsvector',
	'txid_snapshot',
	'uuid',
	'varbit',
	'varchar',
	'xml',
	'jsonpath',
	'name',
	'oid',
	'regclass',
	'regconfig',
	'regtype',
	'regrole',
	'regnamespace',
	'regproc',
	'regprocedure',
	'xid',
	'xid8',
	'cid',
	'tid',
	'daterange',
	'int4range',
	'int8range',
	'numrange',
	'tsrange',
	'tstzrange',
	'datemultirange',
	'int4multirange',
	'int8multirange',
	'nummultirange',
	'tsmultirange',
	'tstzmultirange',
]);

const UNQUOTED_IDENTIFIER = '[A-Za-z_][A-Za-z0-9_]*';
// SQL-standard quoted identifier: >= 1 unit (any non-quote char, or an escaped
// ""), so an empty "" is rejected as a malformed type name.
const QUOTED_IDENTIFIER = '"(?:[^"]|"")+"';
const IDENTIFIER_RE = new RegExp(
	`^(?:${UNQUOTED_IDENTIFIER}|${QUOTED_IDENTIFIER})$`,
);
const QUALIFIED_IDENTIFIER_RE = new RegExp(
	`^(?:${UNQUOTED_IDENTIFIER}|${QUOTED_IDENTIFIER})\\.(?:${UNQUOTED_IDENTIFIER}|${QUOTED_IDENTIFIER})$`,
);
const QUOTED_IDENTIFIER_RE = new RegExp(QUOTED_IDENTIFIER, 'g');
const INTERVAL_FIELD = '(?:year|month|day|hour|minute|second)';
const INTERVAL_BASE_RE = new RegExp(
	`^interval(?: ${INTERVAL_FIELD}(?: to ${INTERVAL_FIELD})?)?$`,
	'i',
);
// No valid PostgreSQL type modifier contains a quote — numeric (n[,s]), a
// length, or a type-specific token like geometry(Point,4326). Disallowing `'`
// rejects malformed/unbalanced string literals such as geometry('unterminated).
const MODIFIER_CONTENT_RE = /^[A-Za-z0-9_,.\- ]+$/;
const MODIFIER_OPERATOR_RE = /[=<>+*/%|&!@#^~]/;

// Built-in types whose only valid modifier is a single length/precision integer
// — (n). Rejects malformed inputs like varchar('x') / bit(8,-1) / varchar(1 2) at
// the adapter boundary. interval field specs (interval day to second) are matched
// via INTERVAL_BASE_RE, not this set.
const SINGLE_INT_MODIFIER_BUILTINS = new Set<string>([
	...VARCHAR_SPELLINGS,
	'varchar',
	'character varying',
	'char',
	'character',
	'bpchar',
	// float(p): PostgreSQL treats float(1..24) as real, float(25..53) as double
	// precision — a single-integer mantissa precision.
	'float',
	'bit',
	'bit varying',
	'varbit',
	'timestamp',
	'timestamptz',
	'timestamp with time zone',
	'timestamp without time zone',
	'time',
	'timetz',
	'time with time zone',
	'time without time zone',
	'interval',
]);
// Built-in types whose modifier is precision with an optional scale — (p) or
// (p,s). The scale may be negative on PostgreSQL 15+ (numeric(10,-2)).
const PRECISION_SCALE_BUILTINS = new Set(['numeric', 'decimal', 'dec']);

export function splitDbType(input: string): SplitDbType {
	const trimmed = input.trim();
	let rest = trimmed;
	let isArray = false;

	if (rest.endsWith('[]')) {
		isArray = true;
		rest = rest.slice(0, -2).trimEnd();
	}

	const suffix = TEMPORAL_TZ_SUFFIX.exec(rest);
	if (suffix) {
		const beforeSuffix = rest.slice(0, suffix.index);
		const temporal = splitTrailingModifier(beforeSuffix);
		const temporalBase = normalizeBase(temporal.base).toLowerCase();

		if (temporalBase === 'timestamp' || temporalBase === 'time') {
			const base = normalizeBase(`${temporal.base}${suffix[0].toLowerCase()}`);
			return {
				base,
				modifier: temporal.modifier,
				isArray,
				schemaQualified: isSchemaQualified(base),
			};
		}
	}

	const split = splitTrailingModifier(rest);
	const base = normalizeBase(split.base);

	return {
		base,
		modifier: split.modifier,
		isArray,
		schemaQualified: isSchemaQualified(base),
	};
}

function splitTrailingModifier(input: string): {
	base: string;
	modifier: string | undefined;
} {
	const match = input.match(/^(.*)\(([^()]*)\)$/);
	if (!match) return { base: input.trim(), modifier: undefined };

	return {
		base: (match[1] ?? '').trimEnd(),
		modifier: (match[2] ?? '').trim(),
	};
}

function normalizeBase(base: string): string {
	const trimmed = base.trim();
	return trimmed.includes('"') ? trimmed : trimmed.replace(/\s+/g, ' ');
}

function isSchemaQualified(base: string): boolean {
	return QUALIFIED_IDENTIFIER_RE.test(base);
}

export function splitQualifiedIdentifier(
	base: string,
): { schema: string; name: string } | null {
	const normalized = normalizeBase(base);
	if (!isSchemaQualified(normalized)) return null;

	let inQuote = false;
	for (let i = 0; i < normalized.length; i++) {
		const ch = normalized[i];
		if (ch === '"') {
			if (inQuote && normalized[i + 1] === '"') {
				i++;
			} else {
				inQuote = !inQuote;
			}
		} else if (ch === '.' && !inQuote) {
			return {
				schema: normalized.slice(0, i),
				name: normalized.slice(i + 1),
			};
		}
	}
	return null;
}

/**
 * The name without quotes that change nothing. Alone, the quoted name of a
 * built-in type keeps them, since `"char"` is not `char`.
 */
function canonicalTypeName(typeName: string): string {
	const base = normalizeBase(typeName);
	if (!base.includes('"'))
		return TYPE_ALIASES.get(base.toLowerCase()) ?? base.toLowerCase();
	const withoutQuotes = (identifier: string): string => {
		const name = normalizeIdentifierForComparison(identifier);
		return /^[a-z_][a-z0-9_$]*$/.test(name) ? name : identifier;
	};
	const qualified = splitQualifiedIdentifier(base);
	if (qualified !== null)
		return `${withoutQuotes(qualified.schema)}.${withoutQuotes(qualified.name)}`;
	const name = withoutQuotes(base);
	return isPgBuiltInTypeName(name) || isPgKeywordType(name) || name === 'nchar'
		? base
		: name;
}

function canonicalizeDbType(type: string): string {
	const split = splitDbType(type);
	const qualified = splitQualifiedIdentifier(split.base);
	const named =
		qualified === null
			? split.base.includes('"')
			: normalizeIdentifierForComparison(qualified.schema) !== 'pg_catalog';
	if (named)
		return `${canonicalTypeName(split.base)}${canonicalTypeSuffix(split)}`;
	const { base, modifier } = canonicalDbTypeParts(type);
	const suffix = canonicalTypeSuffix({ ...split, modifier });
	// With its schema, each of these names a type that alone needs its quotes:
	// without them, `char` and `bit` have a length of 1.
	if (base === 'pg_catalog.char') return `"char"${suffix}`;
	if (base === 'bit' && modifier === undefined) return `"bit"${suffix}`;
	// Only a name that is known to be built in is the same without its schema.
	return qualified !== null && !isPgBuiltInTypeName(base)
		? `${canonicalTypeName(split.base)}${suffix}`
		: `${base}${suffix}`;
}

function canonicalTypeSuffix(split: ReturnType<typeof splitDbType>): string {
	// Normalize whitespace only AROUND the comma so numeric(10, 2) canonicalizes
	// equal to numeric(10,2) (format_type emits no spaces; authored DSL may) —
	// without collapsing space WITHIN a token, so a malformed varchar(1 20) does
	// not canonicalize equal to varchar(120) and mask real drift.
	const modifier =
		split.modifier === undefined
			? ''
			: `(${split.modifier.replace(/\s*,\s*/g, ',').trim()})`;
	const arraySuffix = split.isArray ? '[]' : '';

	return `${modifier}${arraySuffix}`;
}

/**
 * A declared type without its length (#1280): the same type, catalog-qualified,
 * for a length-bounded string or bit type (`varchar(n)`, `char(n)`, `bit(n)`,
 * `varbit(n)` and their aliases), and the declaration itself for any other.
 * A cast to a length shortens a value before a target column could refuse it,
 * so an insert or upsert from a batch refuses a declaration this changes and
 * names the result as the type to declare. A numeric or temporal precision is
 * not a length: it rounds on assignment as on a cast. A bare `char`, `nchar`
 * or `bit` means a length of 1; any other spelling with no length is returned
 * as declared, an unqualified one resolved by PostgreSQL. A quoted name is the
 * type's own name (`"char"` is the single-byte type), as is a
 * `pg_catalog`-qualified one.
 */
const TRANSPORT_BY_TYPE_NAME = new Map<string, string>([
	['varchar', 'varchar'],
	['bpchar', 'bpchar'],
	['bit', 'bit'],
	['varbit', 'varbit'],
]);
const TRANSPORT_BY_GRAMMAR_NAME = new Map<string, string>([
	['varchar', 'varchar'],
	['character varying', 'varchar'],
	['char varying', 'varchar'],
	['national character varying', 'varchar'],
	['national char varying', 'varchar'],
	['nchar varying', 'varchar'],
	['char', 'bpchar'],
	['character', 'bpchar'],
	['nchar', 'bpchar'],
	['national character', 'bpchar'],
	['national char', 'bpchar'],
	['bpchar', 'bpchar'],
	['bit', 'bit'],
	['bit varying', 'varbit'],
	['varbit', 'varbit'],
]);
/** Grammar spellings that mean a length of 1 when written without one. */
const WIDTH_ONE_WITHOUT_LENGTH = new Set([
	'char',
	'character',
	'nchar',
	'national character',
	'national char',
	'bit',
]);

export function batchTransportType(declared: string): string {
	const split = splitDbType(declared);
	const arraySuffix = split.isArray ? '[]' : '';
	const qualified = splitQualifiedIdentifier(split.base);
	let literal: string | undefined;
	let grammar: string | undefined;
	if (qualified !== null) {
		// A quoted schema keeps its case ("PG_CATALOG" is another schema); an
		// unquoted name folds to lower case, as PostgreSQL reads it.
		if (normalizeIdentifierForComparison(qualified.schema) !== 'pg_catalog')
			return declared;
		literal = normalizeIdentifierForComparison(qualified.name);
	} else if (split.base.startsWith('"')) {
		literal = unquoteIdentifier(split.base);
	} else {
		grammar = split.base.toLowerCase();
	}
	const family =
		literal !== undefined
			? TRANSPORT_BY_TYPE_NAME.get(literal)
			: TRANSPORT_BY_GRAMMAR_NAME.get(grammar ?? '');
	if (family === undefined) return declared;
	if (
		split.modifier === undefined &&
		(grammar === undefined || !WIDTH_ONE_WITHOUT_LENGTH.has(grammar))
	)
		return declared;
	// Qualified: `bit` unqualified is the keyword, which means bit(1), and a
	// qualified name cannot be shadowed by a type on the search path.
	return `pg_catalog.${family}${arraySuffix}`;
}

/** Base array cast for a scalar assignment or guard before destination typmods. */
export function arrayAssignmentBaseType(declared: string): string {
	const transported = batchTransportType(declared);
	const split = splitDbType(transported);
	return split.isArray && split.modifier !== undefined
		? `${split.base}[]`
		: transported;
}

/** Resolve the element of a generated column-array bind before assignment. */
export function columnArrayTransport(
	declaration: string,
	column: ColumnIR,
): { arrayBase: string; catalogArrayKey?: true } {
	const catalog = (name: string) => ({
		arrayBase: `pg_catalog.${quoteTypeIdentifier(name)}`,
		...(!catalogTypesWithoutEquality.has(name) && {
			catalogArrayKey: true as const,
		}),
	});
	if (column.originalPgCatalogTypeName !== undefined)
		return catalog(column.originalPgCatalogTypeName);

	const serial = serialTransportType(declaration);
	if (serial !== undefined) return { arrayBase: serial, catalogArrayKey: true };
	const bounded = batchTransportType(declaration);
	const { base } = splitDbType(bounded);
	const qualified = splitQualifiedIdentifier(base);
	if (qualified !== null) {
		return normalizeIdentifierForComparison(qualified.schema) === 'pg_catalog'
			? catalog(normalizeIdentifierForComparison(qualified.name))
			: { arrayBase: base };
	}
	if (isIntervalTypeName(base)) return catalog('interval');
	const keyword = base.toLowerCase();
	if (
		!column.originalDbType?.trim() ||
		column.originalDbTypeSchema === 'pg_catalog' ||
		KEYWORD_TYPE_NAMES.has(keyword) ||
		keyword === 'numeric' ||
		keyword === 'timestamp' ||
		keyword === 'time' ||
		keyword === 'bit' ||
		keyword === 'varchar'
	) {
		return catalog(
			normalizeIdentifierForComparison(catalogTypeFromDeclaration(bounded)),
		);
	}
	return { arrayBase: base };
}

// PostgreSQL 15–18 accept these scalar types as array elements without
// supplying an equality operator for two values of that type. Keep the
// application's operator resolution for keys of these types.
const catalogTypesWithoutEquality = new Set([
	'gtsvector',
	'json',
	'jsonpath',
	'pg_snapshot',
	'point',
	'polygon',
	'refcursor',
	'txid_snapshot',
	'xml',
]);

const catalogElementNames = new Map([
	['integer', 'int4'],
	['bigint', 'int8'],
	['smallint', 'int2'],
	['boolean', 'bool'],
	['double precision', 'float8'],
	['real', 'float4'],
	['char', 'bpchar'],
]);

/** Whether a type name is `interval`, with or without its fields. */
export function isIntervalTypeName(base: string): boolean {
	return INTERVAL_BASE_RE.test(base);
}

export function catalogTypeFromDeclaration(declaration: string): string {
	const { base } = canonicalDbTypeParts(declaration, 'cast');
	return catalogElementNames.get(base) ?? base;
}

function fixedWidthCastTarget(
	base: string,
	type: SplitDbType,
): string | undefined {
	const suffix = type.isArray ? '[]' : '';
	// Without a length, and still compared without its trailing spaces.
	if (
		base === 'char' ||
		base === 'character' ||
		base === 'bpchar' ||
		NCHAR_SPELLINGS.has(base)
	)
		return `pg_catalog.bpchar${suffix}`;
	if (base === 'bit' && type.modifier !== undefined)
		return `bit varying${suffix}`;
	return undefined;
}

/** Identify where the existing cast policy can widen the built-in array type. */
export function fixedWidthArrayCastTarget(
	declaration: string,
): string | undefined {
	const type = splitDbType(declaration);
	return type.isArray
		? fixedWidthCastTarget(normalizeBase(type.base).toLowerCase(), type)
		: undefined;
}

/**
 * Return a truncation-safe PostgreSQL CAST target for a database type string.
 */
export function dbTypeCastTarget(originalDbType: string): string {
	const serial = serialTransportType(originalDbType);
	if (serial !== undefined) return serial;
	const split = splitDbType(originalDbType);
	const base = normalizeBase(split.base).toLowerCase();
	const hasModifier = split.modifier !== undefined;
	const arraySuffix = split.isArray ? '[]' : '';

	if (base === 'varchar' || TYPE_ALIASES.get(base) === 'varchar') {
		return hasModifier ? `varchar${arraySuffix}` : originalDbType;
	}

	const fixedWidthTarget = fixedWidthCastTarget(base, split);
	if (fixedWidthTarget !== undefined) return fixedWidthTarget;

	if (base === 'bit varying' || base === 'varbit') {
		return hasModifier ? `bit varying${arraySuffix}` : originalDbType;
	}

	if (base === 'numeric' || TYPE_ALIASES.get(base) === 'numeric') {
		return hasModifier ? `numeric${arraySuffix}` : originalDbType;
	}

	if (base === 'timestamp with time zone' || base === 'timestamptz') {
		return hasModifier
			? `timestamp with time zone${arraySuffix}`
			: originalDbType;
	}

	if (base === 'timestamp without time zone') {
		return hasModifier
			? `timestamp without time zone${arraySuffix}`
			: originalDbType;
	}

	if (base === 'timestamp') {
		return hasModifier
			? `timestamp without time zone${arraySuffix}`
			: originalDbType;
	}

	if (base === 'time with time zone' || base === 'timetz') {
		return hasModifier ? `time with time zone${arraySuffix}` : originalDbType;
	}

	if (base === 'time without time zone') {
		return hasModifier
			? `time without time zone${arraySuffix}`
			: originalDbType;
	}

	if (base === 'time') {
		return hasModifier ? `time${arraySuffix}` : originalDbType;
	}

	// interval, optionally with a field spec (e.g. `interval day to second`):
	// drop the precision modifier so the cast never rounds fractional seconds.
	if (INTERVAL_BASE_RE.test(base)) {
		return hasModifier ? `${base}${arraySuffix}` : originalDbType;
	}

	// Custom/UDT or any other type: emit the already-valid SQL spelling as-is. A
	// bare name folds per PostgreSQL's identifier rules; a case-sensitive type is
	// already quoted upstream (introspection renders catalog names via
	// quoteTypeIdentifier). Re-quoting here would change a bare name's meaning.
	return originalDbType;
}

/** SQL keyword type names that are not pg_catalog type names. */
const KEYWORD_TYPE_NAMES = new Set<string>([
	...VARCHAR_SPELLINGS,
	'dec',
	'integer',
	'int',
	'smallint',
	'bigint',
	'real',
	'double precision',
	'float',
	'boolean',
	'decimal',
	'char',
	'character',
	'character varying',
	'bit varying',
	'timestamp with time zone',
	'timestamp without time zone',
	'time with time zone',
	'time without time zone',
	'serial',
	'serial2',
	'serial4',
	'serial8',
	'smallserial',
	'bigserial',
]);

/** Unqualified SQL type keywords have a catalog identity fixed by the grammar. */
export function isPgKeywordType(base: string): boolean {
	return KEYWORD_TYPE_NAMES.has(normalizeBase(base).toLowerCase());
}

/** Column-declaration pseudo-types, which name no type in a cast. */
const SERIAL_STORAGE_TYPES = new Map([
	['smallserial', 'pg_catalog.int2'],
	['serial2', 'pg_catalog.int2'],
	['serial', 'pg_catalog.int4'],
	['serial4', 'pg_catalog.int4'],
	['bigserial', 'pg_catalog.int8'],
	['serial8', 'pg_catalog.int8'],
]);

export function isPgSerialPseudoType(type: string): boolean {
	return serialTransportType(type) !== undefined;
}

export function serialTransportType(type: string): string | undefined {
	const split = splitDbType(type);
	if (split.isArray || split.modifier !== undefined || split.schemaQualified)
		return undefined;
	return SERIAL_STORAGE_TYPES.get(normalizeIdentifierForComparison(split.base));
}

/** Array element types the driver's comma-delimited array input cannot carry. */
export function nonCommaDelimiterType(
	databaseType: string,
): string | undefined {
	const { base } = splitDbType(databaseType);
	const qualified = splitQualifiedIdentifier(base);
	const name = normalizeIdentifierForComparison(qualified?.name ?? base);
	const schema = qualified
		? normalizeIdentifierForComparison(qualified.schema)
		: undefined;
	if (name === 'geometry' || name === 'geography') return name;
	if (name === 'box' && (schema === undefined || schema === 'pg_catalog'))
		return name;
	return undefined;
}

/**
 * A type's canonical base, modifier and array flag, as PostgreSQL resolves
 * it: an unquoted keyword is folded to its canonical name (`int4` and
 * `integer` → `integer`, `decimal` → `numeric`); `char`, `character` and
 * `bit` without a modifier take their implicit width 1; `float(p)` resolves to
 * `real` (p ≤ 24) or `double precision`. A `pg_catalog.` name is a catalog
 * name: `pg_catalog.int4` is `integer`, while a qualified keyword such as
 * `pg_catalog.integer` or `pg_catalog.char` keeps its qualified spelling. In a
 * `cast` context the declaration pseudo-types (`serial`, …) are not folded.
 */
const NCHAR_SPELLINGS = new Set([
	'nchar',
	'national character',
	'national char',
]);

export function canonicalDbTypeParts(
	type: string,
	context: 'cast' | 'declaration' = 'declaration',
): {
	readonly base: string;
	readonly modifier: string | undefined;
	readonly isArray: boolean;
} {
	const split = splitDbType(type);
	const modifier = split.modifier?.replace(/\s*,\s*/g, ',').trim();
	const modifierOf = (base: string): string | undefined => {
		if (modifier === undefined || !isPgBuiltInTypeName(base)) return modifier;
		// PostgreSQL reads numbers: 05 is 5, and -0 is 0.
		const read = modifier
			.split(',')
			.map((part) => (/^-?\d+$/.test(part) ? String(Number(part)) : part))
			.join();
		// A numeric precision without a scale has the scale 0.
		return base === 'numeric' && !read.includes(',') ? `${read},0` : read;
	};
	const qualified = splitQualifiedIdentifier(split.base);
	if (qualified !== null) {
		const schema = normalizeIdentifierForComparison(qualified.schema);
		const name = normalizeIdentifierForComparison(qualified.name);
		const base =
			schema !== 'pg_catalog'
				? `${schema}.${name}`
				: KEYWORD_TYPE_NAMES.has(name) ||
						// The number is then a set of fields, not a precision.
						(name === 'interval' && modifier !== undefined)
					? `pg_catalog.${name}`
					: (TYPE_ALIASES.get(name) ?? name);
		return { base, modifier: modifierOf(base), isArray: split.isArray };
	}
	const base = normalizeBase(split.base);
	if (base.includes('"')) return { base, modifier, isArray: split.isArray };
	const keyword = base.toLowerCase();
	const precision = /^\d+$/.test(modifier ?? '') ? Number(modifier) : 0;
	// PostgreSQL refuses a precision outside 1 to 53, which then names no type.
	if (keyword === 'float' && precision >= 1 && precision <= 53) {
		return {
			base: precision <= 24 ? 'real' : 'double precision',
			modifier: undefined,
			isArray: split.isArray,
		};
	}
	// `nchar` and `national char(acter)` are PostgreSQL's spellings of `char`.
	const charKeyword = NCHAR_SPELLINGS.has(keyword) ? 'char' : keyword;
	const folded =
		context === 'cast' && SERIAL_STORAGE_TYPES.has(charKeyword)
			? charKeyword
			: (TYPE_ALIASES.get(charKeyword) ?? charKeyword);
	const implicitWidth =
		modifier === undefined &&
		(charKeyword === 'char' ||
			charKeyword === 'character' ||
			charKeyword === 'bit');
	return {
		base: folded,
		modifier: implicitWidth ? '1' : modifierOf(folded),
		isArray: split.isArray,
	};
}

export function dbTypesEqual(a: string, b: string): boolean {
	return canonicalizeDbType(a) === canonicalizeDbType(b);
}

/**
 * Classify a rendered physical built-in type for emission decisions.  Unlike
 * dbTypesEqual(), this recognizes only the spellings PostgreSQL resolves to
 * the physical integer-family built-ins. Keyword aliases apply only to bare,
 * unquoted names; qualified and quoted names must be physical catalog names.
 */
export function pgBuiltInTypeFamily(
	type: string,
): 'smallint' | 'integer' | 'bigint' | undefined {
	const physicalBuiltInFamily = (
		name: string,
	): 'smallint' | 'integer' | 'bigint' | undefined =>
		name === 'int2'
			? 'smallint'
			: name === 'int4'
				? 'integer'
				: name === 'int8'
					? 'bigint'
					: undefined;
	const split = splitDbType(type);
	if (split.modifier !== undefined || split.isArray) return undefined;
	const qualified = splitQualifiedIdentifier(split.base);
	if (qualified !== null) {
		if (normalizeIdentifierForComparison(qualified.schema) !== 'pg_catalog')
			return undefined;
		return physicalBuiltInFamily(
			normalizeIdentifierForComparison(qualified.name),
		);
	}
	const base = normalizeBase(split.base);
	const name = normalizeIdentifierForComparison(base);
	// Quoted identifiers retain their case and are catalog names, not grammar
	// keywords. Only a bare unquoted spelling reaches PostgreSQL's alias rewrite.
	if (base.includes('"')) return physicalBuiltInFamily(name);
	const canonical = TYPE_ALIASES.get(name) ?? name;
	return canonical === 'smallint' ||
		canonical === 'integer' ||
		canonical === 'bigint'
		? canonical
		: undefined;
}

/**
 * True when a database type string is a recognized built-in PostgreSQL type
 * spelling rather than a custom/UDT identifier.
 */
export function isPgBuiltInTypeName(type: string): boolean {
	const split = splitDbType(type);
	const base = normalizeBase(split.base);

	if (base.includes('"') || split.schemaQualified) return false;

	// Built-in check is case-insensitive and comes FIRST: a mixed-case spelling
	// of a built-in (VarChar, Numeric, Timestamp) is a built-in — PostgreSQL
	// folds it to the canonical type. Only a bare name that resolves to no
	// built-in is treated as a custom/UDT identifier. A bare name that collides
	// (case-insensitively) with a built-in — e.g. `Money` vs `money` — is the
	// built-in; a case-sensitive custom type must be quoted (`"Money"`), which
	// introspection stores via quoteTypeIdentifier.
	const baseLower = base.toLowerCase();
	return (
		MULTIWORD_BASE_TYPES.has(baseLower) ||
		INTERVAL_BASE_RE.test(base) ||
		BUILTIN_BASE_TYPES.has(baseLower)
	);
}

/**
 * Render a RAW catalog identifier (a bare typname, e.g. from pg_type.typname)
 * so a mixed-case catalog type (`Status`, `Money`) survives PostgreSQL identifier
 * folding: a safe lowercase identifier stays bare; anything case-sensitive is
 * quoted with inner `"` doubled.
 *
 * This is the ONLY place quoting is added. Callers that already hold a rendered
 * SQL type string (originalDbType) must emit it as-is — re-quoting a bare name
 * would change its meaning, since PostgreSQL folds unquoted identifiers.
 *
 * Scope: this handles CASE sensitivity only. A pathological custom type whose
 * lowercase catalog name collides with a reserved word or a built-in (a type
 * literally named `select` or `text`) is NOT disambiguated here — that needs
 * oid/namespace-aware rendering and is a pre-existing limitation of the
 * udt_name fallback (only the typmod/array format_type paths are oid-accurate).
 */
export function quoteTypeIdentifier(rawIdentifier: string): string {
	// Do NOT trim: leading/trailing whitespace is part of a raw catalog typname
	// (e.g. a type literally named ` Money`), so trimming would target a different
	// type. Such a name is not a safe lowercase identifier and is quoted verbatim.
	if (SAFE_LOWERCASE_IDENTIFIER_RE.test(rawIdentifier)) return rawIdentifier;
	return `"${rawIdentifier.replace(/"/g, '""')}"`;
}

/**
 * Render a raw schema identifier for schema-qualified custom type names.
 * Always quotes so reserved words, mixed case, and punctuation are valid without
 * a separate keyword allowlist.
 */
export function quoteTypeSchemaIdentifier(rawIdentifier: string): string {
	return `"${rawIdentifier.replace(/"/g, '""')}"`;
}

/** Unwrap one layer of SQL identifier quoting, collapsing doubled `""`. */
function unquoteIdentifier(id: string): string {
	const t = id.trim();
	if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
		return t.slice(1, -1).replace(/""/g, '"');
	}
	return t;
}

export function normalizeIdentifierForComparison(id: string): string {
	const normalized = normalizeBase(id);
	return normalized.includes('"')
		? unquoteIdentifier(normalized)
		: unquoteIdentifier(normalized).toLowerCase();
}

function mapColumnTypeFallback(type: ColumnType): string {
	switch (type) {
		case 'string':
			return 'VARCHAR(255)';
		case 'text':
			return 'TEXT';
		case 'number':
		case 'integer':
			return 'INTEGER';
		case 'bigint':
			return 'BIGINT';
		case 'decimal':
			return 'NUMERIC';
		case 'boolean':
			return 'BOOLEAN';
		case 'date':
			return 'DATE';
		case 'time':
			return 'TIME';
		case 'datetime':
		case 'timestamp':
			return 'TIMESTAMPTZ';
		case 'json':
		case 'jsonb':
			return 'JSONB';
		case 'uuid':
			return 'UUID';
		case 'daterange':
			return 'DATERANGE';
		case 'tsrange':
			return 'TSRANGE';
		case 'tstzrange':
			return 'TSTZRANGE';
		case 'int4range':
			return 'INT4RANGE';
		case 'int8range':
			return 'INT8RANGE';
		case 'numrange':
			return 'NUMRANGE';
		default:
			return 'TEXT';
	}
}

export function stripDbTypeSchema(dbType: string): string {
	const split = splitDbType(dbType);
	const qualified = splitQualifiedIdentifier(split.base);
	// No schema qualifier → return verbatim. Reassembling base+modifier would
	// mis-place the modifier for built-ins whose modifier is not a simple trailing
	// group, e.g. `time(3) without time zone` → `time without time zone(3)`.
	// Only schema-qualified custom types (no such tz suffix) need stripping.
	if (!qualified) return dbType;
	const modifier = split.modifier !== undefined ? `(${split.modifier})` : '';
	return `${qualified.name}${modifier}${split.isArray ? '[]' : ''}`;
}

/**
 * Whether the type of a column is an enum that the schema declares, by its name
 * alone: it is in the schema that the model is created in, whatever a type of
 * PostgreSQL is named.
 */
export function isDeclaredEnumType(
	col: Pick<ColumnIR, 'originalDbTypeSchema' | 'originalDbTypeSchemaScope'>,
): boolean {
	return (
		col.originalDbTypeSchemaScope === 'target' &&
		col.originalDbTypeSchema === undefined
	);
}

/**
 * Render a column's PostgreSQL type at an emission site. Structural custom type
 * identity lives in `originalDbTypeSchema`/`originalDbTypeSchemaScope`; this
 * function qualifies every custom type whose schema is known, `public` included,
 * so its resolution never depends on the session's search_path.
 */
export function renderColumnDbType(
	col: ColumnIR,
	targetSchema?: string,
): string {
	const originalDbType = col.originalDbType?.trim();
	if (!originalDbType) return mapColumnTypeFallback(col.type);

	const originalSchema = isDeclaredEnumType(col)
		? targetSchema
		: col.originalDbTypeSchema;
	// A defined non-pg_catalog schema means a CUSTOM type — qualify it even if its
	// bare name collides with a built-in (a custom type literally named `text`).
	if (
		originalSchema !== undefined &&
		originalSchema !== '' &&
		originalSchema !== 'pg_catalog'
	) {
		// Missing scope defaults to 'absolute' so an explicitly-schema'd authored
		// type is never silently retargeted; introspection always sets scope.
		const scope = col.originalDbTypeSchemaScope ?? 'absolute';
		const effectiveSchema =
			scope === 'absolute' ? originalSchema : (targetSchema ?? originalSchema);
		return `${quoteTypeSchemaIdentifier(effectiveSchema)}.${stripDbTypeSchema(originalDbType)}`;
	}

	// Built-in (pg_catalog or no structural schema field): emit verbatim.
	if (originalSchema === 'pg_catalog' || isPgBuiltInTypeName(originalDbType)) {
		return originalDbType;
	}

	// Legacy authored string with no schema field: emit exactly as authored — a
	// qualified string stays qualified, a bare string stays bare, never retargeted.
	return originalDbType;
}

export function columnDbTypeSchemaIdentity(col: ColumnIR): string | undefined {
	const originalDbType = col.originalDbType?.trim();
	if (!originalDbType) return undefined;
	if (isDeclaredEnumType(col)) return 'target';

	const originalSchema = col.originalDbTypeSchema;
	// A defined non-pg_catalog schema is a CUSTOM type (even if its bare name
	// collides with a built-in) — carry its schema identity so diffs see the drift.
	if (
		originalSchema !== undefined &&
		originalSchema !== '' &&
		originalSchema !== 'pg_catalog'
	) {
		const scope = col.originalDbTypeSchemaScope ?? 'absolute';
		return scope === 'absolute' ? `absolute:${originalSchema}` : 'target';
	}

	// Built-ins get a distinct identity (not undefined) so a custom type whose bare
	// name collides with a built-in (`tenant_1.text` vs pg_catalog `text`) is seen as
	// a real change; only a schema-agnostic AUTHORED bare custom type stays undefined.
	if (originalSchema === 'pg_catalog') return 'builtin';
	if (isPgBuiltInTypeName(originalDbType)) return 'builtin';

	// Legacy: no structural schema field. A QUALIFIED string carries an explicit
	// schema (absolute identity), so two different qualified schemas must diff; a
	// BARE string is schema-agnostic (authored — it matches an introspected type of
	// the same base regardless of schema, so it never false-diffs).
	const split = splitDbType(originalDbType);
	const qualified = splitQualifiedIdentifier(split.base);
	if (qualified !== null) {
		const schema = normalizeIdentifierForComparison(qualified.schema);
		return schema === 'pg_catalog' ? 'builtin' : `absolute:${schema}`;
	}
	return undefined;
}

/**
 * Whether a type of `pg_catalog`, as the server writes it, is the declared one.
 * `pg_catalog.bit` has no length and `bit` has one: the schema is read too,
 * except for a type that this module does not list.
 */
export function isBuiltInType(live: string, declared: string): boolean {
	return (
		dbTypesEqual(declared, live) ||
		(!isPgBuiltInTypeName(live) &&
			dbTypesEqual(stripDbTypeSchema(declared), live))
	);
}

/**
 * True when the declaration requires a type change on the live column. The live
 * column gives its schema from the catalog, so a declaration that names the
 * target schema is the same address as one that leaves it out.
 */
export function columnDbTypesDiffer(
	declared: ColumnIR & { readonly originalDbType: string },
	live: ColumnIR & { readonly originalDbType: string },
): boolean {
	if (matchesFormerRefType(declared, live)) return false;
	const declaredSchema = columnDbTypeSchemaIdentity(declared);
	const liveSchema = columnDbTypeSchemaIdentity(live);
	if (declaredSchema !== undefined && liveSchema !== undefined) {
		if (
			declaredSchema !== liveSchema &&
			!(
				liveSchema === 'target' &&
				declaredSchema === `absolute:${live.originalDbTypeSchema}`
			)
		)
			return true;
		// In a schema of its own, a type is known by its name: `int4` and
		// `serial4` there are two types, and quotes only keep the case.
		if (liveSchema !== 'builtin')
			return (
				customTypeName(declared.originalDbType) !==
				customTypeName(live.originalDbType)
			);
	}
	if (declaredSchema === 'builtin')
		return !isBuiltInType(live.originalDbType, declared.originalDbType);

	return !dbTypesEqual(
		stripDbTypeSchema(declared.originalDbType),
		stripDbTypeSchema(live.originalDbType),
	);
}

/** The original, logical-only spelling of an implicit ref remains valid. */
export function matchesFormerRefType(
	declared: ColumnIR,
	live: ColumnIR,
): boolean {
	if (!declared.dbTypeInherited) return false;
	const {
		originalDbType: _dbType,
		originalDbTypeSchema: _schema,
		originalDbTypeSchemaScope: _scope,
		...former
	} = declared;
	if (declared.autoIncrement && live.autoIncrement) {
		const formerWidth = pgBuiltInTypeFamily(renderColumnDbType(former));
		const liveWidth = pgBuiltInTypeFamily(renderColumnDbType(live));
		if (formerWidth !== undefined && liveWidth !== undefined)
			return formerWidth === liveWidth;
	}
	return (
		columnTypesEquivalent(former.type, live.type) ||
		emitsLiveBuiltInType(former, live)
	);
}

export function columnTypesEquivalent(
	left: ColumnIR['type'],
	right: ColumnIR['type'],
): boolean {
	const equivalent = (type: ColumnIR['type']) =>
		type === 'datetime' ? 'timestamp' : type;
	return equivalent(left) === equivalent(right);
}

/**
 * What to write for a built-in type declared by its array name (`_int4`) or in
 * double quotes (`"int4"`), which a comparison keeps apart from the type.
 */
function plainBuiltInSpelling(type: string): string | undefined {
	const split = splitDbType(type);
	const qualified = splitQualifiedIdentifier(split.base);
	if (
		qualified !== null &&
		normalizeIdentifierForComparison(qualified.schema) !== 'pg_catalog'
	)
		return undefined;
	const name = normalizeIdentifierForComparison(qualified?.name ?? split.base);
	const isArrayName = name.startsWith('_');
	if (!isArrayName && !split.base.includes('"')) return undefined;
	const element = isArrayName ? name.slice(1) : name;
	if (
		!isPgBuiltInTypeName(element) ||
		// A keyword names no type in quotes, and neither does a name in capitals.
		isPgKeywordType(element) ||
		element !== element.toLowerCase() ||
		// Without quotes, `bit` has a length, and the number of `interval` changes.
		element === 'bit' ||
		(element === 'interval' && split.modifier !== undefined)
	)
		return undefined;
	const plain =
		element === 'bpchar' ? element : (TYPE_ALIASES.get(element) ?? element);
	const suffix = canonicalTypeSuffix({ ...split, isArray: false });
	return `${plain}${suffix}${isArrayName || split.isArray ? '[]' : ''}`;
}

/** The advice that ends a message about a declared type, or nothing. */
export function spellingAdvice(type: string | undefined): string {
	const plain = type === undefined ? undefined : plainBuiltInSpelling(type);
	return plain === undefined ? '' : `. For the built-in type, write ${plain}`;
}

/**
 * Whether a column declared without its database type is emitted with the
 * built-in type the live column has: `json` is emitted as JSONB, for example.
 */
export function emitsLiveBuiltInType(
	declared: ColumnIR,
	live: ColumnIR,
): boolean {
	return (
		!declared.originalDbType?.trim() &&
		live.originalDbType !== undefined &&
		live.originalDbType.trim() !== '' &&
		// A rendered built-in must not match a custom type with the same bare
		// spelling (for example tenant.int4). Introspection gives every built-in
		// the `builtin` identity and custom types a target or absolute identity.
		columnDbTypeSchemaIdentity(live) === 'builtin' &&
		dbTypesEqual(
			stripDbTypeSchema(renderColumnDbType(declared)),
			stripDbTypeSchema(live.originalDbType),
		)
	);
}

function customTypeName(type: string): string {
	const split = splitDbType(type);
	const name = splitQualifiedIdentifier(split.base)?.name ?? split.base;
	return `${JSON.stringify(normalizeIdentifierForComparison(name))}${canonicalTypeSuffix(split)}`;
}

/**
 * Classify how a rendered originalDbType references a given catalog typname, so
 * the enum drop-dependency scan can rewrite the column correctly before the type
 * is dropped: `scalar` -> cast to `text`, `array` -> cast to `text[]`. Returns
 * null when it does not reference the type. A bare reference matches by typname
 * only, regardless of enum schema, preferring a safe over-protective cast to
 * missing a dependency that makes PostgreSQL refuse `DROP TYPE`. A schema-qualified
 * reference matches only when its schema also matches the enum schema.
 */
export function enumReferenceKind(
	originalDbType: string,
	typname: string,
	typschema?: string,
	originalDbTypeSchema?: string,
): 'scalar' | 'array' | null {
	const split = splitDbType(originalDbType);
	const qualified = splitQualifiedIdentifier(split.base);
	const baseName = unquoteIdentifier(
		normalizeBase(qualified?.name ?? split.base),
	);
	if (baseName !== typname) return null;
	const referenceSchema =
		originalDbTypeSchema ??
		(qualified !== null
			? normalizeIdentifierForComparison(qualified.schema)
			: undefined);
	if (
		referenceSchema !== undefined &&
		typschema !== undefined &&
		referenceSchema !== typschema
	) {
		return null;
	}
	return split.isArray ? 'array' : 'scalar';
}

/**
 * Validate that a database type string is structurally a type name.
 */
export function validateDbType(type: string): string {
	if (typeof type !== 'string') {
		throw new Error(
			`Unsafe database type name: expected a string, received ${typeof type}`,
		);
	}

	if (!isStructurallyValidDbType(type)) {
		throw new Error(
			`Unsafe database type name: "${type}". Must be a structurally valid PostgreSQL type name.`,
		);
	}

	return type;
}

function isStructurallyValidDbType(type: string): boolean {
	const trimmed = type.trim();
	if (trimmed.length === 0 || trimmed !== type) return false;
	if (/[;]|--|\/\*|\*\//.test(trimmed)) return false;
	if (trimmed.endsWith('[][]')) return false;
	if (hasForbiddenTypeKeyword(trimmed)) return false;

	const split = splitDbType(trimmed);
	const base = split.base;
	const baseLower = base.toLowerCase();

	if (
		split.modifier !== undefined &&
		!isSafeModifier(split.modifier, baseLower)
	) {
		return false;
	}

	if (MULTIWORD_BASE_TYPES.has(baseLower)) {
		return true;
	}

	if (INTERVAL_BASE_RE.test(base)) {
		return true;
	}

	return IDENTIFIER_RE.test(base) || split.schemaQualified;
}

function isSafeModifier(modifier: string, baseLower: string): boolean {
	const structurallySafe =
		modifier.length > 0 &&
		!/[();]|--|\/\*|\*\//.test(modifier) &&
		!MODIFIER_OPERATOR_RE.test(modifier) &&
		MODIFIER_CONTENT_RE.test(modifier) &&
		!hasForbiddenTypeKeyword(modifier);
	if (!structurallySafe) return false;

	// numeric/decimal: precision with an optional (possibly negative) scale.
	if (PRECISION_SCALE_BUILTINS.has(baseLower)) {
		return /^\d+(\s*,\s*-?\d+)?$/.test(modifier);
	}
	// A single-integer-modifier built-in, or an interval (with an optional field
	// spec): the modifier must be exactly one non-negative integer. Rejects
	// varchar('x'), varchar(10,-2), bit(8,-1), interval day to second(foo),
	// varchar(1 2).
	if (
		SINGLE_INT_MODIFIER_BUILTINS.has(baseLower) ||
		INTERVAL_BASE_RE.test(baseLower)
	) {
		return /^\d+$/.test(modifier.trim());
	}
	// A recognized built-in that takes no modifier at all (integer, text, double
	// precision, uuid, oid, ...) — reject any modifier.
	if (
		BUILTIN_BASE_TYPES.has(baseLower) ||
		MULTIWORD_BASE_TYPES.has(baseLower)
	) {
		return false;
	}
	// Non-built-in (custom / extension) types keep an opaque modifier so
	// geometry(Point,4326) / vector(768) pass.
	return true;
}

function hasForbiddenTypeKeyword(type: string): boolean {
	const withoutQuotedIdentifiers = type.replace(QUOTED_IDENTIFIER_RE, '""');

	return /\bnot\s+null\b|\b(default|references|check|primary|unique|constraint|select|insert|update|delete|drop|alter|create|truncate|grant|revoke|copy)\b/i.test(
		withoutQuotedIdentifiers,
	);
}
