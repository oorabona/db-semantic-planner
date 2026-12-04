// Browser shim for `node:util/types`.
//
// The browser bundle cannot detect proxies, and the replay machinery this
// feeds never runs in the playground because no physical PostgreSQL client
// exists there.
export function isProxy(_value: unknown): boolean {
	return false;
}

const nativeDateGetTime = Date.prototype.getTime;

export function isDate(value: unknown): value is Date {
	if (typeof value !== 'object' || value === null) return false;
	try {
		nativeDateGetTime.call(value);
		return true;
	} catch (error) {
		if (!(error instanceof TypeError)) throw error;
		return false;
	}
}

export default { isDate, isProxy };
