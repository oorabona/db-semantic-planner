import type { DatabaseSync } from 'node:sqlite';
import {
	andExpr,
	binaryExpr,
	type CompilerDialect,
	deparseSqlite,
	funcCall,
	integerNode,
	notExpr,
	queryLocal,
	selectStmt,
	sqlColumnRef,
	sqlResTarget,
	stringConstNode,
	typeCast,
} from '@dbsp/adapter-pgsql/internal';
import {
	exactDecimalOperand,
	fixedDecimalEqualityOperand,
	orderSqliteDecimal,
} from './decimal-read.js';
import { compareSqliteEnum, sqliteEnumRank } from './enum-read.js';
import {
	isSqliteListOperator,
	sqliteJsonbKeyPredicate,
	sqliteListPredicate,
} from './json-predicates.js';
import { prepareSqliteMetadata } from './metadata-statement.js';
import { foldSqliteIdentifier, isSqliteBooleanIdentifier } from './names.js';
import {
	calculateFloat,
	calculateInteger,
	floatValue,
} from './values/arithmetic.js';
import { classifySqliteColumn } from './values/column-type.js';
import {
	calculateDecimal,
	compareDecimal,
	decimalNullif,
} from './values/decimal.js';
import {
	registerSqliteDecimalAggregates,
	sqliteDecimalAggregates,
} from './values/decimal-aggregates.js';
import { encodeSqliteOperand, encodeSqliteValue } from './values/encode.js';
import { sourceSqliteModel, sqliteEnumType } from './values/enum.js';
import { registerSqliteFloatAggregates } from './values/float-aggregates.js';
import {
	registerSqliteIntegerAggregates,
	sqliteIntegerAggregates,
} from './values/integer-aggregates.js';
import { encodeJson, isWellFormedText } from './values/json.js';
import {
	containsSqliteJsonb,
	equalSqliteJsonb,
	extractSqliteJsonb,
	normalizeSqliteJsonb,
} from './values/jsonb-read.js';

type Node = Parameters<CompilerDialect['render']>[0];

const unicodeLowerName = 'dbsp_unicode_lower';
const scalarCardinalityError = 'dbsp_many_rows';
export const sqliteDecimalAtScale = 'dbsp_decimal_at_scale';
export const sqliteDecimalArithmetic = 'dbsp_decimal_arithmetic';
export const sqliteDecimalCompare = 'dbsp_decimal_compare';
export const sqliteDecimalNullif = 'dbsp_decimal_nullif';
export const sqliteInt32Result = 'dbsp_int32_result';
export const sqliteIntegerArithmetic = 'dbsp_integer_arithmetic';
export const sqliteFloatArithmetic = 'dbsp_float_arithmetic';
export const sqliteFloatValue = 'dbsp_float_value';
export const sqliteBatchAssignment = 'dbsp_batch_assignment';
export const sqliteStoredValue = 'dbsp_stored_value';
export const sqliteUniqueBatchKeys = 'dbsp_unique_batch_keys';
export const sqliteJsonbFunctions = {
	extract: 'dbsp_jsonb_extract',
	text: 'dbsp_jsonb_text',
	contains: 'dbsp_jsonb_contains',
	equal: 'dbsp_jsonb_equal',
	normalize: 'dbsp_jsonb_normalize',
} as const;

const exactIntegerFunctions = new Set<string>([
	sqliteBatchAssignment,
	sqliteInt32Result,
	sqliteIntegerArithmetic,
	sqliteFloatArithmetic,
	sqliteFloatValue,
]);

export function registerSqliteReadFunctions(database: DatabaseSync): void {
	const functions = {
		[scalarCardinalityError]: () => {
			throw Object.assign(
				new Error(
					'The scalar subquery returned more than one row. Filter it to one row, or use limit(1) with an order.',
				),
				{ code: '21000' },
			);
		},
		[unicodeLowerName]: (value: unknown) => {
			if (value === null) return null;
			if (typeof value !== 'string')
				throw new TypeError('SQLite case-insensitive LIKE requires text.');
			return value.toLowerCase();
		},
		[sqliteJsonbFunctions.extract]: (value: unknown, key: unknown) =>
			extractSqliteJsonb(value, key, false),
		[sqliteJsonbFunctions.text]: (value: unknown, key: unknown) =>
			extractSqliteJsonb(value, key, true),
		[sqliteJsonbFunctions.contains]: containsSqliteJsonb,
		[sqliteBatchAssignment]: (
			value: unknown,
			name: unknown,
			declaration: unknown,
			nullPolicy: unknown,
		) => {
			if (typeof name !== 'string' || typeof declaration !== 'string')
				throw new TypeError(
					'A SQLite batch assignment needs a column and type.',
				);
			if (nullPolicy === 'required' && value === null)
				throw new TypeError(
					`${name}: a required batch assignment cannot be NULL`,
				);
			return encodeSqliteValue(
				{
					name,
					type: 'string',
					originalDbType: declaration,
					nullable: true,
					...(nullPolicy === 'generated' && { autoIncrement: true }),
				},
				value,
			);
		},
		[sqliteStoredValue]: (
			value: unknown,
			name: unknown,
			declaration: unknown,
		) => {
			if (value === null) return null;
			const column = {
				name: String(name),
				type: 'string',
				originalDbType: String(declaration),
				nullable: true,
			} as const;
			let encoded: unknown;
			try {
				encoded = encodeSqliteValue(column, value);
			} catch {}
			if (typeof encoded !== 'string' || encoded !== value)
				throw new TypeError(
					`Invalid SQLite ${declaration} storage for "${name}".`,
				);
			return encoded;
		},
		[sqliteUniqueBatchKeys]: (count: unknown, keys: unknown) => {
			if (typeof count !== 'number' || typeof keys !== 'string')
				throw new TypeError(
					'The SQLite batch guard requires a count and conflict columns.',
				);
			if (count > 1)
				throw new Error(
					`SQLite upsert source repeats a conflict key (${keys}). Supply one row per key.`,
				);
			return 1;
		},
		[sqliteJsonbFunctions.equal]: equalSqliteJsonb,
		[sqliteJsonbFunctions.normalize]: normalizeSqliteJsonb,
		[sqliteInt32Result]: (value: unknown) => {
			if (value === null) return null;
			if (
				typeof value !== 'bigint' ||
				value < -2147483648n ||
				value > 2147483647n
			)
				throw new RangeError('integer out of range');
			return value;
		},
		[sqliteDecimalAtScale]: (value: unknown, declaration: unknown) => {
			if (typeof declaration !== 'string')
				throw new TypeError('A retained decimal needs a target declaration.');
			return encodeSqliteValue(
				{
					name: 'retained decimal',
					type: 'decimal',
					originalDbType: declaration,
					nullable: true,
				},
				value,
			);
		},
		[sqliteDecimalArithmetic]: calculateDecimal,
		[sqliteDecimalCompare]: compareDecimal,
		[sqliteDecimalNullif]: decimalNullif,
		[sqliteIntegerArithmetic]: calculateInteger,
		[sqliteFloatArithmetic]: calculateFloat,
		[sqliteFloatValue]: floatValue,
	};
	const registered = prepareSqliteMetadata(
		database,
		'PRAGMA function_list',
	).all();
	const signatures = [
		...Object.entries(functions).map(
			([functionName, callback]) => [functionName, callback.length] as const,
		),
		...Object.values(sqliteIntegerAggregates).map((name) => [name, 1] as const),
		...Object.values(sqliteDecimalAggregates).map((name) => [name, 1] as const),
	];
	for (const [functionName, arity] of signatures) {
		if (
			registered.some(
				({ name, narg }) =>
					typeof name === 'string' &&
					name.toLowerCase() === functionName &&
					(narg === arity || narg === -1),
			)
		) {
			throw new Error(
				`The borrowed database already defines ${functionName}().`,
			);
		}
	}
	for (const [functionName, callback] of Object.entries(functions)) {
		database.function(
			functionName,
			{
				deterministic: true,
				directOnly: true,
				...(exactIntegerFunctions.has(functionName) && {
					useBigIntArguments: true,
				}),
			},
			callback,
		);
	}
	registerSqliteIntegerAggregates(database);
	registerSqliteDecimalAggregates(database);
	registerSqliteFloatAggregates(database);
}

export function sqliteJsonbKey(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (
		typeof value !== 'string' &&
		typeof value !== 'number' &&
		typeof value !== 'bigint' &&
		typeof value !== 'boolean'
	) {
		throw new TypeError(
			'Use a text key or a literal integer to read a SQLite JSONB field.',
		);
	}
	const key = String(value);
	if (!isWellFormedText(key))
		throw new TypeError('Use a well-formed SQLite JSONB key without NUL.');
	return key;
}

export function sqliteJsonbTextKey(value: unknown): string | null {
	if (value !== null && value !== undefined && typeof value !== 'string')
		throw new TypeError('Use a text argument for SQLite JSONB key existence.');
	return sqliteJsonbKey(value);
}

export function sqliteJsonbOperand(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	const document = encodeJson(value, true);
	if (document === undefined)
		throw new TypeError(
			'Use valid JSONB data or JSON document text for this SQLite operand.',
		);
	return document;
}

function globLiteral(character: string): string {
	return character === '[' || character === '?' || character === '*'
		? `[${character}]`
		: character;
}

export function sqliteLikePattern(
	pattern: unknown,
	escapeCharacter: unknown,
	caseInsensitive: boolean,
): string | null {
	if (pattern === null || pattern === undefined || escapeCharacter === null)
		return null;
	if (typeof pattern !== 'string' || !isWellFormedText(pattern))
		throw new TypeError('SQLite LIKE requires well-formed text without NUL.');
	if (
		typeof escapeCharacter !== 'string' ||
		!isWellFormedText(escapeCharacter) ||
		[...escapeCharacter].length > 1
	)
		throw new TypeError(
			'Use one character or an empty string as the LIKE escape.',
		);

	const characters = pattern[Symbol.iterator]();
	let normalized = '';
	for (const character of characters) {
		if (character === escapeCharacter) {
			const escaped = characters.next().value;
			if (escaped === undefined)
				throw new TypeError('End the LIKE pattern with an escaped character.');
			normalized += `\\${escaped}`;
		} else {
			normalized += character === '\\' ? '\\\\' : character;
		}
	}

	const input = (caseInsensitive ? normalized.toLowerCase() : normalized)[
		Symbol.iterator
	]();
	let glob = '';
	for (const character of input) {
		if (character === '\\') glob += globLiteral(input.next().value ?? '');
		else if (character === '%') glob += '*';
		else if (character === '_') glob += '?';
		else glob += globLiteral(character);
	}
	return glob;
}

function includeJsonObject(pairs: Node[]): Node {
	// json_set takes the previous object plus these key/value arguments.
	const batchSize = 998;
	let result = funcCall('json_object', pairs.slice(0, batchSize));
	for (let offset = batchSize; offset < pairs.length; offset += batchSize) {
		const paths = pairs
			.slice(offset, offset + batchSize)
			.map((value, index) =>
				index % 2 === 0
					? binaryExpr(
							'||',
							stringConstNode('$.'),
							funcCall('json_quote', [value]),
						)
					: value,
			);
		result = funcCall('json_set', [result, ...paths]);
	}
	return result;
}

function typedIncludeCell(value: Node, storage: string, encoded: Node): Node {
	return {
		CaseExpr: {
			arg: funcCall('typeof', [value]),
			args: [
				{ CaseWhen: { expr: stringConstNode('null'), result: value } },
				{ CaseWhen: { expr: stringConstNode(storage), result: encoded } },
			],
			defresult: funcCall('json_array', []),
		},
	};
}

const lowerScalarSubquery: NonNullable<
	CompilerDialect['lowerScalarSubquery']
> = (statement, intent) => {
	if (
		intent.select?.type === 'aggregate' ||
		intent.limit === 0 ||
		intent.limit === 1
	)
		return statement;
	if (!('SelectStmt' in statement))
		throw new Error('A SQLite scalar body must select one named column.');
	const select = statement.SelectStmt;
	const targets = select.targetList;
	const node = targets?.length === 1 ? targets[0] : undefined;
	const target = node && 'ResTarget' in node ? node.ResTarget : undefined;
	const field =
		target?.val && 'ColumnRef' in target.val
			? target.val.ColumnRef.fields?.at(-1)
			: undefined;
	const name =
		target?.name ??
		(field && 'String' in field ? field.String.sval : undefined);
	if (!target?.val || !name)
		throw new Error('A SQLite scalar body must select one named column.');

	// SQLite can rename a Boolean label in a derived SELECT. The scalar guard
	// owns the label on this internal target, including for a physical column.
	const valueName = isSqliteBooleanIdentifier(name)
		? '__dbsp_scalar_value'
		: name;
	const body =
		valueName === name
			? statement
			: {
					SelectStmt: {
						...select,
						targetList: [sqlResTarget(target.val, queryLocal(valueName))],
					},
				};
	const value = sqlColumnRef(queryLocal(valueName));
	const cardinality =
		foldSqliteIdentifier(valueName) === '__dbsp_scalar_count'
			? '__dbsp_scalar_count_1'
			: '__dbsp_scalar_count';
	const capped = selectStmt({
		targetList: [sqlResTarget(value)],
		from: [{ RangeSubselect: { subquery: body } }],
		limit: integerNode(2),
	});
	const counted = selectStmt({
		targetList: [
			sqlResTarget(value),
			sqlResTarget(
				{
					FuncCall: {
						funcname: [{ String: { sval: 'count' } }],
						agg_star: true,
						over: {},
					},
				},
				queryLocal(cardinality),
			),
		],
		from: [{ RangeSubselect: { subquery: capped } }],
	});
	return selectStmt({
		targetList: [sqlResTarget(value)],
		from: [{ RangeSubselect: { subquery: counted } }],
		where: {
			CaseExpr: {
				args: [
					{
						CaseWhen: {
							expr: binaryExpr(
								'>',
								sqlColumnRef(queryLocal(cardinality)),
								integerNode(1),
							),
							result: funcCall(scalarCardinalityError),
						},
					},
				],
				defresult: integerNode(1),
			},
		},
	});
};

const notNull = (value: Node): Node => ({
	NullTest: { arg: value, nulltesttype: 'IS_NOT_NULL' },
});

// Reuse the trailing separator so an empty token only comes from an empty key.
const appendVisitedKey = (visited: Node, key: Node) =>
	binaryExpr(
		'||',
		binaryExpr('||', visited, funcCall('hex', [key])),
		stringConstNode('|'),
	);

function beginVisitedPath(key: Node): Node {
	const delimiter = stringConstNode('|');
	return {
		CaseExpr: {
			args: [
				{
					CaseWhen: {
						expr: notNull(key),
						result: appendVisitedKey(delimiter, key),
					},
				},
			],
			defresult: delimiter,
		},
	};
}

const sqliteIncludeOrder: NonNullable<CompilerDialect['includeJson']>['order'] =
	(sort, column) => {
		const { node } = sort.SortBy;
		const definition = sqliteEnumType(column);
		if (node && definition)
			return [
				{ SortBy: { ...sort.SortBy, node: sqliteEnumRank(node, definition) } },
			];
		return classifySqliteColumn(column).kind === 'decimal' && node
			? orderSqliteDecimal(sort.SortBy, node)
			: [sort];
	};

export const sqliteCompilerDialect: CompilerDialect = {
	lowerScalarSubquery,
	readModelIdentity: sourceSqliteModel,
	render: deparseSqlite,
	foldIdentifier: foldSqliteIdentifier,
	recursiveIncludeCycle: {
		hasUnstableOutputName: isSqliteBooleanIdentifier,
		seed(key, root) {
			return root
				? appendVisitedKey(beginVisitedPath(root), key)
				: beginVisitedPath(key);
		},
		append: appendVisitedKey,
		allows(visited, key) {
			return andExpr(
				notNull(key),
				binaryExpr(
					'=',
					funcCall('instr', [
						visited,
						appendVisitedKey(stringConstNode('|'), key),
					]),
					integerNode(0),
				),
			);
		},
	},
	includeJson: {
		object: includeJsonObject,
		embed: (value) => funcCall('json', [value]),
		aggregate: 'json_group_array',
		emptyArray: () => stringConstNode('[]'),
		order: sqliteIncludeOrder,
		encodeValue(value, column) {
			const kind = classifySqliteColumn(column);
			switch (kind.kind) {
				case 'integer':
					return typedIncludeCell(
						value,
						'integer',
						kind.bits === 64 ? typeCast(value, 'text') : value,
					);
				case 'boolean':
					return typedIncludeCell(value, 'integer', value);
				case 'float':
					return typedIncludeCell(value, 'real', value);
				case 'bytes':
				case 'vector':
					return typedIncludeCell(value, 'blob', funcCall('hex', [value]));
				default:
					return value;
			}
		},
	},
	includeFlat: {
		order: sqliteIncludeOrder,
		join(selection, alias, identity) {
			const source = selection.fromClause?.[0];
			const first = identity[0];
			if (!source || !('RangeVar' in source) || first === undefined)
				throw new Error('Flat includes require a declared target primary key.');
			return {
				JoinExpr: {
					jointype: 'JOIN_LEFT',
					rarg: {
						RangeVar: { ...source.RangeVar, alias: { aliasname: alias } },
					},
					quals: {
						SubLink: {
							subLinkType: 'ANY_SUBLINK',
							testexpr:
								identity.length === 1
									? first.outer
									: {
											RowExpr: {
												args: identity.map(({ outer }) => outer),
												row_format: 'COERCE_IMPLICIT_CAST',
											},
										},
							operName: [{ String: { sval: '=' } }],
							subselect: {
								SelectStmt: {
									...selection,
									targetList: identity.map(({ inner }) => sqlResTarget(inner)),
								},
							},
						},
					},
				},
			};
		},
	},
	encodeComparison: {
		parameter: encodeSqliteOperand,
		predicate: compareSqliteEnum,
		listPredicate(operator, left, column, value, bind) {
			if (
				!isSqliteListOperator(operator) ||
				classifySqliteColumn(column).kind !== 'list'
			)
				return;
			const qualifier =
				'ColumnRef' in left ? left.ColumnRef.fields?.at(-2) : undefined;
			return sqliteListPredicate(
				operator,
				left,
				bind(encodeSqliteOperand(column, value)),
				qualifier && 'String' in qualifier ? qualifier.String.sval : undefined,
			);
		},
	},
	emitRowLocks: false,
	compileDistinctOnAlias(column, targets) {
		if (
			!column.includes('.') &&
			targets.some(
				(target) => 'ResTarget' in target && target.ResTarget.name === column,
			)
		) {
			return sqlColumnRef(queryLocal(column));
		}
	},
	compileJsonOperator(operator, left, right, parameters) {
		if (operator === '?') {
			const bound = 'ParamRef' in right ? right.ParamRef.number : undefined;
			if (bound !== undefined)
				parameters[bound - 1] = sqliteJsonbTextKey(parameters[bound - 1]);
			const qualifier =
				'ColumnRef' in left ? left.ColumnRef.fields?.at(-2) : undefined;
			return sqliteJsonbKeyPredicate(
				operator,
				left,
				right,
				qualifier && 'String' in qualifier ? qualifier.String.sval : undefined,
			);
		}
		if (operator === '->' || operator === '->>') {
			const bound = 'ParamRef' in right ? right.ParamRef.number : undefined;
			if (bound !== undefined) {
				const index = bound - 1;
				parameters[index] = sqliteJsonbKey(parameters[index]);
			}
			return funcCall(
				operator === '->'
					? sqliteJsonbFunctions.extract
					: sqliteJsonbFunctions.text,
				[left, right],
			);
		}
		if (operator !== '@>') return;
		const operand = 'TypeCast' in right ? right.TypeCast.arg : right;
		if (!operand)
			throw new Error('SQLite JSONB containment requires a document.');
		const bound = 'ParamRef' in operand ? operand.ParamRef.number : undefined;
		if (bound !== undefined) {
			const index = bound - 1;
			parameters[index] = sqliteJsonbOperand(parameters[index]);
		}
		return funcCall(sqliteJsonbFunctions.contains, [left, operand]);
	},
	compileLike(
		left,
		pattern,
		{ caseInsensitive, escape: escapeCharacter = '\\' },
		bind,
	) {
		return funcCall('glob', [
			bind(sqliteLikePattern(pattern, escapeCharacter, caseInsensitive)),
			caseInsensitive ? funcCall(unicodeLowerName, [left]) : left,
		]);
	},
	compileMembership(left, column, values, negated, bind) {
		const type = classifySqliteColumn(column);
		const json = JSON.stringify(
			Array.from(values, (value) => {
				if (type.kind === 'decimal' && type.scale !== undefined) {
					const decimal = exactDecimalOperand(value ?? null);
					return decimal === null
						? null
						: fixedDecimalEqualityOperand(decimal, type.scale);
				}
				const encoded = encodeSqliteOperand(column, value ?? null);
				if (typeof encoded === 'bigint') return String(encoded);
				if (encoded instanceof Uint8Array)
					return Buffer.from(encoded).toString('hex');
				return encoded;
			}),
		);
		const sqlValue = sqlColumnRef(queryLocal('value'));
		const { kind } = type;
		let projectedValue = sqlValue;
		if (kind === 'integer' || kind === 'boolean')
			projectedValue = typeCast(sqlValue, 'integer');
		if (kind === 'bytes') projectedValue = funcCall('unhex', [sqlValue]);
		const membership: ReturnType<typeof funcCall> = {
			SubLink: {
				subLinkType: 'ANY_SUBLINK',
				testexpr: left,
				operName: [{ String: { sval: '=' } }],
				subselect: selectStmt({
					targetList: [sqlResTarget(projectedValue)],
					from: [
						{
							RangeFunction: {
								functions: [funcCall(['temp', 'json_each'], [bind(json)])],
							},
						},
					],
				}),
			},
		};
		return negated ? notExpr(membership) : membership;
	},
};
