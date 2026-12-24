/**
 * The statement generated SQL drops tables with unless all of them are known as
 * ordinary. `names` is the SQL list of the quoted names, as it is written there.
 */
export function guardedDrop(names: string): string {
	return `DO $$ DECLARE
  present text[];
  others text;
BEGIN
  SELECT pg_catalog.array_agg(name ORDER BY position) INTO present
    FROM pg_catalog.unnest(ARRAY[${names}]::text[]) WITH ORDINALITY AS planned(name, position)
   WHERE pg_catalog.to_regclass(name) IS NOT NULL;
  IF present IS NULL THEN RETURN; END IF;
  EXECUTE 'LOCK TABLE ' || pg_catalog.array_to_string(present, ', ') || ' IN ACCESS EXCLUSIVE MODE';
  SELECT pg_catalog.string_agg(object.identity, ', ' ORDER BY object.identity) INTO others
    FROM (
      SELECT tree.relid FROM pg_catalog.unnest(present::regclass[]) AS named(relid), pg_catalog.pg_partition_tree(named.relid) AS tree
      UNION
      SELECT ancestor.relid FROM pg_catalog.unnest(present::regclass[]) AS named(relid), pg_catalog.pg_partition_ancestors(named.relid) AS ancestor(relid)
    ) AS related, pg_catalog.pg_identify_object('pg_catalog.pg_class'::regclass, related.relid, 0) AS object
   WHERE related.relid <> ALL (present::regclass[]);
  IF others IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '2BP01',
      MESSAGE = pg_catalog.format('cannot drop %s: this migration does not remove %s', pg_catalog.array_to_string(present, ', '), others),
      HINT = 'Use ALTER TABLE ... DETACH PARTITION to keep a partition without its parent.';
  END IF;
  EXECUTE 'DROP TABLE ' || pg_catalog.array_to_string(present, ', ');
END $$;`;
}
