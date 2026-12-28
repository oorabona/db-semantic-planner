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

export function trimSqliteWhitespace(sql: string): string {
	return sql.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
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
		if (character === '\uFEFF' || /[\t\n\f\r ]/.test(character)) {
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

export function keySignature(columns: readonly string[]): string {
	return JSON.stringify(columns.map(sqliteName));
}

function keyColumns(
	tokens: readonly Token[],
	opening: number,
	column: string | undefined,
): string[] {
	if (column !== undefined) return [column];
	if (!punctuation(tokens[opening], '(')) return [];
	const columns: string[] = [];
	let nextColumn = true;
	for (let index = opening + 1; index < tokens.length; index++) {
		const token = tokens[index];
		if (
			!token ||
			token.depth < 2 ||
			(token.depth === 2 && punctuation(token, ')'))
		)
			break;
		if (token.depth !== 2) continue;
		if (punctuation(token, ',')) nextColumn = true;
		else if (nextColumn) {
			columns.push(token.value);
			nextColumn = false;
		}
	}
	return columns;
}

const TABLE_CONSTRAINTS = new Set([
	'check',
	'constraint',
	'foreign',
	'primary',
	'unique',
]);

/** Definitions can use SQLite's legacy single-quoted spelling for names. */
export function sqlMentionsName(sql: string, name: string): boolean {
	const key = sqliteName(name);
	return tokenize(sql).some(
		(token) => token.kind !== 'punctuation' && sqliteName(token.value) === key,
	);
}

export function sqlMentionsColumn(expression: string, name: string): boolean {
	const tokens = tokenize(expression);
	const key = sqliteName(name);
	return tokens.some(
		(token, index) =>
			token.kind !== 'punctuation' &&
			// A single-quoted token after a qualifier can name a column.
			(token.kind !== 'string' || punctuation(tokens[index - 1], '.')) &&
			sqliteName(token.value) === key,
	);
}

export function sqlUsesIndex(sql: string, name: string): boolean {
	const tokens = tokenize(sql);
	const key = sqliteName(name);
	return tokens.some((token, index) => {
		const identifier = tokens[index + 2];
		return (
			word(token, 'indexed') &&
			word(tokens[index + 1], 'by') &&
			identifier !== undefined &&
			identifier.kind !== 'punctuation' &&
			sqliteName(identifier.value) === key
		);
	});
}

/** Prove an explicitly qualified trigger owner and isolate its WHEN/body SQL. */
export function qualifiedTriggerOwner(sql: string, table: string) {
	const tokens = tokenize(sql);
	const key = sqliteName(table);
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (word(token, 'when') || word(token, 'begin')) break;
		if (!word(token, 'on') || !punctuation(tokens[index + 2], '.')) continue;
		const schema = tokens[index + 1];
		const target = tokens[index + 3];
		if (schema && target && sqliteName(target.value) === key)
			return {
				schema: sqliteName(schema.value),
				suffix: sql.slice(target.end),
			};
	}
}

export function tableColumnDefinitions(
	sql: string,
): ReadonlyMap<string, string> {
	const tokens = tokenize(sql);
	const definitions = new Map<string, string>();
	let start =
		tokens.findIndex((token) => token.depth === 0 && punctuation(token, '(')) +
		1;
	if (start === 0) return definitions;
	for (let index = start; index < tokens.length; index++) {
		const token = tokens[index];
		if (
			token?.depth !== 1 ||
			(!punctuation(token, ',') && !punctuation(token, ')'))
		)
			continue;
		const name = tokens[start];
		if (
			name &&
			(name.kind !== 'word' || !TABLE_CONSTRAINTS.has(sqliteName(name.value)))
		) {
			definitions.set(
				sqliteName(name.value),
				trimSqliteWhitespace(sql.slice(name.start, token.start)),
			);
		}
		start = index + 1;
		if (punctuation(token, ')')) break;
	}
	return definitions;
}

export function readTableSql(sql: string) {
	const tokens = tokenize(sql);
	const checks: ObservedCheck[] = [];
	const unread: { object?: string; reason: string }[] = [];
	const conflictPolicies: {
		object: string;
		policy: string;
		ignored?: 'CHECK' | 'NULL';
	}[] = [];
	const collatedColumns = new Set<string>();
	const unreadForeignKeys = new Map<string, string>();
	let autoincrement = false;
	let uniqueClauses = 0;
	let start =
		tokens.findIndex((token) => token.depth === 0 && punctuation(token, '(')) +
		1;
	let column: string | undefined;
	let referenceTarget: number | undefined;
	let foreignColumns: string[] = [];
	let key:
		| {
				kind: 'PRIMARY KEY' | 'UNIQUE' | 'NOT NULL' | 'NULL';
				columns: string[];
		  }
		| { kind: 'CHECK'; label: string }
		| undefined;
	for (const [index, token] of tokens.entries()) {
		if (token.depth !== 1) continue;
		if (punctuation(token, ',')) {
			start = index + 1;
			referenceTarget = undefined;
			foreignColumns = [];
			key = undefined;
			continue;
		}
		if (index === start) {
			column =
				token.kind === 'word' && TABLE_CONSTRAINTS.has(sqliteName(token.value))
					? undefined
					: token.value;
		}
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
				const expression = `CHECK (${sql.slice(next.end, end.start)})`;
				checks.push({
					...(name === undefined ? {} : { name }),
					expression,
				});
				key = {
					kind: 'CHECK',
					label:
						name === undefined ? expression : `CHECK ${JSON.stringify(name)}`,
				};
				break;
			}
			case 'autoincrement':
				autoincrement = true;
				break;
			case 'unique':
				referenceTarget = undefined;
				uniqueClauses++;
				key = {
					kind: 'UNIQUE',
					columns: keyColumns(tokens, index + 1, column),
				};
				break;
			case 'collate':
				referenceTarget = undefined;
				if (next !== undefined && sqliteName(next.value) === 'binary') break;
				if (column !== undefined) collatedColumns.add(sqliteName(column));
				unread.push({
					...(column === undefined ? {} : { object: column }),
					reason: 'may have a collation the SQLite adapter does not read',
				});
				break;
			case 'deferrable':
				if (referenceTarget !== undefined && !word(tokens[index - 1], 'not')) {
					unreadForeignKeys.set(
						keySignature(foreignColumns),
						'Deferrable SQLite foreign keys are unsupported',
					);
				}
				break;
			case 'foreign':
				if (word(next, 'key'))
					foreignColumns = keyColumns(tokens, index + 2, column);
				break;
			case 'references':
				referenceTarget = index + 1;
				if (column !== undefined) foreignColumns = [column];
				break;
			case 'constraint':
				referenceTarget = undefined;
				key = undefined;
				break;
			case 'primary':
				referenceTarget = undefined;
				key = {
					kind: 'PRIMARY KEY',
					columns: keyColumns(tokens, index + 2, column),
				};
				break;
			case 'not':
				if (word(next, 'null') && column !== undefined) {
					referenceTarget = undefined;
					key = { kind: 'NOT NULL', columns: [column] };
				}
				break;
			case 'null':
				if (
					column !== undefined &&
					!word(tokens[index - 1], 'not') &&
					!word(tokens[index - 1], 'set') &&
					!word(tokens[index - 1], 'default')
				)
					key = { kind: 'NULL', columns: [column] };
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
					unreadForeignKeys.set(
						keySignature(foreignColumns),
						'SQLite foreign-key MATCH clauses are unsupported',
					);
				}
				break;
			case 'on':
				if (word(next, 'conflict') && key) {
					conflictPolicies.push({
						object:
							key.kind === 'CHECK'
								? key.label
								: `${key.kind} (${key.columns.join(', ')})`,
						policy: tokens[index + 2]?.value.toUpperCase() ?? '',
						...(key.kind === 'CHECK' || key.kind === 'NULL'
							? { ignored: key.kind }
							: {}),
					});
				}
				break;
		}
	}
	return {
		checks,
		autoincrement,
		uniqueClauses,
		unread,
		conflictPolicies,
		collatedColumns,
		unreadForeignKeys,
	};
}

export function readPartialIndex(sql: string): string {
	const predicate = tokenize(sql).find(
		(token) => token.depth === 0 && word(token, 'where'),
	);
	if (predicate === undefined)
		throw new Error('Unread SQLite partial-index predicate');
	return trimSqliteWhitespace(sql.slice(predicate.end));
}

export function portableDefault(sql: string): string | undefined {
	const tokens = tokenize(sql);
	const [name, opening, closing] = tokens;
	if (name?.kind !== 'word') return undefined;
	if (tokens.length === 1 && word(name, 'current_timestamp'))
		return 'current_timestamp';
	if (
		tokens.length === 3 &&
		punctuation(opening, '(') &&
		punctuation(closing, ')')
	)
		return `${sqliteName(name.value)}()`;
	return undefined;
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
	const trimmed = trimSqliteWhitespace(sql);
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
