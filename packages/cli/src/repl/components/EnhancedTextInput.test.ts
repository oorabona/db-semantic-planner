import nodeConsole from 'node:console';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EnhancedTextInput } from './EnhancedTextInput.js';

// Ink builds its own console, which the console of the test runner does not allow.
beforeAll(() => vi.stubGlobal('console', nodeConsole));
afterAll(() => vi.unstubAllGlobals());

/** Paste a text in the input and return what it submits. */
async function paste(text: string): Promise<string[]> {
	const stdin = Object.assign(new PassThrough(), {
		isTTY: true,
		setRawMode: () => {},
		ref: () => {},
		unref: () => {},
	});
	const submitted: string[] = [];
	const app = render(
		createElement(EnhancedTextInput, {
			onSubmit: (value: string) => submitted.push(value),
		}),
		{
			stdin: stdin as unknown as NodeJS.ReadStream,
			stdout: new PassThrough() as unknown as NodeJS.WriteStream,
			patchConsole: false,
		},
	);
	await new Promise((resolve) => setTimeout(resolve, 50));
	stdin.write(text);
	// A line of its own shows that the paste was handled, whatever it submitted.
	await new Promise((resolve) => setTimeout(resolve, 50));
	stdin.write('end\n');
	await vi.waitFor(() => expect(submitted.at(-1)).toBe('end'));
	app.unmount();
	return submitted.slice(0, -1);
}

describe('pasted lines', () => {
	it('submits one statement per line', async () => {
		expect(await paste('from a\n\nfrom b\n')).toEqual(['from a', 'from b']);
	});

	it('joins the lines of a continued statement', async () => {
		expect(await paste('insert into a \\\nset id = 1!\nfrom b\n')).toEqual([
			'insert into a \nset id = 1!',
			'from b',
		]);
	});

	it('submits only the cut statement, which the engine refuses', async () => {
		expect(await paste('from a\ndelete from b \\\n\nfrom c\n')).toEqual([
			'delete from b \\',
		]);
	});
});
