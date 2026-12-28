import {
	booleanConstNode,
	type CompilerDialect,
	eqExpr,
	funcCall,
	notExpr,
	queryLocal,
	selectStmt,
	sqlColumnRef,
	sqlResTarget,
} from '@dbsp/adapter-pgsql/internal';

type Node = Parameters<CompilerDialect['render']>[0];
type Item = (field: 'key' | 'type' | 'value') => Node;
type ListOperator = '@>' | '<@' | '&&';

const sqlNull: Node = { A_Const: { isnull: true } };
const text = (value: string): Node => ({ A_Const: { sval: { sval: value } } });
const both = (...args: Node[]): Node => ({
	BoolExpr: { boolop: 'AND_EXPR', args },
});

export function isSqliteListOperator(value: string): value is ListOperator {
	return value === '@>' || value === '<@' || value === '&&';
}

function existsEach(
	input: Node,
	name: string,
	predicate: (item: Item) => Node,
): Node {
	return {
		SubLink: {
			subLinkType: 'EXISTS_SUBLINK',
			subselect: selectStmt({
				targetList: [sqlResTarget(booleanConstNode(true))],
				from: [
					{
						RangeFunction: {
							functions: [funcCall(['temp', 'json_each'], [input])],
							alias: { aliasname: name },
						},
					},
				],
				where: predicate((field) =>
					sqlColumnRef(queryLocal(field), queryLocal(name)),
				),
			}),
		},
	};
}

function when(condition: Node, result: Node, fallback: Node): Node {
	return {
		CaseExpr: {
			args: [{ CaseWhen: { expr: condition, result } }],
			defresult: fallback,
		},
	};
}

function isNull(node: Node): Node {
	return { NullTest: { arg: node, nulltesttype: 'IS_NULL' } };
}

function unlessNull(left: Node, right: Node, result: Node): Node {
	return funcCall('iif', [
		{ BoolExpr: { boolop: 'OR_EXPR', args: [isNull(left), isNull(right)] } },
		sqlNull,
		result,
	]);
}

function itemName(role: string, root: string | undefined): string {
	const name = `__dbsp_${role}`;
	return root?.toLowerCase() === name ? `${name}_` : name;
}

export function sqliteListPredicate(
	operator: ListOperator,
	left: Node,
	right: Node,
	root?: string,
): Node {
	const [source, request] = operator === '<@' ? [right, left] : [left, right];
	const matches = (wanted: Item) =>
		existsEach(source, itemName('list_item', root), (item) =>
			eqExpr(item('value'), wanted('value')),
		);
	const overlap = operator === '&&';
	const witness = existsEach(request, itemName('list_request', root), (item) =>
		overlap ? matches(item) : notExpr(matches(item)),
	);
	return unlessNull(left, right, overlap ? witness : notExpr(witness));
}

export function sqliteJsonbKeyPredicate(
	operator: '?' | '?|' | '?&',
	document: Node,
	keys: Node,
	root?: string,
	inlineJsonb = false,
): Node {
	if (inlineJsonb || 'FuncCall' in document) {
		// SQLite can inline named outputs and run the expression at each use.
		const source = itemName('document_source', root);
		const extracted = sqlColumnRef(queryLocal('document'), queryLocal(source));
		return {
			SubLink: {
				subLinkType: 'EXPR_SUBLINK',
				subselect: {
					SelectStmt: {
						withClause: {
							ctes: [
								{
									CommonTableExpr: {
										ctename: source,
										ctematerialized: 'CTEMaterializeAlways',
										ctequery: selectStmt({
											targetList: [
												sqlResTarget(document, queryLocal('document')),
											],
										}),
									},
								},
							],
						},
						targetList: [
							sqlResTarget(
								sqliteJsonbKeyPredicate(operator, extracted, keys, root),
							),
						],
						fromClause: [{ RangeVar: { relname: source } }],
					},
				},
			},
		};
	}
	const item = itemName('document_item', root);
	const isObject = eqExpr(funcCall('json_type', [document]), text('object'));
	const matches = (key: Node) =>
		when(
			isObject,
			existsEach(document, item, (entry) => eqExpr(entry('key'), key)),
			existsEach(document, item, (entry) =>
				both(eqExpr(entry('type'), text('text')), eqExpr(entry('value'), key)),
			),
		);
	if (operator === '?') return unlessNull(document, keys, matches(keys));
	const any = operator === '?|';
	const witness = existsEach(keys, itemName('document_key', root), (entry) =>
		both(
			eqExpr(entry('type'), text('text')),
			any ? matches(entry('value')) : notExpr(matches(entry('value'))),
		),
	);
	return unlessNull(document, keys, any ? witness : notExpr(witness));
}
