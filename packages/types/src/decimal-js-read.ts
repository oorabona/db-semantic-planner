import { convertBigintJsReadValue } from './bigint-js-read.js';
import type { ColumnJsReadType, ColumnReadFamily } from './model-ir.js';

export interface NumericReadConversionContext {
	/** The declared column read; absent for the output of an expression. */
	readonly table?: string;
	readonly column?: string;
	readonly outputKey: string;
}

type Rational = { readonly numerator: bigint; readonly denominator: bigint };

const DECIMAL_TEXT = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
const FRACTION_MASK = (1n << 52n) - 1n;
// PostgreSQL numeric has at most 131072 integral and 16383 fractional digits.
const MAX_NUMERIC_TEXT_LENGTH = 150000;
const bits = new DataView(new ArrayBuffer(8));

function decimalRational(
	value: string,
	ctx: NumericReadConversionContext,
): Rational | undefined {
	const match = DECIMAL_TEXT.exec(value);
	if (match === null) return undefined;
	const rawFraction = match[3] ?? '';
	let fractionEnd = rawFraction.length;
	while (fractionEnd > 0 && rawFraction.charCodeAt(fractionEnd - 1) === 48)
		fractionEnd--;
	const fraction = rawFraction.slice(0, fractionEnd);
	const exponent = Number(match[4] ?? '0') - fraction.length;
	if (!Number.isSafeInteger(exponent) || exponent < -16383 || exponent > 131071)
		throw decimalConversionError(
			ctx,
			'decimal text exceeds PostgreSQL numeric bounds',
		);
	const sign = match[1] === '-' ? -1n : 1n;
	const coefficient = sign * BigInt(`${match[2]}${fraction}`);
	return exponent >= 0
		? { numerator: coefficient * 10n ** BigInt(exponent), denominator: 1n }
		: { numerator: coefficient, denominator: 10n ** BigInt(-exponent) };
}

function numberRational(value: number): Rational {
	bits.setFloat64(0, value, false);
	const representation = bits.getBigUint64(0, false);
	const sign = representation >> 63n ? -1n : 1n;
	const exponentBits = Number((representation >> 52n) & 0x7ffn);
	const mantissa = representation & FRACTION_MASK;
	const coefficient = exponentBits === 0 ? mantissa : (1n << 52n) | mantissa;
	const exponent = exponentBits === 0 ? -1074 : exponentBits - 1023 - 52;
	return exponent >= 0
		? {
				numerator: sign * coefficient * 2n ** BigInt(exponent),
				denominator: 1n,
			}
		: {
				numerator: sign * coefficient,
				denominator: 2n ** BigInt(-exponent),
			};
}

function sameValue(left: Rational, right: Rational): boolean {
	return (
		left.numerator * right.denominator === right.numerator * left.denominator
	);
}

function decimalConversionError(
	ctx: NumericReadConversionContext,
	reason: string,
	target: 'number' | 'string' = 'number',
): RangeError {
	return new RangeError(
		ctx.column === undefined
			? `Cannot convert decimal output "${ctx.outputKey}" to ${target}: ${reason}.`
			: `Cannot convert decimal column "${ctx.table}.${ctx.column}" output key "${ctx.outputKey}" to ${target}: ${reason}.`,
	);
}

export function convertDecimalJsReadValue(
	value: unknown,
	js: 'string' | 'number',
	ctx: NumericReadConversionContext,
): unknown {
	if (value === null || value === undefined) return value;
	if (typeof value !== 'string') {
		throw decimalConversionError(
			ctx,
			'expected exact decimal text from the driver',
			js,
		);
	}
	if (js === 'string') return value;
	if (value.length > MAX_NUMERIC_TEXT_LENGTH)
		throw decimalConversionError(
			ctx,
			'decimal text exceeds PostgreSQL numeric bounds',
		);
	const converted = Number(value);
	if (!Number.isFinite(converted)) {
		throw decimalConversionError(ctx, 'expected a finite decimal value');
	}
	const original = decimalRational(value, ctx);
	if (original === undefined) {
		throw decimalConversionError(ctx, 'expected a finite decimal value');
	}
	if (!sameValue(original, numberRational(converted))) {
		throw decimalConversionError(
			ctx,
			'value is not exactly representable as a JavaScript number',
		);
	}
	const parameter = decimalRational(String(converted), ctx);
	if (parameter === undefined || !sameValue(original, parameter)) {
		throw decimalConversionError(
			ctx,
			'ordinary JavaScript SQL parameter text would change the value',
		);
	}
	return converted;
}

export function convertDeclaredNumericReadValue(
	value: unknown,
	conversion: {
		readonly js: ColumnJsReadType;
		readonly readFamily?: ColumnReadFamily;
	},
	ctx: NumericReadConversionContext,
): unknown {
	if (conversion.readFamily === 'decimal') {
		if (conversion.js === 'bigint') {
			throw decimalConversionError(ctx, "js:'bigint' is invalid for decimal");
		}
		return convertDecimalJsReadValue(value, conversion.js, ctx);
	}
	return convertBigintJsReadValue(value, conversion.js, {
		...ctx,
		strictString: true,
		includeValue: false,
	});
}
