import type { Node } from '@pgsql/types';
import {
	andExpr,
	binaryExpr,
	booleanConstNode,
	distinctExpr,
	funcCall,
	integerNode,
	notExpr,
	nullConstNode,
	selectStmt,
	sqlColumnRef,
	sqlRangeVar,
	sqlResTarget,
	stringConstNode,
	typeCast,
} from './ast-helpers.js';
import { canonicalDbTypeParts } from './db-type.js';
import { deparse } from './pgsql-deparser.js';
import { queryLocal, type SqlIdentifier } from './sql-identifier.js';

const position = queryLocal('position');
const value = queryLocal('value');

function nullPositions(values: readonly unknown[]): string | undefined {
	let mask: Buffer | undefined;
	for (let index = 0; index < values.length; index++) {
		const cell = values[index];
		// A raw array cell makes node-postgres encode a multidimensional column.
		// Its dimensions do not address scalar cells by these positions.
		if (Array.isArray(cell)) return undefined;
		if (cell === null || cell === undefined) {
			mask ??= Buffer.alloc(Math.ceil(values.length / 8));
			const byte = Math.floor(index / 8);
			mask[byte] = mask[byte]! | (0x80 >> (index % 8));
		}
	}
	return mask
		?.toString('hex')
		.slice(0, Math.ceil(values.length / 4))
		.toUpperCase();
}

function decodedArray(cast: Node): Node {
	if ('TypeCast' in cast) {
		const { typeName, arg } = cast.TypeCast;
		// createTypeCastParamRef carries the validated spelling in one name node.
		// The projection establishes the array type and applies the modifier later.
		const name = typeName?.names?.[0];
		if (arg && name && 'String' in name && name.String.sval !== undefined) {
			const type = canonicalDbTypeParts(name.String.sval, 'cast');
			// INTERVAL also accepts a field range without parentheses.
			if (type.modifier !== undefined || type.base.startsWith('interval ')) {
				return arg;
			}
		}
	}
	return cast;
}

function guardArray(array: Node, mask: string, label: string): Node {
	const cells: Node = {
		RangeSubselect: {
			subquery: selectStmt({
				targetList: [
					sqlResTarget(funcCall(['pg_catalog', 'unnest'], [array]), value),
					sqlResTarget(
						funcCall(
							['pg_catalog', 'generate_subscripts'],
							[array, integerNode(1)],
						),
						position,
					),
				],
			}),
			alias: { aliasname: 'bound_cells' },
		},
	};
	const intended = funcCall(
		['pg_catalog', 'get_bit'],
		[
			typeCast(stringConstNode(`x${mask}`), 'pg_catalog.varbit'),
			binaryExpr(['pg_catalog', '-'], sqlColumnRef(position), integerNode(1)),
		],
	);
	const corrupted: Node = {
		SubLink: {
			subLinkType: 'EXISTS_SUBLINK',
			subselect: selectStmt({
				targetList: [sqlResTarget(integerNode(1))],
				from: [cells],
				where: andExpr(
					binaryExpr(['pg_catalog', '='], intended, integerNode(1)),
					distinctExpr(sqlColumnRef(value), nullConstNode()),
				),
			}),
		},
	};
	const failure = typeCast(
		funcCall(
			['pg_catalog', 'concat'],
			[
				stringConstNode(
					`${label}: SQL NULL cells were bound as text; array_nulls must be on; array length `,
				),
				funcCall(['pg_catalog', 'cardinality'], [array]),
			],
		),
		'pg_catalog.int4',
	);
	return {
		CaseExpr: {
			args: [
				{
					CaseWhen: {
						expr: notExpr(corrupted),
						result: booleanConstNode(true),
					},
				},
			],
			defresult: binaryExpr(['pg_catalog', '='], failure, integerNode(0)),
		},
	};
}

export function guardColumnArrayNulls(
	arrays: readonly (readonly unknown[])[],
	casts: readonly Node[],
	describe: () => string,
): Node | undefined {
	const guards: Node[] = [];
	let label: string | undefined;
	for (const [index, values] of arrays.entries()) {
		const mask = nullPositions(values);
		if (mask === undefined) continue;
		label ??= describe();
		guards.push(guardArray(decodedArray(casts[index]!), mask, label));
	}
	return guards.length > 1 ? andExpr(...guards) : guards[0];
}

export function batchMutationLabel(
	operation: 'insert into' | 'upsert into' | 'update',
	table: SqlIdentifier,
	schema: string | undefined,
): string {
	return `${operation} ${deparse(sqlRangeVar(table, undefined, schema ? queryLocal(schema) : undefined))}`;
}
