import type { CompiledQuery } from '@dbsp/types';
import type { InsertStmt, Node, OnConflictClause } from '@pgsql/types';
import {
	binaryExpr,
	coalesceExpr,
	countStar,
	eqExpr,
	funcCall,
	gtExpr,
	integerNode,
	joinExpr,
	notExpr,
	selectStmt,
	sqlColumnRef,
	sqlInsertStmt,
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
	readonly key: string;
	readonly length: number;
	readonly allowSkipped: boolean;
};

const matchInputResults = new WeakMap<CompiledQuery, MatchInputResult>();

export function recordMatchInputResult(
	query: CompiledQuery,
	result: MatchInputResult,
): void {
	matchInputResults.set(query, result);
}

export function matchInputResultFor(
	query: CompiledQuery,
): MatchInputResult | undefined {
	return matchInputResults.get(query);
}

export function decodeMatchInput(
	rows: readonly Record<string, unknown>[],
	{ length, ordinal, key, allowSkipped }: MatchInputResult,
): { rows: (Record<string, unknown> | null)[]; rowCount: number } {
	if (rows.length !== length)
		throw new Error(
			`returning({ matchInput }): expected ${length} result rows, received ${rows.length}`,
		);
	const aligned = new Array<Record<string, unknown> | null>(length);
	let rowCount = 0;
	for (const { [ordinal]: inputOrdinal, [key]: returnedKey, ...row } of rows) {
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
		if (returnedKey === undefined || (returnedKey === null && !allowSkipped))
			throw new Error('returning({ matchInput }): missing returned key');
		aligned[position - 1] = returnedKey === null ? null : row;
		if (returnedKey !== null) rowCount++;
	}
	return { rows: aligned, rowCount };
}

export function matchInputArray(
	parameter: Node,
	elementType: string,
	hasSqlNull: boolean,
	diagnostic: string,
): Node {
	if (!hasSqlNull) return typeCast(parameter, elementType, true);

	// Force text at bind time. PostgreSQL must check the setting before it
	// interprets any NULL tokens in the driver's array literal.
	const text = typeCast(parameter, 'pg_catalog.text');
	const setting = funcCall(
		['pg_catalog', 'current_setting'],
		[stringConstNode('array_nulls')],
	);
	const failure = typeCast(
		funcCall(['pg_catalog', 'concat'], [stringConstNode(diagnostic)]),
		'pg_catalog.int4',
	);
	return {
		CaseExpr: {
			args: [
				{
					CaseWhen: {
						expr: eqExpr(setting, stringConstNode('on')),
						result: typeCast(text, elementType, true),
					},
				},
			],
			defresult: typeCast(
				typeCast(failure, 'pg_catalog.text'),
				elementType,
				true,
			),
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

function isNull(arg: Node): Node {
	return { NullTest: { arg, nulltesttype: 'IS_NULL' } } as Node;
}

function countRows(source: SqlIdentifier, where?: Node): Node {
	return subquery(
		selectStmt({
			targetList: [sqlResTarget(countStar())],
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
		having: gtExpr(countStar(), integerNode(1)),
	});
	return subquery(
		selectStmt({
			targetList: [sqlResTarget(countStar())],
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
			expr: gtExpr(count, integerNode(0)),
			result: typeCast(
				binaryExpr(
					'||',
					binaryExpr('||', stringConstNode(prefix), structuredClone(count)),
					stringConstNode(message),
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
	readonly columns: readonly { column: SqlIdentifier; array: Node }[];
	readonly returning: readonly { label: string; value: Node }[];
	readonly physicalColumns: readonly SqlIdentifier[];
	readonly conflict?: OnConflictClause;
};

export function buildMatchInputStatement(
	input: MatchInputStatement,
	state: CompilerState,
): { ast: Node; ordinal: string; returnedKey: string } {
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
	const sequenceResult = name('sequence');
	const sequence = name('sequence_name');
	const columns = input.columns.map((column, i) => ({
		...column,
		name: name(`c${i}`),
	}));
	const returning = input.returning.map((item, i) => ({
		...item,
		name: name(`r${i}`),
	}));
	const operation = input.conflict === undefined ? 'insert' : 'upsert';
	const prefix = `${operation} on ${input.logicalTable}: `;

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
					[tableParam, keyParam],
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
		from: [unnestRange(batch, columns, ordinal)],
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
				eqExpr(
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
							where: eqExpr(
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
			countRows(matched, isNull(sqlColumnRef(returnedKey, matched))),
			' input rows have no inserted row',
		]);

	return {
		ast: selectStmt({
			targetList: [
				sqlResTarget(sqlColumnRef(ordinal, matched)),
				sqlResTarget(sqlColumnRef(returnedKey, matched)),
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
		returnedKey,
	};
}
