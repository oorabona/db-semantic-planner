// Browser shim for `pg-copy-streams`.
//
// The browser playground only compiles queries: no connection, so no COPY.
function unavailable(): never {
	throw new Error('COPY is unavailable in the browser docs bundle');
}

export const from = unavailable;
export const to = unavailable;
