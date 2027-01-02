/**
 * @module semantic/function-arguments
 * What each NQL function takes between its parentheses.
 */

import type {
	NQL_SELECT_SCALAR_FUNCTIONS,
	NQL_SELECT_WINDOW_FUNCTIONS,
} from '@dbsp/types/internal';
import { NqlErrorCodes, NqlSemanticException } from '../errors/index.js';

type NqlFunctionName =
	| (typeof NQL_SELECT_SCALAR_FUNCTIONS)[number]
	| (typeof NQL_SELECT_WINDOW_FUNCTIONS)[number]
	| 'json_contains'
	| 'json_contained_by'
	| 'json_exists';

type Takes = readonly [least: number, most: number, distinct?: 'distinct'];

/** The least and the most arguments of each function, and whether it takes `distinct`. */
const TAKES: ReadonlyMap<string, Takes> = new Map(
	Object.entries({
		count: [0, 1, 'distinct'],
		sum: [1, 1, 'distinct'],
		avg: [1, 1, 'distinct'],
		min: [1, 1, 'distinct'],
		max: [1, 1, 'distinct'],
		coalesce: [1, Infinity],
		lower: [1, 1],
		now: [0, 0],
		round: [1, 2],
		upper: [1, 1],
		json_extract: [2, Infinity],
		json_extract_text: [2, Infinity],
		json_path: [2, Infinity],
		json_path_text: [2, Infinity],
		json_contains: [2, 2],
		json_contained_by: [2, 2],
		json_exists: [2, 2],
		row_number: [0, 0],
		rank: [0, 0],
		dense_rank: [0, 0],
		lag: [1, 3],
		lead: [1, 3],
	} satisfies Record<NqlFunctionName, Takes>),
);

function takesText([least, most]: Takes): string {
	if (most === 0) return 'no argument';
	if (most === 1) return least === 0 ? 'at most 1 argument' : '1 argument';
	if (most === Infinity) return `${least} or more arguments`;
	if (least === most) return `${most} arguments`;
	return `${least} ${most - least === 1 ? 'or' : 'to'} ${most} arguments`;
}

/**
 * Refuse a call that gives a function what it does not take. Nothing after the
 * parser reads the rest, so the SQL would lose it. A name that is not a function
 * of NQL is refused where its place is known.
 */
export function checkFunctionArguments(
	written: string,
	given: { count: number; star: boolean; distinct: boolean; over: boolean },
): void {
	const name = written.toLowerCase();
	const takes = TAKES.get(name);
	if (!takes) return;
	const [least, most, distinct] = takes;
	const rule = `${name}() takes ${takesText(takes)}`;

	let message: string | undefined;
	if (given.star) {
		if (name !== 'count')
			message = `${rule}, and * is given. Only count() takes *.`;
	} else if (given.distinct && !distinct) {
		message = `${rule} without distinct, and distinct is given.`;
	} else if (given.distinct && given.over) {
		message = `${rule} without distinct before over (...), and distinct is given.`;
	} else if (given.count < least || given.count > most) {
		message = `${rule}, and ${given.count || 'none'} ${given.count > 1 ? 'are' : 'is'} given.`;
		if (given.distinct && name === 'count')
			message +=
				" To count the distinct rows of several columns, write two lines: '<table> | select distinct <column>, <column> | bind pairs', then 'pairs | select count(*) as n'.";
	}
	if (message !== undefined)
		throw new NqlSemanticException(NqlErrorCodes.SEM_INVALID_SYNTAX, message);
}
