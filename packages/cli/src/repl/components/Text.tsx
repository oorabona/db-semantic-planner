/** The `Text` of Ink, for text that can come from the database. */

import { Text as InkText } from 'ink';
import React from 'react';
import { terminalText } from '../../utils/output.js';

export function Text({
	children,
	...props
}: React.ComponentProps<typeof InkText>) {
	return (
		<InkText {...props}>
			{React.Children.map(children, (child) =>
				typeof child === 'string' ? terminalText(child) : child,
			)}
		</InkText>
	);
}
