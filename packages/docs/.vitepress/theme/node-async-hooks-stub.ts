// Browser shim for `node:async_hooks`.
//
// `@dbsp/core` keeps its hook re-entrancy guard in an AsyncLocalStorage. The
// playground registers no hooks, so the guard never holds a store there: `run`
// calls its function and `getStore` reports no active store.
export class AsyncLocalStorage<T> {
	getStore(): T | undefined {
		return undefined;
	}

	run<R>(_store: T, fn: () => R): R {
		return fn();
	}
}

export default { AsyncLocalStorage };
