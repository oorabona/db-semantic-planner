/**
 * Internal PostgreSQL AST deparser.
 *
 * Handles all AST node types that dbsp produces (~40 types).
 * Output is intentionally identical to pgsql-deparser (deparseSync) for all
 * nodes the compiler emits.
 *
 * Formatting rules:
 * - Identifiers: double-quoted  →  "table"."column"
 * - String literals: single-quoted  →  'value', E'…' when one holds a backslash
 * - Parameters: $1, $2, etc.
 * - TypeCast: CAST(arg AS type) form (pgsql-deparser normalizes to CAST)
 * - Operators: spaces around  →  a + b, a = b
 * - Keywords: UPPERCASE
 * - NULL literal: NULL
 * - Boolean: TRUE / FALSE
 */

import type {
	A_ArrayExpr,
	A_Const,
	A_Expr,
	A_Indirection,
	Alias,
	BoolExpr,
	BooleanTest,
	CaseExpr,
	CaseWhen,
	ClosePortalStmt,
	CoalesceExpr,
	CollateClause,
	ColumnDef,
	ColumnRef,
	CommonTableExpr,
	CTECycleClause,
	DeclareCursorStmt,
	DeleteStmt,
	FetchStmt,
	Float,
	FuncCall,
	IndexElem,
	InferClause,
	InsertStmt,
	Integer,
	JoinExpr,
	LockingClause,
	Node,
	NullTest,
	OnConflictClause,
	ParamRef,
	String as PgString,
	RangeVar,
	ResTarget,
	RowExpr,
	SelectStmt,
	SortBy,
	SubLink,
	TypeCast,
	TypeName,
	UpdateStmt,
	WindowDef,
	WithClause,
} from '@pgsql/types';
import { sqlStringLiteral } from './sql-string-literal.js';

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

interface SqlPrinter {
	readonly node: (node: Node) => string;
	readonly identifier: (name: string) => string;
	readonly literal: (value: string) => string;
	readonly explicitNullOrder?: true;
	readonly offsetWithoutLimit?: string;
	readonly membershipSubquery?: true;
	readonly numericBooleans?: true;
	readonly leftAssociatedSets?: true;
	readonly implicitRowParentheses?: true;
}

const postgresPrinter: SqlPrinter = {
	node: deparse,
	identifier: quoteIdent,
	literal: sqlStringLiteral,
};

const sqlitePrinter: SqlPrinter = {
	node: deparseSqlite,
	identifier: (name) => `"${name.replaceAll('"', '""')}"`,
	literal: (value) => `'${value.replaceAll("'", "''")}'`,
	explicitNullOrder: true,
	offsetWithoutLimit: 'LIMIT -1',
	membershipSubquery: true,
	numericBooleans: true,
	leftAssociatedSets: true,
	implicitRowParentheses: true,
};

export function deparse(node: Node): string {
	return deparseNode(node, postgresPrinter);
}

export function deparseSqlite(node: Node): string {
	return deparseNode(node, sqlitePrinter);
}

function deparseNode(node: Node, printer: SqlPrinter): string {
	if (node === null || node === undefined) {
		return 'NULL';
	}
	const rec = node as Record<string, unknown>;
	const keys = Object.keys(rec);
	if (keys.length === 0) return '';
	const key = keys[0]!;
	const inner = rec[key];

	switch (key) {
		case 'SetToDefault':
			return 'DEFAULT';
		case 'SelectStmt':
			return deparseSelectStmt(inner as SelectStmt, printer);
		case 'InsertStmt':
			return deparseInsertStmt(inner as InsertStmt, printer);
		case 'UpdateStmt':
			return deparseUpdateStmt(inner as UpdateStmt, printer);
		case 'DeleteStmt':
			return deparseDeleteStmt(inner as DeleteStmt, printer);
		case 'ColumnRef':
			return deparseColumnRef(inner as ColumnRef, printer);
		case 'RangeVar':
			return deparseRangeVar(inner as RangeVar, printer);
		case 'A_Star':
			return '*';
		case 'ResTarget':
			return deparseResTarget(inner as ResTarget, printer);
		case 'A_Expr':
			return deparseAExpr(inner as A_Expr, printer);
		case 'BoolExpr':
			return deparseBoolExpr(inner as BoolExpr, printer);
		case 'FuncCall':
			return deparseFuncCall(inner as FuncCall, printer);
		case 'RowExpr': {
			const { args = [], row_format } = inner as RowExpr;
			const prefix =
				printer.implicitRowParentheses && row_format === 'COERCE_IMPLICIT_CAST'
					? ''
					: 'ROW';
			return `${prefix}(${args.map(printer.node).join(', ')})`;
		}
		case 'CoalesceExpr':
			return deparseCoalesceExpr(inner as CoalesceExpr, printer);
		case 'NullIfExpr':
			return deparseNullIfExpr(inner as { args?: Node[] }, printer);
		case 'MinMaxExpr':
			return deparseMinMaxExpr(
				inner as { op?: string; args?: Node[] },
				printer,
			);
		case 'CaseExpr':
			return deparseCaseExpr(inner as CaseExpr, printer);
		case 'CaseWhen':
			return deparseCaseWhen(inner as CaseWhen, printer);
		case 'TypeCast':
			return deparseTypeCast(inner as TypeCast, printer);
		case 'TypeName':
			return deparseTypeName(inner as TypeName, printer);
		case 'CollateClause': {
			const { arg, collname } = inner as CollateClause;
			if (!arg || !collname?.length)
				throw new Error('deparse: missing COLLATE expression or name');
			return `${printer.node(arg)} COLLATE ${collname.map(printer.node).join('.')}`;
		}
		case 'NullTest':
			return deparseNullTest(inner as NullTest, printer);
		case 'BooleanTest':
			return deparseBooleanTest(inner as BooleanTest, printer);
		case 'SubLink':
			return deparseSubLink(inner as SubLink, printer);
		case 'ParamRef':
			return deparseParamRef(inner as ParamRef);
		case 'A_Const':
			return deparseAConst(inner as A_Const, printer);
		case 'String':
			return deparseStringNode(inner as PgString, printer);
		case 'Integer':
			return deparseIntegerNode(inner as Integer);
		case 'Float':
			return deparseFloatNode(inner as Float);
		case 'JoinExpr':
			return deparseJoinExpr(inner as JoinExpr, printer);
		case 'SortBy':
			return deparseSortBy(inner as SortBy, printer);
		case 'WindowDef':
			return deparseWindowDef(inner as WindowDef, printer);
		case 'CommonTableExpr':
			return deparseCommonTableExpr(inner as CommonTableExpr, printer);
		case 'WithClause':
			return deparseWithClause(inner as WithClause, printer);
		case 'CTECycleClause':
			return deparseCTECycleClause(inner as CTECycleClause, printer);
		case 'OnConflictClause':
			return deparseOnConflictClause(inner as OnConflictClause, printer);
		case 'LockingClause':
			return deparseLockingClause(inner as LockingClause, printer);
		case 'List':
			return deparseListNode(inner as { items?: Node[] }, printer);
		case 'Alias':
			return deparseAlias(inner as Alias, printer);
		case 'ClosePortalStmt':
			return deparseClosePortalStmt(inner as ClosePortalStmt, printer);
		case 'Null':
			return 'NULL';
		case 'InferClause':
			return deparseInferClause(inner as InferClause, printer);
		case 'A_ArrayExpr':
			return deparseArrayExpr(inner as A_ArrayExpr, printer);
		case 'DeclareCursorStmt':
			return deparseDeclareCursorStmt(inner as DeclareCursorStmt, printer);
		case 'FetchStmt':
			return deparseFetchStmt(inner as FetchStmt, printer);
		case 'IndexElem':
			return deparseIndexElem(inner as IndexElem, printer);
		case 'RangeFunction':
			return deparseRangeFunction(inner as Record<string, unknown>, printer);
		case 'NamedArgExpr': {
			const nae = inner as { arg: Node; name: string };
			return `${nae.name} => ${printer.node(nae.arg)}`;
		}
		case 'RawSQL': {
			// Custom node: verbatim SQL passthrough (used by raw() escape hatch)
			return (inner as { sql: string }).sql;
		}
		case 'RangeSubselect':
			return deparseRangeSubselect(inner as Record<string, unknown>, printer);
		case 'A_Indirection': {
			const { arg, indirection: path = [] } = inner as A_Indirection;
			const base = arg ? printer.node(arg) : '';
			const first = path[0];
			const suffix = path.map((step) => {
				if ('A_Indices' in step) {
					const { is_slice, lidx, uidx } = step.A_Indices;
					if (!arg || is_slice || lidx || !uidx)
						throw new Error('deparse: unsupported array indirection');
					return `[${printer.node(uidx)}]`;
				}
				return `.${'A_Star' in step ? '*' : printer.node(step)}`;
			});
			return `${arg && 'ColumnRef' in arg && first && 'A_Indices' in first ? base : `(${base})`}${suffix.join('')}`;
		}
		default:
			throw new Error(`deparse: unsupported AST node type: ${key}`);
	}
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// PostgreSQL reserved words that must be double-quoted when used as identifiers.
// This is the minimal set needed for identifiers the dbsp compiler emits.
// Note: 'excluded' is intentionally omitted — it's unquoted in UPSERT SET context.
const PG_RESERVED = new Set([
	'all',
	'analyse',
	'analyze',
	'and',
	'any',
	'array',
	'as',
	'asc',
	'asymmetric',
	'both',
	'case',
	'cast',
	'check',
	'collate',
	'column',
	'constraint',
	'create',
	'cross',
	'current_catalog',
	'current_date',
	'current_role',
	'current_schema',
	'current_time',
	'current_timestamp',
	'current_user',
	'default',
	'deferrable',
	'desc',
	'distinct',
	'do',
	'else',
	'end',
	'except',
	'false',
	'fetch',
	'for',
	'foreign',
	'freeze',
	'from',
	'full',
	'grant',
	'group',
	'having',
	'ilike',
	'in',
	'initially',
	'inner',
	'intersect',
	'into',
	'is',
	'isnull',
	'join',
	'lateral',
	'leading',
	'left',
	'like',
	'limit',
	'localtime',
	'localtimestamp',
	'natural',
	'not',
	'notnull',
	'null',
	'offset',
	'on',
	'only',
	'or',
	'order',
	'outer',
	'overlaps',
	'placing',
	'primary',
	'references',
	'returning',
	'right',
	'select',
	'session_user',
	'similar',
	'some',
	'symmetric',
	'system_user',
	'table',
	'timestamp',
	'tablesample',
	'then',
	'to',
	'trailing',
	'true',
	'union',
	'unique',
	'user',
	'using',
	'variadic',
	'verbose',
	'when',
	'where',
	'window',
	'with',
	// Non-reserved but used as output column alias by dbsp compiler
	'exists',
	// SQL standard function keywords that pgsql-deparser quotes in FuncCall context
	'coalesce',
	// type_func_name keywords: refused as table, CTE and column names
	'authorization',
	'binary',
	'collation',
	'concurrently',
]);

function quoteIdent(name: string): string {
	// Quote when needed: uppercase, spaces, special chars, or reserved words.
	if (/^[a-z_][a-z0-9_]*$/.test(name) && !PG_RESERVED.has(name)) {
		return name;
	}
	return `"${name.replace(/"/g, '""')}"`;
}

function strNodeVal(n: Node): string {
	const r = n as Record<string, unknown>;
	const k = Object.keys(r)[0]!;
	if (k === 'String') {
		return ((r[k] as Record<string, unknown>).sval as string | undefined) ?? '';
	}
	return '';
}

// ---------------------------------------------------------------------------
// Leaf nodes
// ---------------------------------------------------------------------------

function deparseStringNode(node: PgString, printer: SqlPrinter): string {
	// String nodes are used as identifiers — double-quote them
	return printer.identifier(node.sval ?? '');
}

function deparseIntegerNode(node: Integer): string {
	return String(node.ival ?? 0);
}

function deparseFloatNode(node: Float): string {
	return node.fval ?? '';
}

// ---------------------------------------------------------------------------
// A_Const (literal constant)
// ---------------------------------------------------------------------------

function deparseAConst(node: A_Const, printer: SqlPrinter): string {
	if ('isnull' in node && (node as Record<string, unknown>).isnull) {
		return 'NULL';
	}
	const rec = node as Record<string, unknown>;
	// integer: { ival: { ival: N } } or { ival: N }
	if ('ival' in rec && rec.ival !== undefined) {
		const iv = rec.ival as Record<string, unknown> | number;
		return String(typeof iv === 'object' ? (iv.ival as number) : iv);
	}
	// float: { fval: { fval: "N" } } or { fval: "N" }
	if ('fval' in rec && rec.fval !== undefined) {
		const fv = rec.fval as Record<string, unknown> | string;
		return typeof fv === 'object' ? String(fv.fval ?? '') : fv;
	}
	// boolean: { boolval: { boolval: bool } } or { boolval: bool }
	if ('boolval' in rec && rec.boolval !== undefined) {
		const bv = rec.boolval as Record<string, unknown> | boolean;
		const val = typeof bv === 'object' ? (bv.boolval as boolean) : bv;
		if (printer.numericBooleans) return val ? '1' : '0';
		return val ? 'true' : 'false';
	}
	// string: { sval: { sval: "..." } } or { sval: "..." }
	if ('sval' in rec && rec.sval !== undefined) {
		const sv = rec.sval as Record<string, unknown> | string;
		const s = typeof sv === 'object' ? String(sv.sval ?? '') : sv;
		return printer.literal(s);
	}
	return 'NULL';
}

// ---------------------------------------------------------------------------
// ParamRef
// ---------------------------------------------------------------------------

const arrayInputSite = Symbol('arrayInputSite');

/** Mark an argument in a temporary rendering used to locate its SQL span. */
export function traceArrayInputSite(parameter: ParamRef, site: number): Node {
	const traced = { ...parameter, [arrayInputSite]: site };
	return { ParamRef: traced };
}

function deparseParamRef(
	node: ParamRef & { readonly [arrayInputSite]?: number },
): string {
	const site = node[arrayInputSite];
	return site === undefined ? `$${node.number}` : `\0${site}\0`;
}

// ---------------------------------------------------------------------------
// ColumnRef
// ---------------------------------------------------------------------------

function deparseColumnRef(node: ColumnRef, printer: SqlPrinter): string {
	const fields = node.fields ?? [];
	const parts = fields.map((f) => {
		const r = f as Record<string, unknown>;
		const k = Object.keys(r)[0]!;
		if (k === 'A_Star') return '*';
		// String node → identifier
		const inner = r[k] as Record<string, unknown>;
		return printer.identifier(String(inner.sval ?? ''));
	});
	return parts.join('.');
}

// ---------------------------------------------------------------------------
// RangeVar
// ---------------------------------------------------------------------------

function deparseRangeVar(node: RangeVar, printer: SqlPrinter): string {
	let result = '';
	if (node.schemaname) {
		result += `${printer.identifier(node.schemaname)}.`;
	}
	result += printer.identifier(node.relname ?? '');
	if (node.alias) {
		result += ` AS ${printer.identifier(node.alias.aliasname ?? '')}`;
	}
	return result;
}

// ---------------------------------------------------------------------------
// Alias
// ---------------------------------------------------------------------------

function deparseAlias(node: Alias, printer: SqlPrinter): string {
	return printer.identifier(node.aliasname ?? '');
}

// ---------------------------------------------------------------------------
// ResTarget
// ---------------------------------------------------------------------------

function deparseResTarget(node: ResTarget, printer: SqlPrinter): string {
	if (node.val) {
		const val = printer.node(node.val);
		if (node.name) {
			return `${val} AS ${printer.identifier(node.name)}`;
		}
		return val;
	}
	if (node.name) {
		return printer.identifier(node.name);
	}
	return '';
}

// ---------------------------------------------------------------------------
// A_Expr
// ---------------------------------------------------------------------------

function getOpName(node: A_Expr, printer: SqlPrinter): string {
	if (!node.name || node.name.length === 0) return '';
	const op = strNodeVal(node.name[node.name.length - 1]!);
	if (node.name.length === 1) return op;
	const qualifier = node.name
		.slice(0, -1)
		.map((part) => printer.identifier(strNodeVal(part)));
	return `OPERATOR(${qualifier.join('.')}.${op})`;
}

function deparseAExpr(node: A_Expr, printer: SqlPrinter): string {
	const kind = node.kind;
	const op = getOpName(node, printer);

	if (kind === 'AEXPR_OP') {
		// Parenthesize nested A_Expr operands to preserve operator precedence.
		// Custom operators have unknown precedence — wrap nested binary
		// expressions to guarantee correct SQL semantics.
		const leftRaw = node.lexpr ? printer.node(node.lexpr) : '';
		const rightRaw = node.rexpr ? printer.node(node.rexpr) : '';
		const left =
			node.lexpr && 'A_Expr' in node.lexpr ? `(${leftRaw})` : leftRaw;
		const right =
			node.rexpr && 'A_Expr' in node.rexpr ? `(${rightRaw})` : rightRaw;
		if (!left) {
			return `${op} ${right}`;
		}
		return `${left} ${op} ${right}`;
	}

	if (kind === 'AEXPR_OP_ANY') {
		const left = node.lexpr ? printer.node(node.lexpr) : '';
		const right = node.rexpr ? printer.node(node.rexpr) : '';
		return `${left} ${op} ANY (${right})`;
	}

	if (kind === 'AEXPR_OP_ALL') {
		const left = node.lexpr ? printer.node(node.lexpr) : '';
		const right = node.rexpr ? printer.node(node.rexpr) : '';
		return `${left} ${op} ALL (${right})`;
	}

	if (kind === 'AEXPR_DISTINCT') {
		const leftRaw = node.lexpr ? printer.node(node.lexpr) : '';
		const rightRaw = node.rexpr ? printer.node(node.rexpr) : '';
		const left =
			node.lexpr && 'A_Expr' in node.lexpr ? `(${leftRaw})` : leftRaw;
		const right =
			node.rexpr && 'A_Expr' in node.rexpr ? `(${rightRaw})` : rightRaw;
		return `${left} IS DISTINCT FROM ${right}`;
	}

	if (kind === 'AEXPR_BETWEEN' || kind === 'AEXPR_NOT_BETWEEN') {
		const left = node.lexpr ? printer.node(node.lexpr) : '';
		const listRec = node.rexpr as Record<string, unknown>;
		const listInner = listRec.List as { items: Node[] } | undefined;
		const items = listInner?.items ?? [];
		const low = items[0] ? printer.node(items[0]) : '';
		const high = items[1] ? printer.node(items[1]) : '';
		const betweenOp = kind === 'AEXPR_BETWEEN' ? 'BETWEEN' : 'NOT BETWEEN';
		return `${left} ${betweenOp} ${low} AND ${high}`;
	}

	if (kind === 'AEXPR_LIKE') {
		const left = node.lexpr ? printer.node(node.lexpr) : '';
		const right = node.rexpr ? printer.node(node.rexpr) : '';
		const base =
			op === '!~~' ? `${left} NOT LIKE ${right}` : `${left} LIKE ${right}`;
		const escapeNode = (node as unknown as Record<string, unknown>).escape as
			| import('@pgsql/types').Node
			| undefined;
		if (escapeNode) {
			return `${base} ESCAPE ${printer.node(escapeNode)}`;
		}
		return base;
	}

	if (kind === 'AEXPR_ILIKE') {
		const left = node.lexpr ? printer.node(node.lexpr) : '';
		const right = node.rexpr ? printer.node(node.rexpr) : '';
		return op === '!~~*'
			? `${left} NOT ILIKE ${right}`
			: `${left} ILIKE ${right}`;
	}

	if (kind === 'AEXPR_IN') {
		const left = node.lexpr ? printer.node(node.lexpr) : '';
		const right = node.rexpr ? printer.node(node.rexpr) : '';
		// Wrap List in parentheses for proper IN (...) syntax
		const rightWrapped =
			node.rexpr && 'List' in node.rexpr ? `(${right})` : right;
		return op === '<>'
			? `${left} NOT IN ${rightWrapped}`
			: `${left} IN ${rightWrapped}`;
	}

	if (kind === 'AEXPR_NULLIF') {
		const left = node.lexpr ? printer.node(node.lexpr) : '';
		const right = node.rexpr ? printer.node(node.rexpr) : '';
		return `NULLIF(${left}, ${right})`;
	}

	// Fallback
	const left = node.lexpr ? printer.node(node.lexpr) : '';
	const right = node.rexpr ? printer.node(node.rexpr) : '';
	if (!left) return `${op} ${right}`;
	return `${left} ${op} ${right}`;
}

// ---------------------------------------------------------------------------
// BoolExpr
// ---------------------------------------------------------------------------

function deparseBoolExpr(node: BoolExpr, printer: SqlPrinter): string {
	const args = node.args ?? [];

	if (node.boolop === 'NOT_EXPR') {
		const arg = args[0] ? printer.node(args[0]) : '';
		return `NOT (${arg})`;
	}

	const sep = node.boolop === 'AND_EXPR' ? ' AND ' : ' OR ';
	const parts = args.map((arg) => {
		// When building AND, wrap OR children in parens to enforce precedence.
		// Without this, "A OR B AND C" would be emitted instead of "(A OR B) AND C".
		if (
			node.boolop === 'AND_EXPR' &&
			'BoolExpr' in arg &&
			(arg as { BoolExpr: { boolop: string } }).BoolExpr.boolop === 'OR_EXPR'
		) {
			return `(${printer.node(arg)})`;
		}
		return printer.node(arg);
	});
	return parts.join(sep);
}

// ---------------------------------------------------------------------------
// FuncCall
// ---------------------------------------------------------------------------

function deparseFuncCall(node: FuncCall, printer: SqlPrinter): string {
	// An unqualified coalesce(...) is the COALESCE expression of SQL's grammar,
	// not a catalog function: "coalesce" quoted calls none (#1109). A name in
	// another case is a quoted name of its own, and COALESCE takes one value
	// or more, none of them named or `*`.
	const only = node.funcname?.length === 1 ? node.funcname[0] : undefined;
	if (
		only !== undefined &&
		'String' in only &&
		only.String.sval === 'coalesce' &&
		(node.args?.length ?? 0) > 0 &&
		!(node.args ?? []).some(
			(arg) =>
				'NamedArgExpr' in arg ||
				('ColumnRef' in arg &&
					(arg.ColumnRef.fields ?? []).some((field) => 'A_Star' in field)),
		) &&
		!node.agg_star &&
		!node.agg_distinct &&
		!node.agg_order?.length &&
		!node.agg_filter &&
		!node.over
	)
		return deparseCoalesceExpr(
			{ args: node.args ?? [] } as CoalesceExpr,
			printer,
		);
	const nameParts = (node.funcname ?? []).map((n) => {
		const r = n as Record<string, unknown>;
		const k = Object.keys(r)[0]!;
		if (k === 'String') {
			return printer.identifier(
				String((r[k] as Record<string, unknown>).sval ?? ''),
			);
		}
		return printer.node(n);
	});
	const name = nameParts.join('.');

	const overClause = node.over
		? ` OVER (${deparseWindowDef(node.over as WindowDef, printer)})`
		: '';

	let argStr: string;
	if (node.agg_star) {
		argStr = '*';
	} else {
		const args = node.args ?? [];
		const distinct = node.agg_distinct ? 'DISTINCT ' : '';
		const argParts = args.map(printer.node);

		let orderByClause = '';
		if (node.agg_order && node.agg_order.length > 0) {
			orderByClause = ` ORDER BY ${node.agg_order.map(printer.node).join(', ')}`;
		}

		argStr = `${distinct}${argParts.join(', ')}${orderByClause}`;
	}

	let filterClause = '';
	if (node.agg_filter) {
		filterClause = ` FILTER (WHERE ${printer.node(node.agg_filter)})`;
	}

	return `${name}(${argStr})${filterClause}${overClause}`;
}

// ---------------------------------------------------------------------------
// CoalesceExpr
// ---------------------------------------------------------------------------

function deparseCoalesceExpr(node: CoalesceExpr, printer: SqlPrinter): string {
	const args = (node.args ?? []).map(printer.node);
	return `COALESCE(${args.join(', ')})`;
}

function deparseNullIfExpr(
	node: { args?: Node[] },
	printer: SqlPrinter,
): string {
	const args = node.args ?? [];
	if (args.length !== 2) {
		throw new Error(
			`NullIfExpr requires exactly 2 arguments, got ${args.length}`,
		);
	}
	return `NULLIF(${printer.node(args[0]!)}, ${printer.node(args[1]!)})`;
}

function deparseMinMaxExpr(
	node: { op?: string; args?: Node[] },
	printer: SqlPrinter,
): string {
	const args = (node.args ?? []).map(printer.node);
	const fn = node.op === 'IS_GREATEST' ? 'GREATEST' : 'LEAST';
	return `${fn}(${args.join(', ')})`;
}

// ---------------------------------------------------------------------------
// CaseExpr / CaseWhen
// ---------------------------------------------------------------------------

function deparseCaseExpr(node: CaseExpr, printer: SqlPrinter): string {
	const parts: string[] = ['CASE'];
	if (node.arg) parts.push(printer.node(node.arg));
	for (const w of node.args ?? []) {
		parts.push(printer.node(w));
	}
	if (node.defresult) parts.push(`ELSE ${printer.node(node.defresult)}`);
	parts.push('END');
	return parts.join(' ');
}

function deparseCaseWhen(node: CaseWhen, printer: SqlPrinter): string {
	const expr = node.expr ? printer.node(node.expr) : '';
	const result = node.result ? printer.node(node.result) : '';
	return `WHEN ${expr} THEN ${result}`;
}

// ---------------------------------------------------------------------------
// TypeCast — always CAST(arg AS type) form
// ---------------------------------------------------------------------------

function deparseTypeCast(node: TypeCast, printer: SqlPrinter): string {
	const arg = node.arg ? printer.node(node.arg) : '';
	const typeName = node.typeName ? deparseTypeName(node.typeName, printer) : '';
	// Use :: shorthand for A_Const (string/int/bool literals) — matches pgsql-deparser
	if (node.arg && 'A_Const' in (node.arg as Record<string, unknown>)) {
		return `${arg}::${typeName}`;
	}
	return `CAST(${arg} AS ${typeName})`;
}

function deparseTypeName(node: TypeName, printer: SqlPrinter): string {
	const names = (node.names ?? [])
		.map((n) => {
			const r = n as Record<string, unknown>;
			const k = Object.keys(r)[0]!;
			if (k === 'String') {
				const sval = String((r[k] as Record<string, unknown>).sval ?? '');
				if (sval === 'pg_catalog') return null;
				return sval;
			}
			return printer.node(n);
		})
		.filter((v): v is string => v !== null && v !== undefined);

	let typeName = names.join('.');

	if (node.arrayBounds && node.arrayBounds.length > 0) {
		typeName += '[]';
	}

	return typeName;
}

// ---------------------------------------------------------------------------
// NullTest
// ---------------------------------------------------------------------------

function deparseNullTest(node: NullTest, printer: SqlPrinter): string {
	const arg = node.arg ? printer.node(node.arg) : '';
	if (node.nulltesttype === 'IS_NULL') {
		return `${arg} IS NULL`;
	}
	return `${arg} IS NOT NULL`;
}

/** `IS` binds tighter than `NOT`, `AND` and `OR`: the operand is in parentheses. */
function deparseBooleanTest(node: BooleanTest, printer: SqlPrinter): string {
	const arg = node.arg ? printer.node(node.arg) : '';
	return `(${arg}) ${node.booltesttype!.replaceAll('_', ' ')}`;
}

// ---------------------------------------------------------------------------
// SubLink
// ---------------------------------------------------------------------------

function deparseSubLink(node: SubLink, printer: SqlPrinter): string {
	const subquery = node.subselect ? printer.node(node.subselect) : '';

	if (node.subLinkType === 'EXISTS_SUBLINK') {
		return `EXISTS (${subquery})`;
	}

	if (node.subLinkType === 'ANY_SUBLINK') {
		if (node.testexpr && node.operName && node.operName.length > 0) {
			const testExpr = printer.node(node.testexpr);
			const op = strNodeVal(node.operName[0]!);
			if (printer.membershipSubquery && op === '=')
				return `${testExpr} IN (${subquery})`;
			return `${testExpr} ${op} ANY (${subquery})`;
		}
		return `ANY (${subquery})`;
	}

	if (node.subLinkType === 'ALL_SUBLINK') {
		if (node.testexpr && node.operName && node.operName.length > 0) {
			const testExpr = printer.node(node.testexpr);
			const op = strNodeVal(node.operName[0]!);
			return `${testExpr} ${op} ALL (${subquery})`;
		}
		return `ALL (${subquery})`;
	}

	if (node.subLinkType === 'ARRAY_SUBLINK') {
		return `ARRAY(${subquery})`;
	}

	// EXPR_SUBLINK — scalar subquery in expression context
	return `(${subquery})`;
}

// ---------------------------------------------------------------------------
// JoinExpr
// ---------------------------------------------------------------------------

const JOIN_TYPE_MAP: Record<string, string> = {
	JOIN_INNER: 'JOIN',
	JOIN_LEFT: 'LEFT JOIN',
	JOIN_FULL: 'FULL JOIN',
	JOIN_RIGHT: 'RIGHT JOIN',
	JOIN_SEMI: 'SEMI JOIN',
	JOIN_ANTI: 'ANTI JOIN',
};

function deparseJoinExpr(node: JoinExpr, printer: SqlPrinter): string {
	const left = node.larg ? printer.node(node.larg) : '';
	const joinType = node.jointype
		? (JOIN_TYPE_MAP[node.jointype] ?? 'JOIN')
		: 'JOIN';
	const right = node.rarg ? printer.node(node.rarg) : '';

	let result = `${left} ${joinType} ${right}`;

	if (node.quals) {
		result += ` ON ${printer.node(node.quals)}`;
	}

	if (node.alias) {
		// When a JoinExpr has an outer alias, wrap the whole join in parens
		result = `(${result}) ${printer.identifier(node.alias.aliasname ?? '')}`;
	}

	return result;
}

// ---------------------------------------------------------------------------
// SortBy
// ---------------------------------------------------------------------------

function deparseSortBy(node: SortBy, printer: SqlPrinter): string {
	let result = node.node ? printer.node(node.node) : '';

	if (node.sortby_dir === 'SORTBY_ASC') {
		result += ' ASC';
	} else if (node.sortby_dir === 'SORTBY_DESC') {
		result += ' DESC';
	}

	if (node.sortby_nulls === 'SORTBY_NULLS_FIRST') {
		result += ' NULLS FIRST';
	} else if (node.sortby_nulls === 'SORTBY_NULLS_LAST') {
		result += ' NULLS LAST';
	} else if (printer.explicitNullOrder) {
		result +=
			node.sortby_dir === 'SORTBY_DESC' ? ' NULLS FIRST' : ' NULLS LAST';
	}

	return result;
}

// ---------------------------------------------------------------------------
// WindowDef
// ---------------------------------------------------------------------------

// PostgreSQL frameOptions bitmask constants (from parsenodes.h, PostgreSQL 17)
// Only emit a frame clause when FRAMEOPTION_NONDEFAULT is set.
const FRAMEOPTION_NONDEFAULT = 0x00001;
const FRAMEOPTION_RANGE = 0x00002;
const FRAMEOPTION_ROWS = 0x00004;
const FRAMEOPTION_GROUPS = 0x00008;
const FRAMEOPTION_BETWEEN = 0x00010;
const FRAMEOPTION_START_UNBOUNDED_PRECEDING = 0x00020;
const FRAMEOPTION_END_UNBOUNDED_PRECEDING = 0x00040;
const FRAMEOPTION_START_UNBOUNDED_FOLLOWING = 0x00080;
const FRAMEOPTION_END_UNBOUNDED_FOLLOWING = 0x00100;
const FRAMEOPTION_START_CURRENT_ROW = 0x00200;
const FRAMEOPTION_END_CURRENT_ROW = 0x00400;

function deparseFrameOptions(frameOptions: number): string {
	// Only emit a frame clause when the NONDEFAULT bit is set.
	// Implicit default frames (e.g. from row_number()) do not have this bit and
	// pgsql-deparser omits them — we do the same.
	if (!(frameOptions & FRAMEOPTION_NONDEFAULT)) {
		return '';
	}

	const parts: string[] = [];

	if (frameOptions & FRAMEOPTION_RANGE) {
		parts.push('RANGE');
	} else if (frameOptions & FRAMEOPTION_ROWS) {
		parts.push('ROWS');
	} else if (frameOptions & FRAMEOPTION_GROUPS) {
		parts.push('GROUPS');
	}

	if (frameOptions & FRAMEOPTION_BETWEEN) {
		parts.push('BETWEEN');
	}

	if (frameOptions & FRAMEOPTION_START_UNBOUNDED_PRECEDING) {
		parts.push('UNBOUNDED PRECEDING');
	} else if (frameOptions & FRAMEOPTION_START_CURRENT_ROW) {
		parts.push('CURRENT ROW');
	} else if (frameOptions & FRAMEOPTION_START_UNBOUNDED_FOLLOWING) {
		parts.push('UNBOUNDED FOLLOWING');
	}

	if (frameOptions & FRAMEOPTION_BETWEEN) {
		parts.push('AND');

		if (frameOptions & FRAMEOPTION_END_CURRENT_ROW) {
			parts.push('CURRENT ROW');
		} else if (frameOptions & FRAMEOPTION_END_UNBOUNDED_FOLLOWING) {
			parts.push('UNBOUNDED FOLLOWING');
		} else if (frameOptions & FRAMEOPTION_END_UNBOUNDED_PRECEDING) {
			parts.push('UNBOUNDED PRECEDING');
		}
	}

	return parts.join(' ');
}

function deparseWindowDef(node: WindowDef, printer: SqlPrinter): string {
	const parts: string[] = [];

	if (node.partitionClause && node.partitionClause.length > 0) {
		parts.push(
			`PARTITION BY ${node.partitionClause.map(printer.node).join(', ')}`,
		);
	}

	if (node.orderClause && node.orderClause.length > 0) {
		parts.push(`ORDER BY ${node.orderClause.map(printer.node).join(', ')}`);
	}

	if (node.frameOptions !== undefined && node.frameOptions !== 0) {
		const frame = deparseFrameOptions(node.frameOptions);
		if (frame) parts.push(frame);
	}

	return parts.join(' ');
}

// ---------------------------------------------------------------------------
// CTEs
// ---------------------------------------------------------------------------

function deparseCommonTableExpr(
	node: CommonTableExpr,
	printer: SqlPrinter,
): string {
	const rec = node as unknown as Record<string, unknown>;
	const cteName = String(rec.ctename ?? '');
	const ctequery = rec.ctequery as Node | undefined;
	const cteCols = node.aliascolnames;
	const cycleClause = rec.cycle_clause as CTECycleClause | undefined;

	let result = `${printer.identifier(cteName)} AS `;

	if (cteCols && cteCols.length > 0) {
		const cols = cteCols.map((c) => {
			const r = c as Record<string, unknown>;
			const k = Object.keys(r)[0]!;
			if (k === 'String') {
				return printer.identifier(
					String((r[k] as Record<string, unknown>).sval ?? ''),
				);
			}
			return printer.node(c);
		});
		result = `${printer.identifier(cteName)}(${cols.join(', ')}) AS `;
	}

	if (node.ctematerialized === 'CTEMaterializeAlways')
		result += 'MATERIALIZED ';
	else if (node.ctematerialized === 'CTEMaterializeNever')
		result += 'NOT MATERIALIZED ';

	result += `(${ctequery ? printer.node(ctequery) : ''})`;

	if (cycleClause) {
		result += ` ${deparseCTECycleClause(cycleClause, printer)}`;
	}

	return result;
}

function deparseWithClause(node: WithClause, printer: SqlPrinter): string {
	const anyRecursiveCte = (node.ctes ?? []).some(
		(cte) =>
			(cte as { CommonTableExpr?: CommonTableExpr }).CommonTableExpr
				?.cterecursive === true,
	);
	const recursive =
		node.recursive || anyRecursiveCte ? 'WITH RECURSIVE ' : 'WITH ';
	const ctes = (node.ctes ?? []).map(printer.node).join(', ');
	return `${recursive}${ctes}`;
}

function deparseCTECycleClause(
	node: CTECycleClause,
	printer: SqlPrinter,
): string {
	const rec = node as unknown as Record<string, unknown>;
	const colList = (rec.cycle_col_list ?? []) as Node[];
	const markColumn = String(rec.cycle_mark_column ?? '');
	const pathColumn = String(rec.cycle_path_column ?? '');

	const cols = colList
		.map((c) => {
			const r = c as Record<string, unknown>;
			const k = Object.keys(r)[0]!;
			if (k === 'String') {
				return printer.identifier(
					String((r[k] as Record<string, unknown>).sval ?? ''),
				);
			}
			return printer.node(c);
		})
		.join(', ');

	return `CYCLE ${cols} SET ${printer.identifier(markColumn)} USING ${printer.identifier(pathColumn)}`;
}

// ---------------------------------------------------------------------------
// SelectStmt
// ---------------------------------------------------------------------------

/**
 * A set-operation operand is parenthesised when it is itself a set operation
 * or carries a clause that would otherwise bind to the enclosing operation.
 * No re-association: `A UNION ALL (B UNION C)` keeps its grouping.
 */
function setOperandNeedsParentheses(node: SelectStmt): boolean {
	const op = (node as { op?: string }).op;
	return (
		(op !== undefined && op !== 'SETOP_NONE') || setOperandHasLocalClauses(node)
	);
}

function setOperandHasLocalClauses(node: SelectStmt): boolean {
	return (
		(node.sortClause?.length ?? 0) > 0 ||
		Boolean(node.limitCount) ||
		Boolean(node.limitOffset) ||
		(node.lockingClause?.length ?? 0) > 0 ||
		Boolean(node.withClause)
	);
}

function isPlainUnionAll(node: SelectStmt): boolean {
	return (
		node.op === 'SETOP_UNION' &&
		node.all === true &&
		!setOperandHasLocalClauses(node)
	);
}

function deparseSetOperand(
	node: SelectStmt,
	printer: SqlPrinter,
	flatten: boolean,
): string {
	const sql = deparseSelectStmt(node, printer);
	return !flatten && setOperandNeedsParentheses(node) ? `(${sql})` : sql;
}

function deparseSelectStmt(node: SelectStmt, printer: SqlPrinter): string {
	const rec = node as unknown as Record<string, unknown>;
	const op = rec.op as string | undefined;

	// UNION / INTERSECT / EXCEPT
	if (op && op !== 'SETOP_NONE') {
		const larg = rec.larg as SelectStmt | undefined;
		const rarg = rec.rarg as SelectStmt | undefined;
		const all = rec.all as boolean | undefined;
		const left = larg
			? deparseSetOperand(
					larg,
					printer,
					printer.leftAssociatedSets === true &&
						!setOperandHasLocalClauses(larg),
				)
			: '';
		const right = rarg
			? deparseSetOperand(
					rarg,
					printer,
					printer.leftAssociatedSets === true &&
						op === 'SETOP_UNION' &&
						all === true &&
						isPlainUnionAll(rarg),
				)
			: '';
		let setOp: string;
		switch (op) {
			case 'SETOP_UNION':
				setOp = all ? 'UNION ALL' : 'UNION';
				break;
			case 'SETOP_INTERSECT':
				setOp = all ? 'INTERSECT ALL' : 'INTERSECT';
				break;
			case 'SETOP_EXCEPT':
				setOp = all ? 'EXCEPT ALL' : 'EXCEPT';
				break;
			default:
				setOp = op;
		}
		const setWith = rec.withClause as WithClause | undefined;
		const tail: string[] = [];
		const setSort = node.sortClause ?? [];
		if (setSort.length > 0)
			tail.push(`ORDER BY ${setSort.map(printer.node).join(', ')}`);
		if (node.limitCount) tail.push(`LIMIT ${printer.node(node.limitCount)}`);
		else if (node.limitOffset && printer.offsetWithoutLimit)
			tail.push(printer.offsetWithoutLimit);
		if (node.limitOffset) tail.push(`OFFSET ${printer.node(node.limitOffset)}`);
		const body = [`${left} ${setOp} ${right}`, ...tail].join(' ');
		return setWith ? `${deparseWithClause(setWith, printer)} ${body}` : body;
	}

	// VALUES clause
	const valuesLists = rec.valuesLists as Node[] | undefined;
	if (valuesLists && valuesLists.length > 0) {
		const rows = valuesLists.map((row) => {
			const rowRec = row as Record<string, unknown>;
			const items = (rowRec.List as { items: Node[] } | undefined)?.items ?? [];
			return `(${items.map(printer.node).join(', ')})`;
		});
		return `VALUES ${rows.join(', ')}`;
	}

	const parts: string[] = [];

	// WITH clause
	const withClause = rec.withClause as WithClause | undefined;
	if (withClause) {
		parts.push(deparseWithClause(withClause, printer));
	}

	// SELECT [DISTINCT]
	const distinctClause = rec.distinctClause as Node[] | undefined;
	let selectKeyword = 'SELECT';
	if (distinctClause !== undefined) {
		if (Array.isArray(distinctClause) && distinctClause.length > 0) {
			const cols = distinctClause.map(printer.node).join(', ');
			selectKeyword = `SELECT DISTINCT ON (${cols})`;
		} else {
			selectKeyword = 'SELECT DISTINCT';
		}
	}
	parts.push(selectKeyword);

	// Target list
	const targetList = node.targetList ?? [];
	if (targetList.length > 0) {
		parts.push(targetList.map(printer.node).join(', '));
	}

	// FROM clause
	const fromClause = node.fromClause ?? [];
	if (fromClause.length > 0) {
		parts.push(`FROM ${fromClause.map(printer.node).join(', ')}`);
	}

	// WHERE
	if (node.whereClause) {
		parts.push(`WHERE ${printer.node(node.whereClause)}`);
	}

	// GROUP BY
	const groupClause = node.groupClause ?? [];
	if (groupClause.length > 0) {
		parts.push(`GROUP BY ${groupClause.map(printer.node).join(', ')}`);
	}

	// HAVING
	if (node.havingClause) {
		parts.push(`HAVING ${printer.node(node.havingClause)}`);
	}

	// ORDER BY
	const sortClause = node.sortClause ?? [];
	if (sortClause.length > 0) {
		parts.push(`ORDER BY ${sortClause.map(printer.node).join(', ')}`);
	}

	// LIMIT
	if (node.limitCount) {
		parts.push(`LIMIT ${printer.node(node.limitCount)}`);
	} else if (node.limitOffset && printer.offsetWithoutLimit) {
		parts.push(printer.offsetWithoutLimit);
	}

	// OFFSET
	if (node.limitOffset) {
		parts.push(`OFFSET ${printer.node(node.limitOffset)}`);
	}

	// FOR UPDATE / SHARE locking clause
	const lockingClause = node.lockingClause ?? [];
	for (const lc of lockingClause) {
		parts.push(printer.node(lc));
	}

	return parts.join(' ');
}

// ---------------------------------------------------------------------------
// InsertStmt
// ---------------------------------------------------------------------------

function deparseInsertStmt(node: InsertStmt, printer: SqlPrinter): string {
	const parts: string[] = node.withClause
		? [deparseWithClause(node.withClause, printer), 'INSERT INTO']
		: ['INSERT INTO'];

	if (node.relation) {
		parts.push(deparseRangeVar(node.relation, printer));
	}

	if (node.cols && node.cols.length > 0) {
		const cols = node.cols.map((c) => {
			const r = c as Record<string, unknown>;
			// Format 1: { ResTarget: { name: "col" } }  (ast-helpers.ts)
			if ('ResTarget' in r) {
				const rt = r.ResTarget as ResTarget | undefined;
				return printer.identifier(rt?.name ?? '');
			}
			// Format 2: { String: { sval: "col" } }  (upsert.ts)
			if ('String' in r) {
				const s = r.String as Record<string, unknown> | undefined;
				return printer.identifier(String(s?.sval ?? ''));
			}
			return printer.node(c);
		});
		parts.push(`(${cols.join(', ')})`);
	}

	if (node.override && node.override !== 'OVERRIDING_NOT_SET') {
		if (node.override === 'OVERRIDING_SYSTEM_VALUE') {
			parts.push('OVERRIDING SYSTEM VALUE');
		} else if (node.override === 'OVERRIDING_USER_VALUE') {
			parts.push('OVERRIDING USER VALUE');
		}
	}

	if (node.selectStmt) {
		parts.push(printer.node(node.selectStmt));
	}

	if (node.onConflictClause) {
		parts.push(
			`ON CONFLICT ${deparseOnConflictClause(node.onConflictClause, printer)}`,
		);
	}

	const returningExprs = node.returningClause?.exprs ?? [];
	if (returningExprs.length > 0) {
		parts.push(`RETURNING ${returningExprs.map(printer.node).join(', ')}`);
	}

	return parts.join(' ');
}

// ---------------------------------------------------------------------------
// UpdateStmt
// ---------------------------------------------------------------------------

function deparseUpdateStmt(node: UpdateStmt, printer: SqlPrinter): string {
	const parts: string[] = node.withClause
		? [deparseWithClause(node.withClause, printer), 'UPDATE']
		: ['UPDATE'];

	if (node.relation) {
		parts.push(deparseRangeVar(node.relation, printer));
	}

	const setItems = (node.targetList ?? []).map((t) => {
		const rt = (t as Record<string, unknown>).ResTarget as
			| ResTarget
			| undefined;
		const name = rt?.name ?? '';
		const val = rt?.val ? printer.node(rt.val) : '';
		return `${printer.identifier(name)} = ${val}`;
	});
	parts.push(`SET ${setItems.join(',')}`);

	const fromClause = node.fromClause ?? [];
	if (fromClause.length > 0) {
		parts.push(`FROM ${fromClause.map(printer.node).join(', ')}`);
	}

	if (node.whereClause) {
		parts.push(`WHERE ${printer.node(node.whereClause)}`);
	}

	const returningExprs = node.returningClause?.exprs ?? [];
	if (returningExprs.length > 0) {
		parts.push(`RETURNING ${returningExprs.map(printer.node).join(', ')}`);
	}

	return parts.join(' ');
}

// ---------------------------------------------------------------------------
// DeleteStmt
// ---------------------------------------------------------------------------

function deparseDeleteStmt(node: DeleteStmt, printer: SqlPrinter): string {
	const parts: string[] = node.withClause
		? [deparseWithClause(node.withClause, printer), 'DELETE FROM']
		: ['DELETE FROM'];

	if (node.relation) {
		parts.push(deparseRangeVar(node.relation, printer));
	}

	const usingClause = (node as unknown as Record<string, unknown>)
		.usingClause as Node[] | undefined;
	if (usingClause && usingClause.length > 0) {
		parts.push(`USING ${usingClause.map(printer.node).join(', ')}`);
	}

	if (node.whereClause) {
		parts.push(`WHERE ${printer.node(node.whereClause)}`);
	}

	const returningExprs = node.returningClause?.exprs ?? [];
	if (returningExprs.length > 0) {
		parts.push(`RETURNING ${returningExprs.map(printer.node).join(', ')}`);
	}

	return parts.join(' ');
}

// ---------------------------------------------------------------------------
// OnConflictClause
// ---------------------------------------------------------------------------

function deparseOnConflictClause(
	node: OnConflictClause,
	printer: SqlPrinter,
): string {
	const parts: string[] = [];

	if (node.infer) {
		parts.push(deparseInferClause(node.infer, printer));
	}

	if (node.action === 'ONCONFLICT_NOTHING') {
		parts.push('DO NOTHING');
	} else if (node.action === 'ONCONFLICT_UPDATE') {
		const setItems = (node.targetList ?? []).map((t) => {
			const rt = (t as Record<string, unknown>).ResTarget as
				| ResTarget
				| undefined;
			const name = rt?.name ?? '';
			const val = rt?.val ? printer.node(rt.val) : '';
			return `${printer.identifier(name)} = ${val}`;
		});
		parts.push(`DO UPDATE SET ${setItems.join(', ')}`);

		if (node.whereClause) {
			parts.push(`WHERE ${printer.node(node.whereClause)}`);
		}
	}

	return parts.join(' ');
}

// ---------------------------------------------------------------------------
// InferClause
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
function deparseInferClause(node: InferClause, printer: SqlPrinter): string {
	if (node.conname) {
		return `ON CONSTRAINT ${printer.identifier(node.conname)}`;
	}
	const indexElems = node.indexElems ?? [];
	let result = '';
	if (indexElems.length > 0) {
		const cols = indexElems.map((e) => {
			const ie = (e as Record<string, unknown>).IndexElem as
				| IndexElem
				| undefined;
			return ie ? deparseIndexElem(ie, printer) : printer.node(e);
		});
		result = `(${cols.join(', ')})`;
	}
	// Partial-index predicate for ON CONFLICT: emit WHERE <expr> after the column list.
	// e.g. ON CONFLICT (col) WHERE active = true DO UPDATE ...
	if (node.whereClause) {
		const where = printer.node(node.whereClause as Node);
		result = result ? `${result} WHERE ${where}` : `WHERE ${where}`;
	}
	return result;
}

// ---------------------------------------------------------------------------
// IndexElem
// ---------------------------------------------------------------------------

function deparseIndexElem(node: IndexElem, printer: SqlPrinter): string {
	if (node.name) {
		return printer.identifier(node.name);
	}
	if (node.expr) {
		return printer.node(node.expr);
	}
	return '';
}

// ---------------------------------------------------------------------------
// RangeFunction  (e.g. unnest(...) [WITH ORDINALITY] AS alias(col1, col2))
// ---------------------------------------------------------------------------

function deparseRangeFunction(
	node: Record<string, unknown>,
	printer: SqlPrinter,
): string {
	const functions = (node.functions ?? []) as Node[];
	const ordinality = node.ordinality as boolean | undefined;
	const alias = node.alias as Record<string, unknown> | undefined;

	// Each element in `functions` is a List node with [funcCall, defList?]
	const funcParts = functions.map((f) => {
		const fRec = f as Record<string, unknown>;
		if ('List' in fRec) {
			const items = (fRec.List as Record<string, unknown>).items as
				| Node[]
				| undefined;
			// First item is the function call, rest are def elements
			const funcNode = items?.[0];
			return funcNode ? printer.node(funcNode) : '';
		}
		return printer.node(f);
	});

	let result = funcParts.join(', ');

	if (ordinality) {
		result += ' WITH ORDINALITY';
	}

	const definitions = (node.coldeflist ?? []) as { ColumnDef: ColumnDef }[];
	if (definitions.length > 0) {
		const columns = definitions.map(
			({ ColumnDef: column }) =>
				`${printer.identifier(column.colname ?? '')} ${deparseTypeName(column.typeName!, printer)}`,
		);
		const name = alias ? printer.identifier(String(alias.aliasname ?? '')) : '';
		return `${result} AS ${name}(${columns.join(', ')})`;
	}

	if (alias) {
		const aliasname = String(alias.aliasname ?? '');
		result += ` AS ${printer.identifier(aliasname)}`;

		const colnames = (alias.colnames ?? []) as Node[];
		if (colnames.length > 0) {
			const cols = colnames.map((c) => {
				const cr = c as Record<string, unknown>;
				if ('String' in cr) {
					return printer.identifier(
						String((cr.String as Record<string, unknown>).sval ?? ''),
					);
				}
				return printer.node(c);
			});
			result += `(${cols.join(', ')})`;
		}
	}

	return result;
}

// ---------------------------------------------------------------------------
// RangeSubselect  (e.g. LATERAL (SELECT ...) AS alias)
// ---------------------------------------------------------------------------

function deparseRangeSubselect(
	node: Record<string, unknown>,
	printer: SqlPrinter,
): string {
	const lateral = node.lateral as boolean | undefined;
	const subquery = node.subquery as Node | undefined;
	const alias = node.alias as Record<string, unknown> | undefined;

	const prefix = lateral ? 'LATERAL ' : '';
	const subStr = subquery ? printer.node(subquery) : '';
	let result = `${prefix}(${subStr})`;

	if (alias) {
		const aliasname = String(alias.aliasname ?? '');
		result += ` AS ${printer.identifier(aliasname)}`;
	}

	return result;
}

// ---------------------------------------------------------------------------
// LockingClause
// ---------------------------------------------------------------------------

const LOCK_STRENGTH_MAP: Record<string, string> = {
	LCS_NONE: '',
	LCS_FORKEYSHARE: 'FOR KEY SHARE',
	LCS_FORSHARE: 'FOR SHARE',
	LCS_FORNOKEYUPDATE: 'FOR NO KEY UPDATE',
	LCS_FORUPDATE: 'FOR UPDATE',
};

const WAIT_POLICY_MAP: Record<string, string> = {
	LockWaitBlock: '',
	LockWaitSkip: 'SKIP LOCKED',
	LockWaitError: 'NOWAIT',
};

function deparseLockingClause(
	node: LockingClause,
	printer: SqlPrinter,
): string {
	const parts: string[] = [];

	const strength = node.strength
		? (LOCK_STRENGTH_MAP[node.strength] ?? '')
		: '';
	if (strength) parts.push(strength);

	const lockedRels = node.lockedRels ?? [];
	if (lockedRels.length > 0) {
		const tables = lockedRels.map(printer.node).join(', ');
		parts.push(`OF ${tables}`);
	}

	const waitPolicy = node.waitPolicy
		? (WAIT_POLICY_MAP[node.waitPolicy] ?? '')
		: '';
	if (waitPolicy) parts.push(waitPolicy);

	return parts.join(' ');
}

// ---------------------------------------------------------------------------
// ClosePortalStmt
// ---------------------------------------------------------------------------

function deparseClosePortalStmt(
	node: ClosePortalStmt,
	printer: SqlPrinter,
): string {
	const rec = node as unknown as Record<string, unknown>;
	const portalname = rec.portalname as string | undefined;
	if (portalname) {
		return `CLOSE ${printer.identifier(portalname)}`;
	}
	return 'CLOSE ALL';
}

// ---------------------------------------------------------------------------
// List (used in BETWEEN rexpr etc.)
// ---------------------------------------------------------------------------

function deparseListNode(
	node: { items?: Node[] },
	printer: SqlPrinter,
): string {
	return (node.items ?? []).map(printer.node).join(', ');
}

// ---------------------------------------------------------------------------
// A_ArrayExpr (ARRAY[...])
// ---------------------------------------------------------------------------

function deparseArrayExpr(node: A_ArrayExpr, printer: SqlPrinter): string {
	const elements = (node.elements ?? []).map(printer.node);
	return `ARRAY[${elements.join(', ')}]`;
}

// ---------------------------------------------------------------------------
// DeclareCursorStmt
// ---------------------------------------------------------------------------

function deparseDeclareCursorStmt(
	node: DeclareCursorStmt,
	printer: SqlPrinter,
): string {
	const rec = node as unknown as Record<string, unknown>;
	const portalname = String(rec.portalname ?? '');
	const query = rec.query as Node | undefined;
	const opts = (rec.options as number | undefined) ?? 0;

	const parts: string[] = ['DECLARE', printer.identifier(portalname)];

	if (opts & 0x0001) parts.push('BINARY');
	if (opts & 0x0002) parts.push('SCROLL');
	if (opts & 0x0004) parts.push('NO SCROLL');

	parts.push('CURSOR');

	if (opts & 0x0010) parts.push('WITH HOLD');

	parts.push('FOR');
	if (query) parts.push(printer.node(query));

	return parts.join(' ');
}

// ---------------------------------------------------------------------------
// FetchStmt
// ---------------------------------------------------------------------------

const FETCH_DIR_MAP: Record<string, string> = {
	FETCH_FORWARD: 'FORWARD',
	FETCH_BACKWARD: 'BACKWARD',
	FETCH_ABSOLUTE: 'ABSOLUTE',
	FETCH_RELATIVE: 'RELATIVE',
};

function deparseFetchStmt(node: FetchStmt, printer: SqlPrinter): string {
	const rec = node as unknown as Record<string, unknown>;
	const direction = String(rec.direction ?? '');
	const howMany = rec.howMany;
	const portalname = String(rec.portalname ?? '');

	// PostgreSQL uses LONG_MAX (9223372036854775807) as a sentinel for "ALL".
	// The pgsql-deparser library stores this as the float64 approximation 9223372036854776000.
	// Mirror the same sentinel check so the internal deparser matches the external one.
	const isAll = howMany === 9223372036854776000;

	const parts: string[] = ['FETCH'];
	const dir = FETCH_DIR_MAP[direction] ?? direction;

	switch (direction) {
		case 'FETCH_FORWARD':
			if (isAll) {
				parts.push('FORWARD', 'ALL');
			} else if (howMany !== undefined && howMany !== null) {
				parts.push(`${dir} ${String(howMany)}`);
			} else {
				parts.push(dir);
			}
			break;
		case 'FETCH_BACKWARD':
			if (isAll) {
				parts.push('BACKWARD', 'ALL');
			} else if (howMany !== undefined && howMany !== null) {
				parts.push(`${dir} ${String(howMany)}`);
			} else {
				parts.push(dir);
			}
			break;
		default:
			if (howMany !== undefined && howMany !== null) {
				parts.push(`${dir} ${String(howMany)}`);
			} else {
				parts.push(dir);
			}
	}

	parts.push(`FROM ${printer.identifier(portalname)}`);

	return parts.join(' ');
}
