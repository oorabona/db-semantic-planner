import { EXPRESSION_BRAND } from '@dbsp/types';
import { issuedValueMark } from '@dbsp/types/internal';
import type {
	BaseAdapter,
	CompiledQuery,
	CompileOptions,
	CompilingAdapter,
} from '../adapter.js';
import type { MutationIntent } from '../intent-ast.js';
import { forEachCapabilityExpression } from '../path-ref-scan.js';
import type { PlanReport } from '../planner.js';
import { InvalidOperationError } from './errors.js';

export function assertExpressionSupport(
	adapter: BaseAdapter,
	intent: unknown,
	isQuery: boolean,
	resolved?: PlanReport['execution'],
): void {
	const capabilities = adapter.capabilities;
	const arrays = capabilities?.supportsArrayType !== false;
	const windows = capabilities?.supportsWindowFunctions !== false;
	if (arrays && windows) return;
	const visit = (kind: 'array' | 'window') => {
		if (kind === 'array' && !arrays)
			throw new InvalidOperationError(
				'array()',
				'Native array expressions are not supported by this adapter. Use a scalar membership filter for a list of values.',
			);
		if (kind === 'window' && !windows)
			throw new InvalidOperationError(
				'window expression',
				'Window expressions are not supported by this adapter. Use an ordinary projection or GROUP BY.',
			);
	};
	forEachCapabilityExpression(intent, isQuery, visit);
	// Planning adds table default filters to the resolved conditions.
	if (resolved) forEachCapabilityExpression(resolved, false, visit);
}

export function assertMutationSupport(
	adapter: BaseAdapter,
	intent: MutationIntent,
): void {
	if (
		adapter.capabilities?.supportsReturning === false &&
		(intent.returning?.length || intent.returningItems?.length)
	)
		throw new InvalidOperationError(
			intent.type,
			'RETURNING is not supported by this adapter. Run the mutation without requesting returned columns.',
		);
	if (
		adapter.capabilities?.supportsArrayType !== false &&
		adapter.capabilities?.supportsWindowFunctions !== false
	)
		return;
	if ('where' in intent) assertExpressionSupport(adapter, intent.where, false);
	if ('select' in intent)
		assertExpressionSupport(
			adapter,
			{ kind: 'cteQuery', query: intent.select, ctes: intent.ctes },
			true,
		);
	if ('sourceQuery' in intent)
		assertExpressionSupport(adapter, intent.sourceQuery, true);
	const checkRow = (row: Readonly<Record<string, unknown>>) => {
		for (const { value } of Object.values(
			Object.getOwnPropertyDescriptors(row),
		)) {
			if (issuedValueMark(value, EXPRESSION_BRAND) === true)
				assertExpressionSupport(
					adapter,
					Object.getOwnPropertyDescriptor(value, 'intent')?.value,
					false,
				);
		}
	};
	if ('values' in intent) for (const row of intent.values) checkRow(row);
	if ('set' in intent) checkRow(intent.set);
	if ('scalarSet' in intent && intent.scalarSet) checkRow(intent.scalarSet);
	if ('action' in intent && intent.action.type === 'doUpdate') {
		assertExpressionSupport(adapter, intent.action.where, false);
		if (intent.action.set) checkRow(intent.action.set);
	}
}

export function compileReadIntent<T>(
	adapter: CompilingAdapter,
	report: PlanReport,
	options?: CompileOptions,
): CompiledQuery<T> {
	assertExpressionSupport(adapter, report.intent, true, report.execution);
	return adapter.compile<T>(report, options);
}
