export function sqliteName(name: string): string {
	return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export function quoteIdentifier(name: string): string {
	if (name.length === 0 || /[\0\p{Surrogate}]/u.test(name)) {
		throw new Error(`Invalid SQLite identifier ${JSON.stringify(name)}`);
	}
	return `"${name.replaceAll('"', '""')}"`;
}

export function quoteText(value: string): string {
	if (value.includes('\0')) {
		throw new Error('A SQLite SQL literal cannot contain NUL');
	}
	return `'${value.replaceAll("'", "''")}'`;
}

export interface SqliteSchemaOptions {
	readonly schema?: string;
}

export function requireMain(options: SqliteSchemaOptions): void {
	if (options.schema !== undefined && sqliteName(options.schema) !== 'main') {
		throw new Error(
			`SQLite schema ${JSON.stringify(options.schema)} is unsupported. Use main`,
		);
	}
}

interface Token {
	readonly kind: 'word' | 'quoted' | 'string' | 'punctuation';
	readonly value: string;
	readonly start: number;
	readonly end: number;
	readonly depth: number;
}

function isWordCharacter(character: string): boolean {
	return /[a-zA-Z0-9_$\u0080-\u{10ffff}]/u.test(character);
}

function tokenize(sql: string): Token[] {
	const tokens: Token[] = [];
	let depth = 0;
	let offset = 0;
	while (offset < sql.length) {
		const start = offset;
		const character = sql.charAt(offset);
		if (/\s/u.test(character)) {
			offset++;
			continue;
		}
		if (sql.startsWith('--', offset)) {
			const newline = sql.indexOf('\n', offset + 2);
			offset = newline === -1 ? sql.length : newline + 1;
			continue;
		}
		if (sql.startsWith('/*', offset)) {
			const end = sql.indexOf('*/', offset + 2);
			if (end === -1) throw new Error('Unclosed SQLite comment');
			offset = end + 2;
			continue;
		}
		if (
			character === "'" ||
			character === '"' ||
			character === '`' ||
			character === '['
		) {
			const closing = character === '[' ? ']' : character;
			offset++;
			while (offset < sql.length) {
				if (sql[offset] !== closing) {
					offset++;
					continue;
				}
				if (closing === ']' || sql[offset + 1] !== closing) break;
				offset += 2;
			}
			if (offset === sql.length)
				throw new Error('Unclosed SQLite quoted token');
			const content = sql.slice(start + 1, offset++);
			tokens.push({
				kind: character === "'" ? 'string' : 'quoted',
				value:
					closing === ']'
						? content
						: content.replaceAll(closing.repeat(2), closing),
				start,
				end: offset,
				depth,
			});
			continue;
		}
		if (isWordCharacter(character)) {
			offset++;
			while (offset < sql.length && isWordCharacter(sql.charAt(offset)))
				offset++;
			tokens.push({
				kind: 'word',
				value: sql.slice(start, offset),
				start,
				end: offset,
				depth,
			});
			continue;
		}
		tokens.push({
			kind: 'punctuation',
			value: character,
			start,
			end: ++offset,
			depth,
		});
		if (character === '(') depth++;
		if (character === ')' && --depth < 0) {
			throw new Error('Unbalanced SQLite parentheses');
		}
	}
	if (depth !== 0) throw new Error('Unbalanced SQLite parentheses');
	return tokens;
}

function word(token: Token | undefined, spelling: string): boolean {
	return token?.kind === 'word' && sqliteName(token.value) === spelling;
}

function punctuation(token: Token | undefined, spelling: string): boolean {
	return token?.kind === 'punctuation' && token.value === spelling;
}

export interface ObservedCheck {
	readonly name?: string;
	readonly expression: string;
}

export function readTableSql(sql: string) {
	const tokens = tokenize(sql);
	const checks: ObservedCheck[] = [];
	let autoincrement = false;
	let uniqueClauses = 0;
	let referenceTarget: number | undefined;
	const unsupported = new Set<string>();
	for (const [index, token] of tokens.entries()) {
		if (token.depth !== 1) continue;
		if (punctuation(token, ',')) referenceTarget = undefined;
		if (token.kind !== 'word') continue;
		const next = tokens[index + 1];
		switch (sqliteName(token.value)) {
			case 'check': {
				referenceTarget = undefined;
				if (next === undefined || !punctuation(next, '(')) {
					throw new Error('Unread SQLite CHECK expression');
				}
				let closing = index + 2;
				while (
					closing < tokens.length &&
					!(
						tokens[closing]?.depth === next.depth + 1 &&
						punctuation(tokens[closing], ')')
					)
				)
					closing++;
				const end = tokens[closing];
				if (end === undefined)
					throw new Error('Unread SQLite CHECK expression');
				const name = word(tokens[index - 2], 'constraint')
					? tokens[index - 1]?.value
					: undefined;
				checks.push({
					...(name === undefined ? {} : { name }),
					expression: `CHECK (${sql.slice(next.end, end.start)})`,
				});
				break;
			}
			case 'autoincrement':
				autoincrement = true;
				break;
			case 'unique':
				referenceTarget = undefined;
				uniqueClauses++;
				break;
			case 'collate':
				referenceTarget = undefined;
				unsupported.add(
					'may have a collation the SQLite adapter does not read',
				);
				break;
			case 'deferrable':
				if (!word(tokens[index - 1], 'not')) {
					unsupported.add(
						'has a deferrable constraint the SQLite adapter does not read',
					);
				}
				break;
			case 'references':
				referenceTarget = index + 1;
				break;
			case 'constraint':
			case 'primary':
				referenceTarget = undefined;
				break;
			case 'default':
				if (!word(tokens[index - 1], 'set')) referenceTarget = undefined;
				break;
			case 'match':
				if (
					referenceTarget !== undefined &&
					index > referenceTarget &&
					next?.depth === 1 &&
					next.kind !== 'punctuation'
				) {
					unsupported.add(
						'has a foreign-key MATCH clause the SQLite adapter does not read',
					);
				}
				break;
			case 'on':
				if (word(next, 'conflict') && !word(tokens[index + 2], 'abort')) {
					unsupported.add(
						'has an ON CONFLICT policy the SQLite adapter does not read',
					);
				}
				break;
		}
	}
	return { checks, autoincrement, uniqueClauses, unsupported };
}

export function readPartialIndex(sql: string): string {
	const predicate = tokenize(sql).find(
		(token) => token.depth === 0 && word(token, 'where'),
	);
	if (predicate === undefined)
		throw new Error('Unread SQLite partial-index predicate');
	return sql.slice(predicate.end).trim();
}

/** Limit an authored fragment to one expression without interpreting its SQL. */
export function expressionSql(sql: string): string {
	const tokens = tokenize(sql);
	const last = tokens.at(-1);
	if (
		last === undefined ||
		sql.includes('\0') ||
		tokens.some((token) => punctuation(token, ';'))
	) {
		throw new Error('Expected one SQLite expression');
	}
	const trimmed = sql.trim();
	return sql.slice(last.end).includes('--') ? `${trimmed}\n` : trimmed;
}

export function renderCheck(sql: string): string {
	const tokens = tokenize(sql);
	const opening = tokens[1];
	const closing = tokens.at(-1);
	if (
		!word(tokens[0], 'check') ||
		opening === undefined ||
		!punctuation(opening, '(') ||
		closing === undefined ||
		!punctuation(closing, ')') ||
		tokens.slice(2, -1).some((token) => token.depth < 1)
	) {
		throw new Error('Expected one SQLite CHECK expression');
	}
	return `CHECK (${expressionSql(sql.slice(opening.end, closing.start))})`;
}
