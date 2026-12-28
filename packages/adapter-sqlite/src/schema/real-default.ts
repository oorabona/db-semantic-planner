import { defaultTokenText } from './sql.js';

export function shortExactRealLiteral(sql: string): string | undefined {
	const match = /^[-+]?(\d{1,9})\.(\d{1,6})$/.exec(sql);
	if (!match) return;
	const [, whole = '', fraction = ''] = match;
	// An integer coefficient over 10^n is dyadic if the 5^n factor cancels.
	// The bounded coefficient remains exactly representable as a double.
	if (BigInt(whole + fraction) % 5n ** BigInt(fraction.length) === 0n)
		return String(Number(sql));
}

export function exactRealDefault(value: number): string {
	if (Number.isSafeInteger(value)) return String(value);
	const bytes = new DataView(new ArrayBuffer(8));
	bytes.setFloat64(0, value);
	const bits = bytes.getBigUint64(0);
	const implicitBit = 1n << 52n;
	const exponent = Number((bits >> 52n) & 0x7ffn);
	const fraction = bits & (implicitBit - 1n);
	const significand = exponent === 0 ? fraction : implicitBit + fraction;
	const signed = bits >> 63n ? -significand : significand;
	const scale = Math.max(exponent, 1) - 1023 - 52;
	const operator = scale < 0 ? '/' : '*';
	let remaining = Math.abs(scale);
	let sql = `CAST(${signed} AS REAL)`;
	// Each factor stays within SQLite's signed 64-bit literal range. Scaling
	// the significand by powers of two preserves the encoded double exactly.
	while (remaining > 0) {
		const chunk = Math.min(remaining, 62);
		sql += ` ${operator} ${1n << BigInt(chunk)}`;
		remaining -= chunk;
	}
	return sql;
}

export function readExactRealDefault(sql: string): number | undefined {
	const match =
		/^CAST \( (- )?(\d{1,16}) AS REAL \)((?: [*/] \d{1,19}){1,18})$/i.exec(
			defaultTokenText(sql),
		);
	if (!match) return;
	const [, negative, significand = '', factors = ''] = match;
	const signed = `${negative ? '-' : ''}${significand}`;
	let value = Number(signed);
	for (const [, operator, factor] of factors.matchAll(/ ([*/]) (\d+)/g)) {
		const power = Number(factor);
		value = operator === '*' ? value * power : value / power;
	}
	if (
		Number.isFinite(value) &&
		exactRealDefault(value) === `CAST(${signed} AS REAL)${factors}`
	)
		return value;
}
