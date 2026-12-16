// Object fixtures describe the labels the simulated driver receives from the
// server. A query requesting array mode receives those values by position.
function inArrayMode(result: unknown): unknown {
	if (Array.isArray(result)) return result.map(inArrayMode);
	if (
		result === null ||
		typeof result !== 'object' ||
		!('rows' in result) ||
		!Array.isArray(result.rows)
	)
		return result;
	const rows: readonly unknown[] = result.rows;
	const described = 'fields' in result && Array.isArray(result.fields);
	if (Array.isArray(rows[0]) || (described && rows.length === 0)) return result;
	const descriptions = (described ? result.fields : []) as { name: string }[];
	const fields = Object.keys((rows[0] ?? {}) as object).map(
		(name) => descriptions.find((field) => field.name === name) ?? { name },
	);
	return {
		...result,
		fields,
		rows: rows.map((row) =>
			fields.map(({ name }) => (row as Record<string, unknown>)[name]),
		),
	};
}

const instrumented = new WeakSet<object>();

function installArrayMode(connection: unknown): void {
	if (
		connection === null ||
		typeof connection !== 'object' ||
		instrumented.has(connection)
	)
		return;
	instrumented.add(connection);
	const driver = connection as { query?: unknown; connect?: unknown };
	if (typeof driver.query === 'function') {
		driver.query = new Proxy(driver.query, {
			apply(query, receiver, argumentsList) {
				const result = Reflect.apply(query, receiver, argumentsList);
				const input: unknown = argumentsList[0];
				return input &&
					typeof input === 'object' &&
					'rowMode' in input &&
					input.rowMode === 'array'
					? Promise.resolve(result).then(inArrayMode)
					: result;
			},
		});
	}
	if (typeof driver.connect === 'function') {
		driver.connect = new Proxy(driver.connect, {
			apply(connect, receiver, argumentsList) {
				return Promise.resolve(
					Reflect.apply(connect, receiver, argumentsList),
				).then((client) => {
					installArrayMode(client);
					return client;
				});
			},
		});
	}
}

/** Preserve the query spies and their original arguments for assertions. */
export function withMockDriverRows<
	F extends
		| ((...args: never[]) => unknown)
		| (abstract new (
				...args: never[]
		  ) => object),
>(create: F): F {
	return new Proxy(create, {
		apply(factory, receiver, argumentsList) {
			installArrayMode(argumentsList[0]);
			return Reflect.apply(
				factory as (...args: unknown[]) => unknown,
				receiver,
				argumentsList,
			);
		},
		construct(factory, argumentsList, newTarget) {
			installArrayMode(argumentsList[0]);
			return Reflect.construct(factory, argumentsList, newTarget);
		},
	});
}

export function driverQueryText(input: string | { text: string }): string {
	return typeof input === 'string' ? input : input.text;
}
