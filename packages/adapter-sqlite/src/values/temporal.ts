import { types } from 'node:util';

const dayPattern = /^(\d{4})-(\d{2})-(\d{2})$/;
const timePattern =
	/^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|([+-])(\d{2})(?::?(\d{2})(?::?(\d{2}))?)?)?$/;

function parseDay(input: string): Date | undefined {
	if (!dayPattern.test(input) || input.startsWith('0000-')) return;
	const day = new Date(`${input}T00:00:00.000Z`);
	// Date accepts overflowing days in some months.
	if (
		Number.isFinite(day.getTime()) &&
		day.toISOString().slice(0, 10) === input
	)
		return day;
}

function parseTime(input: string) {
	const match = timePattern.exec(input);
	if (!match) return;
	const [
		,
		h = '',
		m = '',
		s = '00',
		subseconds = '',
		,
		sign,
		offsetH = '0',
		offsetM = '0',
		offsetS = '0',
	] = match;
	const hour = Number(h);
	const minute = Number(m);
	const second = Number(s);
	const fraction = subseconds.padEnd(6, '0');
	if (
		hour > 24 ||
		minute > 59 ||
		second > 59 ||
		(hour === 24 && (minute || second || Number(fraction))) ||
		Number(offsetH) > 15 ||
		Number(offsetM) > 59 ||
		Number(offsetS) > 59
	)
		return;
	const offsetSeconds =
		(Number(offsetH) * 3600 + Number(offsetM) * 60 + Number(offsetS)) *
		(sign === '-' ? -1 : 1);
	return {
		hour,
		minute,
		second,
		fraction,
		offsetSeconds,
		text: `${h}:${m}:${s}.${fraction}`,
	};
}

function dateObjectText(value: Date, local: boolean): string | undefined {
	const year = local ? value.getFullYear() : value.getUTCFullYear();
	if (!(year >= 1 && year <= 9999)) return;
	if (!local) return `${value.toISOString().slice(0, -1)}000`;
	const padded = [
		value.getMonth() + 1,
		value.getDate(),
		value.getHours(),
		value.getMinutes(),
		value.getSeconds(),
	].map((part) => String(part).padStart(2, '0'));
	const [month, day, hour, minute, second] = padded;
	const fraction = `${String(value.getMilliseconds()).padStart(3, '0')}000`;
	return (
		String(year).padStart(4, '0') +
		'-' +
		month +
		'-' +
		day +
		'T' +
		hour +
		':' +
		minute +
		':' +
		second +
		'.' +
		fraction
	);
}

export function encodeTemporal(
	kind: 'date' | 'time' | 'timestamp' | 'timestamptz',
	value: unknown,
): string | undefined {
	if (kind !== 'time' && types.isDate(value)) {
		const text = dateObjectText(new Date(value), kind !== 'timestamptz');
		if (text === undefined) return;
		if (kind === 'date') return text.slice(0, 10);
		return kind === 'timestamptz' ? `${text}Z` : text;
	}
	if (typeof value !== 'string') return;
	if (kind === 'date') return parseDay(value) ? value : undefined;
	if (kind === 'time') return parseTime(value)?.text;

	const day = parseDay(value.slice(0, 10));
	if (day && kind === 'timestamp' && value.length === 10)
		return `${value}T00:00:00.000000`;
	if (!day || !/^[T ]$/.test(value.charAt(10))) return;
	const time = parseTime(value.slice(11));
	if (!time) return;
	const offset = kind === 'timestamptz' ? time.offsetSeconds : 0;
	day.setUTCHours(time.hour, time.minute, time.second - offset);
	if (day.getUTCFullYear() < 1 || day.getUTCFullYear() > 9999) return;
	return (
		day.toISOString().slice(0, 20) +
		time.fraction +
		(kind === 'timestamptz' ? 'Z' : '')
	);
}
