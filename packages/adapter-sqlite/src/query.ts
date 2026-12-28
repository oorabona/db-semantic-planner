import {
	type AdapterCompilerDeps,
	type CompilerDialect,
	compileInsert,
	compileSelect,
	defaultFkDerivation,
	queryLocal,
	sqlColumnRef,
	unwrapIssuedParamIntent,
} from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import { SQLITE_CAPABILITIES } from '@dbsp/core/internal';
import {
	type ColumnIR,
	type CompiledQuery,
	type CompileOptions,
	type InsertIntent,
	NotYetSupportedError,
	type PlanReport,
	type ResolvedColumnOperand,
	type ResolvedCondition,
	type ResolvedRange,
	type SelectExecution,
} from '@dbsp/types';
import { isIssuedValue, type ResolvedRelationPath } from '@dbsp/types/internal';
import { sqliteCompilerDialect } from './dialect.js';
import { foldSqliteIdentifier, sqliteDeclaredNames } from './names.js';
import {
	type SqliteReadOutput,
	type SqliteReadProjection,
	withSqliteReadOptions,
} from './read.js';
import {
	checkSqliteAssignment,
	checkSqliteCompileSchema,
	checkSqliteExpressions,
} from './refusals.js';
import {
	classifySqliteColumn,
	type SqliteColumnType,
} from './values/column-type.js';
import { encodeSqliteValue } from './values/encode.js';

export function deferredRead(construct: string, rewrite?: string): never {
	const error = new NotYetSupportedError(construct, 'SQLite read', 2222);
	if (rewrite) error.message += ` ${rewrite}`;
	throw error;
}

export function deferredWrite(construct: string): never {
	throw new NotYetSupportedError(construct, 'SQLite operation', 2223);
}

function compilerInput(options: CompileOptions | undefined, tableName: string) {
	const model = options?.model;
	const table = model?.getTable(tableName);
	if (!model || !table)
		throw new Error(
			'Compile SQLite queries through an ORM with a declared table.',
		);
	const declaredNames = sqliteDeclaredNames(model);

	const column = (field: string, source = table): ColumnIR => {
		const prefix = `${source.name}.`;
		const declaration =
			source.columns.find((entry) => entry.name === field) ??
			(field.startsWith(prefix)
				? source.columns.find(
						(entry) => entry.name === field.slice(prefix.length),
					)
				: undefined);
		if (!declaration)
			return deferredRead(
				`Reference to "${field}" outside the declared columns of "${source.name}"`,
			);
		return declaration;
	};
	const deps: AdapterCompilerDeps = {
		model,
		declaredNames,
		schemaName: 'main',
		dbCasing: 'preserve',
		defaultPk: 'id',
		deriveFk: defaultFkDerivation,
		dialectCapabilities: SQLITE_CAPABILITIES,
		compilerDialect: sqliteCompilerDialect,
	};
	return { table, column, deps };
}

type ColumnLookup = (
	field: string,
	qualifier?: string,
) => { column: ColumnIR; sourceTable?: string };
type ResolveColumn = (operand: ResolvedColumnOperand) => ColumnIR;

function checkComparison(
	column: ColumnIR,
	ordered: boolean,
): SqliteColumnType['kind'] {
	const { kind } = classifySqliteColumn(column);
	if (kind === 'decimal') {
		deferredRead(
			`Comparison or ordering of decimal column "${column.name}"`,
			ordered
				? 'Project the decimal values and sort them in your application, or order by a different column.'
				: 'Project the decimal values and compare them in your application, or compare a different column.',
		);
	}
	if (kind === 'json' || kind === 'jsonb' || kind === 'list') {
		deferredRead(`Comparison or ordering of ${kind} column "${column.name}"`);
	}
	if (ordered && (kind === 'bytes' || kind === 'boolean' || kind === 'uuid')) {
		deferredRead(`Ordering of ${kind} column "${column.name}"`);
	}
	return kind;
}

function checkColumnComparison(
	left: ColumnIR,
	right: ColumnIR,
	ordered: boolean,
): void {
	if (checkComparison(left, ordered) !== checkComparison(right, ordered)) {
		throw new InvalidOperationError(
			'SQLite comparison',
			`Columns "${left.name}" and "${right.name}" use different SQLite value types. Compare columns of the same declared type.`,
		);
	}
}

function addQualifier(
	ranges: Map<string, ResolvedRange>,
	range: ResolvedRange,
): void {
	const key = foldSqliteIdentifier(range.alias);
	const existing = ranges.get(key);
	if (existing && existing.id !== range.id) {
		throw new InvalidOperationError(
			'SQLite qualifier',
			`Qualifiers "${existing.alias}" and "${range.alias}" compare equal. Choose a different join alias.`,
		);
	}
	ranges.set(key, range);
}

function checkRelationKeys(
	pairs: ResolvedRelationPath['hops'][number]['pairs'],
	from: ResolvedRange,
	to: ResolvedRange,
	resolveColumn: ResolveColumn,
): void {
	for (const { fromColumn, toColumn } of pairs) {
		checkColumnComparison(
			resolveColumn({ kind: 'column', range: from, column: fromColumn }),
			resolveColumn({ kind: 'column', range: to, column: toColumn }),
			false,
		);
	}
}

function checkCondition(
	condition: ResolvedCondition,
	resolveColumn: ResolveColumn,
	ranges: ReadonlyMap<string, ResolvedRange>,
	allowRelation = true,
): void {
	switch (condition.kind) {
		case 'and':
		case 'or':
			for (const item of condition.conditions)
				checkCondition(item, resolveColumn, ranges, allowRelation);
			return;
		case 'not':
			checkCondition(condition.condition, resolveColumn, ranges, allowRelation);
			return;
		case 'expression': {
			const { comparison, expression } = condition;
			if (
				!comparison ||
				expression.kind !== 'ref' ||
				expression.operand.kind !== 'column'
			) {
				deferredRead(`${condition.kind} condition`);
			}
			checkCondition(
				{ kind: 'comparison', left: expression.operand, ...comparison },
				resolveColumn,
				ranges,
				allowRelation,
			);
			return;
		}
		case 'like': {
			const { left } = condition;
			if (condition.jsonPath?.length) deferredRead('LIKE on a JSON path');
			if (classifySqliteColumn(resolveColumn(left)).kind !== 'text')
				deferredRead('LIKE on a non-text column');
			return;
		}
		case 'any':
		case 'in': {
			const { left } = condition;
			if (left.kind === 'aggregate') deferredRead('Membership of an aggregate');
			if (condition.kind === 'in' && condition.operand.kind === 'subquery')
				deferredRead('Membership in a subquery');
			checkComparison(resolveColumn(left), false);
			return;
		}
		case 'null':
		case 'comparison': {
			const { left } = condition;
			if (left.kind === 'aggregate') deferredRead('Condition on an aggregate');
			const declaration = resolveColumn(left);
			if (condition.kind === 'null') return;
			const { right } = condition;
			const operator = condition.operator as string;
			if (condition.jsonPath) deferredRead('Comparison on a JSON path');
			const ordered =
				operator !== 'eq' &&
				operator !== 'neq' &&
				operator !== 'isDistinctFrom';
			if (right.kind !== 'parameter') {
				const operand =
					right.kind === 'ref'
						? right.operand
						: right.kind === 'column' || right.kind === 'outerRef'
							? right
							: undefined;
				if (!operand || operator === 'like' || operator === 'ilike')
					deferredRead('Expression in a comparison');
				checkColumnComparison(declaration, resolveColumn(operand), ordered);
				return;
			}
			if (operator === 'like' || operator === 'ilike') {
				if (classifySqliteColumn(declaration).kind !== 'text')
					deferredRead('LIKE on a non-text column');
				return;
			}
			if (
				'bound' in right &&
				!right.bound &&
				right.value === null &&
				(operator === 'eq' || operator === 'neq')
			)
				return;
			checkComparison(declaration, ordered);
			return;
		}
		case 'relation': {
			const hop = condition.hops[0];
			const path = condition.path.hops[0];
			if (
				!allowRelation ||
				condition.hops.length !== 1 ||
				!hop ||
				!path ||
				hop.recursion ||
				condition.joins.length
			) {
				throw new InvalidOperationError(
					'SQLite relation filter',
					'Use a direct relation predicate or filter explicitly joined columns.',
				);
			}
			checkRelationKeys(path.pairs, hop.from, hop.to, resolveColumn);
			const inner = new Map(ranges);
			addQualifier(inner, hop.to);
			if (hop.defaultFilter)
				checkCondition(hop.defaultFilter, resolveColumn, inner, false);
			if (condition.predicate)
				checkCondition(condition.predicate, resolveColumn, inner, false);
			return;
		}
		default:
			deferredRead(`${condition.kind} condition`);
	}
}

function checkReadConditions(
	execution: SelectExecution | undefined,
	resolveColumn: ResolveColumn,
): ReadonlyMap<string, ResolvedRange> {
	const ranges = new Map<string, ResolvedRange>();
	if (!execution) return ranges;
	addQualifier(ranges, execution.rootRange);
	for (const join of execution.joins) {
		if (join.range.source !== 'declared')
			deferredRead('Join on a query-local range');
		addQualifier(ranges, join.range);
		const path = join.path?.hops.at(-1);
		if (path)
			checkRelationKeys(
				path.pairs,
				join.sourceRange,
				join.range,
				resolveColumn,
			);
		if (join.on) checkCondition(join.on, resolveColumn, ranges);
		if (join.defaultFilter)
			checkCondition(join.defaultFilter, resolveColumn, ranges);
	}
	if (execution.where) checkCondition(execution.where, resolveColumn, ranges);
	return ranges;
}

type SqlNode = Parameters<CompilerDialect['render']>[0];
type SelectStatement = Extract<SqlNode, { SelectStmt: unknown }>['SelectStmt'];

function referenceFields(node: SqlNode | undefined) {
	return node && 'ColumnRef' in node ? node.ColumnRef.fields : undefined;
}

function outputName(node: SqlNode | undefined): string | undefined {
	return node && 'String' in node ? node.String.sval : undefined;
}

function prepareReadTargets(
	statement: SelectStatement,
	column: ColumnLookup,
	rootQualifier: string,
	joined: boolean,
) {
	const outputs: SqliteReadOutput[] = [];
	const targetList = (statement.targetList ?? []).map((target) => {
		if (!('ResTarget' in target)) return deferredRead('Computed projection');
		const item = target.ResTarget;
		const fields = referenceFields(item.val);
		const qualifier = outputName(fields?.at(-2));
		const field = fields?.at(-1);
		if (field && 'A_Star' in field) {
			if (qualifier !== rootQualifier && (joined || qualifier !== undefined))
				deferredRead(
					'Wildcard across joined ranges',
					'Select the root wildcard explicitly with columns(["*"]).',
				);
			if (outputs.some(({ kind }) => kind === 'star'))
				throw new Error('More than one SQLite wildcard target. Select * once.');
			outputs.push({ kind: 'star' });
			return target;
		}
		const name = outputName(field);
		if (name === undefined) return deferredRead('Computed projection');
		const source = column(name, qualifier);
		outputs.push({
			kind: 'value',
			...source,
			output: item.name || source.column.name,
		});
		if (!joined || qualifier !== undefined) return target;
		return {
			ResTarget: {
				...item,
				val: sqlColumnRef(queryLocal(name), queryLocal(rootQualifier)),
			},
		};
	});
	return { outputs, targetList };
}

function lowerReadOrdering(
	statement: SelectStatement,
	{ table, outputs }: SqliteReadProjection,
	column: ColumnLookup,
	rootQualifier: string,
	distinct: boolean,
): SelectStatement {
	const knownOutputs = outputs.flatMap((item) =>
		item.kind === 'star'
			? table.columns.map((column) => ({ column, output: column.name }))
			: [item],
	);
	for (const item of knownOutputs) {
		const { kind } = classifySqliteColumn(item.column);
		if (
			distinct &&
			(kind === 'decimal' ||
				kind === 'json' ||
				kind === 'jsonb' ||
				kind === 'list')
		) {
			deferredRead(`DISTINCT on ${kind} output "${item.output}"`);
		}
	}
	if (!statement.sortClause?.length) return statement;
	const hasStar = outputs.some(({ kind }) => kind === 'star');
	const sortClause = statement.sortClause.map((node) => {
		if (!('SortBy' in node)) return deferredRead('Expression ordering');
		const sort = node.SortBy;
		const fields = referenceFields(sort.node);
		const label = outputName(fields?.at(-1));
		const aliasIndex =
			fields?.length === 1
				? outputs.findIndex(
						(item) => item.kind === 'value' && item.output === label,
					)
				: -1;
		// Only a bare sort name can refer to an output. The target's AST retains
		// the specific range even when two ranges read the same declared table.
		const target = statement.targetList?.[aliasIndex];
		const source = referenceFields(
			target && 'ResTarget' in target ? target.ResTarget.val : sort.node,
		);
		const name = outputName(source?.at(-1));
		if (name === undefined) return deferredRead('Expression ordering');
		const sourceQualifier = outputName(source?.at(-2));
		const qualifier = sourceQualifier ?? rootQualifier;
		const wildcardColumn =
			aliasIndex === -1 && fields?.length === 1 && hasStar
				? table.columns.find((column) => column.name === name)
				: undefined;
		const declaration = wildcardColumn ?? column(name, sourceQualifier).column;
		if (
			distinct &&
			aliasIndex === -1 &&
			!(hasStar && qualifier === rootQualifier) &&
			!statement.targetList?.some((target) => {
				const selected = referenceFields(
					'ResTarget' in target ? target.ResTarget.val : undefined,
				);
				return (
					outputName(selected?.at(-1)) === name &&
					(outputName(selected?.at(-2)) ?? rootQualifier) === qualifier
				);
			})
		) {
			throw new Error(
				'Include the ORDER BY column in the SELECT DISTINCT projection.',
			);
		}
		checkComparison(declaration, true);
		return {
			SortBy: {
				...sort,
				node: sqlColumnRef(queryLocal(declaration.name), queryLocal(qualifier)),
			},
		};
	});
	return { ...statement, sortClause };
}

export function compileSqliteRead<T>(
	plan: PlanReport,
	options?: CompileOptions,
): {
	query: CompiledQuery<T>;
	projection: SqliteReadProjection;
	requiresWriter: boolean;
} {
	checkSqliteCompileSchema(options?.schemaName);
	const { intent, execution } = plan;
	checkSqliteExpressions(intent, true);
	// Execution includes predicates introduced by planning, such as default filters.
	checkSqliteExpressions(execution);
	const { table, column, deps } = compilerInput(options, plan.rootTable);
	const requiresWriter = intent.lock !== undefined;
	if (intent.lock && intent.lock.strength !== 'forUpdate')
		throw new Error('Use forUpdate() for locking reads on SQLite.');
	if (requiresWriter && (intent.distinct || intent.distinctOn))
		throw new Error('Use forUpdate() without DISTINCT or DISTINCT ON.');
	if (execution?.includes.length || (requiresWriter && execution?.joins.length))
		deferredRead('Relation read');
	if (
		intent.groupBy?.length ||
		intent.having ||
		intent.existsWrap ||
		intent.countWrap
	) {
		deferredRead('Derived read');
	}
	if (intent.where && !execution?.where) deferredRead('Unresolved condition');
	const resolveColumn: ResolveColumn = ({ column: name, range }) => {
		const source =
			range.source === 'declared' && deps.model.getTable(range.table);
		if (!source) return deferredRead('Reference to a query-local range');
		return column(name, source);
	};
	const ranges = checkReadConditions(execution, resolveColumn);
	const rootQualifier = execution?.rootRange.alias ?? table.name;
	const outputColumn: ColumnLookup = (field, qualifier) => {
		if (
			qualifier === undefined &&
			execution?.joins.some(
				({ range }) =>
					deps.declaredNames?.column(range.table, field) !== undefined,
			)
		)
			deferredRead(
				`Ambiguous column reference "${field}"`,
				'Qualify the column with its table or join alias.',
			);
		if (qualifier === undefined || qualifier === rootQualifier)
			return { column: column(field) };
		const range = ranges.get(foldSqliteIdentifier(qualifier));
		if (!range)
			return deferredRead(`Reference to unknown qualifier "${qualifier}"`);
		return {
			column: resolveColumn({ kind: 'column', column: field, range }),
			sourceTable: range.table,
		};
	};
	for (const value of [intent.limit, intent.offset]) {
		if (
			value !== undefined &&
			(typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
		) {
			deferredRead('Pagination without a nonnegative integer literal');
		}
	}
	if (intent.select?.type === 'aggregate') deferredRead('Aggregate projection');
	let projection: SqliteReadProjection | undefined;
	const query = compileSelect<T>(plan, options, {
		...deps,
		compilerDialect: {
			...sqliteCompilerDialect,
			render(node) {
				if (!('SelectStmt' in node)) return deferredRead('Derived read');
				const { outputs, targetList } = prepareReadTargets(
					node.SelectStmt,
					outputColumn,
					rootQualifier,
					ranges.size > 1,
				);
				projection = { table, outputs };
				return sqliteCompilerDialect.render({
					SelectStmt: lowerReadOrdering(
						{ ...node.SelectStmt, targetList },
						projection,
						outputColumn,
						rootQualifier,
						intent.distinct === true,
					),
				});
			},
		},
	});
	if (!projection) throw new Error('Missing compiled SQLite read projection.');
	if (
		intent.select?.type === 'expressions' &&
		intent.select.columns.some(
			(column) => 'js' in column && column.js !== undefined,
		)
	) {
		projection = withSqliteReadOptions(query, projection);
	}
	return { query, projection, requiresWriter };
}

export function compileSqliteInsert(
	intent: InsertIntent,
	options?: CompileOptions,
): CompiledQuery {
	const row = intent.values[0];
	if (!row || intent.values.length !== 1 || intent.matchInput) {
		return deferredWrite('Insert beyond one row of scalar assignments');
	}
	checkSqliteCompileSchema(options?.schemaName);
	if (intent.returning?.length || intent.returningItems?.length) {
		throw new InvalidOperationError(
			'insert',
			'RETURNING is not supported by this adapter. Run the mutation without requesting returned columns.',
		);
	}
	const { column, deps } = compilerInput(options, intent.table);
	const fields = Object.entries(row);
	if (fields.length === 0)
		return deferredWrite('An insert with no explicit assignments');
	for (const [, value] of fields) checkSqliteAssignment(value);
	const encoded = Object.fromEntries(
		fields.map(([field, value]) => {
			const input = unwrapIssuedParamIntent(value);
			if (input === value && isIssuedValue(input)) {
				return deferredWrite('An insert expression');
			}
			return [field, encodeSqliteValue(column(field), input)];
		}),
	);
	return compileInsert(
		{ ...intent, values: [encoded] },
		{ ...options, batchThreshold: 1 },
		deps,
	);
}
