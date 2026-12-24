import type { Pool } from 'pg';

/** One foreign key `k` of table `child`, and what PostgreSQL 18 prints for it. */
export type ForeignKeyAttributeCase = {
	readonly title: string;
	readonly columns: 'a, b' | 'q_id';
	readonly clauses: string;
	readonly definition: string;
};

const COMPOSITE = 'FOREIGN KEY (a, b) REFERENCES p(a, b)';
const SINGLE = 'FOREIGN KEY (q_id) REFERENCES q(id)';

function composite(title: string, clauses: string): ForeignKeyAttributeCase {
	return {
		title,
		columns: 'a, b',
		clauses,
		definition: `${COMPOSITE} ${clauses}`,
	};
}

function single(title: string, clauses: string): ForeignKeyAttributeCase {
	return {
		title,
		columns: 'q_id',
		clauses,
		definition: `${SINGLE} ${clauses}`,
	};
}

export const COMPOSITE_FOREIGN_KEY_CASES: readonly ForeignKeyAttributeCase[] = [
	composite('MATCH FULL', 'MATCH FULL'),
	composite('a SET NULL list', 'ON DELETE SET NULL (b)'),
	composite('a SET DEFAULT list', 'ON DELETE SET DEFAULT (b)'),
	composite('every column in reverse order', 'ON DELETE SET NULL (b, a)'),
	composite('DEFERRABLE', 'DEFERRABLE'),
	composite('INITIALLY DEFERRED', 'DEFERRABLE INITIALLY DEFERRED'),
	composite('NOT ENFORCED', 'NOT ENFORCED'),
	composite('NOT VALID', 'NOT VALID'),
	composite(
		'attributes together',
		'MATCH FULL ON DELETE SET NULL (b) DEFERRABLE NOT VALID',
	),
];

export const SINGLE_COLUMN_FOREIGN_KEY_CASES: readonly ForeignKeyAttributeCase[] =
	[
		single(
			'one column, attributes together',
			'MATCH FULL DEFERRABLE NOT VALID',
		),
		single('one column, its own list', 'ON DELETE SET NULL (q_id)'),
		single('one column, NOT ENFORCED', 'NOT ENFORCED'),
	];

/** Creates the referenced tables `p` and `q`, and `child` with the key `k`. */
export async function createForeignKeySource(
	pool: Pool,
	schemaName: string,
	{ columns, clauses }: ForeignKeyAttributeCase,
): Promise<void> {
	const referenced = columns === 'q_id' ? 'q (id)' : 'p (a, b)';
	await pool.query(`
		CREATE TABLE "${schemaName}".p (a integer, b integer, PRIMARY KEY (a, b));
		CREATE TABLE "${schemaName}".q (id integer PRIMARY KEY);
		CREATE TABLE "${schemaName}".child (
			id integer PRIMARY KEY,
			a integer DEFAULT 1,
			b integer DEFAULT 1,
			q_id integer
		);
		ALTER TABLE "${schemaName}".child ADD CONSTRAINT k
			FOREIGN KEY (${columns}) REFERENCES "${schemaName}".${referenced} ${clauses};
	`);
}

/**
 * The foreign keys of a schema, each definition printed with that schema first
 * in `search_path`, and the schema of the table each key references.
 */
export async function readForeignKeys(
	pool: Pool,
	schemaName: string,
): Promise<
	{ table: string; name: string; definition: string; references: string }[]
> {
	const client = await pool.connect();
	try {
		await client.query('BEGIN');
		await client.query("SELECT set_config('search_path', $1, true)", [
			`"${schemaName}"`,
		]);
		const { rows } = await client.query(
			`SELECT t.relname AS "table", c.conname AS name,
			        pg_get_constraintdef(c.oid) AS definition,
			        n.nspname AS "references"
			   FROM pg_constraint c
			   JOIN pg_class t ON t.oid = c.conrelid
			   JOIN pg_class r ON r.oid = c.confrelid
			   JOIN pg_namespace n ON n.oid = r.relnamespace
			  WHERE c.contype = 'f' AND c.connamespace = to_regnamespace($1)
			  ORDER BY t.relname, c.conname`,
			[`"${schemaName}"`],
		);
		return rows;
	} finally {
		await client.query('ROLLBACK');
		client.release();
	}
}
