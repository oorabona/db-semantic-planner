import {
	binaryExpr,
	type CompilerDialect,
	funcCall,
	queryLocal,
	sqlColumnRef,
} from '@dbsp/adapter-pgsql/internal';
import {
	type ColumnRef,
	ExpressionRef,
	fn,
	InvalidOperationError,
	param,
} from '@dbsp/core';
import { coerceReference } from '@dbsp/core/internal';
import { outputName, referenceFields } from './aggregate-read.js';
import { decodeSqliteVector, encodeSqliteVector } from './values/vector.js';

type SqlNode = Parameters<CompilerDialect['render']>[0];
type VectorColumn = string | ColumnRef<string, string, unknown>;

const distanceFunctions = {
	l2Distance: 'dbsp_vector_l2',
	rawDistance: 'dbsp_vector_cosine',
	cosineDistance: 'dbsp_vector_similarity',
} as const;
type DistanceHelper = keyof typeof distanceFunctions;

function distanceHelper(name: unknown): DistanceHelper | undefined {
	switch (name) {
		case distanceFunctions.l2Distance:
			return 'l2Distance';
		case distanceFunctions.rawDistance:
			return 'rawDistance';
		case distanceFunctions.cosineDistance:
			return 'cosineDistance';
	}
}

export function isVectorDistanceFunction(name: unknown): boolean {
	return distanceHelper(name) !== undefined;
}

function distance(
	helper: DistanceHelper,
	column: VectorColumn,
	vector: readonly number[],
): ExpressionRef {
	const bytes = encodeSqliteVector(
		vector,
		Array.isArray(vector) ? vector.length : 0,
	);
	if (!bytes)
		throw new InvalidOperationError(
			helper,
			'Use a nonempty dense array of finite float32 values.',
		);
	return fn(
		distanceFunctions[helper],
		new ExpressionRef(coerceReference(column, helper)),
		param(bytes),
	).as(helper === 'cosineDistance' ? 'similarity' : 'distance');
}

/** Euclidean distance. Lower values are nearer. */
export function l2Distance(
	column: VectorColumn,
	vector: readonly number[],
): ExpressionRef {
	return distance('l2Distance', column, vector);
}

/** Cosine distance. Lower values are nearer. */
export function rawDistance(
	column: VectorColumn,
	vector: readonly number[],
): ExpressionRef {
	return distance('rawDistance', column, vector);
}

/** Cosine similarity. Higher values are nearer. */
export function cosineDistance(
	column: VectorColumn,
	vector: readonly number[],
): ExpressionRef {
	return distance('cosineDistance', column, vector);
}

export type VectorColumnResolver = (
	field: string,
	qualifier: string | undefined,
	helper: DistanceHelper,
) => {
	readonly field: string;
	readonly qualifier: string;
	readonly dimensions: number;
};

export function lowerVectorDistance(
	node: SqlNode | undefined,
	resolveColumn: VectorColumnResolver,
	parameters: readonly unknown[],
): { node: SqlNode; defaultAlias: string } | undefined {
	if (!node || !('FuncCall' in node)) return;
	const call = node.FuncCall;
	const helper =
		call.funcname?.length === 1 && distanceHelper(outputName(call.funcname[0]));
	if (!helper) return;
	const [column, argument] = call.args ?? [];
	const fields = referenceFields(column);
	const field = outputName(fields?.at(-1));
	if (
		call.args?.length !== 2 ||
		call.agg_filter ||
		call.agg_distinct ||
		call.agg_order?.length ||
		call.agg_star ||
		call.agg_within_group ||
		call.over ||
		!fields ||
		fields.length > 2 ||
		!field ||
		!argument ||
		!('ParamRef' in argument)
	)
		throw new InvalidOperationError(
			helper,
			'Use a plain distance call with a declared vector column and a bound vector.',
		);
	const resolved = resolveColumn(field, outputName(fields.at(-2)), helper);
	const bytes = parameters[(argument.ParamRef.number ?? 0) - 1];
	if (!decodeSqliteVector(bytes, resolved.dimensions))
		throw new InvalidOperationError(
			helper,
			`Use a vector with ${resolved.dimensions} finite float32 components.`,
		);
	const reference = sqlColumnRef(
		queryLocal(resolved.field),
		queryLocal(resolved.qualifier),
	);
	const native = funcCall(
		helper === 'l2Distance' ? 'vec_distance_l2' : 'vec_distance_cosine',
		[reference, argument],
	);
	const similarity = helper === 'cosineDistance';
	return {
		defaultAlias: similarity ? 'similarity' : 'distance',
		node: {
			CaseExpr: {
				args: [
					{
						CaseWhen: {
							expr: {
								NullTest: { arg: reference, nulltesttype: 'IS_NOT_NULL' },
							},
							result: similarity
								? binaryExpr('-', { A_Const: { ival: { ival: 1 } } }, native)
								: native,
						},
					},
				],
				defresult: { A_Const: { isnull: true } },
			},
		},
	};
}
