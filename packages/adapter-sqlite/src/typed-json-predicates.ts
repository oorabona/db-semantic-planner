import {
	type CompilerDialect,
	funcCall,
	notExpr,
	queryLocal,
	sqlColumnRef,
} from '@dbsp/adapter-pgsql/internal';
import type { ColumnIR } from '@dbsp/types';
import { outputName, referenceFields } from './aggregate-read.js';
import {
	sqliteJsonbFunctions,
	sqliteJsonbOperand,
	sqliteJsonbTextKey,
} from './dialect.js';
import {
	jsonbKeyOperator,
	listCast,
	matchingLists,
	textListColumn,
} from './json-expressions.js';
import {
	isSqliteListOperator,
	sqliteJsonbKeyPredicate,
	sqliteListPredicate,
} from './json-predicates.js';
import { classifySqliteColumn } from './values/column-type.js';
import { encodeSqliteOperand } from './values/encode.js';

type Node = Parameters<CompilerDialect['render']>[0];

export function typedJsonPredicates(
	lookup: (field: string) => ColumnIR | undefined,
	root: string,
	isInlineJsonb?: (field: string) => boolean,
	resolvedColumn?: (
		node: Node,
	) =>
		| { readonly column: ColumnIR; readonly inlineJsonb?: boolean }
		| undefined,
): Pick<CompilerDialect, 'compileJsonOperator' | 'compileJsonFunction'> {
	const rootColumnName = (node: Node) => {
		const fields = referenceFields(node);
		const name = outputName(fields?.at(-1));
		const qualifier = outputName(fields?.at(-2));
		return name !== undefined && (qualifier === undefined || qualifier === root)
			? name
			: undefined;
	};
	const column = (node: Node) => {
		const resolved = resolvedColumn?.(node);
		if (resolved) return resolved.column;
		const name = rootColumnName(node);
		return name === undefined ? undefined : lookup(name);
	};
	const inlineJsonb = (node: Node) => {
		const resolved = resolvedColumn?.(node);
		if (resolved) return resolved.inlineJsonb === true;
		const name = rootColumnName(node);
		return name !== undefined && isInlineJsonb?.(name) === true;
	};
	const type = (node: Node) => {
		const declaration = column(node);
		return declaration && classifySqliteColumn(declaration);
	};
	const castName = (node: Node) =>
		'TypeCast' in node
			? node.TypeCast.typeName?.names
					?.map(outputName)
					.join('.')
					.toLowerCase()
					.replace(/^pg_catalog\./, '')
			: undefined;
	const argument = (node: Node) =>
		'TypeCast' in node ? node.TypeCast.arg : undefined;
	const extract = (node: Node) =>
		'FuncCall' in node &&
		outputName(node.FuncCall.funcname?.[0]) === sqliteJsonbFunctions.extract;
	const qualify = (node: Node): Node => {
		const fields = referenceFields(node);
		const name = outputName(fields?.[0]);
		if (fields?.length === 1 && name !== undefined)
			return sqlColumnRef(queryLocal(name), queryLocal(root));
		if ('FuncCall' in node && extract(node) && node.FuncCall.args?.[0]) {
			const [source, ...keys] = node.FuncCall.args;
			return {
				FuncCall: { ...node.FuncCall, args: [qualify(source), ...keys] },
			};
		}
		return node;
	};
	const bound = (
		node: Node | undefined,
		parameters: unknown[],
		encode: (value: unknown) => unknown,
	) => {
		const position = node && 'ParamRef' in node && node.ParamRef.number;
		if (!position) return;
		parameters[position - 1] = encode(parameters[position - 1]);
		return node;
	};
	const document = (node: Node, parameters: unknown[]) =>
		castName(node) === 'jsonb'
			? bound(argument(node), parameters, sqliteJsonbOperand)
			: extract(node) || type(node)?.kind === 'jsonb'
				? qualify(node)
				: undefined;
	return {
		compileJsonOperator(operator, left, right, parameters) {
			if (operator === '?' && inlineJsonb(left)) {
				const key = bound(right, parameters, sqliteJsonbTextKey);
				return sqliteJsonbKeyPredicate(
					operator,
					qualify(left),
					key ?? right,
					root,
					true,
				);
			}
			if (isSqliteListOperator(operator)) {
				const declaration = column(left);
				if (!declaration) return;
				const leftType = classifySqliteColumn(declaration);
				if (leftType.kind !== 'list') return;
				const cast = castName(right);
				const rightType = cast === undefined ? type(right) : listCast(cast);
				if (!matchingLists(leftType, rightType)) return;
				const request =
					cast === undefined
						? qualify(right)
						: bound(argument(right), parameters, (value) =>
								encodeSqliteOperand(declaration, value),
							);
				if (request)
					return sqliteListPredicate(operator, qualify(left), request, root);
				return;
			}
			if (operator !== '=' && operator !== '<>' && operator !== '!=') return;
			const source = document(left, parameters);
			if (!source) return;
			const operand = document(right, parameters);
			if (!operand) return;
			const argumentsByCache =
				'ParamRef' in source && !('ParamRef' in operand)
					? [operand, source]
					: [source, operand];
			const equal = funcCall(sqliteJsonbFunctions.equal, argumentsByCache);
			return operator === '=' ? equal : notExpr(equal);
		},
		compileJsonFunction(name, args, parameters) {
			const operator = jsonbKeyOperator(name);
			const [source, keys] = args;
			if (!operator || !source || !keys || args.length !== 2) return;
			const json = document(source, parameters);
			if (!json) return;
			const encoded = bound(
				keys,
				parameters,
				operator === '?'
					? sqliteJsonbTextKey
					: (value) => encodeSqliteOperand(textListColumn, value),
			);
			return sqliteJsonbKeyPredicate(
				operator,
				json,
				encoded ?? qualify(keys),
				root,
				inlineJsonb(source),
			);
		},
	};
}
