import type { DatabaseSync } from 'node:sqlite';
import {
	type CompilerDialect,
	deparseSqlite,
	funcCall,
	notExpr,
	queryLocal,
	selectStmt,
	sqlColumnRef,
	sqlResTarget,
	typeCast,
} from '@dbsp/adapter-pgsql/internal';
import { classifySqliteColumn } from './values/column-type.js';
import { encodeSqliteOperand } from './values/encode.js';
import { isWellFormedText } from './values/json.js';

const unicodeLowerName = 'dbsp_unicode_lower';

export function registerSqliteReadFunctions(database: DatabaseSync): void {
	if (
		database
			.prepare('PRAGMA function_list')
			.all()
			.some(
				({ name, narg }) =>
					typeof name === 'string' &&
					name.toLowerCase() === unicodeLowerName &&
					(narg === 1 || narg === -1),
			)
	) {
		throw new Error(
			`The borrowed database already defines ${unicodeLowerName}().`,
		);
	}
	database.function(
		unicodeLowerName,
		{ deterministic: true, directOnly: true },
		(value) => {
			if (value === null) return null;
			if (typeof value !== 'string')
				throw new TypeError('SQLite case-insensitive LIKE requires text.');
			return value.toLowerCase();
		},
	);
}

function globLiteral(character: string): string {
	return character === '[' || character === '?' || character === '*'
		? `[${character}]`
		: character;
}

function likePattern(
	pattern: unknown,
	escapeCharacter: unknown,
	caseInsensitive: boolean,
): string | null {
	if (pattern === null || pattern === undefined || escapeCharacter === null)
		return null;
	if (typeof pattern !== 'string' || !isWellFormedText(pattern))
		throw new TypeError('SQLite LIKE requires well-formed text without NUL.');
	if (
		typeof escapeCharacter !== 'string' ||
		!isWellFormedText(escapeCharacter) ||
		[...escapeCharacter].length > 1
	)
		throw new TypeError(
			'Use one character or an empty string as the LIKE escape.',
		);

	const characters = pattern[Symbol.iterator]();
	let normalized = '';
	for (const character of characters) {
		if (character === escapeCharacter) {
			const escaped = characters.next().value;
			if (escaped === undefined)
				throw new TypeError('End the LIKE pattern with an escaped character.');
			normalized += `\\${escaped}`;
		} else {
			normalized += character === '\\' ? '\\\\' : character;
		}
	}

	const input = (caseInsensitive ? normalized.toLowerCase() : normalized)[
		Symbol.iterator
	]();
	let glob = '';
	for (const character of input) {
		if (character === '\\') glob += globLiteral(input.next().value ?? '');
		else if (character === '%') glob += '*';
		else if (character === '_') glob += '?';
		else glob += globLiteral(character);
	}
	return glob;
}

export const sqliteCompilerDialect: CompilerDialect = {
	render: deparseSqlite,
	encodeComparison: encodeSqliteOperand,
	emitRowLocks: false,
	compileLike(
		left,
		pattern,
		{ caseInsensitive, escape: escapeCharacter = '\\' },
		bind,
	) {
		return funcCall('glob', [
			bind(likePattern(pattern, escapeCharacter, caseInsensitive)),
			caseInsensitive ? funcCall(unicodeLowerName, [left]) : left,
		]);
	},
	compileMembership(left, column, values, negated, bind) {
		const json = JSON.stringify(
			Array.from(values, (value) => {
				const encoded = encodeSqliteOperand(column, value ?? null);
				if (typeof encoded === 'bigint') return String(encoded);
				if (encoded instanceof Uint8Array)
					return Buffer.from(encoded).toString('hex');
				return encoded;
			}),
		);
		const sqlValue = sqlColumnRef(queryLocal('value'));
		const { kind } = classifySqliteColumn(column);
		let projectedValue = sqlValue;
		if (kind === 'integer' || kind === 'boolean')
			projectedValue = typeCast(sqlValue, 'integer');
		if (kind === 'bytes') projectedValue = funcCall('unhex', [sqlValue]);
		const membership: ReturnType<typeof funcCall> = {
			SubLink: {
				subLinkType: 'ANY_SUBLINK',
				testexpr: left,
				operName: [{ String: { sval: '=' } }],
				subselect: selectStmt({
					targetList: [sqlResTarget(projectedValue)],
					from: [
						{
							RangeFunction: {
								functions: [funcCall(['temp', 'json_each'], [bind(json)])],
							},
						},
					],
				}),
			},
		};
		return negated ? notExpr(membership) : membership;
	},
};
