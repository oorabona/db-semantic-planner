/**
 * Shared helpers for WHERE handlers.
 * @internal Extracted from comparison, in, like, null handlers (PGSQL-008, PGSQL-009).
 */

import { isParamIntent, type ResolvedColumnOperand } from '@dbsp/types';
import type { Node } from '@pgsql/types';
import { nullConstNode } from '../../ast-helpers.js';
import {
	type RelationBinding,
	rangeBinding,
	rangeFor,
} from '../../binding-registry.js';
import { normalizeParamIntent, unwrapParamIntent } from '../../param-intent.js';
import { createParamRef, createTypeCastParamRef } from '../../param-ref.js';
import {
	requireRelationTargetColumn,
	resolveRelationTarget,
} from '../../relation-target-projection.js';
import { queryLocal, type SqlIdentifier } from '../../sql-identifier.js';
import type { CompilerContext, CompilerState } from '../types.js';
import {
	expressionResolvedColumnRef,
	isParamRef,
	rangeColumnIdentifier,
} from '../types.js';

export { unwrapParamIntent } from '../../param-intent.js';

/**
 * Emit a WHERE column only after its caller has classified the identifier.
 * This narrow export is also the typed boundary used by direct WHERE helpers.
 */
export function resolvedWhereColumnRef(
	column: SqlIdentifier,
	binding: RelationBinding,
): Node {
	return expressionResolvedColumnRef(column, binding);
}

/**
 * Compile a value into a parameterized AST node.
 * Handles null, pre-assigned paramIndex, and normal values.
 * Ported from compiler-conditions.ts for DRY consolidation.
 */
export function compileValue(
	value: unknown,
	state: Pick<CompilerState, 'parameters' | 'paramIndex'>,
	columnType?: string,
	forceParam = false,
): Node {
	value = normalizeParamIntent(value);
	const boundValue = unwrapParamIntent(value);
	if (isParamIntent(value)) {
		const idx = ++state.paramIndex;
		state.parameters.push(boundValue);
		return columnType
			? createTypeCastParamRef(idx, columnType)
			: createParamRef(idx);
	}

	if (forceParam) {
		const idx = ++state.paramIndex;
		state.parameters.push(boundValue);
		return columnType
			? createTypeCastParamRef(idx, columnType)
			: createParamRef(idx);
	}

	if (value === null || value === undefined) {
		return nullConstNode();
	}

	if (isParamRef(value)) {
		state.parameters.push(value.value);
		return columnType
			? createTypeCastParamRef(value.paramIndex, columnType)
			: createParamRef(value.paramIndex);
	}

	const idx = ++state.paramIndex;
	state.parameters.push(value);
	return columnType
		? createTypeCastParamRef(idx, columnType)
		: createParamRef(idx);
}

/** The only model/name lookup seam for a resolved WHERE column. */
export function resolveAddressedColumn(
	operand: ResolvedColumnOperand,
	ctx: CompilerContext,
	correlationRelation?: string,
	/** The operand's range, when an enclosing query already bound it. */
	bound?: RelationBinding,
) {
	const range = operand.range;
	const binding =
		bound ??
		rangeFor(ctx.scope, range.alias) ??
		// A body inside a condition is not in the scope: it binds from its table.
		rangeBinding(queryLocal(range.alias), range.table, ctx.scope);
	if (correlationRelation !== undefined)
		requireRelationTargetColumn(
			resolveRelationTarget(queryLocal(range.table), ctx),
			queryLocal(operand.column),
			'join key',
			correlationRelation,
		);
	const identifier =
		operand.column === '*'
			? queryLocal('*')
			: rangeColumnIdentifier(operand.column, binding, ctx);
	return { binding, identifier };
}

/** Index metadata once per logical table, independently of identifier resolution. */
export function resolveAddressedColumnMetadata(
	logicalTable: string | undefined,
	columnName: string,
	ctx: CompilerContext,
	state: CompilerState,
): import('@dbsp/types').ColumnIR | undefined {
	if (logicalTable === undefined || columnName === '*') return undefined;
	// The model of the query that reads the range declares its columns.
	return (
		modelColumn(ctx.model, logicalTable, columnName, state) ??
		(ctx.typeLookupModel === ctx.model
			? undefined
			: modelColumn(ctx.typeLookupModel, logicalTable, columnName, state))
	);
}

function modelColumn(
	model: CompilerContext['model'],
	logicalTable: string,
	columnName: string,
	state: CompilerState,
): import('@dbsp/types').ColumnIR | undefined {
	if (model === undefined) return undefined;
	if (!state.addressedColumns) state.addressedColumns = new Map();
	let tables = state.addressedColumns.get(model);
	if (!tables) {
		tables = new Map();
		state.addressedColumns.set(model, tables);
	}
	let columns = tables.get(logicalTable);
	if (!columns) {
		columns = new Map(
			model.getTable(logicalTable)?.columns.map((col) => [col.name, col]),
		);
		tables.set(logicalTable, columns);
	}
	return columns.get(columnName);
}
