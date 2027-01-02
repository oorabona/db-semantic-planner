import {
	integerNode,
	queryLocal,
	selectStmt,
	sqlResTarget,
} from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import {
	type ColumnIR,
	type CompiledNqlQuery,
	type InsertSelectIntent,
	type ModelIR,
	type NqlRuntimeBinding,
	type UnnestCteIntent,
} from '@dbsp/types';
import {
	issuedValueMark,
	issueValue,
	NQL_BINDING_ORDERED,
	NQL_PROGRAM_STEP,
	type NqlProgramStepScope,
} from '@dbsp/types/internal';
import { sqliteJsonBatchSelect } from './batch.js';
import {
	foldSqliteIdentifier,
	requireSqliteNestedOutputName,
} from './names.js';
import { sqliteBindingCells } from './read.js';
import { classifySqliteColumn } from './values/column-type.js';
import type { SqliteValue } from './values/encode.js';
import { bindSqliteEnum } from './values/enum.js';

const materialized = Symbol('SQLite materialized NQL binding');
type MaterializedBinding = {
	readonly columns: readonly ColumnIR[];
	readonly rows: readonly (readonly SqliteValue[])[];
	readonly ordinal?: string;
};

function bindingColumn(
	name: string,
	binding: NqlRuntimeBinding,
	model: ModelIR,
): ColumnIR {
	const info = binding.columnTypes?.[name];
	if (info === undefined)
		throw new InvalidOperationError(
			'SQLite operation',
			`NQL binding column "${name}" without a declared type is not supported. Bind a declared column.`,
		);
	if (info.kind === 'aggregate')
		return { name, type: 'bigint', nullable: false };
	const output = binding.declaredOutputs?.find(
		({ outputKey }) => outputKey === name,
	);
	const source = output?.source;
	const original =
		source?.kind === 'modelColumn'
			? model
					.getTable(source.table)
					?.columns.find(({ name }) => name === source.column)
			: undefined;
	return {
		...(original && bindSqliteEnum(original, model.enums, false)),
		name,
		type: info.type,
		nullable: true,
		...(info.originalDbType !== undefined && {
			originalDbType: info.originalDbType,
		}),
	};
}

export function sqliteNqlRuntimeCte(
	name: string,
	binding: NqlRuntimeBinding,
	model: ModelIR,
): UnnestCteIntent {
	const folded = new Set<string>();
	const columns = binding.columns.map((column) => {
		requireSqliteNestedOutputName(column);
		const key = foldSqliteIdentifier(column);
		if (folded.has(key))
			throw new InvalidOperationError(
				'SQLite operation',
				`Colliding output column "${column}" in NQL binding "${name}" is not supported. Give each column a name that differs by more than letter case.`,
			);
		folded.add(key);
		return bindingColumn(column, binding, model);
	});
	const rows = binding.rows.map((row) => {
		const cells = sqliteBindingCells(row);
		return columns.map(({ name: column }) => {
			const value = cells?.get(column);
			if (
				value === undefined ||
				(typeof value === 'number' && !Number.isFinite(value))
			)
				throw new TypeError(
					`Invalid SQLite capture for NQL binding "${name}" column "${column}".`,
				);
			return value;
		});
	});
	let ordinal: string | undefined;
	if (issuedValueMark(binding, NQL_BINDING_ORDERED) === true) {
		ordinal = '__dbsp_binding_order';
		while (folded.has(ordinal)) ordinal += '_';
	}
	const cte: UnnestCteIntent = {
		kind: 'unnestCte',
		name,
		columns: Object.fromEntries(columns.map(({ name }) => [name, []])),
	};
	return issueValue(cte, materialized, {
		columns,
		rows,
		...(ordinal && { ordinal }),
	} satisfies MaterializedBinding);
}

export function compileSqliteNqlRuntimeCte(
	cte: UnnestCteIntent,
	parameter: number,
):
	| (ReturnType<typeof sqliteJsonBatchSelect> &
			Omit<MaterializedBinding, 'rows'>)
	| undefined {
	const binding = issuedValueMark(cte, materialized) as
		| MaterializedBinding
		| undefined;
	if (!binding) return;
	const { columns, rows, ordinal } = binding;
	const shape = { columns, ...(ordinal && { ordinal }) };
	if (rows.length === 0)
		return {
			...shape,
			statement: selectStmt({
				targetList: [
					...columns.map(({ name }) => name),
					...(ordinal ? [ordinal] : []),
				].map((name) =>
					sqlResTarget({ A_Const: { isnull: true } }, queryLocal(name)),
				),
				where: integerNode(0),
			}),
			params: [],
		};
	return {
		...shape,
		...sqliteJsonBatchSelect(
			columns.map((column) => ({ column, type: classifySqliteColumn(column) })),
			rows,
			parameter,
			ordinal,
		),
	};
}

export function sqliteNqlCtes(
	bundle: CompiledNqlQuery,
	model: ModelIR,
): NonNullable<InsertSelectIntent['ctes']> {
	const step = issuedValueMark(bundle, NQL_PROGRAM_STEP) as
		| NqlProgramStepScope
		| undefined;
	if (!step)
		return Array.from(bundle.bindings ?? [], ([name, query]) => ({
			kind: 'simpleCte' as const,
			name,
			query,
		}));
	const dependencies = step.dependencies && new Set(step.dependencies);
	return step.names.flatMap<NonNullable<InsertSelectIntent['ctes']>[number]>(
		(name) => {
			if (dependencies && !dependencies.has(name)) return [];
			const captured = bundle.runtimeBindings?.get(name);
			if (captured) return [sqliteNqlRuntimeCte(name, captured, model)];
			const query = bundle.bindings?.get(name);
			return query ? [{ kind: 'simpleCte', name, query }] : [];
		},
	);
}
