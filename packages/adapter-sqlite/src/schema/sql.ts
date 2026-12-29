import { isWellFormedText } from '../values/json.js';

export function sqliteName(name: string): string {
	return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export function sqliteAffinity(declaration: string, strict: boolean): string {
	const type = declaration.toUpperCase();
	if (type.includes('INT')) return 'INTEGER';
	if (type.includes('CHAR') || type.includes('CLOB') || type.includes('TEXT'))
		return 'TEXT';
	if (type.includes('BLOB') || type === '' || (strict && type === 'ANY'))
		return 'BLOB';
	if (type.includes('REAL') || type.includes('FLOA') || type.includes('DOUB'))
		return 'REAL';
	return 'NUMERIC';
}

export function quoteIdentifier(name: string): string {
	return quoteDelimitedIdentifier(name, '"');
}

/** A column term must never fall back to a SQL string on a borrowed handle. */
export function quoteIndexColumn(name: string): string {
	return quoteDelimitedIdentifier(name, '`');
}

function quoteDelimitedIdentifier(name: string, delimiter: '"' | '`'): string {
	if (name.length === 0 || /[\0\p{Surrogate}]/u.test(name)) {
		throw new Error(`Invalid SQLite identifier ${JSON.stringify(name)}`);
	}
	return `${delimiter}${name.replaceAll(delimiter, delimiter + delimiter)}${delimiter}`;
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
	const whitespace = '\t\n\f\r ';
	let start = 0;
	let end = sql.length;
	while (start < end && whitespace.includes(sql.charAt(start))) start++;
	while (end > start && whitespace.includes(sql.charAt(end - 1))) end--;
	return sql.slice(start, end);
}

function isWordCharacter(character: string): boolean {
	return /[a-zA-Z0-9_$\u0080-\u{10ffff}]/u.test(character);
}

export function afterStatementTrivia(sql: string, start = 0): number {
	const trivia =
		/[\t\n\f\r ;\uFEFF]+|--[^\n]*|\/\*(?=[\s\S])(?:[\s\S]*?\*\/|[\s\S]*)/y;
	trivia.lastIndex = start;
	let offset = start;
	while (trivia.test(sql)) offset = trivia.lastIndex;
	return offset;
}

function tokenize(sql: string, stopAtSemicolon = false): Token[] {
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
			if (end === -1 && stopAtSemicolon && offset + 2 < sql.length) break;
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
		if (stopAtSemicolon && character === ';') return tokens;
		if (character === '(') depth++;
		if (character === ')' && --depth < 0) {
			throw new Error('Unbalanced SQLite parentheses');
		}
	}
	if (depth !== 0) throw new Error('Unbalanced SQLite parentheses');
	return tokens;
}

/** Configuration commands may change the handle during native preparation. */
export function configurationHasStatementTail(sql: string): boolean {
	const start = afterStatementTrivia(sql);
	const keyword = /[a-zA-Z]+/y;
	keyword.lastIndex = start;
	const readWord = (): string | undefined => {
		const match = keyword.exec(sql);
		if (!match || isWordCharacter(sql.charAt(keyword.lastIndex)))
			return undefined;
		keyword.lastIndex = afterStatementTrivia(sql, keyword.lastIndex);
		return sqliteName(match[0]);
	};
	let command = readWord();
	if (command === 'explain') {
		command = readWord();
		if (command === 'query' && readWord() === 'plan') command = readWord();
	}
	if (command !== 'pragma') return false;
	// Refuse input that native preparation could truncate or transcode.
	if (!isWellFormedText(sql)) return true;
	const end = tokenize(sql.slice(start), true).at(-1);
	return (
		end !== undefined &&
		punctuation(end, ';') &&
		afterStatementTrivia(sql, start + end.end) !== sql.length
	);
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
	readonly originalExpression?: string;
}

export function readCheckTextList(
	expression: string,
	column: string,
): string[] | undefined {
	const tokens = tokenize(expression);
	if (
		!word(tokens[0], 'check') ||
		!punctuation(tokens[1], '(') ||
		tokens[2]?.kind !== 'quoted' ||
		tokens[2].value !== column ||
		!word(tokens[3], 'in') ||
		!punctuation(tokens[4], '(') ||
		!punctuation(tokens.at(-2), ')') ||
		!punctuation(tokens.at(-1), ')') ||
		tokens.length < 8
	)
		return;
	const values: string[] = [];
	for (let index = 5; index < tokens.length - 2; index++) {
		const token = tokens[index];
		if ((index - 5) % 2 === 0) {
			if (token?.kind !== 'string') return;
			values.push(token.value);
		} else if (!punctuation(token, ',')) return;
	}
	return values;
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
	const start = tokens[opening];
	if (!start || !punctuation(start, '(')) return [];
	const depth = start.depth + 1;
	const columns: string[] = [];
	let nextColumn = true;
	for (let index = opening + 1; index < tokens.length; index++) {
		const token = tokens[index];
		if (
			!token ||
			token.depth < depth ||
			(token.depth === depth && punctuation(token, ')'))
		)
			break;
		if (token.depth !== depth) continue;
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
	return new Map(
		tableDefinitions(sql).flatMap(({ column, definition }) =>
			column === undefined ? [] : [[sqliteName(column), definition]],
		),
	);
}

export function tableDefinitions(sql: string) {
	const tokens = tokenize(sql);
	const definitions: { column?: string; definition: string }[] = [];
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
		if (name) {
			const tableConstraint =
				name.kind === 'word' && TABLE_CONSTRAINTS.has(sqliteName(name.value));
			definitions.push({
				...(tableConstraint ? {} : { column: name.value }),
				definition: trimSqliteWhitespace(sql.slice(name.start, token.start)),
			});
		}
		start = index + 1;
		if (punctuation(token, ')')) break;
	}
	return definitions;
}

type ClauseKind =
	| 'primary'
	| 'unique'
	| 'foreign'
	| 'check'
	| 'not'
	| 'null'
	| 'default'
	| 'collate'
	| 'other';

export interface TableClause {
	readonly kind: ClauseKind;
	readonly columns: readonly string[];
	readonly name?: string;
	readonly sql: string;
	readonly hasConflictPolicy: boolean;
}

function clauseKind(tokens: readonly Token[], index: number): ClauseKind {
	const token = tokens[index];
	for (const kind of [
		'primary',
		'unique',
		'foreign',
		'check',
		'null',
		'default',
		'collate',
	] as const) {
		if (word(token, kind)) return kind;
	}
	if (word(token, 'references')) return 'foreign';
	return word(token, 'not') && word(tokens[index + 1], 'null')
		? 'not'
		: 'other';
}

export function tableClause(sql: string, column?: string): TableClause {
	const tokens = tokenize(sql);
	const named = word(tokens[0], 'constraint');
	const start = named ? 2 : 0;
	const kind = clauseKind(tokens, start);
	const columns =
		column !== undefined
			? [column]
			: kind === 'primary' || kind === 'foreign'
				? keyColumns(tokens, start + 2, undefined)
				: kind === 'unique'
					? keyColumns(tokens, start + 1, undefined)
					: [];
	const policy = tokens.find(
		(token, index) =>
			token.depth === 0 &&
			word(token, 'on') &&
			word(tokens[index + 1], 'conflict'),
	);
	return {
		kind,
		columns,
		...(named && tokens[1] && { name: tokens[1].value }),
		sql:
			kind === 'check' && policy
				? trimSqliteWhitespace(sql.slice(0, policy.start))
				: sql,
		hasConflictPolicy: policy !== undefined,
	};
}

/** Split a column's type from the inline clauses, without interpreting a CHECK or default expression. */
export function columnClauses(definition: string, column: string) {
	const tokens = tokenize(definition);
	const name = tokens[0];
	if (!name) throw new Error('Unread SQLite column definition');
	const boundaries: number[] = [];
	for (let index = 1; index < tokens.length; index++) {
		const token = tokens[index];
		if (token?.depth !== 0 || token.kind !== 'word') continue;
		const previous = tokens[index - 1];
		const kind = clauseKind(tokens, index);
		if (word(token, 'constraint') && tokens[index + 2]) {
			boundaries.push(token.start);
			// Skip the constraint name and the first word of its clause.
			index += 2;
			continue;
		}
		if (
			kind === 'other' ||
			word(previous, 'set') ||
			(kind === 'null' && (word(previous, 'not') || word(previous, 'default')))
		)
			continue;
		boundaries.push(token.start);
	}
	return {
		type: trimSqliteWhitespace(definition.slice(name.end, boundaries[0])),
		clauses: boundaries.map((start, index) =>
			tableClause(
				trimSqliteWhitespace(definition.slice(start, boundaries[index + 1])),
				column,
			),
		),
	};
}

export function columnCollation(definition: string, column: string): string {
	const clause = columnClauses(definition, column).clauses.find(
		({ kind }) => kind === 'collate',
	);
	if (!clause) return 'BINARY';
	const tokens = tokenize(clause.sql);
	return tokens[word(tokens[0], 'constraint') ? 3 : 1]?.value ?? '';
}

export function qualifySchemaDefinition(
	sql: string,
	kind: 'index' | 'trigger',
): string {
	const tokens = tokenize(sql);
	const opening = tokens.findIndex(
		(token) => token.depth === 0 && word(token, kind),
	);
	const name = tokens[opening + 1];
	if (opening < 0 || !name || name.kind === 'punctuation')
		throw new Error(`Unread SQLite ${kind} name`);
	return `${sql.slice(0, name.start)}"main".${sql.slice(name.start)}`;
}

export function simpleViewProjection(sql: string, table: string): boolean {
	const tokens = tokenize(sql);
	const select = tokens.findIndex(
		(token, index) =>
			token.depth === 0 &&
			word(token, 'select') &&
			word(tokens[index - 1], 'as'),
	);
	if (select < 0) return false;
	let index = select + 1;
	const identifier = (at: number) => {
		const token = tokens[at];
		return token !== undefined && token.kind !== 'punctuation';
	};
	while (identifier(index)) {
		index++;
		if (punctuation(tokens[index], '.')) {
			if (!identifier(index + 1)) return false;
			index += 2;
		}
		if (word(tokens[index], 'as')) {
			if (!identifier(index + 1)) return false;
			index += 2;
		}
		if (!punctuation(tokens[index], ',')) break;
		index++;
	}
	if (!word(tokens[index++], 'from') || !identifier(index)) return false;
	if (punctuation(tokens[index + 1], '.')) {
		const schema = tokens[index];
		if (
			!schema ||
			sqliteName(schema.value) !== 'main' ||
			!identifier(index + 2)
		)
			return false;
		index += 2;
	}
	const source = tokens[index++];
	if (!source || sqliteName(source.value) !== sqliteName(table)) return false;
	if (word(tokens[index], 'as') && identifier(index + 1)) index += 2;
	if (punctuation(tokens[index], ';')) index++;
	return index === tokens.length;
}

export function readTriggerEvent(sql: string) {
	const tokens = tokenize(sql);
	let index =
		tokens.findIndex((token) => token.depth === 0 && word(token, 'trigger')) +
		1;
	if (index === 0) return;
	if (word(tokens[index], 'if')) index += 3;
	index += punctuation(tokens[index + 1], '.') ? 3 : 1;
	if (word(tokens[index], 'instead')) index += 2;
	else if (word(tokens[index], 'before') || word(tokens[index], 'after'))
		index++;
	const type = tokens[index++]?.value.toLowerCase();
	if (type !== 'insert' && type !== 'update' && type !== 'delete') return;
	const columns: string[] = [];
	if (type === 'update' && word(tokens[index], 'of')) {
		do {
			const name = tokens[++index];
			if (!name || name.kind === 'punctuation') return;
			columns.push(name.value);
			index++;
		} while (punctuation(tokens[index], ','));
	}
	if (!word(tokens[index], 'on')) return;
	const ownerSchema = punctuation(tokens[index + 2], '.')
		? tokens[index + 1]?.value
		: undefined;
	return {
		type,
		columns,
		...(ownerSchema && { ownerSchema: sqliteName(ownerSchema) }),
	} as const;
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
				const originalExpression = sql.slice(token.start, end.end);
				checks.push({
					...(name === undefined ? {} : { name }),
					expression,
					...(originalExpression !== expression && { originalExpression }),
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

export function isUniqueIndex(sql: string): boolean {
	const tokens = tokenize(sql);
	return word(tokens[0], 'create') && word(tokens[1], 'unique');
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

function defaultTokens(sql: string): Token[] {
	const tokens = tokenize(sql);
	let start = 0;
	let end = tokens.length - 1;
	while (
		start < end &&
		punctuation(tokens[start], '(') &&
		punctuation(tokens[end], ')')
	) {
		start++;
		end--;
	}
	return tokens.slice(start, end + 1);
}

export function defaultExpression(sql: string): string {
	const tokens = defaultTokens(sql);
	const first = tokens[0];
	return first ? sql.slice(first.start, tokens.at(-1)?.end) : '';
}

export function signedDefaultExpression(sql: string): string {
	const tokens = defaultTokens(sql);
	const [first, second] = tokens;
	if (!first) return '';
	const end = tokens.at(-1)?.end;
	if (second && (punctuation(first, '+') || punctuation(first, '-')))
		return first.value + sql.slice(second.start, end);
	return sql.slice(first.start, end);
}

export function defaultTokenText(sql: string): string {
	return defaultTokens(sql)
		.map(({ start, end }) => sql.slice(start, end))
		.join(' ');
}

export function textOrNullDefault(sql: string): string | null | undefined {
	const tokens = defaultTokens(sql);
	if (tokens.length !== 1) return;
	const literal = tokens[0];
	if (literal?.kind === 'string') return literal.value;
	if (word(literal, 'null')) return null;
}

export function keyDefaultLiteral(
	sql: string,
): string | bigint | boolean | Uint8Array | null | undefined {
	const tokens = defaultTokens(sql);
	const [first, second] = tokens;
	if (tokens.length === 1) {
		if (first?.kind === 'string') return first.value;
		if (word(first, 'null')) return null;
		if (word(first, 'true')) return true;
		if (word(first, 'false')) return false;
		return keyIntegerLiteral(first);
	}
	if (tokens.length !== 2) return;
	if (punctuation(first, '+') || punctuation(first, '-')) {
		const integer = keyIntegerLiteral(second);
		if (integer !== undefined) return first?.value === '-' ? -integer : integer;
	}
	if (
		word(first, 'x') &&
		second?.kind === 'string' &&
		first?.end === second.start &&
		/^(?:[\da-f]{2})*$/i.test(second.value)
	)
		return Buffer.from(second.value, 'hex');
}

function keyIntegerLiteral(token: Token | undefined): bigint | undefined {
	if (token?.kind !== 'word') return;
	const digits = /^0*(\d{1,19})$/.exec(token.value)?.[1];
	if (digits !== undefined) return BigInt(digits);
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
