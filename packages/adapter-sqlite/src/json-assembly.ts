import {
	type CompilerDialect,
	funcCall,
	queryLocal,
	sqlColumnRef,
} from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import type { ColumnIR } from '@dbsp/types';
import {
	type ColumnLookup,
	outputName,
	referenceFields,
} from './aggregate-read.js';
import { literalValue } from './computed-read.js';
import { sqliteJsonbFunctions } from './dialect.js';
import {
	classifySqliteColumn,
	type SqliteColumnType,
} from './values/column-type.js';
import { encodeDecimal } from './values/decimal.js';
import { encodeSqliteOperand } from './values/encode.js';

type Node = Parameters<CompilerDialect['render']>[0];
type Sort = Extract<Node, { SortBy: unknown }>['SortBy'];

const assemblies = new Map([
	[
		'json_build_array',
		{ result: 'json', native: 'json_array', aggregate: false, object: false },
	],
	[
		'jsonb_build_array',
		{ result: 'jsonb', native: 'json_array', aggregate: false, object: false },
	],
	[
		'json_build_object',
		{ result: 'json', native: 'json_object', aggregate: false, object: true },
	],
	[
		'jsonb_build_object',
		{ result: 'jsonb', native: 'json_object', aggregate: false, object: true },
	],
	[
		'json_agg',
		{
			result: 'json',
			native: 'json_group_array',
			aggregate: true,
			object: false,
		},
	],
	[
		'jsonb_agg',
		{
			result: 'jsonb',
			native: 'json_group_array',
			aggregate: true,
			object: false,
		},
	],
	[
		'json_object_agg',
		{
			result: 'json',
			native: 'json_group_object',
			aggregate: true,
			object: true,
		},
	],
	[
		'jsonb_object_agg',
		{
			result: 'jsonb',
			native: 'json_group_object',
			aggregate: true,
			object: true,
		},
	],
] as const);

type AssemblyName =
	typeof assemblies extends ReadonlyMap<infer Name, unknown> ? Name : never;

export function jsonAssembly(name: string | undefined) {
	return name === undefined
		? undefined
		: assemblies.get(
				name.toLowerCase().replace(/^pg_catalog\./, '') as AssemblyName,
			);
}

const sqlNull: Node = { A_Const: { isnull: true } };
const text = (value: string): Node => ({ A_Const: { sval: { sval: value } } });
const isNull = (value: Node): Node => ({
	NullTest: { arg: value, nulltesttype: 'IS_NULL' },
});

function refused(message: string): never {
	throw new InvalidOperationError('SQLite JSON assembly', message);
}

export function lowerSqliteJsonAssembly(
	node: Node | undefined,
	lookup: ColumnLookup,
	root: string,
	parameters: unknown[],
	orderKeys: (sort: Sort, declaration: ColumnIR) => Node[],
	extractionType: (node: Node) => 'jsonb' | 'text' | undefined,
	checkGrouped?: (name: string, qualifier?: string) => void,
):
	| { node: Node; output: string; result: 'json' | 'jsonb'; aggregate: boolean }
	| undefined {
	if (!node || !('FuncCall' in node)) return;
	const call = node.FuncCall;
	const name = call.funcname?.map(outputName).join('.').toLowerCase();
	const assembly = jsonAssembly(name);
	if (!name || !assembly) return;
	const args = call.args ?? [];
	if (
		call.agg_distinct ||
		call.agg_star ||
		call.over ||
		(!assembly.aggregate && (call.agg_filter || call.agg_order?.length)) ||
		(assembly.aggregate
			? args.length !== (assembly.object ? 2 : 1)
			: assembly.object && args.length % 2 !== 0)
	)
		refused(
			'Supply typed values and text object keys without DISTINCT or window modifiers.',
		);

	const reference = (arg: Node, grouped: boolean) => {
		const fields = referenceFields(arg);
		const name = outputName(fields?.at(-1));
		const qualifier = outputName(fields?.at(-2));
		if (name === undefined) return;
		if (grouped) checkGrouped?.(name, qualifier);
		const { column } = lookup(name, qualifier);
		return {
			node: sqlColumnRef(
				queryLocal(column.name),
				queryLocal(qualifier ?? root),
			),
			type: classifySqliteColumn(column),
			column,
		};
	};
	const value = (
		arg: Node,
	): { node: Node; type: SqliteColumnType | { kind: 'null' } } => {
		const declared = reference(arg, !assembly.aggregate);
		if (declared) return declared;
		if ('FuncCall' in arg) {
			const extracted = extractionType(arg);
			if (extracted) {
				let source = arg.FuncCall.args?.[0];
				while (source && 'FuncCall' in source && extractionType(source))
					source = source.FuncCall.args?.[0];
				if (source) reference(source, !assembly.aggregate);
				return { node: arg, type: { kind: extracted } };
			}
			const nested = lowerSqliteJsonAssembly(
				arg,
				lookup,
				root,
				parameters,
				orderKeys,
				extractionType,
				assembly.aggregate ? undefined : checkGrouped,
			);
			if (nested?.aggregate)
				refused('Select a JSON aggregate in its own output.');
			if (nested) return { node: nested.node, type: { kind: nested.result } };
		}
		const numericLiteral =
			'Float' in arg
				? arg.Float.fval
				: 'A_Const' in arg
					? arg.A_Const.fval?.fval
					: undefined;
		if (numericLiteral !== undefined) {
			const decimal = encodeDecimal(numericLiteral, undefined, undefined);
			if (decimal === undefined) refused('Use a finite decimal value.');
			return { node: text(decimal), type: { kind: 'decimal' } };
		}
		const cast = 'TypeCast' in arg ? arg.TypeCast : undefined;
		const bound = cast?.arg ?? arg;
		const position = 'ParamRef' in bound ? bound.ParamRef.number : undefined;
		const raw =
			position === undefined ? literalValue(bound) : parameters[position - 1];
		const declaredType = cast?.typeName?.names?.map(outputName).join('.');
		if (cast && (position === undefined || !declaredType))
			refused('Use a bound value inside a JSON assembly cast.');
		if (raw === null && !cast) return { node: bound, type: { kind: 'null' } };
		const inferred =
			typeof raw === 'boolean'
				? 'boolean'
				: typeof raw === 'string'
					? 'text'
					: typeof raw === 'bigint' ||
							(typeof raw === 'number' && Number.isSafeInteger(raw))
						? 'bigint'
						: undefined;
		const spelling = declaredType ?? inferred;
		if (!spelling) refused('Use a declared or explicitly cast JSON value.');
		const declaration = {
			name: 'JSON assembly value',
			type: 'text',
			originalDbType: spelling,
			nullable: true,
		} as const;
		const type = classifySqliteColumn(declaration);
		if (position !== undefined)
			parameters[position - 1] = encodeSqliteOperand(declaration, raw);
		else if (typeof raw === 'string') encodeSqliteOperand(declaration, raw);
		return { node: bound, type };
	};
	const rendered = args.map((arg, index) => {
		const item = value(arg);
		const { kind } = item.type;
		if (assembly.object && index % 2 === 0) {
			if (kind !== 'text' && kind !== 'null')
				refused('Use text JSON object keys.');
			return assembly.aggregate
				? funcCall('iif', [
						isNull(item.node),
						funcCall('json_object', [item.node, sqlNull]),
						item.node,
					])
				: item.node;
		}
		if (kind === 'text' || kind === 'integer' || kind === 'null')
			return item.node;
		if (kind === 'boolean') {
			return funcCall('json', [
				funcCall('iif', [
					isNull(item.node),
					sqlNull,
					funcCall('iif', [item.node, text('true'), text('false')]),
				]),
			]);
		}
		if (kind === 'jsonb' && assembly.result === 'json')
			return funcCall('json', [
				funcCall(sqliteJsonbFunctions.normalize, [item.node]),
			]);
		if (
			kind === 'decimal' ||
			kind === 'jsonb' ||
			(kind === 'json' && assembly.result === 'json')
		)
			return funcCall('json', [item.node]);
		return refused(
			'Use JSONB, text, an integer, a Boolean, a decimal or SQL NULL. Bind document data as JSONB to assemble a JSONB value.',
		);
	});
	const orderBy = call.agg_order?.flatMap((node) => {
		const sort = 'SortBy' in node ? node.SortBy : undefined;
		const input = sort?.node && reference(sort.node, false);
		if (!sort || !input)
			return refused('Order a JSON aggregate by declared columns.');
		return orderKeys({ ...sort, node: input.node }, input.column);
	});
	const native = funcCall(assembly.native, rendered, {
		...(orderBy?.length && { orderBy }),
		...(call.agg_filter && { filter: call.agg_filter }),
	});
	const result = assembly.aggregate
		? funcCall('nullif', [native, text(assembly.object ? '{}' : '[]')])
		: native;
	return {
		node: funcCall(
			assembly.result === 'jsonb' ? sqliteJsonbFunctions.normalize : 'json',
			[result],
		),
		output: name.replace(/^pg_catalog\./, ''),
		result: assembly.result,
		aggregate: assembly.aggregate,
	};
}
