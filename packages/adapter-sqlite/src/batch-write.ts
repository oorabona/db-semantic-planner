import { isDeepStrictEqual } from 'node:util';
import {
	andExpr,
	binaryExpr,
	booleanConstNode,
	type CompilerDialect,
	funcCall,
	integerNode,
	queryLocal,
	selectStmt,
	sqlColumnRef,
	sqlResTarget,
	stringConstNode,
	typeCast,
} from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import type { ColumnIR } from '@dbsp/types';
import { sqliteBatchAssignment, sqliteUniqueBatchKeys } from './dialect.js';
import { foldSqliteIdentifier } from './names.js';
import type { SqliteReadProjection } from './read.js';
import { hasUnprovenDefault } from './schema/defaults.js';
import {
	classifySqliteColumn,
	sqliteColumnDeclaration,
} from './values/column-type.js';

type SqlNode = Parameters<CompilerDialect['render']>[0];

function assignmentCall(
	value: SqlNode,
	column: ColumnIR,
	nullPolicy: string,
): SqlNode {
	return funcCall(sqliteBatchAssignment, [
		value,
		stringConstNode(column.name),
		stringConstNode(sqliteColumnDeclaration(column)),
		stringConstNode(nullPolicy),
	]);
}

export function assignSqliteColumn(
	target: ColumnIR,
	source: ColumnIR,
	value: SqlNode,
	operation: 'batch' | 'update' = 'batch',
): SqlNode {
	const from = classifySqliteColumn(source);
	const to = classifySqliteColumn(target);
	const integerToDecimal = from.kind === 'integer' && to.kind === 'decimal';
	const integerToFloat =
		from.kind === 'integer' && from.bits < 64 && to.kind === 'float';
	const dateToTimestamp = from.kind === 'date' && to.kind === 'timestamp';
	const jsonToJsonb = from.kind === 'json' && to.kind === 'jsonb';
	if (
		(from.kind !== to.kind &&
			!integerToDecimal &&
			!integerToFloat &&
			!dateToTimestamp &&
			!jsonToJsonb) ||
		(from.kind === 'list' &&
			(operation === 'batch' || !isDeepStrictEqual(from, to))) ||
		(from.kind === 'vector' &&
			to.kind === 'vector' &&
			from.dimensions !== to.dimensions) ||
		(from.kind === 'enum' && !isDeepStrictEqual(from, to))
	) {
		throw new InvalidOperationError(
			operation === 'batch' ? 'SQLite batch assignment' : 'SQLite assignment',
			`Column "${target.name}" expects ${to.kind === 'enum' ? `the enum "${to.definition.name}"` : sqliteColumnDeclaration(target)}. Select a value in that type.`,
		);
	}
	const generated =
		target.autoIncrement === true || target.identity !== undefined;
	const requiresValue =
		generated || (operation === 'batch' && !target.nullable);
	const needsAssignment =
		from.kind !== to.kind ||
		hasUnprovenDefault(source) ||
		(from.kind === 'text' &&
			to.kind === 'text' &&
			to.maxLength !== undefined &&
			(from.maxLength === undefined || from.maxLength > to.maxLength)) ||
		(from.kind === 'integer' && to.kind === 'integer' && from.bits > to.bits) ||
		(from.kind === 'decimal' &&
			to.kind === 'decimal' &&
			to.scale !== undefined &&
			(from.scale !== to.scale || from.precision !== to.precision));
	if (!needsAssignment && (!requiresValue || !source.nullable)) return value;
	const input = integerToFloat
		? typeCast(assignmentCall(value, source, 'nullable'), 'REAL')
		: dateToTimestamp
			? binaryExpr('||', value, stringConstNode('T00:00:00.000000'))
			: value;
	const assignment = assignmentCall(
		input,
		target,
		generated ? 'generated' : requiresValue ? 'required' : 'nullable',
	);
	return needsAssignment
		? assignment
		: {
				CaseExpr: {
					args: [
						{
							CaseWhen: {
								expr: { NullTest: { arg: value, nulltesttype: 'IS_NULL' } },
								result: assignment,
							},
						},
					],
					defresult: value,
				},
			};
}

function scalar(query: SqlNode): SqlNode {
	return { SubLink: { subLinkType: 'EXPR_SUBLINK', subselect: query } };
}

function guardProposals(
	proposals: SqlNode,
	columns: readonly ColumnIR[],
	keys: readonly ColumnIR[],
	position: string,
): SqlNode {
	const name = queryLocal('__dbsp_proposals');
	const range: SqlNode = {
		RangeVar: { relname: name, inh: true, relpersistence: 'p' },
	};
	const keyFields = keys.map(
		({ name: key }): SqlNode => ({
			CollateClause: {
				arg: sqlColumnRef(queryLocal(key), name),
				collname: [{ String: { sval: 'BINARY' } }],
			},
		}),
	);
	const count = funcCall('count', [], { star: true });
	const duplicates = selectStmt({
		targetList: [sqlResTarget(count)],
		from: [range],
		where: andExpr(
			...keyFields.map(
				(arg): SqlNode => ({
					NullTest: { arg, nulltesttype: 'IS_NOT_NULL' },
				}),
			),
		),
		groupBy: keyFields,
		having: binaryExpr('>', count, integerNode(1)),
		limit: integerNode(1),
	});
	const check = scalar(
		selectStmt({
			targetList: [
				sqlResTarget(
					funcCall(sqliteUniqueBatchKeys, [
						funcCall('coalesce', [scalar(duplicates), integerNode(1)]),
						stringConstNode(keys.map((key) => key.name).join(', ')),
					]),
				),
			],
		}),
	);
	return selectStmt({
		withClause: {
			ctes: [
				{
					CommonTableExpr: {
						ctename: name,
						ctematerialized: 'CTEMaterializeAlways',
						ctequery: proposals,
					},
				},
			],
		},
		targetList: columns.map((column) =>
			sqlResTarget(sqlColumnRef(queryLocal(column.name), name)),
		),
		from: [range],
		where: check,
		orderBy: [sqlColumnRef(queryLocal(position), name)],
	});
}

export function lowerSqliteWriteSource(
	statement: SqlNode,
	projection: SqliteReadProjection,
	columns: readonly ColumnIR[],
	upsert: boolean,
	keys: readonly ColumnIR[],
): SqlNode {
	if (
		!('SelectStmt' in statement) ||
		columns.length !== projection.outputs.length
	)
		throw new Error('Missing SQLite batch source outputs.');
	const input = queryLocal('__dbsp_input');
	let transformed = false;
	const targets = columns.map((column, index) => {
		const source = projection.outputs[index];
		if (source?.kind !== 'value')
			throw new InvalidOperationError(
				'SQLite batch assignment',
				'Select named source columns explicitly.',
			);
		const reference = sqlColumnRef(queryLocal(source.output), input);
		const assignment = assignSqliteColumn(column, source.column, reference);
		transformed ||= reference !== assignment;
		return sqlResTarget(assignment, queryLocal(column.name));
	});
	if (!transformed && keys.length === 0) {
		if (!upsert || statement.SelectStmt.whereClause) return statement;
		return {
			SelectStmt: {
				...statement.SelectStmt,
				whereClause: booleanConstNode(true),
			},
		};
	}
	let position = '__dbsp_source_position';
	const names = new Set(
		columns.map((column) => foldSqliteIdentifier(column.name)),
	);
	while (names.has(position)) position += '_';
	if (keys.length > 0) {
		targets.push(
			sqlResTarget(
				{
					FuncCall: {
						funcname: [{ String: { sval: 'row_number' } }],
						over: {},
					},
				},
				queryLocal(position),
			),
		);
	}
	const proposals = selectStmt({
		targetList: targets,
		from: [
			{ RangeSubselect: { subquery: statement, alias: { aliasname: input } } },
		],
		...(upsert && keys.length === 0 && { where: booleanConstNode(true) }),
	});
	return keys.length > 0
		? guardProposals(proposals, columns, keys, position)
		: proposals;
}
