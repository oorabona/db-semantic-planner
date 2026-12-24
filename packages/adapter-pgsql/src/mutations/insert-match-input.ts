import type { CompiledQuery } from '@dbsp/types';
import { preventCompiledQueryRebuild } from '@dbsp/types/adapter-sdk';
import type { InsertStmt, Node, OnConflictClause } from '@pgsql/types';
import {
	binaryExpr,
	booleanConstNode,
	coalesceExpr,
	funcCall,
	integerNode,
	joinExpr,
	leftJoin,
	notExpr,
	nullConstNode,
	selectStmt,
	sortBy,
	sqlColumnRef,
	sqlInsertStmt,
	sqlRangeAlias,
	sqlRangeVar,
	sqlResTarget,
	stringConstNode,
	typeCast,
} from '../ast-helpers.js';
import { quoteTypeSchemaIdentifier } from '../db-type.js';
import { bindParameter } from '../handlers/expression/param-value.js';
import type { CompilerState } from '../handlers/types.js';
import { queryLocal, type SqlIdentifier } from '../sql-identifier.js';
import { commonTableExpression } from '../statement-ast.js';
import { unnestRange } from '../unnest-range.js';

type MatchInputResult = {
	readonly ordinal: string;
	readonly presence: string;
	readonly length: number;
	readonly allowSkipped: boolean;
};

const matchInputResults = new WeakMap<CompiledQuery, MatchInputResult>();

export function recordMatchInputResult(
	query: CompiledQuery,
	result: MatchInputResult,
): void {
	matchInputResults.set(query, result);
	preventCompiledQueryRebuild(
		query,
		'returning({ matchInput }): recompile the mutation instead of rebuilding its compiled query',
	);
}

export function matchInputResultFor(
	query: CompiledQuery,
): MatchInputResult | undefined {
	return matchInputResults.get(query);
}

export function requireMatchInputArrayTerminal(query: CompiledQuery): void {
	if (matchInputResultFor(query) !== undefined)
		throw new Error(
			'returning({ matchInput }): use execute() or executeWithMeta() for the complete result',
		);
}

export function decodeMatchInput(
	rows: readonly unknown[][],
	{ length, allowSkipped }: MatchInputResult,
): { rows: (unknown[] | null)[]; rowCount: number } {
	if (rows.length !== length)
		throw new Error(
			`returning({ matchInput }): expected ${length} result rows, received ${rows.length}`,
		);
	const aligned = new Array<unknown[] | null>(length);
	let rowCount = 0;
	// The wrapper emits the two alignment columns before the public targets.
	for (const [inputOrdinal, inserted, ...row] of rows) {
		const position =
			typeof inputOrdinal === 'number' ||
			typeof inputOrdinal === 'bigint' ||
			(typeof inputOrdinal === 'string' && /^[0-9]+$/.test(inputOrdinal))
				? Number(inputOrdinal)
				: NaN;
		if (!Number.isInteger(position) || position < 1 || position > length)
			throw new Error('returning({ matchInput }): invalid input ordinal');
		if (aligned[position - 1] !== undefined)
			throw new Error('returning({ matchInput }): repeated input ordinal');
		// PostgreSQL's own text when the result is received unparsed.
		const present = inserted === true || inserted === 't';
		if (!present && inserted !== false && inserted !== 'f')
			throw new Error('returning({ matchInput }): invalid insert presence');
		if (!present && !allowSkipped)
			throw new Error('returning({ matchInput }): missing inserted row');
		aligned[position - 1] = present ? row : null;
		if (present) rowCount++;
	}
	return { rows: aligned, rowCount };
}

function catalogOperator(operator: string, left: Node, right: Node): Node {
	return binaryExpr(['pg_catalog', operator], left, right);
}

function catalogCount(): Node {
	return funcCall(['pg_catalog', 'count'], [], { star: true });
}

function requireArrayNulls(prefix: string): Node {
	const setting = funcCall(
		['pg_catalog', 'current_setting'],
		[stringConstNode('array_nulls')],
	);
	const failure = typeCast(
		funcCall(
			['pg_catalog', 'concat'],
			[
				stringConstNode(
					`${prefix}returning({ matchInput }) requires array_nulls=on for SQL NULL cells`,
				),
			],
		),
		'pg_catalog.int4',
	);
	return {
		CaseExpr: {
			args: [
				{
					CaseWhen: {
						expr: catalogOperator('=', setting, stringConstNode('on')),
						result: booleanConstNode(true),
					},
				},
			],
			defresult: catalogOperator('=', failure, integerNode(0)),
		},
	};
}

type MatchInputColumn = {
	readonly column: SqlIdentifier;
	readonly values: readonly unknown[];
	readonly elementType: string;
};

function bindMatchInputColumn(
	{ values, elementType }: MatchInputColumn,
	state: CompilerState,
): { array: Node; positions?: Node } {
	const bindValues = (payload: readonly unknown[]) =>
		typeCast(bindParameter(payload, state), elementType, true);
	if (!values.includes(null)) return { array: bindValues(values) };

	const payload: unknown[] = [];
	const positions: number[] = [];
	for (const [index, value] of values.entries()) {
		if (value === null) continue;
		payload.push(value);
		positions.push(index + 1);
	}
	return {
		array: bindValues(payload),
		positions: typeCast(
			bindParameter(positions, state),
			'pg_catalog.int4',
			true,
		),
	};
}

function fullOrdinals(length: number): Node {
	return funcCall(
		['pg_catalog', 'generate_series'],
		[
			typeCast(integerNode(1), 'bigint'),
			typeCast(integerNode(length), 'bigint'),
		],
	);
}

function restoreNullableArray(
	column: { name: SqlIdentifier; array: Node; elementType: string },
	positions: Node,
	ordinal: SqlIdentifier,
	fullPositions: SqlIdentifier,
	packed: SqlIdentifier,
	length: number,
): Node {
	const series = {
		RangeSubselect: {
			subquery: selectStmt({
				targetList: [sqlResTarget(fullOrdinals(length), ordinal)],
			}),
			alias: sqlRangeAlias(fullPositions),
		},
	};
	const available = unnestRange(packed, [
		{ name: column.name, array: column.array },
		{ name: ordinal, array: positions },
	]);
	const inputOrdinal = sqlColumnRef(ordinal, fullPositions);
	const packedOrdinal = sqlColumnRef(ordinal, packed);
	const value: Node = {
		CaseExpr: {
			args: [
				{
					CaseWhen: {
						expr: isNull(packedOrdinal),
						// PostgreSQL checks domain constraints when it converts the NULL.
						result: typeCast(nullConstNode(), column.elementType),
					},
				},
			],
			defresult: sqlColumnRef(column.name, packed),
		},
	};
	return {
		SubLink: {
			subLinkType: 'ARRAY_SUBLINK',
			subselect: selectStmt({
				targetList: [sqlResTarget(value)],
				from: [
					leftJoin(
						series,
						available,
						catalogOperator('=', inputOrdinal, packedOrdinal),
					),
				],
				orderBy: [sortBy(inputOrdinal)],
			}),
		},
	};
}

function localNames(taken: readonly string[]) {
	const used = new Set(taken);
	return (stem: string): SqlIdentifier => {
		const base = `dbsp_${stem}`;
		let name = base;
		for (let suffix = 1; used.has(name); suffix++) name = `${base}${suffix}`;
		used.add(name);
		return queryLocal(name);
	};
}

function subquery(select: Node): Node {
	return { SubLink: { subLinkType: 'EXPR_SUBLINK', subselect: select } };
}

function isNull(arg: Node, negated = false): Node {
	return {
		NullTest: { arg, nulltesttype: negated ? 'IS_NOT_NULL' : 'IS_NULL' },
	};
}

function countRows(source: SqlIdentifier, where?: Node): Node {
	return subquery(
		selectStmt({
			targetList: [sqlResTarget(catalogCount())],
			from: [sqlRangeVar(source)],
			...(where !== undefined && { where }),
		}),
	);
}

function countRepeatedKeys(
	source: SqlIdentifier,
	key: SqlIdentifier,
	alias: SqlIdentifier,
): Node {
	const repeated = selectStmt({
		targetList: [sqlResTarget(integerNode(1))],
		from: [sqlRangeVar(source)],
		groupBy: [sqlColumnRef(key)],
		having: catalogOperator('>', catalogCount(), integerNode(1)),
	});
	return subquery(
		selectStmt({
			targetList: [sqlResTarget(catalogCount())],
			from: [
				{ RangeSubselect: { subquery: repeated, alias: { aliasname: alias } } },
			],
		}),
	);
}

function matchCheck(prefix: string, failures: readonly [Node, string][]): Node {
	// CASE fixes the diagnostic order. The count makes the error text dynamic,
	// so PostgreSQL only evaluates the failing cast in the selected branch.
	const args = failures.map(([count, message]) => ({
		CaseWhen: {
			expr: catalogOperator('>', count, integerNode(0)),
			result: typeCast(
				funcCall(
					['pg_catalog', 'concat'],
					[
						stringConstNode(prefix),
						structuredClone(count),
						stringConstNode(message),
					],
				),
				'pg_catalog.int4',
			),
		},
	}));
	return isNull(
		subquery(
			selectStmt({ targetList: [sqlResTarget({ CaseExpr: { args } })] }),
		),
	);
}

type MatchInputStatement = {
	readonly table: SqlIdentifier;
	readonly logicalTable: string;
	readonly schema?: SqlIdentifier;
	readonly key: SqlIdentifier;
	readonly override: boolean;
	readonly columns: readonly MatchInputColumn[];
	readonly length: number;
	readonly returning: readonly { label: string; value: Node }[];
	readonly physicalColumns: readonly SqlIdentifier[];
	readonly conflict?: OnConflictClause;
};

export function buildMatchInputStatement(
	input: MatchInputStatement,
	state: CompilerState,
): { ast: Node; ordinal: string; presence: string } {
	const name = localNames([
		input.table,
		...input.physicalColumns,
		...input.returning.map(({ label }) => label),
	]);
	const reservation = name('reserved');
	const inserted = name('inserted');
	const matched = name('matched');
	const batch = name('input');
	const ordinal = name('ord');
	const reservedKey = name('key');
	const returnedKey = name('returned_key');
	const presence = name('inserted_row');
	const sequenceResult = name('sequence');
	const sequence = name('sequence_name');
	const columns = input.columns.map((column, i) => ({
		column: column.column,
		elementType: column.elementType,
		...bindMatchInputColumn(column, state),
		name: name(`c${i}`),
	}));
	const returning = input.returning.map((item, i) => ({
		...item,
		name: name(`r${i}`),
	}));
	const operation = input.conflict === undefined ? 'insert' : 'upsert';
	const prefix = `${operation} on ${input.logicalTable}: `;

	const source = columns.some(({ positions }) => positions !== undefined)
		? ({
				RangeSubselect: {
					subquery: selectStmt({
						targetList: [
							...columns.map((column, i) =>
								sqlResTarget(
									funcCall(
										['pg_catalog', 'unnest'],
										[
											column.positions === undefined
												? column.array
												: restoreNullableArray(
														column,
														column.positions,
														ordinal,
														name(`positions${i}`),
														name(`packed${i}`),
														input.length,
													),
										],
									),
									column.name,
								),
							),
							sqlResTarget(fullOrdinals(input.length), ordinal),
						],
						where: requireArrayNulls(prefix),
					}),
					alias: sqlRangeAlias(batch),
				},
			} satisfies Node)
		: unnestRange(batch, columns, ordinal);

	const qualifiedTable = [input.schema, input.table]
		.filter((part) => part !== undefined)
		.map(quoteTypeSchemaIdentifier)
		.join('.');
	const tableParam = bindParameter(qualifiedTable, state);
	const keyParam = bindParameter(input.key, state);
	const sequenceLookup = selectStmt({
		targetList: [
			sqlResTarget(
				funcCall(
					['pg_catalog', 'pg_get_serial_sequence'],
					[
						typeCast(
							typeCast(tableParam, 'pg_catalog.regclass'),
							'pg_catalog.text',
						),
						keyParam,
					],
				),
				sequence,
			),
		],
	});
	const missingSequence = typeCast(
		// concat is stable, so a custom plan cannot fold the failing cast
		// even when it knows the key name's bound value.
		funcCall(
			['pg_catalog', 'concat'],
			[
				stringConstNode(`${prefix}key '`),
				typeCast(structuredClone(keyParam), 'pg_catalog.text'),
				stringConstNode(
					"' has no sequence on this table; insert through the table that owns it",
				),
			],
		),
		'pg_catalog.int4',
	);
	const reserve = selectStmt({
		targetList: [
			sqlResTarget(sqlColumnRef(ordinal, batch)),
			sqlResTarget(
				funcCall(
					['pg_catalog', 'nextval'],
					[
						subquery(
							selectStmt({
								targetList: [
									sqlResTarget(
										coalesceExpr([
											typeCast(
												sqlColumnRef(sequence, sequenceResult),
												'pg_catalog.regclass',
											),
											typeCast(missingSequence, 'pg_catalog.regclass'),
										]),
									),
								],
								from: [
									{
										RangeSubselect: {
											subquery: sequenceLookup,
											alias: { aliasname: sequenceResult },
										},
									},
								],
							}),
						),
					],
				),
				reservedKey,
			),
			...columns.map(({ name }) => sqlResTarget(sqlColumnRef(name, batch))),
		],
		from: [source],
	});
	const { InsertStmt: insert } = sqlInsertStmt({
		table: input.table,
		...(input.schema !== undefined && { schema: input.schema }),
		columns: [input.key, ...columns.map(({ column }) => column)],
		selectQuery: selectStmt({
			targetList: [reservedKey, ...columns.map(({ name }) => name)].map(
				(column) => sqlResTarget(sqlColumnRef(column, reservation)),
			),
			from: [sqlRangeVar(reservation)],
		}),
		returning: [
			sqlResTarget(sqlColumnRef(input.key, input.table), returnedKey),
			...returning.map(({ value, name }) => sqlResTarget(value, name)),
		],
	}) as { InsertStmt: InsertStmt };
	if (input.override) insert.override = 'OVERRIDING_SYSTEM_VALUE';
	if (input.conflict !== undefined) insert.onConflictClause = input.conflict;

	const match = selectStmt({
		targetList: [
			sqlResTarget(sqlColumnRef(ordinal, reservation)),
			sqlResTarget(sqlColumnRef(returnedKey, inserted)),
			...returning.map(({ name }) =>
				sqlResTarget(sqlColumnRef(name, inserted)),
			),
		],
		from: [
			joinExpr(
				'JOIN_FULL',
				sqlRangeVar(reservation),
				sqlRangeVar(inserted),
				catalogOperator(
					'=',
					sqlColumnRef(reservedKey, reservation),
					sqlColumnRef(returnedKey, inserted),
				),
			),
		],
	});
	const failures: [Node, string][] = [
		[
			// Test membership before materializing the full join. Repeated keys
			// can multiply its rows before the duplicate checks get to run.
			countRows(
				inserted,
				notExpr({
					SubLink: {
						subLinkType: 'EXISTS_SUBLINK',
						subselect: selectStmt({
							targetList: [sqlResTarget(integerNode(1))],
							from: [sqlRangeVar(reservation)],
							where: catalogOperator(
								'=',
								sqlColumnRef(reservedKey, reservation),
								sqlColumnRef(returnedKey, inserted),
							),
						}),
					},
				}),
			),
			' returned rows match no input row',
		],
		[
			countRepeatedKeys(inserted, returnedKey, name('returned_duplicates')),
			' returned keys repeat',
		],
		[
			countRepeatedKeys(reservation, reservedKey, name('reserved_duplicates')),
			' reserved keys repeat',
		],
	];
	if (input.conflict === undefined)
		failures.push([
			// With unique keys and every returned key accounted for, the
			// difference counts missing inputs without scanning the projection.
			catalogOperator('-', countRows(reservation), countRows(inserted)),
			' input rows have no inserted row',
		]);

	return {
		ast: selectStmt({
			targetList: [
				sqlResTarget(sqlColumnRef(ordinal, matched)),
				sqlResTarget(
					isNull(sqlColumnRef(returnedKey, matched), true),
					presence,
				),
				...returning.map(({ name, label }) =>
					sqlResTarget(sqlColumnRef(name, matched), queryLocal(label)),
				),
			],
			from: [sqlRangeVar(matched)],
			where: matchCheck(prefix, failures),
			withClause: {
				ctes: [
					commonTableExpression(reservation, reserve),
					commonTableExpression(inserted, { InsertStmt: insert }),
					commonTableExpression(matched, match),
				],
			},
		}),
		ordinal,
		presence,
	};
}
