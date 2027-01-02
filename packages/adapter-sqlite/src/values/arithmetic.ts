const integerNames = { 16: 'smallint', 32: 'integer', 64: 'bigint' } as const;

/** Calculate in PostgreSQL's integer type, which raises an error outside its range. */
export function calculateInteger(
	left: unknown,
	operator: unknown,
	right: unknown,
	bits: unknown,
): bigint | null {
	if (left === null || right === null) return null;
	const width = Number(bits);
	if (
		typeof left !== 'bigint' ||
		typeof right !== 'bigint' ||
		(width !== 16 && width !== 32 && width !== 64)
	)
		throw new TypeError('Integer arithmetic requires integer storage.');
	let result: bigint;
	if (operator === '+') result = left + right;
	else if (operator === '-') result = left - right;
	else if (operator === '*') result = left * right;
	else {
		if (right === 0n) throw new RangeError('division by zero');
		result = operator === '/' ? left / right : left % right;
	}
	if (BigInt.asIntN(width, result) !== result)
		throw new RangeError(`${integerNames[width]} out of range`);
	return result;
}

/** Read an integer, a decimal text or a double as the nearest double. */
export function floatValue(value: unknown): number | null {
	if (value === null) return null;
	const result = Number(value);
	if (
		!Number.isFinite(result) ||
		(result === 0 && typeof value === 'string' && /[1-9]/.test(value))
	)
		throw new RangeError(
			`"${value}" is out of range for type double precision`,
		);
	return result;
}

/** SQLite gives NULL or infinity where PostgreSQL raises these errors. */
export function calculateFloat(
	left: unknown,
	operator: unknown,
	right: unknown,
): number | null {
	const a = floatValue(left);
	const b = floatValue(right);
	if (a === null || b === null) return null;
	let result: number;
	if (operator === '+') result = a + b;
	else if (operator === '-') result = a - b;
	else if (operator === '*') result = a * b;
	else {
		if (b === 0) throw new RangeError('division by zero');
		result = a / b;
	}
	if (!Number.isFinite(result))
		throw new RangeError('value out of range: overflow');
	if (
		result === 0 &&
		a !== 0 &&
		((operator === '*' && b !== 0) || operator === '/')
	)
		throw new RangeError('value out of range: underflow');
	return result;
}
