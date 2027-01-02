import {
	binaryExpr,
	type CompilerDialect,
	deparseSqlite,
	eqExpr,
	queryLocal,
	selectStmt,
	setOperationStatement,
	shiftParameters,
	sqlColumnRef,
	sqlColumnRefStar,
	sqlResTarget,
	withLeadingCtes,
} from '@dbsp/adapter-pgsql/internal';
import { getRelationalReadPolicy } from '@dbsp/core/internal';
import type {
	Adapter,
	CompileOptions,
	ModelIR,
	PlanReport,
	QueryIntent,
	SetOperationIntent,
} from '@dbsp/types';
import { compiledQueryFromProjection } from '@dbsp/types/adapter-sdk';
import {
	hasSqliteGroupingEquality,
	sqliteKeyTargets,
} from './aggregate-read.js';
import { compoundOutput, matchingCompoundType } from './compound-output.js';
import { orderSqliteDecimal } from './decimal-read.js';
import { foldSqliteIdentifier } from './names.js';
import {
	checkComparison,
	compileSqliteRead,
	deferredRead,
	refusedRead,
} from './query.js';
import { isWellFormedText } from './values/json.js';

type Arm<T> = ReturnType<typeof compileSqliteRead<T>>;
type SqlNode = Parameters<CompilerDialect['render']>[0];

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
				'Set operation with wildcard or unnamed outputs',
				'Select named columns and give expressions an alias in each arm.',
			);
		}
		if (names.has(output.output)) {
			return refusedRead(
				`Set operation arm with duplicate output "${output.output}" is not supported. Use a different alias for each output.`,
			);
		}
		names.add(output.output);
		return compoundOutput(output);
	});
}

type Outputs = ReturnType<typeof outputContracts>;
type Operand = {
	ast: SqlNode;
	outputs: Outputs;
	flatUnionAll: boolean;
	hasTail: boolean;
};

function distinctNames(outputs: Outputs): void {
	const names = new Set<string>();
	for (const { output } of outputs) {
		if (!isWellFormedText(output.output))
			refusedRead(
				'Compound output with an invalid SQLite name is not supported. Use well-formed Unicode output names without NUL.',
			);
		const name = foldSqliteIdentifier(output.output);
		if (names.has(name))
			refusedRead(
				`Compound output "${output.output}" collides after folding. Choose distinctly spelled column aliases.`,
			);
		names.add(name);
	}
}

function derived(ast: SqlNode, alias: string): SqlNode {
	return { RangeSubselect: { subquery: ast, alias: { aliasname: alias } } };
}

function positionName(index: number): string {
	return `__dbsp_set_value_${index}`;
}

function positionalCte(
	name: string,
	ast: SqlNode,
	columns: readonly string[],
): SqlNode {
	return {
		CommonTableExpr: {
			ctename: name,
			// A derived SELECT can rename valid output names such as "true".
			aliascolnames: columns.map((sval) => ({ String: { sval } })),
			ctequery: ast,
		},
	};
}

function wrap(operand: Operand): SqlNode {
	distinctNames(operand.outputs);
	const alias = '__dbsp_operand';
	return selectStmt({
		targetList: [sqlResTarget(sqlColumnRefStar(queryLocal(alias)))],
		from: [derived(operand.ast, alias)],
	});
}

function integer(value: number): SqlNode {
	return {
		A_Const:
			value <= 2147483647
				? { ival: { ival: value } }
				: { fval: { fval: String(value) } },
	};
}

function withTail(
	ast: SqlNode,
	outputs: Outputs,
	{ orderBy, limit, offset }: SetOperationIntent,
	privateName: (base: string) => string,
): SqlNode {
	if (orderBy === undefined && limit === undefined && offset === undefined)
		return ast;
	if (!('SelectStmt' in ast))
		throw new Error('Missing SQLite compound SELECT.');
	for (const [name, value] of [
		['limit', limit],
		['offset', offset],
	] as const) {
		if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
			throw new RangeError(
				`SQLite set operation ${name} must be a nonnegative safe integer.`,
			);
	}
	if (orderBy !== undefined) {
		if (!Array.isArray(orderBy) || !orderBy.length)
			throw new Error(
				'Order a SQLite set operation by a nonempty list of named outputs.',
			);
		distinctNames(outputs);
	}
	const keys = Array.from(orderBy ?? [], (key) => {
		if ((key as { expression?: unknown } | undefined)?.expression !== undefined)
			throw new Error(
				'Order a SQLite set operation by a named output, not an expression.',
			);
		if (
			!key ||
			(key.direction !== 'asc' && key.direction !== 'desc') ||
			(key.nulls !== undefined && key.nulls !== 'first' && key.nulls !== 'last')
		)
			throw new Error(
				'Use asc or desc and first or last for a SQLite compound order key.',
			);
		const position = outputs.findIndex(
			({ output }) => output.output === key.field,
		);
		const selected = outputs[position];
		if (!selected)
			throw new Error(
				`Cannot order a set operation by '${key.field}': select it there by name or give it an alias.`,
			);
		if (selected.nonBinary)
			deferredRead(
				`Compound ordering of "${key.field}" with a non-binary collation`,
				'Use a binary-collated output or sort the rows in your application.',
			);
		if (selected.type.kind === 'enum')
			deferredRead(
				'Compound ordering of a declared enum',
				'Order the directly declared column or choose another output for ordering.',
			);
		const decimal = selected.type.kind === 'decimal';
		if (!decimal) checkComparison(selected.output.column, true);
		return {
			position,
			decimal,
			sort: {
				// Use the checked first-arm position. SQLite also searches later
				// arms and may bind a name to a different position there.
				node: integer(position + 1),
				sortby_dir: key.direction === 'desc' ? 'SORTBY_DESC' : 'SORTBY_ASC',
				sortby_nulls:
					key.nulls === 'first'
						? 'SORTBY_NULLS_FIRST'
						: key.nulls === 'last'
							? 'SORTBY_NULLS_LAST'
							: 'SORTBY_NULLS_DEFAULT',
			} as const,
		};
	});
	const columns = outputs.map((_, index) => positionName(index));
	const source = privateName('__dbsp_set_order');
	const body = keys.some(({ decimal }) => decimal)
		? selectStmt({
				targetList: outputs.map(({ output }, position) =>
					sqlResTarget(
						sqlColumnRef(queryLocal(positionName(position))),
						queryLocal(output.output),
					),
				),
				from: [{ RangeVar: { relname: source } }],
				withClause: { ctes: [positionalCte(source, ast, columns)] },
			})
		: ast;
	if (!('SelectStmt' in body))
		throw new Error('Missing SQLite ordered SELECT.');
	const sortClause = keys.flatMap(({ decimal, position, sort }): SqlNode[] =>
		decimal
			? orderSqliteDecimal(
					sort,
					sqlColumnRef(queryLocal(positionName(position))),
				)
			: [{ SortBy: sort }],
	);
	return {
		SelectStmt: {
			...body.SelectStmt,
			...(sortClause.length && { sortClause }),
			...(limit !== undefined && {
				limitCount: integer(limit),
				limitOption: 'LIMIT_OPTION_COUNT',
			}),
			...(offset !== undefined && { limitOffset: integer(offset) }),
		},
	};
}

function multiset(
	left: Operand,
	right: Operand,
	op: 'intersect' | 'except',
	privateName: (base: string) => string,
): SqlNode {
	distinctNames(left.outputs);
	distinctNames(right.outputs);
	const columns = left.outputs.map(({ output }, index) => ({
		visible: queryLocal(output.output),
		keyName: positionName(index),
	}));
	const keyNames = columns.map(({ keyName }) => keyName);
	const keys = columns.map(({ keyName }) => sqlColumnRef(queryLocal(keyName)));
	const sideName = queryLocal('__dbsp_set_side');
	const occurrence = queryLocal('__dbsp_set_occurrence');
	const rightCount = queryLocal('__dbsp_set_right_count');
	const side = sqlColumnRef(sideName);
	const leftName = privateName('__dbsp_set_left');
	const rightName = privateName('__dbsp_set_right');
	const tag = (source: string, value: number): SqlNode =>
		selectStmt({
			targetList: [
				...keys.map((key) => sqlResTarget(key)),
				sqlResTarget(integer(value), sideName),
			],
			from: [{ RangeVar: { relname: source } }],
		});
	const tagged = setOperationStatement(
		'union',
		true,
		tag(leftName, 0),
		tag(rightName, 1),
	);
	const numbered = selectStmt({
		targetList: [
			...keys.map((key) => sqlResTarget(key)),
			sqlResTarget(side),
			sqlResTarget(
				{
					FuncCall: {
						funcname: [{ String: { sval: 'row_number' } }],
						over: { partitionClause: [...keys, side] },
					},
				},
				occurrence,
			),
			sqlResTarget(
				{
					FuncCall: {
						funcname: [{ String: { sval: 'count' } }],
						agg_star: true,
						agg_filter: eqExpr(side, integer(1)),
						over: { partitionClause: keys },
					},
				},
				rightCount,
			),
		],
		from: [derived(tagged, '__dbsp_tagged')],
		withClause: {
			ctes: [
				positionalCte(leftName, left.ast, keyNames),
				positionalCte(rightName, right.ast, keyNames),
			],
		},
	});
	return selectStmt({
		targetList: columns.map(({ keyName, visible }) =>
			sqlResTarget(sqlColumnRef(queryLocal(keyName)), visible),
		),
		from: [derived(numbered, '__dbsp_numbered')],
		where: {
			BoolExpr: {
				boolop: 'AND_EXPR',
				args: [
					eqExpr(side, integer(0)),
					binaryExpr(
						op === 'intersect' ? '<=' : '>',
						sqlColumnRef(occurrence),
						sqlColumnRef(rightCount),
					),
				],
			},
		},
	});
}

export function compileSqliteSetOperation<T>(
	intent: SetOperationIntent,
	model: ModelIR,
	adapter: Adapter,
	options?: CompileOptions,
	named?: {
		planArm: (read: QueryIntent) => PlanReport;
		compileArm: (plan: PlanReport, composedRank: boolean) => Arm<T>;
		ctes: readonly SqlNode[];
		parameters: readonly unknown[];
		names: Iterable<string>;
	},
) {
	const parameters = [...(named?.parameters ?? [])];
	const visibleNames = new Set(
		Array.from(named?.names ?? [], foldSqliteIdentifier),
	);
	const privateName = (base: string): string => {
		let name = base;
		let next = 1;
		while (visibleNames.has(name)) name = `${base}_${next++}`;
		return name;
	};
	let first: Arm<T> | undefined;
	const issuedPlan = (read: QueryIntent): PlanReport => {
		const issuer = getRelationalReadPolicy(read);
		if (
			!issuer?.report ||
			issuer.adapter !== adapter ||
			issuer.model !== model ||
			issuer.localNames?.length
		) {
			return deferredRead(
				'Set operation arm without a read plan from this adapter and model',
				'Build all arms from the same ORM scope, including the same transaction or savepoint.',
			);
		}
		return issuer.report;
	};
	const compileArm = (read: QueryIntent, allowRank: boolean): Operand => {
		const plan = named ? named.planArm(read) : issuedPlan(read);
		const ranked = !!read.distinctOn?.length;
		if (ranked && !allowRank)
			return deferredRead(
				'DISTINCT ON under an equality-based set operation',
				'Use UNION ALL throughout the composed read or run the ranked arm separately.',
			);
		if (
			read.lock ||
			(!ranked &&
				(read.orderBy?.length ||
					read.limit !== undefined ||
					read.offset !== undefined))
		) {
			return deferredRead(
				'Set operation with a lock or an unranked arm with ordering or pagination',
				'Remove the modifier or run that read separately.',
			);
		}
		const includes = plan.execution?.includes ?? [];
		if (includes.some(({ outputMode }) => outputMode !== 'flat'))
			refusedRead(
				'Include in a set-operation arm is not supported. Read the relation in a separate typed SELECT.',
			);
		if (includes.length)
			deferredRead(
				'Flat include in a set-operation arm',
				'Read the relation in a separate typed SELECT.',
			);
		const arm = named
			? named.compileArm(plan, ranked)
			: compileSqliteRead<T>(plan, { ...options, model }, false, {
					composedRank: ranked,
				});
		const outputs = outputContracts(arm);
		first ??= arm;
		const ast = shiftParameters(
			{
				SelectStmt: {
					...arm.ast.SelectStmt,
					targetList: sqliteKeyTargets(
						arm.ast.SelectStmt.targetList,
						arm.projection.outputs,
					),
				},
			},
			parameters.length,
		);
		for (const value of arm.query.parameters) parameters.push(value);
		const operand = { ast, outputs, flatUnionAll: true, hasTail: false };
		const ordered = 'SelectStmt' in ast && !!ast.SelectStmt.sortClause?.length;
		return ranked || ordered ? { ...operand, ast: wrap(operand) } : operand;
	};
	const compile = (
		operand: QueryIntent | SetOperationIntent,
		allowRank: boolean,
	): Operand => {
		if (!('kind' in operand)) return compileArm(operand, allowRank);
		const { op, all } = operand;
		if (op !== 'union' && op !== 'intersect' && op !== 'except')
			return deferredRead('Unknown SQLite set operation');
		const unionAll = op === 'union' && all;
		const rankChildren = allowRank && unionAll;
		const left = compile(operand.left, rankChildren);
		const right = compile(operand.right, rankChildren);
		if (left.outputs.length !== right.outputs.length)
			return deferredRead(
				'Set-operation arms with different numbers of outputs',
				'Select the same number of named outputs in each arm.',
			);
		const mismatch = left.outputs.findIndex(
			(output, index) => !matchingCompoundType(output, right.outputs[index]),
		);
		if (mismatch !== -1)
			return deferredRead(
				`Set operation with incompatible storage or read options at output ${mismatch + 1}`,
				'Select matching types and numeric read options in each position.',
			);
		const outputs = left.outputs.map((output, index) =>
			!output.nonBinary && right.outputs[index]?.nonBinary
				? { ...output, nonBinary: true }
				: output,
		);
		if (!unionAll) {
			const unsupported = outputs.find(
				({ nonBinary, type }) => nonBinary || !hasSqliteGroupingEquality(type),
			);
			if (unsupported)
				deferredRead(
					`Set operation equality of "${unsupported.output.output}"${unsupported.nonBinary ? ' with a non-binary collation' : ''}`,
					'Use unionAll() or compare the values in your application.',
				);
		}
		const hasTail =
			operand.orderBy !== undefined ||
			operand.limit !== undefined ||
			operand.offset !== undefined;
		const ast =
			op !== 'union' && all
				? multiset(left, right, op, privateName)
				: setOperationStatement(
						op,
						all,
						// SQLite associates left-to-right. Isolate a local tail or
						// a right group whose operators do not form one UNION ALL.
						left.hasTail ? wrap(left) : left.ast,
						'kind' in operand.right && !(unionAll && right.flatUnionAll)
							? wrap(right)
							: right.ast,
					);
		return {
			ast: withTail(ast, outputs, operand, privateName),
			outputs,
			flatUnionAll:
				unionAll && !hasTail && left.flatUnionAll && right.flatUnionAll,
			hasTail,
		};
	};

	const { ast } = compile(intent, true);
	if (!first) throw new Error('Missing first SQLite compound arm.');
	const { columnMetadata, outputKeyMap } = first.query;
	return {
		query: compiledQueryFromProjection<T>({
			answers: ['setOperationTail'],
			sql: deparseSqlite(withLeadingCtes(ast, named?.ctes ?? [])),
			parameters,
			columnMetadata: columnMetadata ?? new Map(),
			...(outputKeyMap && { outputKeyMap }),
		}),
		projection: first.projection,
	};
}
