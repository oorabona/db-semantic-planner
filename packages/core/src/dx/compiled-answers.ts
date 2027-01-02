/** What an intent asks that an older adapter may leave out without a word. */
import type {
	CompiledAnswer,
	CompiledQuery,
	MutationIntent,
	QueryIntent,
	SetOperationIntent,
} from '@dbsp/types';
import { InvalidOperationError } from './errors.js';

interface CompiledDemand {
	readonly answer: CompiledAnswer;
	readonly operation: string;
	readonly asked: string;
}

/**
 * The demands of an intent. Read them before the adapter gets the intent: an
 * adapter in JavaScript can change the object.
 */
export function demandsOf(
	intent: MutationIntent | SetOperationIntent,
): readonly CompiledDemand[] {
	if ('kind' in intent) {
		const operation = tailOf(intent);
		return operation === undefined
			? []
			: [
					{
						answer: 'setOperationTail',
						operation,
						asked: 'ordering, limiting or offsetting a set operation',
					},
				];
	}
	if (
		(intent.type === 'insert' || intent.type === 'upsert') &&
		intent.matchInput === true
	)
		return [
			{
				answer: 'matchInput',
				operation: intent.type,
				asked: 'returning({ matchInput })',
			},
		];
	if (intent.type === 'batchUpdate' && intent.duplicateMatchCheck === true)
		return [
			{
				answer: 'duplicateMatchCheck',
				operation: 'update',
				asked: 'batchSet duplicateMatchCheck',
			},
		];
	return [];
}

/** Refuse a compiled statement that does not answer a demand, before it runs. */
export function requireAnswers<T>(
	demands: readonly CompiledDemand[],
	compiled: CompiledQuery<T>,
): CompiledQuery<T> {
	for (const { answer, operation, asked } of demands)
		if (!Array.isArray(compiled.answers) || !compiled.answers.includes(answer))
			throw new InvalidOperationError(
				operation,
				`${asked} is not supported by this adapter; its compiled statement does not say that it does it`,
			);
	return compiled;
}

/** The first tail of the tree, the SELECT operands included. A chain can be long. */
function tailOf(
	root: SetOperationIntent,
): 'orderBy' | 'limit' | 'offset' | undefined {
	const waiting: (SetOperationIntent | QueryIntent)[] = [root];
	for (let node = waiting.pop(); node; node = waiting.pop()) {
		if (node.orderBy?.length) return 'orderBy';
		if (node.limit !== undefined) return 'limit';
		if (node.offset !== undefined) return 'offset';
		if ('kind' in node) waiting.push(node.right, node.left);
	}
	return undefined;
}
