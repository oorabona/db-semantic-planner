import {
	type CompilerDialect,
	funcCall,
	stringConstNode,
} from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import type { ColumnIR } from '@dbsp/types';
import {
	type ColumnLookup,
	outputName,
	referenceFields,
} from './aggregate-read.js';
import { assignSqliteColumn } from './batch-write.js';
import { sqliteComputedRead } from './computed-read.js';
import { sqliteBatchAssignment } from './dialect.js';
import { sqliteColumnDeclaration } from './values/column-type.js';

type SqlNode = Parameters<CompilerDialect['render']>[0];
export function lowerSqliteUpdateAssignment(
	column: ColumnIR,
	expression: SqlNode,
	lookup: ColumnLookup,
	root: string,
	parameters: unknown[],
): SqlNode {
	const fields = referenceFields(expression);
	const source = outputName(fields?.at(-1));
	if (source !== undefined) {
		return assignSqliteColumn(
			column,
			lookup(source, outputName(fields?.at(-2))).column,
			expression,
			'update',
		);
	}
	const computed = sqliteComputedRead(lookup, root, parameters);
	const result = computed.assignment(expression, column);
	if (!result)
		throw new InvalidOperationError(
			'SQLite assignment',
			`${column.name}: Use an expression that gives a ${sqliteColumnDeclaration(column)} value.`,
		);
	computed.bind();
	return funcCall(sqliteBatchAssignment, [
		result,
		stringConstNode(column.name),
		stringConstNode(sqliteColumnDeclaration(column)),
		stringConstNode(
			column.autoIncrement || column.identity ? 'generated' : 'nullable',
		),
	]);
}
