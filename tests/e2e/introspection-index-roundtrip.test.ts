/**
 * #245 — index intent survives introspection -> codegen -> schema() round-trip.
 * #1531 — multi-column UNIQUE constraints survive introspection -> generateDDL.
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
	generateMigrationSQL,
	type IntrospectedModelIR,
} from '@dbsp/adapter-pgsql';
import { createOrm, getSchemaFromDb } from '@dbsp/core';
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
		expect(generatedCode).not.toContain('idx_rt_users_lower_email');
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
			}).introspect({ schema: SOURCE });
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
			`CREATE TABLE "${COPY}"."employees" (\n  "id" INT4 NOT NULL,\n  "area" INT4 UNIQUE,\n  "code" INT4,\n  "note" TEXT,\n  "badge" INT4,\n  CONSTRAINT "pk_employees" PRIMARY KEY ("id")\n);`,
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
			`loose | loose_parent | FOREIGN KEY (a, c) REFERENCES ${COPY}.parent(area, code)`,
			`unrelated | unrelated_parent_id_fkey | FOREIGN KEY (parent_id) REFERENCES ${COPY}.parent(id)`,
		]);
	});

	it('recreates the constraints that partitions inherit', async () => {
		await createSource(
			`CREATE TABLE $s.events (tenant integer, kind integer, CONSTRAINT events_pair UNIQUE (tenant, kind)) PARTITION BY LIST (tenant);
			 CREATE TABLE $s.events_1 PARTITION OF $s.events FOR VALUES IN (1) PARTITION BY LIST (kind);
			 CREATE TABLE $s.events_1_1 PARTITION OF $s.events_1 FOR VALUES IN (1)`,
		);
		await apply(render(await introspectSource()));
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

	it('leaves out a constraint on a column the role cannot read', async () => {
		await createSource(
			`CREATE TABLE $s.employees (area integer, code integer, CONSTRAINT employees_pair UNIQUE (area, code))`,
		);
		expect(render(await introspectAsReader('area', 'employees'))).toEqual([
			`CREATE TABLE "${COPY}"."employees" (\n  "area" INT4\n);`,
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
		const physical = createPgPhysicalModel({
			mode: 'physical',
			model,
			schema: COPY,
		});
		expect(() => generateDDL(physical)).toThrow(
			'UNIQUE constraint "pk_employees" on table "employees" has the name of another table or index in the generated DDL',
		);
		const { primaryKey: _, ...employees } = model.tables.get('employees')!;
		(model.tables as Map<string, unknown>).set('employees', {
			...employees,
			primaryKeyName: 'pk_employees',
		});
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
			expect(render(model)).toEqual([
				`CREATE TABLE "${COPY}"."room" (\n  "r" INT4RANGE,\n  "valid" DATERANGE\n);`,
			]);
			expect((await introspectSource({ exclude: ['room'] })).warnings).toEqual(
				[],
			);

			expect((await introspectAsReader('r', 'room')).warnings).toEqual([
				'Table "room" has no primary key',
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
			const refusal =
				'generateDDL cannot recreate a temporal foreign key (PERIOD): "booking_fk" on table "roomBooking"';
			const physical = createPgPhysicalModel({
				mode: 'physical',
				model,
				schema: COPY,
			});
			expect(() => generateDDL(physical)).toThrow(refusal);
			const mapped = createPgPhysicalModel({
				mode: 'logical',
				model,
				schema: COPY,
				dbCasing: 'snake_case',
			});
			expect(() => generateDDL(mapped)).toThrow(refusal);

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
			expect(() => render(copied)).toThrow(refusal);
			const qualified = await introspectSource();
			(qualified.tables as Map<string, unknown>).set('roomBooking', {
				...booking,
				foreignKeys: foreignKeys.map((fk) => ({
					...fk,
					references: { ...fk.references, schema: COPY },
				})),
			});
			expect(() => render(qualified)).toThrow(refusal);
			const mappedCopy = createPgPhysicalModel({
				mode: 'logical',
				model: copied,
				schema: COPY,
				dbCasing: 'snake_case',
			});
			expect(() => generateDDL(mappedCopy)).toThrow(refusal);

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
