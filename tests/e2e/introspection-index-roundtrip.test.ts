/**
 * #245 — index intent survives introspection -> codegen -> schema() round-trip.
 * #1531 — multi-column UNIQUE constraints survive introspection -> generateDDL.
 * #1763 — the comparison of declared multi-column UNIQUE constraints with a database.
 * #1784 — the removal of those the schema does not declare.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	comparePgDatabaseSchema,
	compareSchemata,
	createPgAdapter,
	createPgPhysicalModel,
	derivePgCapabilitiesForVersion,
	generateDDL,
	generateDownSQL,
	generateMigrationSQL,
	type IntrospectedModelIR,
} from '@dbsp/adapter-pgsql';
import {
	createOrm,
	getSchemaFromDb,
	ref,
	type SchemaTableOptions,
	type SchemaUniqueConstraintOptions,
	schema,
} from '@dbsp/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { generateSchemaFileWithDiagnostics } from '../../packages/cli/src/generators/schema-codegen.js';
import { loadSchema } from '../../packages/cli/src/utils/schema-loader.js';
import {
	closeTestDb,
	createPgsqlAdapterForSchema,
	createSchema,
	dropSchema,
	getTestPool,
} from './testkit/index.js';

const SCHEMA = 'introspection_index_roundtrip_test';

afterAll(async () => {
	await closeTestDb();
});

describe('#245 introspection index intent round-trip (real PG)', () => {
	beforeAll(async () => {
		await dropSchema(SCHEMA);
		await createSchema(SCHEMA);
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCHEMA}.index_roundtrip_users (
				id integer PRIMARY KEY,
				email_address text,
				status text NOT NULL,
				display_name text,
				search_text text,
				note text,
				deleted_at timestamp
			)
		`);
		await pool.query(
			`CREATE INDEX idx_rt_users_email ON ${SCHEMA}.index_roundtrip_users (email_address)`,
		);
		await pool.query(
			`CREATE UNIQUE INDEX uq_rt_users_email_status ON ${SCHEMA}.index_roundtrip_users (email_address, status)`,
		);
		await pool.query(
			`CREATE INDEX idx_rt_users_email_covering ON ${SCHEMA}.index_roundtrip_users (email_address) INCLUDE (display_name)`,
		);
		await pool.query(
			`CREATE INDEX idx_rt_users_active_email ON ${SCHEMA}.index_roundtrip_users (email_address) WHERE deleted_at IS NULL`,
		);
		await pool.query(
			`CREATE INDEX idx_rt_users_note_literal ON ${SCHEMA}.index_roundtrip_users (note) WHERE note = 'a;b'`,
		);
		await pool.query(
			`CREATE INDEX idx_rt_users_status_hash ON ${SCHEMA}.index_roundtrip_users USING hash (status)`,
		);
		await pool.query(
			`CREATE INDEX idx_rt_users_email_pattern ON ${SCHEMA}.index_roundtrip_users (email_address text_pattern_ops)`,
		);
		await pool.query(
			`CREATE INDEX idx_rt_users_lower_email ON ${SCHEMA}.index_roundtrip_users (lower(email_address))`,
		);
		await pool.query(`
			CREATE TABLE ${SCHEMA}.index_roundtrip_authors (
				id integer PRIMARY KEY
			)
		`);
		await pool.query(`
			CREATE TABLE ${SCHEMA}.index_roundtrip_posts (
				id integer PRIMARY KEY,
				author_id integer NOT NULL REFERENCES ${SCHEMA}.index_roundtrip_authors (id),
				body text
			)
		`);
		await pool.query(
			`CREATE INDEX my_lookup_idx ON ${SCHEMA}.index_roundtrip_posts (author_id)`,
		);
		await pool.query(`
			CREATE TABLE ${SCHEMA}.index_roundtrip_auto_posts (
				id integer PRIMARY KEY,
				author_id integer NOT NULL REFERENCES ${SCHEMA}.index_roundtrip_authors (id),
				body text
			)
		`);
		await pool.query(
			`CREATE INDEX idx_index_roundtrip_auto_posts_author_id ON ${SCHEMA}.index_roundtrip_auto_posts (author_id)`,
		);

		const version = await pool.query<{ server_version_num: string }>(
			'SHOW server_version_num',
		);
		const serverVersion = Number(version.rows[0]?.server_version_num ?? '0');
		if (serverVersion >= 150000) {
			await pool.query(
				`CREATE UNIQUE INDEX uq_rt_users_email_nnd ON ${SCHEMA}.index_roundtrip_users (email_address) NULLS NOT DISTINCT`,
			);
		}
	});

	afterAll(async () => {
		await dropSchema(SCHEMA);
	});

	it('regenerates FK-column and literal-predicate indexes while reporting expression indexes as destructive drift', async () => {
		const adapter = await createPgsqlAdapterForSchema(SCHEMA);
		const dbModel = await adapter.introspect({ schema: SCHEMA });
		// The generator reads the model's own warnings; there is no option to pass
		// them back in, so a caller cannot drop them by forgetting to.
		const generated = generateSchemaFileWithDiagnostics(dbModel, {
			dbCasing: 'snake_case',
			includeDbTypeComments: true,
		});
		const warnings = generated.warnings;
		const generatedCode = generated.code;
		expect(warnings).toContain(
			'Expression index "idx_rt_users_lower_email" on table "index_roundtrip_users" cannot be represented in the schema. It may be reported as destructive drift; list it in externalIndexes to keep it.',
		);
		expect(warnings).not.toContainEqual(
			expect.stringContaining('idx_rt_users_note_literal'),
		);
		expect(generatedCode).toContain("name: 'my_lookup_idx'");
		expect(generatedCode).toContain(
			"name: 'idx_index_roundtrip_auto_posts_author_id'",
		);
		// PostgreSQL reports a partial-index predicate in its canonical, parenthesised
		// form, so that is what round-trips: the regenerated schema carries the same
		// text the catalog reports, which is why comparing it back yields no drift.
		expect(generatedCode).toContain("where: '(deleted_at IS NULL)'");
		expect(generatedCode).toContain("name: 'idx_rt_users_note_literal'");
		expect(generatedCode).toContain("note = \\'a;b\\'");
		// The header of the file names the index in its warning; the declaration does not.
		const [header, declaration] = generatedCode.split('export const dbSchema');
		expect(header).toContain('idx_rt_users_lower_email');
		expect(declaration).toContain("name: 'my_lookup_idx'");
		expect(declaration).not.toContain('idx_rt_users_lower_email');
		const tmpDir = mkdtempSync(join(process.cwd(), '.tmp-index-roundtrip-'));

		try {
			const schemaPath = join(tmpDir, 'dbsp.schema.ts');
			writeFileSync(schemaPath, generatedCode, 'utf8');
			const generated = await loadSchema(schemaPath);
			const diff = compareSchemata(
				createPgPhysicalModel({
					mode: 'logical',
					model: generated.model,
					schema: SCHEMA,
					dbCasing: 'snake_case',
				}),
				createPgPhysicalModel({
					mode: 'physical',
					model: dbModel,
					schema: SCHEMA,
				}),
				{ ignoreUnmanagedExtensions: true },
			);
			expect(diff.changes).toEqual([
				expect.objectContaining({
					kind: 'drop_index',
					table: 'index_roundtrip_users',
					destructive: true,
					meta: expect.objectContaining({
						index: expect.objectContaining({
							name: 'idx_rt_users_lower_email',
						}),
					}),
				}),
			]);
			expect(generateMigrationSQL(diff, { includeDestructive: false })).toEqual(
				[],
			);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe('#1531 a snapshot recreates its multi-column UNIQUE constraints (real PG)', () => {
	const SOURCE = 'composite_unique_source_test';
	const COPY = 'composite_unique_copy_test';

	const createSource = async (sql: string) => {
		const pool = await getTestPool();
		await pool.query(sql.replaceAll('$s', SOURCE));
	};

	const introspectSource = async (
		options: { exclude?: string[] } = {},
	): Promise<IntrospectedModelIR> => {
		const adapter = await createPgsqlAdapterForSchema(SOURCE);
		return adapter.introspect({ schema: SOURCE, ...options });
	};

	/** Introspect with a role that can read one column of one table. */
	const introspectAsReader = async (
		column: string,
		table: string,
	): Promise<IntrospectedModelIR> => {
		const pool = await getTestPool();
		const client = await pool.connect();
		try {
			await client.query('BEGIN');
			await client.query(`
				CREATE ROLE composite_unique_reader;
				GRANT USAGE ON SCHEMA ${SOURCE} TO composite_unique_reader;
				GRANT SELECT (${column}) ON ${SOURCE}.${table} TO composite_unique_reader;
				DO $$
				BEGIN
					IF to_regnamespace('dbsp_meta') IS NOT NULL THEN
						GRANT USAGE ON SCHEMA dbsp_meta TO composite_unique_reader;
						GRANT SELECT ON ALL TABLES IN SCHEMA dbsp_meta TO composite_unique_reader;
					END IF;
				END $$;
				SET LOCAL ROLE composite_unique_reader;
			`);
			return await createPgAdapter(client, {
				borrowedClient: true,
			}).introspect({ schema: SOURCE, allColumns: true });
		} finally {
			try {
				await client.query('ROLLBACK');
			} finally {
				client.release();
			}
		}
	};

	const render = (model: IntrospectedModelIR) =>
		generateDDL(
			createPgPhysicalModel({ mode: 'physical', model, schema: COPY }),
		).filter((statement) => !statement.startsWith('CREATE EXTENSION'));

	const apply = async (statements: readonly string[]) => {
		const pool = await getTestPool();
		for (const statement of statements) await pool.query(statement);
	};

	const constraints = async (schema: string, type: 'u' | 'f') => {
		const pool = await getTestPool();
		const result = await pool.query<{
			relation: string;
			name: string;
			definition: string;
		}>(
			`SELECT rel.relname AS relation, c.conname AS name,
			        pg_get_constraintdef(c.oid) AS definition
			 FROM pg_constraint c JOIN pg_class rel ON rel.oid = c.conrelid
			 WHERE c.connamespace = $1::regnamespace AND c.contype = $2
			 ORDER BY rel.relname, c.conname`,
			[schema, type],
		);
		return result.rows.map(
			({ relation, name, definition }) =>
				`${relation} | ${name} | ${definition}`,
		);
	};

	const uniqueStatements = (statements: readonly string[]) =>
		statements.filter((statement) =>
			/ADD CONSTRAINT .* UNIQUE/.test(statement),
		);

	const without = (
		model: IntrospectedModelIR,
		table: string,
		column: string,
	) => {
		const { columns, ...rest } = model.tables.get(table)!;
		(
			model.tables as Map<string, typeof rest & { columns: typeof columns }>
		).set(table, {
			...rest,
			columns: columns.filter(({ name }) => name !== column),
		});
		return model;
	};

	const removeTable = (model: IntrospectedModelIR, table: string) => {
		(model.tables as Map<string, unknown>).delete(table);
		return model;
	};

	const serverVersion = async () => {
		const pool = await getTestPool();
		const result = await pool.query<{ server_version_num: string }>(
			'SHOW server_version_num',
		);
		return Number(result.rows[0]!.server_version_num);
	};

	beforeEach(async () => {
		for (const schema of [SOURCE, COPY]) {
			await dropSchema(schema);
			await createSchema(schema);
		}
	});

	afterAll(async () => {
		await dropSchema(SOURCE);
		await dropSchema(COPY);
	});

	it('keeps the name and the column order of the constraint', async () => {
		await createSource(
			`CREATE TABLE $s.employees (dropped integer, area integer, code integer, CONSTRAINT "employee ""pair""" UNIQUE (code, area));
			 ALTER TABLE $s.employees DROP COLUMN dropped;
			 CREATE TABLE $s.offices (code integer, area integer, CONSTRAINT office_pair UNIQUE (code, area))`,
		);
		await apply(render(await introspectSource()));
		const expected = [
			'employees | employee "pair" | UNIQUE (code, area)',
			'offices | office_pair | UNIQUE (code, area)',
		];
		expect(await constraints(SOURCE, 'u')).toEqual(expected);
		expect(await constraints(COPY, 'u')).toEqual(expected);
	});

	it('keeps every clause of several constraints on one table', async () => {
		await createSource(
			`CREATE TABLE $s.employees (
				id integer PRIMARY KEY, area integer, code integer, note text, badge integer,
				CONSTRAINT employees_deferred UNIQUE (area, note) DEFERRABLE INITIALLY DEFERRED,
				CONSTRAINT employees_deferrable UNIQUE (code, area) DEFERRABLE,
				CONSTRAINT employees_nulls UNIQUE NULLS NOT DISTINCT (note, code) INCLUDE (badge, area),
				CONSTRAINT employees_area UNIQUE (area) INCLUDE (note)
			)`,
		);
		const statements = render(await introspectSource());
		expect(
			statements.filter((statement) => statement.startsWith('CREATE TABLE')),
		).toEqual([
			`CREATE TABLE "${COPY}"."employees" (\n  "id" INT4 NOT NULL,\n  "area" INT4 UNIQUE,\n  "code" INT4,\n  "note" TEXT,\n  "badge" INT4,\n  CONSTRAINT "employees_pkey" PRIMARY KEY ("id")\n);`,
		]);
		await apply(statements);
		const composite = [
			'employees | employees_deferrable | UNIQUE (code, area) DEFERRABLE',
			'employees | employees_deferred | UNIQUE (area, note) DEFERRABLE INITIALLY DEFERRED',
			'employees | employees_nulls | UNIQUE NULLS NOT DISTINCT (note, code) INCLUDE (badge, area)',
		];
		expect(await constraints(SOURCE, 'u')).toEqual([
			'employees | employees_area | UNIQUE (area) INCLUDE (note)',
			...composite,
		]);
		expect(await constraints(COPY, 'u')).toEqual([
			'employees | employees_area_key | UNIQUE (area)',
			...composite,
		]);
	});

	it('creates the key before the foreign key that references it', async () => {
		await createSource(
			`CREATE TABLE $s.parent (id integer PRIMARY KEY, area integer NOT NULL, code integer NOT NULL, CONSTRAINT parent_pair UNIQUE (area, code));
			 CREATE TABLE $s.child (c integer, a integer, CONSTRAINT child_parent FOREIGN KEY (a, c) REFERENCES $s.parent (area, code));
			 CREATE TABLE $s.loose (a integer, c integer);
			 ALTER TABLE $s.loose ADD CONSTRAINT loose_parent FOREIGN KEY (a, c) REFERENCES $s.parent (area, code) NOT VALID;
			 CREATE TABLE $s.unrelated (id integer PRIMARY KEY, parent_id integer REFERENCES $s.parent (id), CONSTRAINT unrelated_pair UNIQUE (parent_id, id))`,
		);
		const statements = render(await introspectSource());
		expect(
			statements.flatMap((statement) => {
				if (statement.startsWith('CREATE TABLE')) return ['table'];
				if (statement.includes(' FOREIGN KEY ')) return ['foreign key'];
				return statement.includes(' UNIQUE ') ? [statement] : [];
			}),
		).toEqual([
			'table',
			'table',
			'table',
			'table',
			`ALTER TABLE "${COPY}"."parent" ADD CONSTRAINT "parent_pair" UNIQUE ("area", "code");`,
			`ALTER TABLE "${COPY}"."unrelated" ADD CONSTRAINT "unrelated_pair" UNIQUE ("parent_id", "id");`,
			'foreign key',
			'foreign key',
			'foreign key',
		]);
		await apply(statements);
		const unique = [
			'parent | parent_pair | UNIQUE (area, code)',
			'unrelated | unrelated_pair | UNIQUE (parent_id, id)',
		];
		expect(await constraints(SOURCE, 'u')).toEqual(unique);
		expect(await constraints(COPY, 'u')).toEqual(unique);
		expect(await constraints(COPY, 'f')).toEqual([
			`child | child_parent | FOREIGN KEY (a, c) REFERENCES ${COPY}.parent(area, code)`,
			`loose | loose_parent | FOREIGN KEY (a, c) REFERENCES ${COPY}.parent(area, code) NOT VALID`,
			`unrelated | unrelated_parent_id_fkey | FOREIGN KEY (parent_id) REFERENCES ${COPY}.parent(id)`,
		]);
	});

	it('recreates the constraints that partitions inherit', async () => {
		await createSource(
			`CREATE TABLE $s.events (tenant integer, kind integer, CONSTRAINT events_pair UNIQUE (tenant, kind)) PARTITION BY LIST (tenant);
			 CREATE TABLE $s.events_1 PARTITION OF $s.events FOR VALUES IN (1) PARTITION BY LIST (kind);
			 CREATE TABLE $s.events_1_1 PARTITION OF $s.events_1 FOR VALUES IN (1)`,
		);
		const model = await introspectSource();
		const pair = (name: string) => [{ name, columns: ['tenant', 'kind'] }];
		expect(model.uniqueConstraints).toEqual(
			new Map([
				['events', pair('events_pair')],
				['events_1', pair('events_1_tenant_kind_key')],
				['events_1_1', pair('events_1_1_tenant_kind_key')],
			]),
		);
		await apply(render(model));
		const expected = [
			'events | events_pair | UNIQUE (tenant, kind)',
			'events_1 | events_1_tenant_kind_key | UNIQUE (tenant, kind)',
			'events_1_1 | events_1_1_tenant_kind_key | UNIQUE (tenant, kind)',
		];
		expect(await constraints(SOURCE, 'u')).toEqual(expected);
		expect(await constraints(COPY, 'u')).toEqual(expected);
	});

	it('leaves out the constraints of what the caller removed', async () => {
		await createSource(
			`CREATE TABLE $s.employees ("codeId" integer, code_id integer, area integer, note text, CONSTRAINT employees_pair UNIQUE ("codeId", area) INCLUDE (note));
			 CREATE TABLE $s.offices (code integer, area integer, CONSTRAINT offices_pair UNIQUE (code, area))`,
		);
		const employees = `ALTER TABLE "${COPY}"."employees" ADD CONSTRAINT "employees_pair" UNIQUE ("codeId", "area") INCLUDE ("note");`;
		const offices = `ALTER TABLE "${COPY}"."offices" ADD CONSTRAINT "offices_pair" UNIQUE ("code", "area");`;
		expect(uniqueStatements(render(await introspectSource()))).toEqual([
			employees,
			offices,
		]);
		expect(
			uniqueStatements(
				render(removeTable(await introspectSource(), 'employees')),
			),
		).toEqual([offices]);
		expect(
			render(await introspectSource({ exclude: ['employees'] })).filter(
				(statement) => !statement.startsWith('COMMENT'),
			),
		).toEqual([
			`CREATE TABLE "${COPY}"."offices" (\n  "code" INT4,\n  "area" INT4\n);`,
			offices,
		]);
		expect(
			render(without(await introspectSource(), 'employees', 'note')),
		).toEqual([
			`CREATE TABLE "${COPY}"."employees" (\n  "codeId" INT4,\n  "code_id" INT4,\n  "area" INT4\n);`,
			`CREATE TABLE "${COPY}"."offices" (\n  "code" INT4,\n  "area" INT4\n);`,
			offices,
		]);
		expect(
			generateDDL(
				createPgPhysicalModel({
					mode: 'logical',
					model: without(await introspectSource(), 'employees', 'codeId'),
					schema: COPY,
					dbCasing: 'snake_case',
				}),
			).filter((statement) => !statement.startsWith('CREATE EXTENSION')),
		).toEqual([
			`CREATE TABLE "${COPY}"."employees" (\n  "code_id" INT4,\n  "area" INT4,\n  "note" TEXT\n);`,
			`CREATE TABLE "${COPY}"."offices" (\n  "code" INT4,\n  "area" INT4\n);`,
			offices,
		]);
	});

	it('lists the multi-column constraints beside the tables', async () => {
		await createSource(
			`CREATE TABLE $s.employees (
				area integer, code integer, note text, badge integer,
				CONSTRAINT employees_pair UNIQUE NULLS NOT DISTINCT (code, area) INCLUDE (note),
				CONSTRAINT employees_deferred UNIQUE (area, badge) DEFERRABLE INITIALLY DEFERRED,
				CONSTRAINT employees_badge UNIQUE (badge) INCLUDE (area)
			);
			 CREATE UNIQUE INDEX employees_lookup ON $s.employees (code, note);
			 CREATE TABLE $s.offices (code integer, area integer, CONSTRAINT offices_pair UNIQUE (code, area))`,
		);
		const all = await introspectSource({ exclude: ['offices'] });
		expect(all.uniqueConstraints).toEqual(
			new Map([
				[
					'employees',
					[
						{
							name: 'employees_deferred',
							columns: ['area', 'badge'],
							deferrable: true,
							initiallyDeferred: true,
						},
						{
							name: 'employees_pair',
							columns: ['code', 'area'],
							include: ['note'],
							nullsNotDistinct: true,
						},
					],
				],
			]),
		);
		expect(all.getTable('employees')).toBeDefined();
		expect(all.getTable('employees')?.uniqueConstraints).toBeUndefined();
		// A role that may select some columns only still reads every constraint.
		for (const columns of ['area', 'area, code', 'area, badge'])
			expect(
				(await introspectAsReader(columns, 'employees')).uniqueConstraints,
			).toEqual(
				new Map([
					[
						'employees',
						[
							{
								name: 'employees_deferred',
								columns: ['area', 'badge'],
								deferrable: true,
								initiallyDeferred: true,
							},
							{
								name: 'employees_pair',
								columns: ['code', 'area'],
								include: ['note'],
								nullsNotDistinct: true,
							},
						],
					],
				]),
			);
	});

	it('keeps a constraint on a column the role cannot select', async () => {
		await createSource(
			`CREATE TABLE $s.employees (area integer, code integer, CONSTRAINT employees_pair UNIQUE (area, code))`,
		);
		expect(render(await introspectAsReader('area', 'employees'))).toEqual([
			`CREATE TABLE "${COPY}"."employees" (\n  "area" INT4,\n  "code" INT4\n);`,
			`ALTER TABLE "${COPY}"."employees" ADD CONSTRAINT "employees_pair" UNIQUE ("area", "code");`,
		]);
	});

	it('follows the physical names and keeps the constraint name', async () => {
		await createSource(
			`CREATE TABLE $s."officeMembers" ("orgId" integer, "userId" integer, "badgeNo" integer, CONSTRAINT "member ""Pair""" UNIQUE ("userId", "orgId") INCLUDE ("badgeNo"))`,
		);
		const statements = generateDDL(
			createPgPhysicalModel({
				mode: 'logical',
				model: await introspectSource(),
				schema: COPY,
				dbCasing: 'snake_case',
			}),
		);
		expect(uniqueStatements(statements)).toEqual([
			`ALTER TABLE "${COPY}"."office_members" ADD CONSTRAINT "member ""Pair""" UNIQUE ("user_id", "org_id") INCLUDE ("badge_no");`,
		]);
	});

	it('keeps constraints and separate unique indexes apart', async () => {
		await createSource(
			`CREATE TABLE $s.employees (area integer, code integer, note text, CONSTRAINT employees_pair UNIQUE (area, code));
			 CREATE UNIQUE INDEX employees_lookup ON $s.employees (code, note)`,
		);
		const model = await introspectSource();
		expect(
			model.getTable('employees')?.indexes.map(({ name }) => name),
		).toEqual(['employees_lookup']);
		await apply(render(model));
		expect(await constraints(COPY, 'u')).toEqual([
			'employees | employees_pair | UNIQUE (area, code)',
		]);
		const pool = await getTestPool();
		const indexes = await pool.query<{ indexdef: string }>(
			'SELECT indexdef FROM pg_indexes WHERE schemaname = $1 ORDER BY indexname',
			[COPY],
		);
		expect(indexes.rows.map(({ indexdef }) => indexdef)).toEqual([
			`CREATE UNIQUE INDEX employees_lookup ON ${COPY}.employees USING btree (code, note)`,
			`CREATE UNIQUE INDEX employees_pair ON ${COPY}.employees USING btree (area, code)`,
		]);
	});

	it.each([
		{
			other: 'primary key',
			name: 'pk_employees',
			sql: 'ALTER TABLE $s.employees ADD CONSTRAINT employees_pkey PRIMARY KEY (id)',
		},
		{
			other: 'table',
			name: 'office_pair',
			sql: 'CREATE TABLE $s."officePair" (id integer)',
		},
		{
			other: 'index',
			name: 'office_pair',
			sql: 'CREATE INDEX "officePair" ON $s.employees (area)',
		},
	])(
		'refuses a constraint that has the name of another $other in the DDL',
		async ({ name, sql }) => {
			await createSource(
				`CREATE TABLE $s.employees (id integer, area integer, code integer, CONSTRAINT ${name} UNIQUE (area, code));
			 INSERT INTO $s.employees VALUES (1, 2, 3);
			 ${sql}`,
			);
			const adapter = await createPgsqlAdapterForSchema(SOURCE);
			const physical = createPgPhysicalModel({
				mode: 'logical',
				model: await introspectSource(),
				schema: COPY,
				dbCasing: 'snake_case',
			});
			expect(() => generateDDL(physical)).toThrow(
				`UNIQUE constraint "${name}" on table "employees" has the name of another table or index in the generated DDL`,
			);
			const orm = createOrm({
				schema: await getSchemaFromDb(adapter, { schema: SOURCE }),
				adapter,
			});
			expect(await orm.withSchema(SOURCE).select('employees').all()).toEqual([
				{ id: 1, area: 2, code: 3 },
			]);
		},
	);

	it('checks the name of a primary key only when the DDL has that key', async () => {
		await createSource(
			`CREATE TABLE $s.employees (id integer CONSTRAINT employees_pkey PRIMARY KEY, area integer, code integer, CONSTRAINT pk_employees UNIQUE (area, code))`,
		);
		const model = await introspectSource();
		const employees = {
			...model.tables.get('employees')!,
			primaryKeyName: 'pk_employees',
		};
		(model.tables as Map<string, unknown>).set('employees', employees);
		expect(() => render(model)).toThrow(
			'UNIQUE constraint "pk_employees" on table "employees" has the name of another table or index in the generated DDL',
		);
		const { primaryKey: _, ...withoutKey } = employees;
		(model.tables as Map<string, unknown>).set('employees', withoutKey);
		await apply(render(model));
		expect(await constraints(COPY, 'u')).toEqual([
			'employees | pk_employees | UNIQUE (area, code)',
		]);
	});

	it('leaves the name of an inline UNIQUE to PostgreSQL', async () => {
		await createSource(
			`CREATE TABLE $s.employees (id integer PRIMARY KEY, area integer, code integer);
			 ALTER TABLE $s.employees ADD CONSTRAINT employees_scalar UNIQUE (id);
			 ALTER TABLE $s.employees ADD CONSTRAINT employees_id_key UNIQUE (area, code)`,
		);
		await apply(render(await introspectSource()));
		expect(await constraints(COPY, 'u')).toEqual([
			'employees | employees_id_key | UNIQUE (area, code)',
		]);
	});

	it.each([
		{
			capability: 'supportsDDLIndexNullsNotDistinct',
			clause: 'UNIQUE NULLS NOT DISTINCT (area, code)',
			removed: 'code',
			feature: 'NULLS NOT DISTINCT',
		},
		{
			capability: 'supportsDDLIndexNullsNotDistinct',
			clause: 'UNIQUE NULLS NOT DISTINCT (area, code) INCLUDE (note)',
			removed: 'code',
			feature: 'NULLS NOT DISTINCT',
		},
		{
			capability: 'supportsDDLIndexInclude',
			clause: 'UNIQUE NULLS NOT DISTINCT (area, code) INCLUDE (note)',
			removed: 'note',
			feature: 'INCLUDE',
		},
		{
			capability: 'supportsDDLIndexInclude',
			clause: 'UNIQUE (area, code) INCLUDE (note)',
			removed: 'note',
			feature: 'INCLUDE',
		},
	])(
		'refuses $feature of $clause when the target lacks it',
		async ({ capability, clause, removed, feature }) => {
			await createSource(
				`CREATE TABLE $s.employees (area integer, code integer, note text, CONSTRAINT employees_pair ${clause});
			 CREATE TABLE $s.offices (code integer, area integer, CONSTRAINT offices_pair UNIQUE (code, area))`,
			);
			const renderFor = (model: IntrospectedModelIR) =>
				generateDDL(
					createPgPhysicalModel({ mode: 'physical', model, schema: COPY }),
					{
						dialectCapabilities: {
							...derivePgCapabilitiesForVersion('18'),
							[capability]: false,
						},
					},
				);
			const model = await introspectSource();
			expect(() => renderFor(model)).toThrow(
				`index \`employees_pair\`: ${feature} is not enabled in the supplied dialect capabilities`,
			);
			expect(
				uniqueStatements(
					renderFor(without(await introspectSource(), 'employees', removed)),
				),
			).toEqual([
				`ALTER TABLE "${COPY}"."offices" ADD CONSTRAINT "offices_pair" UNIQUE ("code", "area");`,
			]);
		},
	);

	describe('temporal constraints (PostgreSQL 18)', () => {
		it('names the WITHOUT OVERLAPS constraint it does not recreate', async ({
			skip,
		}) => {
			if ((await serverVersion()) < 180000) skip();
			await createSource(
				`CREATE TABLE $s.room (r int4range, valid daterange, CONSTRAINT room_period UNIQUE (r, valid WITHOUT OVERLAPS))`,
			);
			const warning =
				'UNIQUE constraint "room_period" on table "room" uses WITHOUT OVERLAPS, which generateDDL does not recreate';
			const model = await introspectSource();
			expect(model.warnings).toEqual([
				'Table "room" has no primary key',
				warning,
			]);
			expect(model.uniqueConstraints).toEqual(new Map());
			expect(render(model)).toEqual([
				`CREATE TABLE "${COPY}"."room" (\n  "r" INT4RANGE,\n  "valid" DATERANGE\n);`,
			]);
			expect((await introspectSource({ exclude: ['room'] })).warnings).toEqual(
				[],
			);

			expect((await introspectAsReader('r', 'room')).warnings).toEqual([
				'Table "room" has no primary key',
				'Table "room" has columns this role cannot select: "valid"',
				warning,
			]);
		});

		it.for([
			{ differs: 'a referenced column', table: 'room', columns: 'r, note' },
			{ differs: 'the referenced order', table: 'room', columns: 'valid, r' },
			{ differs: 'the referenced table', table: 'annex', columns: 'r, valid' },
		])(
			'renders a copied ordinary foreign key that differs from a removed temporal one by $differs',
			async ({ table, columns }, { skip }) => {
				if ((await serverVersion()) < 180000) skip();
				await createSource(
					`CREATE TABLE $s.room (r daterange, valid daterange, note daterange, CONSTRAINT room_swap UNIQUE (valid, r), CONSTRAINT room_period UNIQUE (r, valid WITHOUT OVERLAPS), CONSTRAINT room_note UNIQUE (r, note));
				 CREATE TABLE $s.annex (r daterange, valid daterange, CONSTRAINT annex_pair UNIQUE (r, valid));
				 CREATE TABLE $s.booking (room daterange, valid daterange,
					CONSTRAINT booking_period FOREIGN KEY (room, PERIOD valid) REFERENCES $s.room (r, PERIOD valid),
					CONSTRAINT booking_plain FOREIGN KEY (room, valid) REFERENCES $s.${table} (${columns}))`,
				);
				const model = await introspectSource();
				const { foreignKeys, ...booking } = model.tables.get('booking')!;
				(model.tables as Map<string, unknown>).set('booking', {
					...booking,
					foreignKeys: foreignKeys
						.filter(
							({ references }) =>
								references.table === table &&
								references.columns.join(', ') === columns,
						)
						.map((fk) => ({ ...fk })),
				});
				await apply(render(model));
				expect(await constraints(COPY, 'f')).toEqual([
					`booking | fk_booking_room_valid | FOREIGN KEY (room, valid) REFERENCES ${COPY}.${table}(${columns})`,
				]);
			},
		);

		it('refuses a temporal foreign key it would render as an ordinary one', async ({
			skip,
		}) => {
			if ((await serverVersion()) < 180000) skip();
			await createSource(
				`CREATE TABLE $s.building (id integer PRIMARY KEY);
				 CREATE TABLE $s.floor (id integer PRIMARY KEY, building_id integer REFERENCES $s.building (id));
				 CREATE TABLE $s."roomCatalog" ("roomNo" int4range, valid daterange, CONSTRAINT room_period UNIQUE ("roomNo", valid WITHOUT OVERLAPS), CONSTRAINT room_pair UNIQUE ("roomNo", valid));
				 CREATE TABLE $s."roomBooking" ("roomId" int4range, valid daterange, CONSTRAINT booking_fk FOREIGN KEY ("roomId", PERIOD valid) REFERENCES $s."roomCatalog" ("roomNo", PERIOD valid))`,
			);
			const model = await introspectSource();
			expect(
				model.foreignKeyFacts?.map(({ name, period }) => ({ name, period })),
			).toEqual([
				{ name: 'booking_fk', period: true },
				{ name: 'floor_building_id_fkey', period: false },
			]);
			const refusal = (key: string, table: string) =>
				`generateDDL cannot recreate a temporal foreign key (PERIOD): "${key}" on table "${table}"`;
			const physical = createPgPhysicalModel({
				mode: 'physical',
				model,
				schema: COPY,
			});
			expect(() => generateDDL(physical)).toThrow(
				refusal('booking_fk', 'roomBooking'),
			);
			const mapped = createPgPhysicalModel({
				mode: 'logical',
				model,
				schema: COPY,
				dbCasing: 'snake_case',
			});
			expect(() => generateDDL(mapped)).toThrow(
				refusal('booking_fk', 'room_booking'),
			);

			const compared = await comparePgDatabaseSchema(
				await createPgsqlAdapterForSchema(SOURCE),
				createPgPhysicalModel({ mode: 'physical', model, schema: SOURCE }),
			);
			expect(
				compared.matches?.foreignKeys.map(({ table, liveFacts }) => [
					table,
					liveFacts?.period,
				]),
			).toEqual([
				['floor', false],
				['roomBooking', true],
			]);
			expect(
				compared.changes.filter(({ kind }) => kind.includes('foreign_key')),
			).toEqual([]);

			const copied = await introspectSource();
			const { foreignKeys, ...booking } = copied.tables.get('roomBooking')!;
			(copied.tables as Map<string, unknown>).set('roomBooking', {
				...booking,
				foreignKeys: foreignKeys.map((fk) => ({ ...fk })),
			});
			expect(() => render(copied)).toThrow(
				refusal('(roomId, valid)', 'roomBooking'),
			);
			const qualified = await introspectSource();
			(qualified.tables as Map<string, unknown>).set('roomBooking', {
				...booking,
				foreignKeys: foreignKeys.map((fk) => ({
					...fk,
					references: { ...fk.references, schema: COPY },
				})),
			});
			expect(() => render(qualified)).toThrow(
				refusal('(roomId, valid)', 'roomBooking'),
			);
			const mappedCopy = createPgPhysicalModel({
				mode: 'logical',
				model: copied,
				schema: COPY,
				dbCasing: 'snake_case',
			});
			expect(() => generateDDL(mappedCopy)).toThrow(
				refusal('fk_room_booking_room_id_valid', 'room_booking'),
			);

			const rest = [
				`CREATE TABLE "${COPY}"."building" (\n  "id" INT4 NOT NULL,\n  CONSTRAINT "pk_building" PRIMARY KEY ("id")\n);`,
				`CREATE TABLE "${COPY}"."floor" (\n  "id" INT4 NOT NULL,\n  "building_id" INT4,\n  CONSTRAINT "pk_floor" PRIMARY KEY ("id")\n);`,
				`CREATE TABLE "${COPY}"."roomCatalog" (\n  "roomNo" INT4RANGE,\n  "valid" DATERANGE\n);`,
				`ALTER TABLE "${COPY}"."roomCatalog" ADD CONSTRAINT "room_pair" UNIQUE ("roomNo", "valid");`,
				`ALTER TABLE "${COPY}"."floor" ADD CONSTRAINT "floor_building_id_fkey" FOREIGN KEY ("building_id") REFERENCES "${COPY}"."building" ("id");`,
			];
			expect(
				render(await introspectSource({ exclude: ['roomBooking'] })),
			).toEqual(rest);
			expect(render(removeTable(model, 'roomBooking'))).toEqual(rest);
			expect(
				render(
					await introspectSource({
						exclude: ['roomCatalog', 'building', 'floor'],
					}),
				),
			).toEqual([
				`CREATE TABLE "${COPY}"."roomBooking" (\n  "roomId" INT4RANGE,\n  "valid" DATERANGE\n);`,
			]);
		});
	});
});

describe('#1763 declared multi-column UNIQUE constraints against a database (real PG)', () => {
	const TARGET = 'composite_unique_declared_test';
	const TABLE = `"${TARGET}"."employees"`;
	const PAIR = {
		name: 'employees_pair',
		columns: ['area', 'code'],
	} satisfies SchemaUniqueConstraintOptions;

	const declare = (
		uniqueConstraints: SchemaUniqueConstraintOptions[],
		options: SchemaTableOptions = {},
	) =>
		schema(
			{
				employees: {
					id: { type: 'integer', primaryKey: true },
					area: { type: 'integer', nullable: true },
					code: { type: 'integer', nullable: true },
					note: { type: 'text', nullable: true },
					memo: { type: 'text', nullable: true },
				},
			},
			{ employees: { ...options, uniqueConstraints } },
		).model;

	const physical = (model: ReturnType<typeof declare>) =>
		createPgPhysicalModel({ mode: 'logical', model, schema: TARGET });

	/** Create `employees` with these clauses, then run the extra statements. */
	const createLive = async (clauses: readonly string[], ...sql: string[]) => {
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE ${TABLE} (id integer PRIMARY KEY, area integer, code integer, note text, memo text${clauses.map((clause) => `, ${clause}`).join('')})`,
		);
		for (const statement of sql) await pool.query(statement);
	};

	const compare = async (model: ReturnType<typeof declare>) =>
		comparePgDatabaseSchema(
			await createPgsqlAdapterForSchema(TARGET),
			physical(model),
			{ ignoreUnmanagedExtensions: true },
		);

	const changesOf = async (model: ReturnType<typeof declare>) =>
		(await compare(model)).changes.map(({ kind, details }) => ({
			kind,
			details,
		}));

	const definitions = async () => {
		const pool = await getTestPool();
		return (
			await pool.query<{ name: string; definition: string }>(
				`SELECT conname AS name, pg_get_constraintdef(oid) AS definition FROM pg_constraint
				 WHERE connamespace = $1::regnamespace AND contype = 'u' ORDER BY conname`,
				[TARGET],
			)
		).rows.map(({ name, definition }) => `${name} | ${definition}`);
	};

	const mismatch = (
		declared: string,
		live: string,
		name = 'employees_pair',
	) => ({
		kind: 'unique_constraint_mismatch',
		details: `UNIQUE constraint "${name}" on "employees" is declared as ${declared}; the database has ${live}`,
	});
	const addition = (clause: string, name = 'employees_pair') => ({
		kind: 'add_unique_constraint',
		details: `Add UNIQUE constraint "${name}": ${clause}`,
	});
	const DECLARED = 'UNIQUE ("area", "code")';

	beforeEach(async () => {
		await dropSchema(TARGET);
		await createSchema(TARGET);
	});

	afterAll(async () => {
		await dropSchema(TARGET);
	});

	it('adds a missing constraint once, reversibly', async () => {
		await createLive([]);
		const diff = await compare(declare([PAIR]));
		expect(diff.changes).toEqual([
			{
				kind: 'add_unique_constraint',
				table: 'employees',
				destructive: false,
				details: `Add UNIQUE constraint "employees_pair": ${DECLARED}`,
				meta: {
					uniqueConstraint: {
						table: 'employees',
						name: 'employees_pair',
						columns: ['area', 'code'],
						include: [],
						nullsNotDistinct: false,
						deferrable: false,
						initiallyDeferred: false,
					},
				},
			},
		]);
		expect(diff.summary.constraints).toEqual({
			added: 1,
			dropped: 0,
			altered: 0,
		});
		const up = generateMigrationSQL(diff);
		expect(up).toEqual([
			`ALTER TABLE ${TABLE} ADD CONSTRAINT "employees_pair" UNIQUE ("area", "code");`,
		]);
		const down = `ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS "employees_pair";`;
		expect(generateDownSQL(diff, { includeDestructive: true })).toEqual([down]);
		expect(generateDownSQL(diff, { includeDestructive: false })).toEqual([]);
		const pool = await getTestPool();
		for (const statement of up) await pool.query(statement);
		expect(await changesOf(declare([PAIR]))).toEqual([]);
		await pool.query(down);
		expect(await definitions()).toEqual([]);
	});

	it('adds the constraint after its columns and before the foreign key that needs it', async () => {
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE ${TABLE} (id integer PRIMARY KEY, area integer);
			 CREATE TABLE "${TARGET}".badges (id integer PRIMARY KEY, area integer, code integer)`,
		);
		const model = schema(
			{
				employees: {
					id: { type: 'integer', primaryKey: true },
					area: { type: 'integer', nullable: true },
					code: { type: 'integer', nullable: true },
					note: { type: 'text', nullable: true },
				},
				badges: {
					id: { type: 'integer', primaryKey: true },
					area: { type: 'integer', nullable: true },
					code: { type: 'integer', nullable: true },
				},
			},
			{
				employees: { uniqueConstraints: [{ ...PAIR, include: ['note'] }] },
				badges: {
					foreignKeys: [
						ref('employees', {
							columns: ['area', 'code'],
							references: ['area', 'code'],
						}),
					],
				},
			},
		).model;
		const up = generateMigrationSQL(await compare(model));
		expect(up).toEqual([
			`ALTER TABLE ${TABLE} ADD COLUMN "code" INTEGER;`,
			`ALTER TABLE ${TABLE} ADD COLUMN "note" TEXT;`,
			`ALTER TABLE ${TABLE} ADD CONSTRAINT "employees_pair" UNIQUE ("area", "code") INCLUDE ("note");`,
			`ALTER TABLE "${TARGET}"."badges" ADD CONSTRAINT "fk_badges_area_code" FOREIGN KEY ("area", "code") REFERENCES ${TABLE} ("area", "code");`,
		]);
		for (const statement of up) await pool.query(statement);
		expect(await changesOf(model)).toEqual([]);
	});

	it('names the constraint of the same definition under another name', async () => {
		await createLive(['CONSTRAINT employees_old UNIQUE (area, code)']);
		expect(await changesOf(declare([PAIR]))).toEqual([
			mismatch(DECLARED, 'that definition under the name "employees_old"'),
		]);
		expect((await compare(declare([PAIR]))).summary.constraints).toEqual({
			added: 0,
			dropped: 0,
			altered: 0,
		});
	});

	it.each([{ reversed: false }, { reversed: true }])(
		'adds nothing when two declarations need one live constraint (reversed: $reversed)',
		async ({ reversed }) => {
			await createLive(['CONSTRAINT employees_old UNIQUE (area, code)']);
			const declarations = [
				PAIR,
				{ name: 'employees_old', columns: ['code', 'area'] },
			];
			const expected = [
				mismatch(DECLARED, 'that definition under the name "employees_old"'),
				mismatch(
					'UNIQUE ("code", "area")',
					'that name on UNIQUE ("area", "code")',
					'employees_old',
				),
			];
			expect(
				await changesOf(
					declare(reversed ? declarations.reverse() : declarations),
				),
			).toEqual(reversed ? expected.reverse() : expected);
		},
	);

	it('adds the second of two declarations of one definition', async () => {
		await createLive(['CONSTRAINT employees_pair UNIQUE (area, code)']);
		expect(
			await changesOf(
				declare([PAIR, { name: 'employees_twin', columns: ['area', 'code'] }]),
			),
		).toEqual([addition(DECLARED, 'employees_twin')]);
	});

	it.each([
		{
			attribute: 'columns',
			live: '(code, area)',
			text: '("code", "area")',
			declared: {},
		},
		{
			attribute: 'include members',
			live: '(area, code) INCLUDE (note)',
			text: '("area", "code") INCLUDE ("note")',
			declared: {},
		},
		{
			attribute: 'one include member for another',
			live: '(area, code) INCLUDE (note)',
			text: '("area", "code") INCLUDE ("note")',
			declared: { include: ['memo'] },
			clause: 'UNIQUE ("area", "code") INCLUDE ("memo")',
		},
		{
			attribute: 'include order',
			live: '(area, code) INCLUDE (note, memo)',
			text: '("area", "code") INCLUDE ("note", "memo")',
			declared: { include: ['memo', 'note'] },
			clause: 'UNIQUE ("area", "code") INCLUDE ("memo", "note")',
		},
		{
			attribute: 'nullsNotDistinct',
			live: 'NULLS NOT DISTINCT (area, code)',
			text: 'NULLS NOT DISTINCT ("area", "code")',
			declared: {},
		},
		{
			attribute: 'deferrable',
			live: '(area, code) DEFERRABLE',
			text: '("area", "code") DEFERRABLE',
			declared: {},
		},
		{
			attribute: 'initiallyDeferred',
			live: '(area, code) DEFERRABLE INITIALLY DEFERRED',
			text: '("area", "code") DEFERRABLE INITIALLY DEFERRED',
			declared: { deferrable: true },
			clause: 'UNIQUE ("area", "code") DEFERRABLE',
		},
	] as {
		attribute: string;
		live: string;
		text: string;
		declared: Partial<SchemaUniqueConstraintOptions>;
		clause?: string;
	}[])(
		'reports a live constraint of the declared name that differs by $attribute',
		async ({ live, text, declared, clause = DECLARED }) => {
			await createLive([`CONSTRAINT employees_pair UNIQUE ${live}`]);
			const diff = await compare(declare([{ ...PAIR, ...declared }]));
			expect(
				diff.changes.map(({ kind, details, destructive }) => ({
					kind,
					details,
					destructive,
				})),
			).toEqual([
				{
					...mismatch(clause, `that name on UNIQUE ${text}`),
					destructive: false,
				},
			]);
			expect(generateMigrationSQL(diff)).toEqual([]);
			expect(generateDownSQL(diff, { includeDestructive: true })).toEqual([]);
		},
	);

	it.each([
		{
			title: 'a plain index',
			sql: [`CREATE UNIQUE INDEX pair_a ON ${TABLE} (area, code)`],
			live: 'no such constraint but a unique index on these columns: "pair_a" on ("area", "code")',
		},
		{
			title: 'an index in another order',
			sql: [`CREATE UNIQUE INDEX pair_a ON ${TABLE} (code, area)`],
			live: 'no such constraint but a unique index on these columns: "pair_a" on ("code", "area")',
		},
		{
			title: 'a partial index beside another',
			sql: [
				`CREATE UNIQUE INDEX pair_a ON ${TABLE} (area, code)`,
				`CREATE UNIQUE INDEX pair_b ON ${TABLE} (area, code) WHERE id > 0`,
			],
			live: 'no such constraint but unique indexes on these columns: "pair_a" on ("area", "code"), "pair_b" on ("area", "code") (partial, WHERE (id > 0))',
		},
		{
			title: 'a partial index alone',
			sql: [`CREATE UNIQUE INDEX pair_a ON ${TABLE} (area, code) WHERE id > 0`],
			live: 'no such constraint but a unique index on these columns: "pair_a" on ("area", "code") (partial, WHERE (id > 0))',
		},
		{
			title: 'an index that repeats a column',
			sql: [`CREATE UNIQUE INDEX pair_a ON ${TABLE} (area, code, area)`],
			live: 'no such constraint but a unique index on these columns: "pair_a" on ("area", "code", "area")',
		},
		{
			title: 'an invalid index',
			sql: [
				`CREATE UNIQUE INDEX pair_a ON ${TABLE} (area, code)`,
				`UPDATE pg_index SET indisvalid = false, indisready = false WHERE indexrelid = '"${TARGET}".pair_a'::regclass`,
			],
			live: 'no such constraint but a unique index on these columns: "pair_a" on ("area", "code") (invalid; not ready)',
		},
	])(
		'keeps and names $title that holds the declared key',
		async ({ sql, live }) => {
			await createLive([], ...sql);
			expect(await changesOf(declare([PAIR]))).toEqual([
				mismatch(DECLARED, live),
			]);
		},
	);

	it('compares other unique indexes as before and adds the constraint', async () => {
		await createLive(
			[],
			`CREATE UNIQUE INDEX pair_declared ON ${TABLE} (area, code)`,
			`CREATE UNIQUE INDEX pair_expression ON ${TABLE} (area, code, lower(note))`,
			`CREATE UNIQUE INDEX note_index ON ${TABLE} (area, code) WHERE id > 5`,
		);
		const changes = await changesOf(
			declare([PAIR], {
				indexes: [
					{ name: 'pair_declared', columns: ['area', 'code'], unique: true },
					{ name: 'note_index', columns: ['note'] },
				],
			}),
		);
		expect(changes).toContainEqual(addition(DECLARED));
		expect(
			changes.map(({ kind, details }) => `${kind}: ${details}`).sort(),
		).toEqual([
			`add_unique_constraint: Add UNIQUE constraint "employees_pair": ${DECLARED}`,
			'create_index: Create index on (note)',
			'drop_index: Drop index note_index',
			'drop_index: Drop index pair_expression',
		]);
	});

	it('leaves an index to the declared index that uses it under another name', async () => {
		await createLive(
			[],
			`CREATE UNIQUE INDEX pair_live ON ${TABLE} (area, code)`,
		);
		expect(
			await changesOf(
				declare([PAIR], {
					indexes: [
						{ name: 'pair_declared', columns: ['area', 'code'], unique: true },
					],
				}),
			),
		).toEqual([addition(DECLARED)]);
	});

	const removal = (clause: string, name = 'employees_pair') => ({
		kind: 'drop_unique_constraint',
		details: `Drop UNIQUE constraint "${name}": ${clause}`,
	});

	it('removes a constraint the schema does not declare, reversibly (#1784)', async () => {
		const clause =
			'UNIQUE NULLS NOT DISTINCT ("area", "code") INCLUDE ("note") DEFERRABLE INITIALLY DEFERRED';
		const live =
			'employees_pair | UNIQUE NULLS NOT DISTINCT (area, code) INCLUDE (note) DEFERRABLE INITIALLY DEFERRED';
		await createLive([
			`CONSTRAINT employees_pair ${clause}`,
			'CONSTRAINT employees_kept UNIQUE (code, area)',
		]);
		const kept = { name: 'employees_kept', columns: ['code', 'area'] };
		const diff = await compare(declare([kept]));
		expect(diff.changes).toEqual([
			{
				...removal(clause),
				table: 'employees',
				destructive: true,
				meta: {
					uniqueConstraint: {
						table: 'employees',
						name: 'employees_pair',
						columns: ['area', 'code'],
						include: ['note'],
						nullsNotDistinct: true,
						deferrable: true,
						initiallyDeferred: true,
					},
				},
			},
		]);
		expect(diff.summary.constraints).toEqual({
			added: 0,
			dropped: 1,
			altered: 0,
		});
		expect(generateMigrationSQL(diff, { includeDestructive: false })).toEqual(
			[],
		);
		const up = generateMigrationSQL(diff);
		expect(up).toEqual([
			`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS "employees_pair";`,
		]);
		expect(generateDownSQL(diff, { includeDestructive: false })).toEqual([]);
		const down = generateDownSQL(diff);
		expect(down).toEqual([
			`ALTER TABLE ${TABLE} ADD CONSTRAINT "employees_pair" ${clause};`,
		]);
		const pool = await getTestPool();
		for (const statement of up) await pool.query(statement);
		expect(await definitions()).toEqual([
			'employees_kept | UNIQUE (code, area)',
		]);
		expect(await changesOf(declare([kept]))).toEqual([]);
		for (const statement of down) await pool.query(statement);
		expect(await definitions()).toEqual([
			'employees_kept | UNIQUE (code, area)',
			live,
		]);
	});

	it('removes only the constraints no declaration reports', async () => {
		await createLive([
			'CONSTRAINT employees_pair UNIQUE (code, area)',
			'CONSTRAINT employees_old UNIQUE (id, code)',
			'CONSTRAINT employees_extra UNIQUE (id, area)',
		]);
		expect(
			await changesOf(
				declare([PAIR, { name: 'employees_new', columns: ['id', 'code'] }]),
			),
		).toEqual([
			mismatch(DECLARED, 'that name on UNIQUE ("code", "area")'),
			mismatch(
				'UNIQUE ("id", "code")',
				'that definition under the name "employees_old"',
				'employees_new',
			),
			removal('UNIQUE ("id", "area")', 'employees_extra'),
		]);
	});

	it('removes every undeclared constraint of a table', async () => {
		await createLive([
			'CONSTRAINT employees_pair UNIQUE (area, code)',
			'CONSTRAINT employees_extra UNIQUE (id, area)',
		]);
		expect(await changesOf(declare([]))).toEqual([
			removal('UNIQUE ("id", "area")', 'employees_extra'),
			removal(DECLARED),
		]);
	});

	it('keeps the declared definition that another constraint holds while its name is taken', async () => {
		await createLive([
			'CONSTRAINT employees_pair UNIQUE (id, code)',
			'CONSTRAINT employees_other UNIQUE (area, code)',
		]);
		expect(await changesOf(declare([PAIR]))).toEqual([
			mismatch(DECLARED, 'that name on UNIQUE ("id", "code")'),
		]);
	});

	it.each([
		{ role: 'an included', clause: 'UNIQUE (area, code) INCLUDE (memo)' },
		{ role: 'a key', clause: 'UNIQUE (area, memo)' },
	])(
		'says that a constraint cannot be added back once $role column is removed',
		async ({ clause }) => {
			await createLive([`CONSTRAINT employees_pair ${clause}`]);
			const pool = await getTestPool();
			const model = declare([]);
			const employees = model.getTable('employees')!;
			const tables = new Map([
				[
					'employees',
					{
						...employees,
						columns: employees.columns.filter(({ name }) => name !== 'memo'),
					},
				],
			]);
			const diff = await compare(
				Object.assign(Object.create(model) as typeof model, {
					tables,
					getTable: (name: string) => tables.get(name),
				}),
			);
			for (const statement of generateMigrationSQL(diff))
				await pool.query(statement);
			expect(await definitions()).toEqual([]);
			const down = generateDownSQL(diff);
			expect(down).toContain(
				'-- WARNING: Cannot reverse drop_unique_constraint "employees"."employees_pair" -- this migration also removes "memo"',
			);
			for (const statement of down) await pool.query(statement);
			expect(await definitions()).toEqual([]);
		},
	);

	it('gives its name to a constraint of another table', async () => {
		await createLive(
			['CONSTRAINT employees_pair UNIQUE (area, code)'],
			`CREATE TABLE "${TARGET}".badges (id integer PRIMARY KEY, zone integer, number integer)`,
		);
		const column = { type: 'integer', nullable: true } as const;
		const text = { type: 'text', nullable: true } as const;
		const diff = await compare(
			schema(
				{
					employees: {
						id: { type: 'integer', primaryKey: true },
						area: column,
						code: column,
						note: text,
						memo: text,
					},
					badges: {
						id: { type: 'integer', primaryKey: true },
						zone: column,
						number: column,
					},
				},
				{
					badges: {
						uniqueConstraints: [
							{ name: 'employees_pair', columns: ['zone', 'number'] },
						],
					},
				},
			).model as ReturnType<typeof declare>,
		);
		expect(generateMigrationSQL(diff, { includeDestructive: false })).toEqual(
			[],
		);
		const up = generateMigrationSQL(diff);
		expect(up).toEqual([
			`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS "employees_pair";`,
			`ALTER TABLE "${TARGET}"."badges" ADD CONSTRAINT "employees_pair" UNIQUE ("zone", "number");`,
		]);
		const pool = await getTestPool();
		for (const statement of up) await pool.query(statement);
		expect(await definitions()).toEqual([
			'employees_pair | UNIQUE (zone, number)',
		]);
	});

	it('refuses to create a table under its name without the removal', async () => {
		await createLive(['CONSTRAINT badges UNIQUE (area, code)']);
		const diff = await compareWithBadges({
			uniqueConstraints: [
				{ name: 'employees_kept', columns: ['code', 'area'] },
			],
		});
		expect(() =>
			generateMigrationSQL(diff, { includeDestructive: false }),
		).toThrow(
			'Cannot reuse relation name badges in a non-destructive migration while the UNIQUE constraint of employees that it leaves in place holds it. Remove the constraint first, or render the destructive changes too.',
		);
		const pool = await getTestPool();
		for (const statement of generateMigrationSQL(diff))
			await pool.query(statement);
		expect(await definitions()).toEqual([
			'employees_kept | UNIQUE (code, area)',
		]);
	});

	it.each([
		{
			index: 'unique index',
			options: { unique: true },
			rendered: 'UNIQUE INDEX',
			where: '',
		},
		{
			index: 'partial index',
			options: { where: 'id > 0' },
			rendered: 'INDEX',
			where: ' WHERE (id > 0)',
		},
	])(
		'gives its name to a declared $index',
		async ({ options, rendered, where }) => {
			await createLive(['CONSTRAINT employees_pair UNIQUE (area, code)']);
			const model = declare([], {
				indexes: [
					{ name: 'employees_pair', columns: ['area', 'code'], ...options },
				],
			});
			const diff = await compare(model);
			// Without the removal, the name is still taken.
			expect(generateMigrationSQL(diff, { includeDestructive: false })).toEqual(
				[],
			);
			const up = generateMigrationSQL(diff);
			expect(up).toEqual([
				`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS "employees_pair";`,
				`CREATE ${rendered} "employees_pair" ON ${TABLE} ("area", "code")${where};`,
			]);
			const pool = await getTestPool();
			for (const statement of up) await pool.query(statement);
			expect(await definitions()).toEqual([]);
			expect(await changesOf(model)).toEqual([]);
		},
	);

	const compareWithBadges = async (
		employeesOptions: NonNullable<
			Parameters<typeof schema>[1]
		>['employees'] = {},
	) => {
		const column = { type: 'integer', nullable: true } as const;
		const text = { type: 'text', nullable: true } as const;
		return comparePgDatabaseSchema(
			await createPgsqlAdapterForSchema(TARGET),
			createPgPhysicalModel({
				mode: 'logical',
				model: schema(
					{
						employees: {
							id: { type: 'integer', primaryKey: true },
							area: column,
							code: column,
							note: text,
							memo: text,
						},
						badges: {
							id: { type: 'integer', primaryKey: true },
							zone: column,
							number: column,
						},
					},
					{
						employees: employeesOptions,
						badges: {
							foreignKeys: [
								ref('employees', {
									columns: ['zone', 'number'],
									references: ['area', 'code'],
								}),
							],
						},
					},
				).model,
				schema: TARGET,
			}),
			{ ignoreUnmanagedExtensions: true },
		);
	};
	const BADGES = `CREATE TABLE "${TARGET}".badges (id integer PRIMARY KEY, zone integer, number integer`;

	it.each([
		{
			title: 'references those columns',
			badges: `${BADGES}, CONSTRAINT fk_badges_zone_number FOREIGN KEY (zone, number) REFERENCES ${TABLE} (area, code))`,
			kinds: ['drop_unique_constraint'],
			planned: {},
			refusal: /may depend on it.*drops the foreign key/,
		},
		{
			title: 'that the same diff adds needs those columns',
			badges: `${BADGES})`,
			kinds: ['drop_unique_constraint', 'add_foreign_key'],
			planned: { foreignKeyAdded: true },
			refusal:
				/Refusing to remove unique constraint "employees_pair" on "employees" \("area", "code"\): the new foreign key "badges"\("zone", "number"\) references these columns, and the schema gives them no other key that a foreign key can use\. Declare a primary key, or a unique index or constraint that is not deferrable, on these columns of "employees", or remove the foreign key from the schema\.$/,
		},
	])(
		'refuses the SQL of a removal while a foreign key $title',
		async ({ badges, kinds, planned, refusal }) => {
			await createLive(
				['CONSTRAINT employees_pair UNIQUE (area, code)'],
				badges,
			);
			const diff = await compareWithBadges();
			expect(diff.changes.map(({ kind }) => kind).sort()).toEqual(
				[...kinds].sort(),
			);
			expect(
				diff.changes.find(({ kind }) => kind === 'drop_unique_constraint')?.meta
					?.referencedBy,
			).toEqual([
				{
					keyKind: 'unique_constraint',
					table: 'employees',
					keyColumns: ['area', 'code'],
					keyName: 'employees_pair',
					referencingTable: 'badges',
					foreignKeyColumns: ['zone', 'number'],
					...planned,
				},
			]);
			expect(() => generateMigrationSQL(diff)).toThrow(refusal);
			expect(generateMigrationSQL(diff, { includeDestructive: false })).toEqual(
				[],
			);
		},
	);

	const kept = { name: 'employees_kept', columns: ['code', 'area'] };
	it.each([
		{
			key: 'constraint',
			options: { uniqueConstraints: [kept] },
			partial: [
				`ALTER TABLE ${TABLE} ADD CONSTRAINT "employees_kept" UNIQUE ("code", "area");`,
			],
		},
		{
			key: 'unique index',
			options: { indexes: [{ ...kept, unique: true }] },
			partial: [
				`CREATE UNIQUE INDEX "employees_kept" ON ${TABLE} ("code", "area");`,
			],
		},
	])(
		'removes the constraint when a new foreign key has another $key',
		async ({ options, partial }) => {
			await createLive(
				['CONSTRAINT employees_pair UNIQUE (area, code)'],
				`${BADGES})`,
			);
			const diff = await compareWithBadges(options);
			// Added now, the foreign key could use the constraint to remove.
			expect(generateMigrationSQL(diff, { includeDestructive: false })).toEqual(
				partial,
			);
			const pool = await getTestPool();
			for (const statement of generateMigrationSQL(diff))
				await pool.query(statement);
			expect(
				(
					await pool.query(
						`SELECT conindid::regclass::text AS key FROM pg_constraint WHERE contype = 'f' AND conrelid = '"${TARGET}".badges'::regclass`,
					)
				).rows,
			).toEqual([{ key: expect.stringMatching(/employees_kept$/) }]);
			expect((await compareWithBadges(options)).changes).toEqual([]);
		},
	);

	it.each([
		{
			key: 'a deferrable constraint',
			live: [],
			options: { uniqueConstraints: [{ ...kept, deferrable: true }] },
		},
		{
			key: 'a partial index',
			live: [],
			options: { indexes: [{ ...kept, unique: true, where: 'id > 0' }] },
		},
		{
			key: 'a constraint that the database has as deferrable',
			live: ['CONSTRAINT employees_kept UNIQUE (code, area) DEFERRABLE'],
			options: { uniqueConstraints: [kept] },
		},
		{
			key: 'a constraint whose name the database gives to other columns',
			live: ['CONSTRAINT employees_kept UNIQUE (id, code)'],
			options: { uniqueConstraints: [kept] },
		},
	])(
		'refuses the removal when a new foreign key only has $key',
		async ({ live, options }) => {
			await createLive(
				['CONSTRAINT employees_pair UNIQUE (area, code)', ...live],
				`${BADGES})`,
			);
			const diff = await compareWithBadges(options);
			expect(() => generateMigrationSQL(diff)).toThrow(
				/the new foreign key "badges"\("zone", "number"\)/,
			);
		},
	);

	it('removes the constraint when the key of a new foreign key only differs in its options', async () => {
		await createLive(
			[
				'CONSTRAINT employees_pair UNIQUE (area, code)',
				'CONSTRAINT employees_kept UNIQUE (code, area) INCLUDE (memo)',
			],
			`${BADGES})`,
		);
		const diff = await compareWithBadges({ uniqueConstraints: [kept] });
		const pool = await getTestPool();
		for (const statement of generateMigrationSQL(diff))
			await pool.query(statement);
		expect(await definitions()).toEqual([
			'employees_kept | UNIQUE (code, area) INCLUDE (memo)',
		]);
	});

	it('counts a primary key as the key of a new foreign key', async () => {
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE "${TARGET}".seats (area integer, code integer, PRIMARY KEY (area, code), CONSTRAINT seats_pair UNIQUE (code, area));
			 CREATE TABLE "${TARGET}".badges (id integer PRIMARY KEY, zone integer, number integer)`,
		);
		const column = { type: 'integer', nullable: true } as const;
		const diff = await compare(
			schema(
				{
					seats: {
						area: { type: 'integer', primaryKey: true },
						code: { type: 'integer', primaryKey: true },
					},
					badges: {
						id: { type: 'integer', primaryKey: true },
						zone: column,
						number: column,
					},
				},
				{
					badges: {
						foreignKeys: [
							ref('seats', {
								columns: ['zone', 'number'],
								references: ['area', 'code'],
							}),
						],
					},
				},
			).model as unknown as ReturnType<typeof declare>,
		);
		expect(generateMigrationSQL(diff, { includeDestructive: false })).toEqual(
			[],
		);
		for (const statement of generateMigrationSQL(diff))
			await pool.query(statement);
		expect(await definitions()).toEqual([]);
		expect(
			(
				await pool.query(
					`SELECT conindid::regclass::text AS key FROM pg_constraint WHERE contype = 'f' AND conrelid = '"${TARGET}".badges'::regclass`,
				)
			).rows,
		).toEqual([{ key: expect.stringMatching(/seats_pkey$/) }]);
	});

	describe('on a partitioned table', () => {
		const EVENTS = `CREATE TABLE "${TARGET}".events (tenant integer, kind integer, CONSTRAINT events_pair UNIQUE (tenant, kind)) PARTITION BY LIST (tenant);
			 CREATE TABLE "${TARGET}".events_1 PARTITION OF "${TARGET}".events FOR VALUES IN (1) PARTITION BY LIST (kind);
			 CREATE TABLE "${TARGET}".events_1_a PARTITION OF "${TARGET}".events_1 FOR VALUES IN (1)`;
		const compareEvents = async (
			declared: Record<string, { name: string; columns: string[] }[]> = {},
			keepObserved = false,
		) => {
			const adapter = await createPgsqlAdapterForSchema(TARGET);
			const introspected = await adapter.introspect({ schema: TARGET });
			const tables = new Map(
				[...introspected.tables].map(([key, table]) => [
					key,
					declared[table.name] === undefined
						? table
						: { ...table, uniqueConstraints: declared[table.name]! },
				]),
			);
			const observed = Object.getOwnPropertySymbols(introspected).find(
				({ description }) => description === 'PostgreSQL observed constraints',
			)!;
			const desired = createPgPhysicalModel({
				mode: 'physical',
				model: {
					...introspected,
					tables,
					getTable: (name: string) => tables.get(name),
					extensions: [],
					...(keepObserved ? {} : { [observed]: undefined }),
				} as typeof introspected,
				schema: TARGET,
			});
			return {
				desired,
				diff: () =>
					comparePgDatabaseSchema(adapter, desired, {
						ignoreUnmanagedExtensions: true,
					}),
			};
		};

		it('leaves the copies of a partition to the constraint of its parent', async () => {
			const pool = await getTestPool();
			await pool.query(EVENTS);
			await pool.query(
				`ALTER TABLE "${TARGET}".events_1 ADD CONSTRAINT events_1_own UNIQUE (kind, tenant)`,
			);
			const up = generateMigrationSQL(await (await compareEvents()).diff());
			expect(up).toEqual([
				`ALTER TABLE "${TARGET}"."events" DROP CONSTRAINT IF EXISTS "events_pair";`,
				`ALTER TABLE "${TARGET}"."events_1" DROP CONSTRAINT IF EXISTS "events_1_own";`,
			]);
			for (const statement of up) await pool.query(statement);
			expect(await definitions()).toEqual([]);
		});

		it.each([
			{
				same: 'name and definition',
				other: false,
				columns: ['tenant', 'kind'],
			},
			{ same: 'name', other: false, columns: ['kind', 'tenant'] },
			{ same: 'definition', other: true, columns: ['tenant', 'kind'] },
		])(
			'keeps the constraint while a partition declares the $same of its copy',
			async ({ other, columns }) => {
				const pool = await getTestPool();
				await pool.query(EVENTS);
				const { rows } = await pool.query<{ conname: string }>(
					`SELECT conname FROM pg_constraint WHERE conrelid = '"${TARGET}".events_1_a'::regclass AND contype = 'u'`,
				);
				const name = rows[0]!.conname;
				const { diff } = await compareEvents({
					events_1_a: [{ name: other ? 'events_other' : name, columns }],
				});
				const { changes } = await diff();
				expect(
					changes.map(({ kind, details }) => ({ kind, details })),
				).toContainEqual({
					kind: 'unique_constraint_mismatch',
					details: `UNIQUE constraint "events_pair" on "events" is not declared, but partition "events_1_a" declares its copy "${name}": declare it on "events", or on neither`,
				});
				expect(changes.map(({ kind }) => kind)).not.toContain(
					'drop_unique_constraint',
				);
			},
		);

		it('leaves the copy of a parent in another schema', async () => {
			const pool = await getTestPool();
			const parent = `${TARGET}_parent`;
			await pool.query(
				`CREATE SCHEMA "${parent}";
				 CREATE TABLE "${parent}".events (tenant integer, kind integer, CONSTRAINT events_pair UNIQUE (tenant, kind)) PARTITION BY LIST (tenant);
				 CREATE TABLE "${TARGET}".events_1 PARTITION OF "${parent}".events FOR VALUES IN (1)`,
			);
			try {
				const { diff } = await compareEvents({}, true);
				expect((await diff()).changes).toEqual([]);
				expect((await (await compareEvents()).diff()).changes).toEqual([]);
				await pool.query(
					`ALTER TABLE "${parent}".events DROP CONSTRAINT events_pair`,
				);
				for (const statement of generateMigrationSQL(await diff()))
					await pool.query(statement);
				expect(await definitions()).toEqual([
					expect.stringMatching(/ \| UNIQUE \(tenant, kind\)$/),
				]);
			} finally {
				await pool.query(`DROP SCHEMA "${parent}" CASCADE`);
			}
		});

		it('gives its own constraint to a partition that a snapshot recreates as a table', async () => {
			const pool = await getTestPool();
			await pool.query(EVENTS);
			const { diff } = await compareEvents({}, true);
			await pool.query(`DROP TABLE "${TARGET}".events`);
			const added = (await diff()).changes.flatMap(
				({ kind, table, details }) =>
					kind === 'add_unique_constraint'
						? [`${table} ${details.replace(/^[^:]*: /, '')}`]
						: [],
			);
			expect(added.sort()).toEqual([
				'events UNIQUE ("tenant", "kind")',
				'events_1 UNIQUE ("tenant", "kind")',
				'events_1_a UNIQUE ("tenant", "kind")',
			]);
		});

		it('refuses the removal while a foreign key references a partition', async () => {
			const pool = await getTestPool();
			await pool.query(EVENTS);
			await pool.query(
				`CREATE TABLE "${TARGET}".notes (tenant integer, kind integer, FOREIGN KEY (tenant, kind) REFERENCES "${TARGET}".events_1_a (tenant, kind))`,
			);
			const diff = await (await compareEvents()).diff();
			expect(() => generateMigrationSQL(diff)).toThrow(
				/unique constraint "[^"]+" on "events_1_a" \("tenant", "kind"\): foreign key "notes"/,
			);
		});

		it.each([
			{ stays: true, title: 'removes one of two constraints' },
			{ stays: false, title: 'refuses to remove the only constraint' },
		])(
			'$title when a new foreign key references a partition',
			async ({ stays }) => {
				const pool = await getTestPool();
				await pool.query(EVENTS);
				if (stays)
					await pool.query(
						`ALTER TABLE "${TARGET}".events ADD CONSTRAINT events_stays UNIQUE (kind, tenant)`,
					);
				await pool.query(
					`CREATE TABLE "${TARGET}".notes (tenant integer, kind integer, FOREIGN KEY (tenant, kind) REFERENCES "${TARGET}".events_1_a (tenant, kind))`,
				);
				const { diff } = await compareEvents(
					stays
						? {
								events: [{ name: 'events_stays', columns: ['kind', 'tenant'] }],
							}
						: {},
				);
				await pool.query(
					`ALTER TABLE "${TARGET}".notes DROP CONSTRAINT notes_tenant_kind_fkey`,
				);
				const compared = await diff();
				if (!stays) {
					expect(() => generateMigrationSQL(compared)).toThrow(
						/the new foreign key "notes"/,
					);
					return;
				}
				for (const statement of generateMigrationSQL(compared))
					await pool.query(statement);
				expect(await definitions()).toContain(
					'events_stays | UNIQUE (kind, tenant)',
				);
				expect(await definitions()).toHaveLength(3);
			},
		);

		it('adds a missing constraint of a snapshot to the parent alone', async () => {
			const pool = await getTestPool();
			await pool.query(EVENTS);
			const { diff } = await compareEvents({}, true);
			expect((await diff()).changes).toEqual([]);
			await pool.query(
				`ALTER TABLE "${TARGET}".events DROP CONSTRAINT events_pair`,
			);
			expect(generateMigrationSQL(await diff())).toEqual([
				`ALTER TABLE "${TARGET}"."events" ADD CONSTRAINT "events_pair" UNIQUE ("tenant", "kind");`,
			]);
		});
	});

	it('keeps the constraints of a snapshot whose CHECK is compared too', async () => {
		await createLive([
			'CONSTRAINT employees_pair UNIQUE (area, code)',
			"CONSTRAINT employees_note CHECK (note IN ('a', 'b'))",
		]);
		const adapter = await createPgsqlAdapterForSchema(TARGET);
		const introspected = await adapter.introspect({ schema: TARGET });
		const snapshot = createPgPhysicalModel({
			mode: 'physical',
			model: { ...introspected, extensions: [] },
			schema: TARGET,
		});
		expect(
			(
				await comparePgDatabaseSchema(adapter, snapshot, {
					ignoreUnmanagedExtensions: true,
				})
			).changes,
		).toEqual([]);
	});

	it('compares a snapshot like the declarations it stands for', async () => {
		await createLive(['CONSTRAINT employees_pair UNIQUE (area, code)']);
		const adapter = await createPgsqlAdapterForSchema(TARGET);
		const introspected = await adapter.introspect({ schema: TARGET });
		const snapshot = createPgPhysicalModel({
			mode: 'physical',
			model: { ...introspected, extensions: [] },
			schema: TARGET,
		});
		const declared = physical(declare([PAIR]));
		const missing = physical(declare([]));
		const kinds = (diff: ReturnType<typeof compareSchemata>) =>
			diff.changes.map(({ kind }) => kind);
		expect(kinds(compareSchemata(declared, snapshot))).toEqual([]);
		expect(kinds(compareSchemata(declared, declared))).toEqual([]);
		expect(kinds(compareSchemata(declared, missing))).toEqual([
			'add_unique_constraint',
		]);
		expect(kinds(compareSchemata(missing, snapshot))).toEqual([
			'drop_unique_constraint',
		]);
		// As the desired side, a snapshot keeps its constraints, as generateDDL does.
		expect(kinds(compareSchemata(snapshot, snapshot))).toEqual([]);
		expect(kinds(compareSchemata(snapshot, missing))).toEqual([
			'add_unique_constraint',
		]);
		const live = async () =>
			(
				await comparePgDatabaseSchema(adapter, snapshot, {
					ignoreUnmanagedExtensions: true,
				})
			).changes.map(({ kind }) => kind);
		expect(await live()).toEqual([]);
		const pool = await getTestPool();
		await pool.query(`ALTER TABLE ${TABLE} DROP CONSTRAINT employees_pair`);
		expect(await live()).toEqual(['add_unique_constraint']);
		await pool.query(`DROP TABLE ${TABLE}`);
		expect(await live()).toEqual(['create_table', 'add_unique_constraint']);
	});

	it('prefers what a table declares to what the snapshot recorded', async () => {
		await createLive(['CONSTRAINT employees_pair UNIQUE (area, code)']);
		const adapter = await createPgsqlAdapterForSchema(TARGET);
		const introspected = await adapter.introspect({ schema: TARGET });
		const tables = new Map(
			[...introspected.tables].map(([key, table]) => [
				key,
				{
					...table,
					uniqueConstraints: [{ ...PAIR, columns: ['code', 'area'] }],
				},
			]),
		);
		const diff = await comparePgDatabaseSchema(
			adapter,
			createPgPhysicalModel({
				mode: 'physical',
				model: {
					...introspected,
					tables,
					getTable: (name: string) => tables.get(name),
					extensions: [],
				} as typeof introspected,
				schema: TARGET,
			}),
			{ ignoreUnmanagedExtensions: true },
		);
		expect(
			diff.changes.map(({ kind, details }) => ({ kind, details })),
		).toEqual([
			mismatch('UNIQUE ("code", "area")', `that name on ${DECLARED}`),
		]);
	});

	it('compares explicit empty and false options as absent ones', async () => {
		await createLive(['CONSTRAINT employees_pair UNIQUE (area, code)']);
		const explicit = {
			...PAIR,
			include: [],
			nullsNotDistinct: false,
			deferrable: false,
			initiallyDeferred: false,
		};
		expect(await changesOf(declare([explicit]))).toEqual([]);
		// A model that does not come from schema() keeps what its author wrote.
		const model = declare([PAIR]);
		const employees = model.getTable('employees')!;
		const written = { ...employees, uniqueConstraints: [explicit] };
		const tables = new Map([['employees', written]]);
		expect(
			await changesOf(
				Object.assign(Object.create(model) as typeof model, {
					tables,
					getTable: (name: string) => tables.get(name),
				}),
			),
		).toEqual([]);
	});

	it('reads the live constraints from the option first, then from the introspection', async () => {
		await createLive(['CONSTRAINT employees_pair UNIQUE (area, code)']);
		const introspected = await (
			await createPgsqlAdapterForSchema(TARGET)
		).introspect({ schema: TARGET });
		const live = (model: typeof introspected) =>
			createPgPhysicalModel({ mode: 'physical', model, schema: TARGET });
		// Rebuilt from its named parts, the model loses what introspection recorded beside its tables.
		const rebuilt = live({
			tables: introspected.tables,
			relations: introspected.relations,
			getTable: (name) => introspected.getTable(name),
			getRelation: (name) => introspected.getRelation(name),
			getRelationsFrom: (name) => introspected.getRelationsFrom(name),
			getRelationsTo: (name) => introspected.getRelationsTo(name),
			isAmbiguous: (source, target) => introspected.isAmbiguous(source, target),
		} as typeof introspected);
		const recorded = live({ ...introspected, extensions: [] });
		const fact = {
			...PAIR,
			table: 'employees',
			include: [],
			nullsNotDistinct: false,
			deferrable: false,
			initiallyDeferred: false,
		};
		const changes = (
			db: typeof recorded,
			liveUniqueConstraints?: readonly (typeof fact)[],
		) =>
			compareSchemata(
				physical(declare([PAIR])),
				db,
				liveUniqueConstraints === undefined
					? undefined
					: { liveUniqueConstraints },
			).changes.map(({ kind, details }) => ({ kind, details }));
		expect(changes(rebuilt)).toEqual([addition(DECLARED)]);
		expect(changes(rebuilt, [fact])).toEqual([]);
		expect(changes(recorded)).toEqual([]);
		expect(changes(recorded, [])).toEqual([addition(DECLARED)]);
		expect(changes(recorded, [{ ...fact, columns: ['code', 'area'] }])).toEqual(
			[mismatch(DECLARED, 'that name on UNIQUE ("code", "area")')],
		);
	});

	it('stops at the address of a re-addressed table, as for its CHECK constraints', async () => {
		await createLive([]);
		const model = declare([PAIR], {
			readdress: { from: { name: 'staff' }, to: { name: 'employees' } },
		});
		expect((await compare(model)).changes.map(({ kind }) => kind)).toEqual([
			'readdress_table',
		]);
	});

	it('refuses a declared constraint named like an index of the same DDL', () => {
		expect(() =>
			generateDDL(
				physical(
					declare([PAIR], {
						indexes: [{ name: 'employees_pair', columns: ['note'] }],
					}),
				),
			),
		).toThrow(
			'UNIQUE constraint "employees_pair" on table "employees" has the name of another table or index in the generated DDL',
		);
	});

	it('refuses two tables that declare one constraint name', () => {
		const columns = { area: 'integer', code: 'integer' } as const;
		const options = {
			uniqueConstraints: [{ name: 'pair', columns: ['area', 'code'] }],
		};
		expect(() =>
			generateDDL(
				physical(
					schema(
						{ first: columns, second: columns },
						{ first: options, second: options },
					).model,
				),
			),
		).toThrow(
			'UNIQUE constraint "pair" on table "second" has the name of another table or index in the generated DDL',
		);
	});
});
