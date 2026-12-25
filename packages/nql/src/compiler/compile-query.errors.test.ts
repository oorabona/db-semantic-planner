/**
 * Error-path tests for compile-query.ts — set operation column count validation.
 *
 * Covers: F-001 — UNION/INTERSECT/EXCEPT must have matching column counts.
 */

import { describe, expect, it } from 'vitest';
import { compile } from '../index.js';

// Minimal schema satisfying ColumnValidatorSchema
const schema = {
	getTable(name: string) {
		const tables: Record<
			string,
			{ columns: { name: string }[]; pseudoColumns?: never[] }
		> = {
			users: {
				columns: [
					{ name: 'id' },
					{ name: 'name' },
					{ name: 'email' },
					{ name: 'active' },
				],
			},
			posts: {
				columns: [
					{ name: 'id' },
					{ name: 'title' },
					{ name: 'body' },
					{ name: 'authorId' },
					{ name: 'published' },
				],
			},
		};
		return tables[name];
	},
	getRelationsFrom(sourceTable: string) {
		return sourceTable === 'users' ? [{ name: 'posts', target: 'posts' }] : [];
	},
	getRelationsTo() {
		return [];
	},
};

// ============================================================================
// F-001: Set operation column count validation
// ============================================================================

describe('set operation column count validation (F-001)', () => {
	it.each(['w', '(w | select id)'])(
		'compares the columns of a write kept before EXCEPT %s',
		(operand) => {
			const result = compile(
				`update users set name = 'Ada' where id = 2 | select id | bind w
users | select id, name | except ${operand}`,
				schema,
			);
			expect(result.errors.map((e) => e.message)).toEqual([
				'EXCEPT requires both sides to have the same number of columns (left: 2, right: 1)',
			]);
		},
	);

	it('throws when UNION sides have different explicit column counts', () => {
		// left: 2 columns, right: 3 columns
		const result = compile(
			'users | select id, name | union (users | select id, name, email)',
			schema,
		);
		expect(result.success).toBe(false);
		expect(result.errors[0]?.message).toMatch(
			/UNION requires both sides.*left: 2.*right: 3/,
		);
	});

	it('throws when INTERSECT sides have different explicit column counts', () => {
		const result = compile(
			'users | select id | intersect (users | select id, name)',
			schema,
		);
		expect(result.success).toBe(false);
		expect(result.errors[0]?.message).toMatch(
			/INTERSECT requires both sides.*left: 1.*right: 2/,
		);
	});

	it('throws when EXCEPT sides have different explicit column counts', () => {
		const result = compile(
			'users | select id, name, email | except (users | select id)',
			schema,
		);
		expect(result.success).toBe(false);
		expect(result.errors[0]?.message).toMatch(
			/EXCEPT requires both sides.*left: 3.*right: 1/,
		);
	});

	it('passes when both sides have the same explicit column count', () => {
		const result = compile(
			'users | select id, name | union (users | select id, email)',
			schema,
		);
		expect(result.success).toBe(true);
		expect(result.ast?.setOperation).toBeDefined();
	});

	it('passes when one side is SELECT * (indeterminate count)', () => {
		// SELECT * has no explicit count — validation is skipped
		const result = compile('users | union (users | select id, name)', schema);
		expect(result.success).toBe(true);
	});

	it('passes when both sides are SELECT * (indeterminate count)', () => {
		const result = compile('users | union (posts)', schema);
		expect(result.success).toBe(true);
	});

	it('validates UNION ALL the same as UNION', () => {
		const result = compile(
			'users | select id | union all (users | select id, name)',
			schema,
		);
		expect(result.success).toBe(false);
		expect(result.errors[0]?.message).toMatch(
			/UNION requires both sides.*left: 1.*right: 2/,
		);
	});
});

// ============================================================================
// #1815: an expression where a value is bound as data is refused by name
// ============================================================================

describe('expressions in positions bound as data (#1815)', () => {
	const DATA = 'this position binds its value as data';
	const LITERAL = 'Use a literal or a named parameter.';
	const JSON_REASON =
		'a JSON extraction is not compiled inside a value expression. Write the JSON extraction on the left of the comparison, or select it first and bind the result.';
	const refused: ReadonlyArray<readonly [string, string]> = [
		[
			'users | where id in (id + 1, 7) | select id',
			"The arithmetic expression 'id + 1' cannot be used as a value in an IN list: the list is bound as data. Write the comparisons instead (id = id + 1 or ...), or use literals and named parameters in the list.",
		],
		[
			'users | where id not in (id + 1, 7) | select id',
			"The arithmetic expression 'id + 1' cannot be used as a value in an IN list: the list is bound as data. Write the comparisons instead (not (id = id + 1 or ...)), or use literals and named parameters in the list.",
		],
		[
			'users | where id between id + 1 and 9 | select id',
			`The arithmetic expression 'id + 1' cannot be used as a value here: ${DATA}. ${LITERAL}`,
		],
		[
			"users | where name @> lower('x') | select id",
			`The function call 'lower('x')' cannot be used as a value here: ${DATA}. ${LITERAL}`,
		],
		[
			"users | where json_contains(name, lower('x')) | select id",
			`The function call 'lower('x')' cannot be used as a value here: ${DATA}. ${LITERAL}`,
		],
		[
			'users | select id, lag(id, 1, id + 1) over (order by id) as l',
			`The arithmetic expression 'id + 1' cannot be used as a value here: ${DATA}. ${LITERAL}`,
		],
		[
			'users | where id in (id + 9007199254740993, 7) | select id',
			"The arithmetic expression 'id + 9007199254740993' cannot be used as a value in an IN list: the list is bound as data. Write the comparisons instead (id = id + 9007199254740993 or ...), or use literals and named parameters in the list.",
		],
		[
			'users | select id, lag(id, 1, id + 9007199254740993) over (order by id) as l',
			`The arithmetic expression 'id + 9007199254740993' cannot be used as a value here: ${DATA}. ${LITERAL}`,
		],
		[
			'users | select id, lead(id, 1, id + 9007199254740993) over (order by id) as l',
			`The arithmetic expression 'id + 9007199254740993' cannot be used as a value here: ${DATA}. ${LITERAL}`,
		],
		[
			'users | select json_extract_text(email, 9007199254740993) as l',
			'json_extract_text() path argument must be a string literal or a named parameter',
		],
		[
			'users | where email ? 9007199254740993 | select id',
			'? operator key must be a string literal or a named parameter',
		],
		[
			'users | where name like 9007199254740993 | select id',
			'LIKE pattern must be a string literal or a named parameter',
		],
		[
			"users | where name = email->>'a' | select id",
			`The JSON access expression cannot be used as a value here: ${JSON_REASON}`,
		],
		[
			"update users set name = upper(email->>'a') where id = 1",
			`The function call cannot be used as a value here: ${JSON_REASON}`,
		],
		[
			"update users set name = json_extract_text(email, 'a') where id = 1",
			`The function call 'json_extract_text(email, 'a')' cannot be used as a value here: ${JSON_REASON}`,
		],
	];

	it.each(refused)('refuses %s before compiling it', (text, message) => {
		const result = compile(text, schema);
		expect(result.success).toBe(false);
		expect(result.errors.map((e) => e.message)).toEqual([message]);
	});

	const RELATION =
		'inside a relation filter or against a relation column: the table its columns would be read from is not settled there, so its values are bound as data. Compare with a literal or a named parameter.';
	const relationRefused: ReadonlyArray<readonly [string, string]> = [
		[
			'users | where posts.id > id + 9007199254740993 | select id',
			`The arithmetic expression 'id + 9007199254740993' cannot be used as a value ${RELATION}`,
		],
		[
			'users | where posts.id > id + 1 | select id',
			`The arithmetic expression 'id + 1' cannot be used as a value ${RELATION}`,
		],
		[
			'users | where some(posts, id > id + 1) | select id',
			`The arithmetic expression 'id + 1' cannot be used as a value ${RELATION}`,
		],
		[
			'users | where some(posts as p, p.id > id + 1) | select id',
			`The arithmetic expression 'id + 1' cannot be used as a value ${RELATION}`,
		],
		[
			"users | where some(posts, title = body->>'a') | select id",
			`The JSON access expression cannot be used as a value ${RELATION}`,
		],
		[
			"users | where some(posts, title = upper(json_extract_text(body, 'a'))) | select id",
			`The function call 'upper(json_extract_text(body, 'a'))' cannot be used as a value ${RELATION}`,
		],
		[
			'users | where some(posts as p, p.id in (p.authorId + 1, 2)) | select id',
			`The arithmetic expression 'p.authorId + 1' cannot be used as a value ${RELATION}`,
		],
		[
			'users | where some(posts as p, p.id not in (p.authorId + 1, 2)) | select id',
			`The arithmetic expression 'p.authorId + 1' cannot be used as a value ${RELATION}`,
		],
		[
			'users | where some(posts, id in (authorId + 1, 2)) | select id',
			`The arithmetic expression 'authorId + 1' cannot be used as a value ${RELATION}`,
		],
		[
			'users | where posts.id in (id + 1, 2) | select id',
			`The arithmetic expression 'id + 1' cannot be used as a value ${RELATION}`,
		],
		[
			"users | where some(posts, body->>'tag' = upper(title)) | select id",
			`The function call 'upper(title)' cannot be used as a value ${RELATION}`,
		],
		[
			"users | where some(posts, json_extract_text(body, 'tag') = upper(title)) | select id",
			`The function call 'upper(title)' cannot be used as a value ${RELATION}`,
		],
	];

	// A relation filter is recognised by its syntax, so the refusal holds
	// whether or not a schema resolves the relation.
	it.each(
		relationRefused.flatMap(([text, message]) => [
			[text, 'with a schema', message] as const,
			[text, 'without a schema', message] as const,
		]),
	)('refuses %s %s', (text, withSchema, message) => {
		const result = compile(
			text,
			withSchema === 'with a schema' ? schema : null,
		);
		expect(result.success).toBe(false);
		expect(result.errors.map((e) => e.message)).toEqual([message]);
	});

	const jsonNested: ReadonlyArray<string> = [
		"users | where id > (email->>'a') + 1 | select id",
		"users | where id > -(email->>'a') | select id",
		"users | where id = case when email->>'a' = 'x' then 1 else 0 end | select id",
		"users | where name = case when id = 1 then email->>'a' else name end | select id",
		"users | where name = case when id = 1 then name else email->>'a' end | select id",
	];

	it.each(jsonNested)('refuses the JSON extraction nested in %s', (text) => {
		const result = compile(text, schema);
		expect(result.success).toBe(false);
		expect(result.errors.map((e) => e.message)).toEqual([
			expect.stringMatching(
				/^The (arithmetic expression|unary expression|CASE expression)( '.*')? cannot be used as a value here: a JSON extraction is not compiled inside a value expression\. Write the JSON extraction on the left of the comparison, or select it first and bind the result\.$/,
			),
		]);
	});

	it('refuses an expression as the upper bound of between', () => {
		const result = compile(
			'users | where id between 1 and id + 9 | select id',
			schema,
		);
		expect(result.success).toBe(false);
		expect(result.errors.map((e) => e.message)).toEqual([
			`The arithmetic expression 'id + 9' cannot be used as a value here: ${DATA}. ${LITERAL}`,
		]);
	});

	it('keeps a chain of minus signs over a number literal as a value', () => {
		const result = compile(
			'users | where id between -(-2) and 10 | select id',
			schema,
		);
		expect(result.success).toBe(true);
		expect(result.ast?.query?.where).toEqual({
			kind: 'range',
			field: 'id',
			operator: 'between',
			value: { lower: 2, upper: 10 },
		});
	});
});
