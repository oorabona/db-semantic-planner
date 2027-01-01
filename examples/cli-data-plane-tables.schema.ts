/**
 * Example: the tables of test-cli-data-plane.dbsp
 *
 * The tables of minimal.schema.ts, and the copy that `.load` fills.
 *
 * Usage: the command at the top of test-cli-data-plane.dbsp
 */

import { ref, schema } from '@dbsp/core';

export default schema({
	users: {
		id: { type: 'integer', primaryKey: true, autoIncrement: true },
		name: { type: 'string', index: true },
		email: { type: 'string', unique: true },
	},
	users_copy: {
		id: { type: 'integer', nullable: true },
		name: 'string',
		email: 'string',
	},
	posts: {
		id: { type: 'integer', primaryKey: true, autoIncrement: true },
		title: 'string',
		content: { type: 'text', nullable: true },
		published: { type: 'boolean', default: 'false' },
		userId: ref('users', { onDelete: 'CASCADE', inverse: 'posts' }),
	},
});
