import { describe, expect, it } from 'vitest';
import { serializeCliJson, terminalText } from './output.js';

describe('SC-67 CLI JSON serializer', () => {
	it('emits a parseable, single JSON document', () => {
		const document = serializeCliJson({ name: 'users\n\u001b[2J', ok: true });
		expect(JSON.parse(document)).toEqual({
			name: 'users\n\u001b[2J',
			ok: true,
		});
		expect(document).toContain('\\n');
	});
});

describe('terminalText', () => {
	it('writes control characters, and keeps tabs, line ends and other text', () => {
		expect(terminalText('\0a\u001b[2J\u0007b\u007f\u009bc\rd')).toBe(
			'\\u0000a\\u001b[2J\\u0007b\\u007f\\u009bc\\u000dd',
		);
		const text = 'a\tb\nc\r\nd \\ é 日本 👩‍👧';
		expect(terminalText(text)).toBe(text);
	});

	it('leaves a JSON document with the same values', () => {
		const document = serializeCliJson({ name: '\u001b\u007f\u009b\n' });
		expect(terminalText(document)).toBe(
			'{\n  "name": "\\u001b\\u007f\\u009b\\n"\n}',
		);
	});
});
