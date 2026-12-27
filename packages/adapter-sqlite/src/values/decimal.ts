interface DecimalParts {
	negative: boolean;
	digits: string;
	scale: number;
}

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
	if (scale > 16383 || (digits !== '0' && digits.length - scale > 131072))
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
