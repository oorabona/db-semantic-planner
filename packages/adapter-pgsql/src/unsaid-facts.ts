/**
 * What a schema read from PostgreSQL cannot say, for the warnings of an export.
 */

import type { UnsaidFact, UnsaidFactKind } from '@dbsp/types/internal';
import { type PgTableIR, rowSecurityOf } from './row-security.js';

/** One object that a relation of the schema has, or one thing that it is. */
export interface RawUnsaidFact {
	readonly fact:
		| 'relation'
		| 'trigger'
		| 'rule'
		| 'exclusion'
		| 'key'
		| 'child'
		| 'parent'
		| 'sequence'
		| 'enum'
		| 'generated'
		| 'index'
		| 'collation'
		| 'storage'
		| 'unlogged'
		| 'not null';
	readonly relation: string | null;
	readonly relkind: string | null;
	readonly name: string | null;
	readonly detail: string | null;
	/**
	 * What uses the object: `[relation]` for a sequence, `[relation, column]` for
	 * an enum.
	 */
	readonly used_by: readonly (readonly string[])[] | null;
	/** Whether the default of the column that owns the sequence uses it. */
	readonly own_default: boolean | null;
}

/**
 * The options of a key that a schema cannot declare, from its constraint `k` and
 * its index `i`. `to_jsonb` reads the attributes of the catalogue that older
 * versions of PostgreSQL do not have.
 */
export const keyOptionsSql = `pg_catalog.concat_ws(', ',
		         CASE WHEN i.indnatts > i.indnkeyatts THEN 'INCLUDE' END,
		         CASE WHEN (pg_catalog.to_jsonb(i) ->> 'indnullsnotdistinct')::boolean
		              THEN 'NULLS NOT DISTINCT' END,
		         CASE WHEN (pg_catalog.to_jsonb(k) ->> 'conperiod')::boolean
		              THEN 'WITHOUT OVERLAPS' END,
		         CASE WHEN k.condeferred THEN 'DEFERRABLE INITIALLY DEFERRED'
		              WHEN k.condeferrable THEN 'DEFERRABLE' END
		       )`;

export const unsaidFactsQuery = `WITH relation AS MATERIALIZED (
	SELECT c.oid, c.relname::text AS name, c.relkind::text AS relkind, c.relpersistence, c.reloptions, c.reltoastrelid, c.relispartition
	FROM pg_catalog.pg_class c
	JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
	WHERE n.nspname = $1
	  AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
	  AND (pg_catalog.pg_has_role(c.relowner, 'USAGE')
	       OR pg_catalog.has_any_column_privilege(c.oid, 'SELECT, INSERT, UPDATE, REFERENCES'))
), attribute AS MATERIALIZED (
	SELECT a.attrelid, a.attnum, a.attname::text AS name, a.atttypid, a.attcollation,
	       pg_catalog.to_jsonb(a) ->> 'attgenerated' AS generated
	FROM relation
	JOIN pg_catalog.pg_attribute a ON a.attrelid = relation.oid
	WHERE a.attnum > 0 AND NOT a.attisdropped
), fact AS (
	SELECT 'relation' AS fact, oid AS relid, NULL AS name, NULL AS detail, NULL::text[] AS used_by, NULL::boolean AS own_default
	FROM relation WHERE relkind IN ('v', 'm', 'f')
	UNION ALL
	SELECT 'trigger', relation.oid, t.tgname::text, NULL, NULL, NULL
	FROM relation
	JOIN pg_catalog.pg_trigger t ON t.tgrelid = relation.oid
	WHERE NOT t.tgisinternal
	  AND COALESCE(pg_catalog.to_jsonb(t) ->> 'tgparentid', '0') = '0'
	UNION ALL
	SELECT 'rule', relation.oid, r.rulename::text, NULL, NULL, NULL
	FROM relation
	JOIN pg_catalog.pg_rewrite r ON r.ev_class = relation.oid
	WHERE r.rulename <> '_RETURN'
	UNION ALL
	SELECT 'exclusion', relation.oid, k.conname::text, NULL, NULL, NULL
	FROM relation
	JOIN pg_catalog.pg_constraint k ON k.conrelid = relation.oid AND k.contype = 'x'
	UNION ALL
	SELECT 'key', keys.oid, keys.name, keys.options, NULL, NULL
	FROM (
		SELECT relation.oid, k.conname::text AS name,
		       ${keyOptionsSql} AS options
		FROM relation
		JOIN pg_catalog.pg_constraint k ON k.conrelid = relation.oid
		JOIN pg_catalog.pg_index i ON i.indexrelid = k.conindid
		WHERE k.contype = 'p'
		   OR (k.contype = 'u' AND pg_catalog.array_length(k.conkey, 1) = 1)
	) keys
	WHERE keys.options <> ''
	UNION ALL
	SELECT 'child', oid, NULL, NULL, NULL, NULL
	FROM relation
	WHERE NOT relispartition
	  AND EXISTS (SELECT 1 FROM pg_catalog.pg_inherits h WHERE h.inhrelid = relation.oid)
	UNION ALL
	SELECT 'parent', oid, NULL, NULL, NULL, NULL
	FROM relation
	WHERE relkind IN ('r', 'f')
	  AND EXISTS (SELECT 1 FROM pg_catalog.pg_inherits h WHERE h.inhparent = relation.oid)
	UNION ALL
	-- A table may use a sequence whose owner the role cannot see.
	SELECT 'sequence', relation.oid, s.relname::text,
	       CASE WHEN relation.oid IS NOT NULL THEN attribute.attname::text END,
	       ARRAY(
	         SELECT DISTINCT ARRAY[reader.relname::text]
	         FROM pg_catalog.pg_depend use
	         JOIN pg_catalog.pg_attrdef d ON d.oid = use.objid
	         JOIN pg_catalog.pg_class reader ON reader.oid = d.adrelid
	         JOIN pg_catalog.pg_namespace n ON n.oid = reader.relnamespace
	         JOIN pg_catalog.pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
	         WHERE n.nspname = $1
	           -- The expression of a generated column is in pg_attrdef too.
	           AND a.attgenerated = ''
	           AND use.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass
	           AND use.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
	           AND use.refobjid = s.oid
	       ),
	       EXISTS (
	         SELECT 1
	         FROM pg_catalog.pg_depend use
	         JOIN pg_catalog.pg_attrdef d ON d.oid = use.objid
	         WHERE use.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass
	           AND use.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
	           AND use.refobjid = s.oid
	           AND d.adrelid = attribute.attrelid AND d.adnum = attribute.attnum
	           AND attribute.attgenerated = ''
	       )
	FROM pg_catalog.pg_class s
	JOIN pg_catalog.pg_namespace home ON home.oid = s.relnamespace
	JOIN pg_catalog.pg_depend owned
	  ON owned.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
	 AND owned.objid = s.oid
	 AND owned.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
	 AND owned.deptype = 'a'
	JOIN pg_catalog.pg_attribute attribute
	  ON attribute.attrelid = owned.refobjid AND attribute.attnum = owned.refobjsubid
	LEFT JOIN relation ON relation.oid = owned.refobjid
	WHERE home.nspname = $1 AND s.relkind = 'S'
	UNION ALL
	SELECT 'enum', NULL, t.typname::text, NULL,
	       ARRAY(
	         SELECT DISTINCT ARRAY[reader.name, attribute.name]
	         FROM attribute
	         JOIN relation reader ON reader.oid = attribute.attrelid
	         WHERE attribute.atttypid IN (t.oid, t.typarray)
	       ), NULL
	FROM pg_catalog.pg_type t
	JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
	WHERE n.nspname = $1 AND t.typtype = 'e'
	  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_enum e WHERE e.enumtypid = t.oid)
	UNION ALL
	SELECT 'generated', attrelid, name, NULL, NULL, NULL
	FROM attribute WHERE generated <> ''
	UNION ALL
	SELECT 'index', relation.oid, named.relname::text, NULL, NULL, NULL
	FROM relation
	JOIN pg_catalog.pg_index i ON i.indrelid = relation.oid
	JOIN pg_catalog.pg_class named ON named.oid = i.indexrelid
	WHERE i.indexprs IS NULL AND i.indisvalid
	  AND EXISTS (
	    SELECT 1
	    FROM ROWS FROM (
	      pg_catalog.unnest(i.indkey::int2[]),
	      pg_catalog.unnest(i.indoption::int2[]),
	      pg_catalog.unnest(i.indcollation::oid[])
	    ) WITH ORDINALITY AS key(attnum, sort, collate_oid, n)
	    -- Not from the list above, which has no index to find a column by.
	    JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = key.attnum
	    WHERE key.n <= i.indnkeyatts
	      AND (key.sort <> 0 OR key.collate_oid <> a.attcollation)
	  )
	UNION ALL
	SELECT 'collation', attribute.attrelid, attribute.name, c.collname::text, NULL, NULL
	FROM attribute
	JOIN pg_catalog.pg_type t ON t.oid = attribute.atttypid
	JOIN pg_catalog.pg_collation c ON c.oid = attribute.attcollation
	WHERE attribute.attcollation <> t.typcollation
	UNION ALL
	SELECT 'storage', relation.oid, pg_catalog.split_part(option, '=', 1), NULL, NULL, NULL
	FROM relation CROSS JOIN LATERAL pg_catalog.unnest(relation.reloptions) option
	WHERE relation.relkind = 'r'
	UNION ALL
	SELECT 'storage', relation.oid, 'toast.' || pg_catalog.split_part(option, '=', 1), NULL, NULL, NULL
	FROM relation
	JOIN pg_catalog.pg_class toast ON toast.oid = relation.reltoastrelid
	CROSS JOIN LATERAL pg_catalog.unnest(toast.reloptions) option
	WHERE relation.relkind = 'r'
	UNION ALL
	SELECT 'unlogged', oid, NULL, NULL, NULL, NULL
	FROM relation WHERE relpersistence = 'u'
	UNION ALL
	SELECT 'not null', attribute.attrelid, attribute.name, NULL, NULL, NULL
	FROM attribute
	JOIN pg_catalog.pg_constraint k
	  ON k.conrelid = attribute.attrelid AND k.contype = 'n'
	 AND k.conkey[1] = attribute.attnum
	WHERE NOT k.convalidated
)
SELECT fact.fact, relation.name AS relation, relation.relkind, fact.name, fact.detail, fact.used_by, fact.own_default
FROM fact LEFT JOIN relation ON relation.oid = fact.relid`;

const NOUNS: Readonly<Record<string, string>> = {
	v: 'View',
	f: 'Foreign table',
};

type Texts = {
	readonly kind: UnsaidFactKind;
	/** The sentences after the name of the relation, for the names of its objects. */
	readonly say: (names: string, several: boolean) => string;
};

const listed =
	(one: string, several: string) => (names: string, isSeveral: boolean) =>
		isSeveral
			? `has the ${several} ${names}. A copy does not have them.`
			: `has the ${one} ${names}. A copy does not have it.`;

const FACTS: Readonly<
	Record<
		Exclude<RawUnsaidFact['fact'], 'relation' | 'sequence' | 'enum'>,
		Texts
	>
> = {
	trigger: { kind: 'trigger', say: listed('trigger', 'triggers') },
	rule: { kind: 'rule', say: listed('rule', 'rules') },
	exclusion: {
		kind: 'exclusion',
		say: listed('EXCLUDE constraint', 'EXCLUDE constraints'),
	},
	key: {
		kind: 'keyOption',
		say: (names, several) =>
			`has options on the ${several ? 'constraints' : 'constraint'} ${names}. A copy does not have these options.`,
	},
	child: {
		kind: 'inheritance',
		say: () => 'inherits from another table. A copy has an ordinary table.',
	},
	parent: {
		kind: 'inheritance',
		say: () =>
			'has tables that inherit from it, and a read of it includes their rows. A copy reads its own rows only.',
	},
	generated: {
		kind: 'generated',
		say: (names, several) =>
			several
				? `has the generated columns ${names}. A copy has ordinary columns.`
				: `has the generated column ${names}. A copy has an ordinary column.`,
	},
	index: {
		kind: 'indexOrder',
		say: (names, several) =>
			several
				? `has the indexes ${names}, each with an order or a collation of its own. An index that the declaration creates has the default order and the collation of its column.`
				: `has the index ${names} with an order or a collation of its own. An index that the declaration creates has the default order and the collation of its column.`,
	},
	collation: {
		kind: 'collation',
		say: (names, several) =>
			several
				? `has columns with a collation of their own: ${names}. A copy has the ones of their types.`
				: `has a column with a collation of its own: ${names}. A copy has the one of its type.`,
	},
	storage: {
		kind: 'storage',
		say: listed('storage parameter', 'storage parameters'),
	},
	unlogged: {
		kind: 'storage',
		say: () => 'is UNLOGGED. A copy has an ordinary table.',
	},
	'not null': {
		kind: 'notNull',
		say: (names, several) =>
			several
				? `has a NOT NULL that is NOT VALID on the columns ${names}. A copy has an ordinary NOT NULL.`
				: `has a NOT NULL that is NOT VALID on the column ${names}. A copy has an ordinary NOT NULL.`,
	},
};

const byText = (left: string, right: string) =>
	left < right ? -1 : left > right ? 1 : 0;

function relationFact(
	relation: string,
	relkind: string | null,
	declared: boolean,
): UnsaidFact {
	const [kind, noun]: [UnsaidFactKind, string] =
		relkind === 'm'
			? ['materializedView', 'a materialized view']
			: relkind === 'v'
				? ['view', 'a view']
				: ['foreignTable', 'a foreign table'];
	return {
		kind,
		relation,
		text: `${JSON.stringify(relation)} is ${noun}. A copy ${declared ? 'has an ordinary table' : 'does not have it'}.`,
	};
}

/** The row-level security of each table of the model, then its option FORCE. */
export function rowSecurityFacts(
	tables: ReadonlyMap<string, PgTableIR>,
	rows: readonly { readonly table_name: string; readonly forced?: boolean }[],
): UnsaidFact[] {
	const forced = new Set(
		rows.flatMap((row) => (row.forced ? [row.table_name] : [])),
	);
	return [...tables.values()].flatMap((table) => {
		const subject = `Table ${JSON.stringify(table.name)}`;
		const fact = { kind: 'accessControl', relation: table.name } as const;
		const facts: UnsaidFact[] = [];
		const entry = rowSecurityOf(table);
		if (entry !== undefined) {
			const names = entry.policies.map(({ name }) => name).sort(byText);
			const several = names.length > 1;
			const named = `the ${several ? 'policies' : 'policy'} ${names.map((name) => JSON.stringify(name)).join(', ')}`;
			facts.push({
				...fact,
				inModel: true,
				text: `${subject} ${
					names.length === 0
						? 'has row-level security. A copy does not have it, so a role that may read the table reads every row.'
						: entry.enabled === false
							? `has ${named}, and row-level security is not enabled. A copy does not have ${several ? 'them' : 'it'}.`
							: `has row-level security with ${named}. A copy does not have them, so a role that may read the table reads every row.`
				}`,
			});
		}
		if (forced.has(table.name))
			facts.push({
				...fact,
				text: `${subject} has the option FORCE ROW LEVEL SECURITY. A copy does not have it.`,
			});
		return facts;
	});
}

/** The facts of the relations that `selects` accepts, one for all the objects of a kind. */
export function buildUnsaidFacts(
	rows: readonly RawUnsaidFact[],
	{
		selects,
		declares,
		declaresColumn,
		recreatesSequence,
	}: {
		/** Whether the filters of the introspection keep a relation of this name. */
		readonly selects: (relation: string) => boolean;
		/** Whether the introspected model has the relation. */
		readonly declares: (relation: string) => boolean;
		/** Whether the introspected model has the column, which the role may not read. */
		readonly declaresColumn: (relation: string, column: string) => boolean;
		/** Whether a copy creates the sequence of this column again. */
		readonly recreatesSequence: (relation: string, column: string) => boolean;
	},
): UnsaidFact[] {
	const facts: UnsaidFact[] = [];
	const objects = new Map<
		string,
		{
			row: RawUnsaidFact;
			relation: string;
			texts: Texts;
			names: { name: string; text: string }[];
		}
	>();
	for (const row of rows) {
		const { fact, relation, relkind, name, detail } = row;
		const usedBy = row.used_by ?? [];
		if (fact === 'enum') {
			// The type of an exported column has its own warning.
			if (
				!usedBy.some(
					([user = '', column = '']) =>
						selects(user) && declaresColumn(user, column),
				)
			)
				facts.push({
					kind: 'enum',
					text: `Enum ${JSON.stringify(name)} has no labels. A copy does not have it.`,
				});
			continue;
		}
		if (fact === 'sequence') {
			const used = usedBy.some(
				([user = '']) => selects(user) && declares(user),
			);
			const owned = relation !== null && selects(relation);
			const recreated =
				row.own_default === true &&
				relation !== null &&
				recreatesSequence(relation, detail as string);
			if ((used || owned) && !recreated)
				facts.push({
					kind: 'sequence',
					...(relation === null ? {} : { relation }),
					text: `A copy does not have the sequence ${JSON.stringify(name)}, which belongs to ${
						relation === null
							? 'a column of a table that was not read'
							: `column ${JSON.stringify(detail)} of table ${JSON.stringify(relation)}`
					}. A default that takes its numbers from it needs it.`,
				});
			continue;
		}
		if (relation === null) continue;
		if (!selects(relation)) continue;
		if (fact === 'relation') {
			facts.push(relationFact(relation, relkind, declares(relation)));
			continue;
		}
		// Of what a relation is, its absence from the schema says enough.
		if (!declares(relation) && fact !== 'trigger' && fact !== 'rule') continue;
		const key = JSON.stringify([fact, relation]);
		const entry = objects.get(key) ?? {
			row,
			relation,
			texts: FACTS[fact],
			names: [],
		};
		objects.set(key, entry);
		if (name !== null)
			entry.names.push({
				name,
				text: `${JSON.stringify(name)}${
					detail === null
						? ''
						: ` (${fact === 'collation' ? JSON.stringify(detail) : detail})`
				}`,
			});
	}
	for (const { row, relation, texts, names } of objects.values()) {
		const list = names
			.sort((left, right) => byText(left.name, right.name))
			.map(({ text }) => text)
			.join(', ');
		facts.push({
			kind: texts.kind,
			relation,
			text: `${NOUNS[row.relkind ?? ''] ?? 'Table'} ${JSON.stringify(relation)} ${texts.say(list, names.length > 1)}`,
		});
	}
	return facts;
}
