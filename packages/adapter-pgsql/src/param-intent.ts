import { EXPRESSION_BRAND, isParamIntent } from '@dbsp/types';
import { issuedValueMark, PARAM_INTENT_IDENTITY } from '@dbsp/types/internal';

export const CAPTURED_PARAM = Symbol('captured parameter value');

/** Normalize the public param() ExpressionSpec without inspecting its bound value. */
export function normalizeParamIntent(value: unknown): unknown {
	if (issuedValueMark(value, EXPRESSION_BRAND) === true) {
		const intent = (value as { intent: unknown }).intent;
		return isParamIntent(intent) ? intent : value;
	}
	return value;
}

/**
 * Unwrap the first-class ParamIntent node before recording a SQL parameter.
 * Single-level only — never recurse into .value; the inner bound value is opaque user data.
 */
export function unwrapParamIntent(value: unknown): unknown {
	const intent = normalizeParamIntent(value);
	return isParamIntent(intent) ? intent.value : value;
}

/** Unwrap at a mixed value boundary, where an unissued document is opaque. */
export function unwrapIssuedParamIntent(value: unknown): unknown {
	const intent = normalizeParamIntent(value);
	return (intent !== value ||
		issuedValueMark(value, PARAM_INTENT_IDENTITY) === true ||
		issuedValueMark(value, CAPTURED_PARAM) === true) &&
		isParamIntent(intent)
		? intent.value
		: value;
}
