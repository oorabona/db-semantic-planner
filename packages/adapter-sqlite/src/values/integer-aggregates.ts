import type {
	AggregateOptions,
	DatabaseSync,
	SQLOutputValue,
} from 'node:sqlite';
import { averageDecimal } from './decimal.js';

export const sqliteIntegerAggregates = {
	sum: 'dbsp_integer_sum',
	avg: 'dbsp_integer_avg',
} as const;

interface IntegerState {
	sum: bigint;
	count: bigint;
}

function changeIntegerState(
	state: IntegerState,
	value: SQLOutputValue,
	delta: bigint,
): IntegerState {
	if (value === null) return state;
	if (typeof value !== 'bigint')
		throw new TypeError('SQLite integer aggregates require integer storage.');
	state.sum += value * delta;
	state.count += delta;
	return state;
}

export function registerSqliteIntegerAggregates(database: DatabaseSync): void {
	const accumulator = {
		start: (): IntegerState => ({ sum: 0n, count: 0n }),
		step(state: IntegerState, value: SQLOutputValue): IntegerState {
			return changeIntegerState(state, value, 1n);
		},
		inverse(state: IntegerState, value: SQLOutputValue): IntegerState {
			return changeIntegerState(state, value, -1n);
		},
		useBigIntArguments: true,
		directOnly: true,
	};
	// Node retains the accumulator as a JavaScript value. The SQLite type
	// declarations restrict it to SQL inputs, even though only the result is bound.
	database.aggregate(sqliteIntegerAggregates.sum, {
		...accumulator,
		result: ({ sum, count }: IntegerState) =>
			count === 0n ? null : String(sum),
	} as unknown as AggregateOptions);
	database.aggregate(sqliteIntegerAggregates.avg, {
		...accumulator,
		result: ({ sum, count }: IntegerState) => averageDecimal(sum, count, 0),
	} as unknown as AggregateOptions);
}
