interface DecimalParts {
	negative: boolean;
	digits: string;
	scale: number;
}

const maxIntegerDigits = 131072;
const maxFractionDigits = 16383;

function parseDecimal(input: string): DecimalParts | undefined {
	const match =
		/^[\t-\r ]*([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:e([+-]?\d+))?[\t-\r ]*$/i.exec(
			input,
		);
	if (!match) return;
	const [, sign, whole = '', fractionalTail, fractionalOnly, exponent = '0'] =
		match;
	const fraction = fractionalTail ?? fractionalOnly ?? '';
	const shift = Number(exponent);
	// PostgreSQL bounds the exponent even when the coefficient is zero.
	if (Math.abs(shift) > 1073741823) return;
	const scale = fraction.length - shift;
	const digits = (whole + fraction).replace(/^0+/, '') || '0';
	if (
		scale > maxFractionDigits ||
		(digits !== '0' && digits.length - scale > maxIntegerDigits)
	)
		return;
	return { negative: sign === '-', digits, scale };
}

/** JSONB numbers use PostgreSQL's unbounded numeric domain. */
export function isPostgresDecimal(input: string): boolean {
	return parseDecimal(input) !== undefined;
}

function formatDecimal(digits: string, scale: number): string {
	if (digits === '0' && scale <= 0) return '0';
	if (scale <= 0) return digits + '0'.repeat(-scale);
	const padded = digits.padStart(scale + 1, '0');
	return `${padded.slice(0, -scale)}.${padded.slice(-scale)}`;
}

export function encodeDecimal(
	value: unknown,
	precision: number | undefined,
	scale: number | undefined,
): string | undefined {
	if (
		typeof value !== 'string' &&
		typeof value !== 'bigint' &&
		typeof value !== 'number'
	)
		return;
	const parts = parseDecimal(String(value));
	if (!parts) return;
	let { digits } = parts;
	const targetScale = scale ?? Math.max(0, parts.scale);
	if (digits !== '0') {
		const kept = digits.length + targetScale - parts.scale;
		if (precision !== undefined && kept > precision) return;
		if (kept >= digits.length) {
			digits += '0'.repeat(kept - digits.length);
		} else if (kept < 0) {
			digits = '0';
		} else {
			const roundUp = Number(digits[kept]) >= 5;
			digits = digits.slice(0, kept) || '0';
			if (roundUp) digits = String(BigInt(digits) + 1n);
		}
		if (precision !== undefined && digits.length > precision) return;
	}
	const sign = parts.negative && digits !== '0' ? '-' : '';
	return sign + formatDecimal(digits, targetScale);
}

/** Compare canonical spellings without imposing an output scale. */
export function sameDecimalValue(left: string, right: string): boolean {
	const trimFraction = (value: string) => {
		const point = value.indexOf('.');
		if (point === -1) return value;
		let end = value.length;
		while (end > point + 1 && value[end - 1] === '0') end--;
		return value.slice(0, end === point + 1 ? point : end);
	};
	return trimFraction(left) === trimFraction(right);
}

function canonicalParts(text: string) {
	const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?$/.exec(text);
	if (!match || match[0] !== text) return;
	const [, sign = '', whole = '', fraction = ''] = match;
	if (whole.length > maxIntegerDigits || fraction.length > maxFractionDigits)
		return;
	if (sign && whole === '0' && !/[1-9]/.test(fraction)) return;
	return { sign, whole, fraction };
}

/** Read a value already in the canonical text format. */
export function readDecimalCoefficient(
	text: string,
): { coefficient: bigint; scale: number } | undefined {
	const parts = canonicalParts(text);
	if (!parts) return;
	const { sign, whole, fraction } = parts;
	return {
		coefficient: BigInt(sign + whole + fraction),
		scale: fraction.length,
	};
}

export function formatDecimalCoefficient(
	coefficient: bigint,
	scale: number,
): string {
	const sign = coefficient < 0n ? '-' : '';
	return (
		sign +
		formatDecimal(String(coefficient < 0n ? -coefficient : coefficient), scale)
	);
}

function exactDecimal(value: unknown): Coefficient {
	const exact = typeof value === 'string' && readDecimalCoefficient(value);
	if (!exact) throw new TypeError('Decimal arithmetic requires exact text.');
	return exact;
}

function exactParts(value: unknown) {
	const parts = typeof value === 'string' && canonicalParts(value);
	if (!parts) throw new TypeError('Decimal comparison requires exact text.');
	return { ...parts, fraction: parts.fraction.replace(/0+$/, '') };
}

/** Order two exact decimals by their digits, as -1, 0 or 1. Their difference can be out of range. */
export function compareDecimal(left: unknown, right: unknown): number | null {
	if (left === null || right === null) return null;
	const a = exactParts(left);
	const b = exactParts(right);
	if (a.sign !== b.sign) return a.sign ? -1 : 1;
	const larger = a.sign ? -1 : 1;
	if (a.whole.length !== b.whole.length)
		return a.whole.length > b.whole.length ? larger : -larger;
	if (a.whole !== b.whole) return a.whole > b.whole ? larger : -larger;
	if (a.fraction === b.fraction) return 0;
	return a.fraction > b.fraction ? larger : -larger;
}

/** NULL for two equal decimals, whatever their digits, such as 1.0 and 1.00. */
export function decimalNullif(left: unknown, right: unknown): string | null {
	return compareDecimal(left, right) === 0 ? null : (left as string | null);
}

export function calculateDecimal(
	left: unknown,
	operator: unknown,
	right: unknown,
): string | null {
	if (left === null || right === null) return null;
	const a = exactDecimal(left);
	const b = exactDecimal(right);

	let coefficient: bigint;
	let scale: number;
	if (operator === '*') {
		coefficient = a.coefficient * b.coefficient;
		scale = a.scale + b.scale;
		if (scale > maxFractionDigits) {
			const divisor = 10n ** BigInt(scale - maxFractionDigits);
			const magnitude = coefficient < 0n ? -coefficient : coefficient;
			const rounded = (magnitude + divisor / 2n) / divisor;
			coefficient = coefficient < 0n ? -rounded : rounded;
			scale = maxFractionDigits;
		}
	} else if (operator === '+' || operator === '-') {
		scale = Math.max(a.scale, b.scale);
		const leftAligned = a.coefficient * 10n ** BigInt(scale - a.scale);
		const rightAligned = b.coefficient * 10n ** BigInt(scale - b.scale);
		coefficient =
			operator === '+'
				? leftAligned + rightAligned
				: leftAligned - rightAligned;
	} else {
		if (b.coefficient === 0n) throw new RangeError('division by zero');
		if (operator === '/') {
			({ coefficient, scale } = divideDecimals(a, b));
		} else {
			scale = Math.max(a.scale, b.scale);
			coefficient =
				(a.coefficient * 10n ** BigInt(scale - a.scale)) %
				(b.coefficient * 10n ** BigInt(scale - b.scale));
		}
	}
	const result = formatDecimalCoefficient(coefficient, scale);
	const point = result.indexOf('.');
	const wholeLength =
		(point === -1 ? result.length : point) - Number(coefficient < 0n);
	if (wholeLength > maxIntegerDigits)
		throw new RangeError('numeric value out of range');
	return result;
}

function leadingGroup(value: bigint, scale: number) {
	if (value === 0n) return { weight: 0, digit: 0 };
	const digits = String(value);
	const weight = Math.floor((digits.length - scale - 1) / 4);
	const width = digits.length - scale - 4 * weight;
	return { weight, digit: Number(digits.slice(0, width).padEnd(width, '0')) };
}

type Coefficient = { coefficient: bigint; scale: number };

function absolute(value: bigint): bigint {
	return value < 0n ? -value : value;
}

function divideDecimals(left: Coefficient, right: Coefficient): Coefficient {
	const dividend = absolute(left.coefficient);
	const divisor = absolute(right.coefficient);
	// PostgreSQL chooses the division scale from the leading base-10000 digits.
	const numerator = leadingGroup(dividend, left.scale);
	const denominator = leadingGroup(divisor, right.scale);
	const weight =
		numerator.weight -
		denominator.weight -
		Number(numerator.digit <= denominator.digit);
	const scale = Math.min(
		1000,
		Math.max(left.scale, right.scale, 16 - 4 * weight),
	);
	const shift = scale + right.scale - left.scale;
	const top = dividend * 10n ** BigInt(Math.max(0, shift));
	const bottom = divisor * 10n ** BigInt(Math.max(0, -shift));
	const rounded = (2n * top + bottom) / (2n * bottom);
	const negative = left.coefficient < 0n !== right.coefficient < 0n;
	return { coefficient: negative ? -rounded : rounded, scale };
}

export function averageDecimal(
	sum: bigint,
	count: bigint,
	scale: number,
): string | null {
	if (count === 0n) return null;
	const average = divideDecimals(
		{ coefficient: sum, scale },
		{ coefficient: count, scale: 0 },
	);
	return formatDecimalCoefficient(average.coefficient, average.scale);
}
