import { isDeepStrictEqual } from 'node:util';
import {
	deparseSqlite,
	setOperationStatement,
	shiftParameters,
} from '@dbsp/adapter-pgsql/internal';
import { getRelationalReadPolicy } from '@dbsp/core/internal';
import type {
	Adapter,
	CompileOptions,
	ModelIR,
	QueryIntent,
	SetOperationIntent,
} from '@dbsp/types';
import { compiledQueryFromProjection } from '@dbsp/types/adapter-sdk';
import { compileSqliteRead, deferredRead } from './query.js';
import { classifySqliteColumn } from './values/column-type.js';

type Arm<T> = ReturnType<typeof compileSqliteRead<T>>;

function outputContracts({ ast, projection }: Arm<unknown>) {
	const names = new Set<string>();
	return projection.outputs.map((output, index) => {
		const target = ast.SelectStmt.targetList?.[index];
		if (
			output.kind === 'star' ||
			(output.computed !== undefined &&
				!(target && 'ResTarget' in target && target.ResTarget.name))
		) {
			return deferredRead(
				'UNION ALL with wildcard or unnamed outputs',
				'Select named columns and give expressions an alias in each arm.',
			);
		}
		if (names.has(output.output)) {
			return deferredRead(
				`UNION ALL arm with duplicate output "${output.output}"`,
				'Use a different alias for each output.',
			);
		}
		names.add(output.output);
		const type = classifySqliteColumn(output.column);
		const js = output.js ?? output.column.js;
		const read =
			type.kind === 'decimal'
				? (js ?? 'string')
				: type.kind === 'integer' && type.bits === 64
					? (js ?? 'bigint')
					: undefined;
		return { type, read };
	});
}

export function compileSqliteUnionAll<T>(
	intent: SetOperationIntent,
	model: ModelIR,
	adapter: Adapter,
	options?: CompileOptions,
) {
	const parameters: unknown[] = [];
	let left:
		| { arm: Arm<T>; outputs: ReturnType<typeof outputContracts> }
		| undefined;
	const compileArm = (read: QueryIntent) => {
		const issuer = getRelationalReadPolicy(read);
		if (
			!issuer?.report ||
			issuer.adapter !== adapter ||
			issuer.model !== model ||
			issuer.localNames?.length
		) {
			return deferredRead(
				'UNION ALL arm without a read plan from this adapter and model',
				'Build all arms from the same ORM scope, including the same transaction or savepoint.',
			);
		}
		if (
			read.orderBy?.length ||
			read.limit !== undefined ||
			read.offset !== undefined ||
			read.lock ||
			read.distinctOn?.length
		) {
			return deferredRead(
				'UNION ALL with ordering, pagination, a lock or DISTINCT ON in an arm',
				'Remove the modifier or run that read separately.',
			);
		}
		const arm = compileSqliteRead<T>(issuer.report, { ...options, model });
		const outputs = outputContracts(arm);
		if (!left) left = { arm, outputs };
		else {
			const expected = left.outputs;
			if (expected.length !== outputs.length) {
				return deferredRead(
					'UNION ALL arms with different numbers of outputs',
					'Select the same number of named outputs in each arm.',
				);
			}
			const mismatch = outputs.findIndex(
				(output, index) => !isDeepStrictEqual(output, expected[index]),
			);
			if (mismatch !== -1) {
				return deferredRead(
					`UNION ALL with incompatible storage or read options at output ${mismatch + 1}`,
					'Select matching types and numeric read options in each position.',
				);
			}
		}
		const ast = shiftParameters(arm.ast, parameters.length);
		for (const value of arm.query.parameters) parameters.push(value);
		return ast;
	};
	const compile = (
		operand: QueryIntent | SetOperationIntent,
	): ReturnType<typeof setOperationStatement> => {
		if (!('kind' in operand)) return compileArm(operand);
		if (operand.op !== 'union' || !operand.all) {
			return deferredRead(
				'Set operation other than UNION ALL',
				'Run the reads separately and deduplicate, intersect or subtract the rows in your application.',
			);
		}
		if (
			operand.orderBy?.length ||
			operand.limit !== undefined ||
			operand.offset !== undefined
		) {
			return deferredRead(
				'UNION ALL with compound ordering or pagination',
				'Sort or page the result of .all() in your application.',
			);
		}
		return setOperationStatement(
			'union',
			true,
			compile(operand.left),
			compile(operand.right),
		);
	};

	const ast = compile(intent);
	if (!left) throw new Error('Missing first SQLite UNION ALL arm.');
	const { columnMetadata, outputKeyMap } = left.arm.query;
	return {
		query: compiledQueryFromProjection<T>({
			sql: deparseSqlite(ast),
			parameters,
			columnMetadata: columnMetadata ?? new Map(),
			...(outputKeyMap && { outputKeyMap }),
		}),
		projection: left.arm.projection,
	};
}
