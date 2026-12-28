import type {
	AggregateOptions,
	DatabaseSync,
	SQLOutputValue,
} from 'node:sqlite';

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

function leadingGroup(value: bigint) {
	const digits = String(value);
	const weight = Math.floor((digits.length - 1) / 4);
	return { weight, digit: Number(digits.slice(0, digits.length - 4 * weight)) };
}

function integerAverage({ sum, count }: IntegerState): string | null {
	if (count === 0n) return null;
	const magnitude = sum < 0n ? -sum : sum;
	// PostgreSQL chooses numeric division scale using base-10000 digits.
	const numerator = leadingGroup(magnitude);
	const denominator = leadingGroup(count);
	const weight =
		numerator.weight -
		denominator.weight -
		Number(numerator.digit <= denominator.digit);
	const scale = Math.max(0, 16 - 4 * weight);
	const shifted = magnitude * 10n ** BigInt(scale);
	const rounded = (2n * shifted + count) / (2n * count);
	const sign = sum < 0n && rounded !== 0n ? '-' : '';
	const digits = String(rounded).padStart(scale + 1, '0');
	return scale === 0
		? sign + digits
		: `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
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
		result: integerAverage,
	} as unknown as AggregateOptions);
}
