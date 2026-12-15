/**
 * ANY Operator Handler
 *
 * Handles: any (col = ANY($N::type[]))
 *
 * Emits an explicit `$N::type[]` cast, derived from:
 *   1. The target column's originalDbType from the compiler context
 *   2. decision.dataType when no column DB type can be resolved
 *   3. Runtime value inspection of the first non-null value in the array
 */

import type { Node } from '@pgsql/types';
import { selectStmt, sqlResTarget } from '../../ast-helpers.js';
import { guardColumnArrayNulls } from '../../column-array-null-guard.js';
import { recordTemplateParameter } from '../../compiler-template.js';
import { mapModelIRTypeToPgBase } from '../../compiler-utils.js';
import { createParamRef, createTypeCastParamRef } from '../../param-ref.js';
import type { CompilerState } from '../types.js';

/**
 * Infer PostgreSQL base type from a runtime value sample.
 * Returns the base type name (without []) — the caller appends the array cast.
 */
function inferPgBaseType(sample: unknown): string {
	if (typeof sample === 'bigint') return 'int8';
	if (typeof sample === 'boolean') return 'bool';
	if (typeof sample === 'number') {
		return Number.isInteger(sample) ? 'int4' : 'float8';
	}
	return 'text';
}

/**
 * Build a typed TypeCast node for an array parameter: $N::type[]
 */
function createTypedArrayParam(paramNumber: number, pgBaseType: string): Node {
	return {
		TypeCast: {
			arg: createParamRef(paramNumber),
			typeName: {
				names: [{ String: { sval: pgBaseType } }],
				typemod: -1,
				arrayBounds: [{ Integer: { ival: -1 } }],
			},
		},
	};
}

/** Typed ANY primitive with explicit type authority supplied by its caller. */
export function compileAny(
	columnNode: Node,
	values: unknown[],
	state: CompilerState,
	columnType?: string,
	abstractBase?: string,
	dataType?: string,
): Node {
	// Register the array as a single parameter
	state.paramIndex++;
	if (columnType || abstractBase)
		recordTemplateParameter(values, state.parameters.length);
	state.parameters.push(values);

	let typedParam: Node;
	if (columnType) {
		typedParam = createTypeCastParamRef(state.paramIndex, columnType, true);
	} else {
		// Fallback for a column with no introspected DB type, or an expression LHS.
		let pgBaseType: string;

		if (abstractBase) {
			// Declared column type (manually defined schemas) — the authoritative
			// element type for the array cast. Fixes `integer = text` when ids read
			// back as JS strings on a schema that omits originalDbType.
			pgBaseType = abstractBase;
		} else if (dataType) {
			// mapModelIRTypeToPgBase returns undefined for custom DX-050 dbType — use verbatim
			pgBaseType = mapModelIRTypeToPgBase(dataType) ?? dataType;
		} else {
			// Runtime inspection: find first non-null value
			const sample = values.find((v) => v !== null && v !== undefined);
			pgBaseType = sample !== undefined ? inferPgBaseType(sample) : 'text';
		}
		typedParam = createTypedArrayParam(state.paramIndex, pgBaseType);
	}

	const guard = guardColumnArrayNulls([values], [typedParam], () => 'any');
	const subquery =
		guard === undefined
			? typedParam
			: {
					SubLink: {
						subLinkType: 'EXPR_SUBLINK' as const,
						subselect: selectStmt({
							targetList: [sqlResTarget(typedParam)],
							where: guard,
						}),
					},
				};
	// An uncast scalar subquery in ANY is parsed as an ANY subquery, comparing
	// the left scalar with an array row. Keep the original array type outside it.
	const right =
		guard !== undefined &&
		'TypeCast' in typedParam &&
		typedParam.TypeCast.typeName !== undefined
			? {
					TypeCast: {
						arg: subquery,
						typeName: typedParam.TypeCast.typeName,
					},
				}
			: subquery;
	return {
		A_Expr: {
			kind: 'AEXPR_OP_ANY',
			name: [{ String: { sval: '=' } }],
			lexpr: columnNode,
			rexpr: right,
		},
	};
}
