import { expectTypeOf, test } from 'vitest';
import type { ResolvedIncludeNode } from './resolved-includes.js';

test('ResolvedIncludeNode has no cteRange (#1776)', () => {
	expectTypeOf<
		Extract<keyof ResolvedIncludeNode, 'cteRange'>
	>().toEqualTypeOf<never>();
});
