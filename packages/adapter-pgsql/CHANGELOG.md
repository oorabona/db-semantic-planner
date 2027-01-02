# Changelog

## [15.0.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v14.2.1...adapter-pgsql-v15.0.0) (2027-01-02)


### ⚠ BREAKING CHANGES

* **adapter-pgsql,cli:** `generateDDL()` refuses the option `dialectCapabilities`. Remove it.
* **adapter-pgsql:** `compareSchemata()`, `comparePgDatabaseSchema()`, `generateMigrationSQL()`, `generateDownSQL()` and `canonicalizeCheckConstraints()` refuse the option `dialectCapabilities`. Remove it.
* **core,types,adapter-pgsql,adapter-sqlite:** an adapter needs the method `resolveIncludeStrategy()`. `createOrm()` accepts an adapter without it, and then plans only joins where the application chose no strategy.
* **adapter-pgsql,core:** a live integer column without its sequence is reported when the schema declares `serial`. A generated column with `nullable: true` and no default is refused by a creation, a comparison and a migration. `char` and a `bpchar` without a length are two types, as are `bit` and `"bit"`. `PgPhysicalModel` no longer lists the sequences that PostgreSQL names.
* **core,types,adapter-pgsql,adapter-sqlite:** an adapter declares `answers` on its compiled statements. Gone are `supportsArrayType`, `supportsRangeTypes`, `supportsJsonOperators`, `supportsRowLevelLocks`, `supportsLockWaitPolicies`, `supportsSetOperationTail`, `supportsInsertMatchInput`, `supportsBatchDuplicateMatchCheck` and `nqlRefusal`. The compile methods refuse the option `dialectCapabilities`. The upgrade guide says what an author of an adapter writes.
* **core,types,adapter-pgsql:** a hook that reads these intents sees the kind `operation`, with the name `textSearch`, `textScore` or `range`, and `ExpressionIntent` has one more member. An adapter compiles the three operations or refuses them. The upgrade guide gives their data.
* **adapter-pgsql,cli:** `includeDestructive: false` no longer renders DROP POLICY, DISABLE ROW LEVEL SECURITY or the CREATE POLICY of a changed policy, and `hasDestructive` is true for these changes. `dbsp apply` refuses a table with `replace: true` whose row-level security is on in the database, unless the schema declares `enabled: false` for it.
* **types,core,adapter-pgsql:** `AdapterCapabilities` loses `supportsReturning`, `supportsSchemas`, `supportsWindowFunctions`, `supportsArrayType` and `supportsRecursiveCTE`. `DialectCapabilities` loses `supportsReturning`, `supportsSchemas`, `supportsWindowFunctions`, `supportsJsonType`, `supportsTransactionTimeout`, `recursivePathStyle`, `stringConcatStyle`, `identifierQuote`, `parameterStyle`, `limitStyle` and `booleanStyle`. An application that reads one of them from an adapter gets `undefined`. `@dbsp/types` no longer exports `FeatureTranslator`, `TranslationContext`, `DDLFeatureElementMap` and `DDLFeatureVersionRange`. `@dbsp/core/internal` no longer exports `MYSQL_CAPABILITIES`, `DUCKDB_CAPABILITIES` and `MSSQL_CAPABILITIES`. The upgrade guide lists what to delete.
* **adapter-pgsql,core,types,cli:** a model that still has rlsEnabled or policies is refused, and so are these names in the options of schema(): write them in an entry of withRowSecurity(). @dbsp/types loses PolicyIR, TableIR.rlsEnabled, TableIR.policies, the DDL feature rowLevelSecurity and the capability supportsDDLRowLevelSecurity. The name of a policy is the one of the database, as written: dbCasing does not change it. SQLite refuses any declaration of row-level security. The upgrading guide has the whole list.
* **nql,core,adapter-pgsql,types:** a bind, a with, withCte() and recursive() refuse the name of a table, declared or as stored in the database. Give the query another name. To keep some rows of a related table, write the condition in the relation. A schema that declares a table only to give types to a query of that name must drop the table or rename the query.
* **adapter-pgsql:** after a bind in NQL, the lists of a to-many relation or of a hierarchy hold the values of a direct select: a bigint, the exact text of a decimal, a Date, a Buffer or NaN where they had JSON numbers and strings. JSON.stringify() refuses a bigint. A list of a bigint column declared
* **core,types,adapter-pgsql:** createPgPhysicalModel() accepts these schemas; the refusal comes from generateDDL() and from the comparison. PgPhysicalModel has a new required field, computedNameCollisions. SchemaTranslationAnswers loses primaryKeyName and uniqueConstraintName. dbsp introspect and getSchemaFromDb() return the constraints that they left out. onConflictConstraint('pk_<table>') is refused when no constraint is declared under that exact name and another constraint of the table has it after dbCasing. PG_CREATION_DIGEST_FORMAT is no longer the format of a
* **adapter-pgsql:** migratePg refuses a declaration that leaves out a live column or a member of the primary key, also when the role that runs it holds no privilege on them. An adoption is refused with adoption-refused and "refuses live shape mismatch", a managed table with unsupported-change and drop_column. Declare the column and the whole key.
* **core:** an include of a to-many relation with nested output refuses the lateral strategy. Remove the default or change the hint, and read the relation as an array.
* **core,types,adapter-pgsql:** schema() refuses exportCsv and importCsv as the declared name of a relation, as it does for storageSize. Give the relation another name.
* Node.js 22 is no longer supported. Run Node.js 24 or later.

### Features

* **adapter-pgsql,cli:** Write the DDL without the flags of a dialect ([#2409](https://github.com/oorabona/db-semantic-planner/issues/2409)) ([be7e1dc](https://github.com/oorabona/db-semantic-planner/commit/be7e1dc14098418ecc9f49c18cb1cd0cbab2c5e3))
* **adapter-pgsql,core,types,cli:** Declare row-level security in the PostgreSQL adapter ([#2379](https://github.com/oorabona/db-semantic-planner/issues/2379)) ([bf75374](https://github.com/oorabona/db-semantic-planner/commit/bf753744e59c8d2eed7f8887afb2dab22822ab3f)), closes [#2122](https://github.com/oorabona/db-semantic-planner/issues/2122)
* **adapter-pgsql:** Compare and migrate without the flags of a dialect ([#2403](https://github.com/oorabona/db-semantic-planner/issues/2403)) ([c658c42](https://github.com/oorabona/db-semantic-planner/commit/c658c42e6aebe3b6e3e8ec80a60ad79cfe9aed27))
* **adapter-sqlite:** Aggregate calculations and accept seven small forms of PostgreSQL ([#2388](https://github.com/oorabona/db-semantic-planner/issues/2388)) ([6c93f0e](https://github.com/oorabona/db-semantic-planner/commit/6c93f0eef6b82b8a489f09fe885f0d2d514d2bca))
* **adapter-sqlite:** Export a table to CSV and import it back ([#2380](https://github.com/oorabona/db-semantic-planner/issues/2380)) ([2949513](https://github.com/oorabona/db-semantic-planner/commit/2949513258f2fd8dd3493d63578f4936871d438b))
* **core,types,adapter-pgsql,adapter-sqlite:** Let a compiled statement say what it does ([#2396](https://github.com/oorabona/db-semantic-planner/issues/2396)) ([816d683](https://github.com/oorabona/db-semantic-planner/commit/816d68386021d5d3858302a5ce47d5223ec9e9b5))
* **core,types,adapter-pgsql,adapter-sqlite:** Let the adapter choose how to read an include ([#2399](https://github.com/oorabona/db-semantic-planner/issues/2399)) ([3aa0f25](https://github.com/oorabona/db-semantic-planner/commit/3aa0f25b63e07c4f18046aa7d6bfee4b6f377018))
* **core,types,adapter-pgsql:** Export and import a table as CSV ([#2366](https://github.com/oorabona/db-semantic-planner/issues/2366)) ([291671e](https://github.com/oorabona/db-semantic-planner/commit/291671ea61ef593ed51069ea39e647d7b776453e))
* **core,types,adapter-pgsql:** Let the adapter write a text search and a range ([#2387](https://github.com/oorabona/db-semantic-planner/issues/2387)) ([ff747e7](https://github.com/oorabona/db-semantic-planner/commit/ff747e7edd78ebf6407ca0edbb8acab0d71b5564)), closes [#1692](https://github.com/oorabona/db-semantic-planner/issues/1692)
* **nql,core,adapter-pgsql,types:** Refuse a query that has the name of a table ([#2371](https://github.com/oorabona/db-semantic-planner/issues/2371)) ([dedd355](https://github.com/oorabona/db-semantic-planner/commit/dedd35505b0ec26a6cd4ec858ef9641a41e8be40)), closes [#2012](https://github.com/oorabona/db-semantic-planner/issues/2012) [#2068](https://github.com/oorabona/db-semantic-planner/issues/2068) [#2201](https://github.com/oorabona/db-semantic-planner/issues/2201) [#2301](https://github.com/oorabona/db-semantic-planner/issues/2301) [#2316](https://github.com/oorabona/db-semantic-planner/issues/2316) [#1013](https://github.com/oorabona/db-semantic-planner/issues/1013) [#1469](https://github.com/oorabona/db-semantic-planner/issues/1469) [#1439](https://github.com/oorabona/db-semantic-planner/issues/1439) [#1209](https://github.com/oorabona/db-semantic-planner/issues/1209) [#1350](https://github.com/oorabona/db-semantic-planner/issues/1350) [#1618](https://github.com/oorabona/db-semantic-planner/issues/1618) [#1871](https://github.com/oorabona/db-semantic-planner/issues/1871) [#1860](https://github.com/oorabona/db-semantic-planner/issues/1860) [#2175](https://github.com/oorabona/db-semantic-planner/issues/2175) [#2179](https://github.com/oorabona/db-semantic-planner/issues/2179) [#2208](https://github.com/oorabona/db-semantic-planner/issues/2208)
* **types,core,adapter-pgsql:** Remove the adapter declarations that nothing reads ([#2383](https://github.com/oorabona/db-semantic-planner/issues/2383)) ([b0202b6](https://github.com/oorabona/db-semantic-planner/commit/b0202b67a1bea7cedd8da92578a0e311f85c1da3))


### Bug Fixes

* **adapter-pgsql,cli:** Keep row-level security on when removals are left out ([#2386](https://github.com/oorabona/db-semantic-planner/issues/2386)) ([4e6aafe](https://github.com/oorabona/db-semantic-planner/commit/4e6aafeabb14a95042566e45bc861cd463110377)), closes [#2122](https://github.com/oorabona/db-semantic-planner/issues/2122)
* **adapter-pgsql,core,types:** List the policies of a read schema in boundTo ([#2376](https://github.com/oorabona/db-semantic-planner/issues/2376)) ([60ab8d3](https://github.com/oorabona/db-semantic-planner/commit/60ab8d358959855335525bfaff27c32a658a19ef))
* **adapter-pgsql,core:** Read serial and the built-in types as PostgreSQL does ([#2393](https://github.com/oorabona/db-semantic-planner/issues/2393)) ([7db1bbd](https://github.com/oorabona/db-semantic-planner/commit/7db1bbdb7a88e4c5e73e75934c229165e6a291e0)), closes [#2194](https://github.com/oorabona/db-semantic-planner/issues/2194) [#1888](https://github.com/oorabona/db-semantic-planner/issues/1888) [#2364](https://github.com/oorabona/db-semantic-planner/issues/2364)
* **adapter-pgsql:** Compare every column in migratePg whatever the role ([#2368](https://github.com/oorabona/db-semantic-planner/issues/2368)) ([f78df1c](https://github.com/oorabona/db-semantic-planner/commit/f78df1c26e995f75a9800561638224e583caf7d5)), closes [#2161](https://github.com/oorabona/db-semantic-planner/issues/2161)
* **adapter-pgsql:** Keep a declared key and run DOWN when a column goes ([#2385](https://github.com/oorabona/db-semantic-planner/issues/2385)) ([484fe39](https://github.com/oorabona/db-semantic-planner/commit/484fe39dcec490d0ad417adda8ad6d312cf53cdf)), closes [#2190](https://github.com/oorabona/db-semantic-planner/issues/2190) [#2191](https://github.com/oorabona/db-semantic-planner/issues/2191) [#1883](https://github.com/oorabona/db-semantic-planner/issues/1883)
* **adapter-pgsql:** Keep the identity and the collation of a column that a migration adds ([#2406](https://github.com/oorabona/db-semantic-planner/issues/2406)) ([6dc9abc](https://github.com/oorabona/db-semantic-planner/commit/6dc9abcde1ab1ae9c12648b010ebb784492fbe64)), closes [#2404](https://github.com/oorabona/db-semantic-planner/issues/2404)
* **adapter-pgsql:** Read the lists that follow a bind as their column ([#2145](https://github.com/oorabona/db-semantic-planner/issues/2145)) ([75d63f2](https://github.com/oorabona/db-semantic-planner/commit/75d63f21efd488925e54b62a1e7794cd12ef3e90)), closes [#2113](https://github.com/oorabona/db-semantic-planner/issues/2113)
* **adapter-pgsql:** Show no change for a policy that PostgreSQL reads as the same ([#2392](https://github.com/oorabona/db-semantic-planner/issues/2392)) ([a586680](https://github.com/oorabona/db-semantic-planner/commit/a58668092060a0cc805d92a05f34e6b652f854db)), closes [#2365](https://github.com/oorabona/db-semantic-planner/issues/2365)
* **core,types,adapter-pgsql:** Count computed names only on creation ([#2067](https://github.com/oorabona/db-semantic-planner/issues/2067)) ([0644653](https://github.com/oorabona/db-semantic-planner/commit/06446532b81b98ff09ca0016637845eefe9a92a8)), closes [#1881](https://github.com/oorabona/db-semantic-planner/issues/1881)
* **core:** Refuse lateral on a to-many include with nested output ([#2109](https://github.com/oorabona/db-semantic-planner/issues/2109)) ([73ad4d8](https://github.com/oorabona/db-semantic-planner/commit/73ad4d82082e0b05420ca1a8142e219291eaaa81)), closes [#1987](https://github.com/oorabona/db-semantic-planner/issues/1987)


### Build System

* Require Node.js 24 or later ([#2350](https://github.com/oorabona/db-semantic-planner/issues/2350)) ([a7811e0](https://github.com/oorabona/db-semantic-planner/commit/a7811e0b01f2f7a3d5bacb0e165debd2b4ae3f6f)), closes [#2230](https://github.com/oorabona/db-semantic-planner/issues/2230)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 13.0.0
    * @dbsp/types bumped to 12.0.0

## [14.2.1](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v14.2.0...adapter-pgsql-v14.2.1) (2027-01-01)


### Bug Fixes

* **adapter-pgsql:** Count an index on present keys as the foreign key lookup ([#2353](https://github.com/oorabona/db-semantic-planner/issues/2353)) ([f3f9691](https://github.com/oorabona/db-semantic-planner/commit/f3f96919235aaa972f09052afb05cc2f95c4f359)), closes [#2348](https://github.com/oorabona/db-semantic-planner/issues/2348)
* **core,adapter-pgsql:** Reach the table the ORM reads from the table helpers ([#2355](https://github.com/oorabona/db-semantic-planner/issues/2355)) ([56b9c4d](https://github.com/oorabona/db-semantic-planner/commit/56b9c4d8de07534663cb26abbc705d36c2156561)), closes [#2347](https://github.com/oorabona/db-semantic-planner/issues/2347)


### Performance Improvements

* **adapter-pgsql:** Check insert parameters for binding markers once ([#2352](https://github.com/oorabona/db-semantic-planner/issues/2352)) ([47b17cd](https://github.com/oorabona/db-semantic-planner/commit/47b17cd815e7f27d422ede65b4cd8315814ad1e9)), closes [#2349](https://github.com/oorabona/db-semantic-planner/issues/2349)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 12.2.1
    * @dbsp/types bumped to 11.2.1

## [14.2.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v14.1.1...adapter-pgsql-v14.2.0) (2026-12-31)


### Features

* **adapter-sqlite:** Add typed FTS5 search (Fixes [#2324](https://github.com/oorabona/db-semantic-planner/issues/2324)) ([409fdc9](https://github.com/oorabona/db-semantic-planner/commit/409fdc9d232b2ea1d9be64ec95a67b6a08533c81))
* **adapter-sqlite:** Compare authored and observed schemas (Fixes [#2224](https://github.com/oorabona/db-semantic-planner/issues/2224)) ([231e034](https://github.com/oorabona/db-semantic-planner/commit/231e034e8c8a6320f8df5213844640416622c06a))
* **adapter-sqlite:** Compile aggregate scalars and named reads ([#2252](https://github.com/oorabona/db-semantic-planner/issues/2252)) ([5ad4dc4](https://github.com/oorabona/db-semantic-planner/commit/5ad4dc48cbe30d67b11a98486042796feb5a5211))
* **adapter-sqlite:** Compile authored recursive reads (Fixes [#1260](https://github.com/oorabona/db-semantic-planner/issues/1260)) ([#2292](https://github.com/oorabona/db-semantic-planner/issues/2292)) ([e9b32ea](https://github.com/oorabona/db-semantic-planner/commit/e9b32ead137cdd6c7b912e0f505330a05a758ddf)), closes [#2222](https://github.com/oorabona/db-semantic-planner/issues/2222)
* **adapter-sqlite:** Compile computed CASE and integer reads ([#2250](https://github.com/oorabona/db-semantic-planner/issues/2250)) ([ed902df](https://github.com/oorabona/db-semantic-planner/commit/ed902df81b7fd0e64900fb9fdded8e0515daaafc))
* **adapter-sqlite:** Compile flat joins and direct relation filters ([fca0ee0](https://github.com/oorabona/db-semantic-planner/commit/fca0ee0f99f4ce096e54692f7c6162a45ecbb362))
* **adapter-sqlite:** Compile grouped and implicit aggregates ([#2245](https://github.com/oorabona/db-semantic-planner/issues/2245)) ([9de7b87](https://github.com/oorabona/db-semantic-planner/commit/9de7b874b7b4df29f10f56df0c5ce58d4f29b8dc)), closes [#2222](https://github.com/oorabona/db-semantic-planner/issues/2222)
* **adapter-sqlite:** Compile named UNION ALL reads ([ca99016](https://github.com/oorabona/db-semantic-planner/commit/ca990166584a10d2660bb5e1f527209db8d85af2))
* **adapter-sqlite:** Compile ordinary writes and returned rows (Fixes [#2246](https://github.com/oorabona/db-semantic-planner/issues/2246)) ([38b1f10](https://github.com/oorabona/db-semantic-planner/commit/38b1f100f776c74f8c8c25501c6cc7afa125fed9))
* **adapter-sqlite:** Compile portable scalar reads with a dialect (Fixes [#323](https://github.com/oorabona/db-semantic-planner/issues/323)) ([7e44bd2](https://github.com/oorabona/db-semantic-planner/commit/7e44bd2b909d8dbee852d224d81c8eb6c9451844))
* **adapter-sqlite:** Compile set comparisons and whole-result tails ([#2269](https://github.com/oorabona/db-semantic-planner/issues/2269)) ([53935a2](https://github.com/oorabona/db-semantic-planner/commit/53935a2b1a6469481ee4f59b7c0ba10472ca76be))
* **adapter-sqlite:** Compile typed named sources ([957124b](https://github.com/oorabona/db-semantic-planner/commit/957124b5bf23629f7548c9cb908657b42f63d12b))
* **adapter-sqlite:** Compile typed scalar functions and date extrema ([630441a](https://github.com/oorabona/db-semantic-planner/commit/630441a9cca69ea3aa9ffa8790639262c2d7e856))
* **adapter-sqlite:** Compile typed window reads ([#2266](https://github.com/oorabona/db-semantic-planner/issues/2266)) ([4258419](https://github.com/oorabona/db-semantic-planner/commit/4258419448a53c2abf0a68557508aa7339ac7d34))
* **adapter-sqlite:** Compute typed update assignments ([#2308](https://github.com/oorabona/db-semantic-planner/issues/2308)) ([d2fefc6](https://github.com/oorabona/db-semantic-planner/commit/d2fefc6bc2b6f2e485af44d2cf915f43937be489))
* **adapter-sqlite:** Count reads and resume cursor pages ([#2286](https://github.com/oorabona/db-semantic-planner/issues/2286)) ([be2776b](https://github.com/oorabona/db-semantic-planner/commit/be2776bfbe1d44f8e8bc381b66026748c5988b39))
* **adapter-sqlite:** Enforce scalar subquery cardinality ([b15d0f8](https://github.com/oorabona/db-semantic-planner/commit/b15d0f87e7d9ffc83a275ed79a9b4b96ebe49121))
* **adapter-sqlite:** Execute composed NQL reads ([#2302](https://github.com/oorabona/db-semantic-planner/issues/2302)) ([fd56ca7](https://github.com/oorabona/db-semantic-planner/commit/fd56ca7b2c48c95e63965bde8b4a3174e4f74e2a)), closes [#2223](https://github.com/oorabona/db-semantic-planner/issues/2223)
* **adapter-sqlite:** Execute exact scalar NQL reads ([#2303](https://github.com/oorabona/db-semantic-planner/issues/2303)) ([00bebd3](https://github.com/oorabona/db-semantic-planner/commit/00bebd3afc5b34227210ab7b48b0259724cabd2a))
* **adapter-sqlite:** Execute ordered NQL programs with scalar bindings ([#2310](https://github.com/oorabona/db-semantic-planner/issues/2310)) ([b43ea34](https://github.com/oorabona/db-semantic-planner/commit/b43ea34c67e4cd427231f0ca97d32fce58f3fe3d)), closes [#2223](https://github.com/oorabona/db-semantic-planner/issues/2223)
* **adapter-sqlite:** Execute typed batches (Fixes [#2270](https://github.com/oorabona/db-semantic-planner/issues/2270)) ([0a656ba](https://github.com/oorabona/db-semantic-planner/commit/0a656baa3b9e988d9a2ae00ef951c2e26fd941b8)), closes [#2223](https://github.com/oorabona/db-semantic-planner/issues/2223)
* **adapter-sqlite:** Hydrate recursive relation includes ([#2298](https://github.com/oorabona/db-semantic-planner/issues/2298)) ([be96f55](https://github.com/oorabona/db-semantic-planner/commit/be96f554cb2d2708c64b992b31075006cb3b142a)), closes [#2222](https://github.com/oorabona/db-semantic-planner/issues/2222)
* **adapter-sqlite:** Insert rows with mixed fields atomically ([#2309](https://github.com/oorabona/db-semantic-planner/issues/2309)) ([e999315](https://github.com/oorabona/db-semantic-planner/commit/e999315079ab490bf00ea1a0968e3a30d661dd72))
* **adapter-sqlite:** Limit flat includes per parent ([#2318](https://github.com/oorabona/db-semantic-planner/issues/2318)) ([ea4b401](https://github.com/oorabona/db-semantic-planner/commit/ea4b40100774fdc72fdac6ea4fab9d7f1838323e))
* **adapter-sqlite:** Preserve declared enum labels and order ([#2321](https://github.com/oorabona/db-semantic-planner/issues/2321)) ([485ed33](https://github.com/oorabona/db-semantic-planner/commit/485ed33bf0a84d55e6f5abbf0b5c688f757aaf0b))
* **adapter-sqlite:** Query and assemble typed JSON values ([#2274](https://github.com/oorabona/db-semantic-planner/issues/2274)) ([5d7bcca](https://github.com/oorabona/db-semantic-planner/commit/5d7bccab39df0b1fea98b10b2818137b56a73a2b))
* **adapter-sqlite:** Read exact decimals ([#2272](https://github.com/oorabona/db-semantic-planner/issues/2272)) ([044a230](https://github.com/oorabona/db-semantic-planner/commit/044a23085d09ee3e6e4075806b7cd01963375ce3))
* **adapter-sqlite:** Read JSONB fields and select distinct rows ([684f0f2](https://github.com/oorabona/db-semantic-planner/commit/684f0f20aebfb34ba1fb77f6fda4327e7e4567bb)), closes [#2222](https://github.com/oorabona/db-semantic-planner/issues/2222)
* **adapter-sqlite:** Read NQL relations through bindings ([b7c2af2](https://github.com/oorabona/db-semantic-planner/commit/b7c2af2f10aa0c25a3f19e0de01bdffb9e4b6331)), closes [#2223](https://github.com/oorabona/db-semantic-planner/issues/2223) [#2236](https://github.com/oorabona/db-semantic-planner/issues/2236)
* **adapter-sqlite:** Read ordinary relation includes ([#2278](https://github.com/oorabona/db-semantic-planner/issues/2278)) ([c85533b](https://github.com/oorabona/db-semantic-planner/commit/c85533bd803acb0eb47300df5827e3d47bbd8890))
* **adapter-sqlite:** Run portable queries and transactions ([#2231](https://github.com/oorabona/db-semantic-planner/issues/2231)) ([722f2e5](https://github.com/oorabona/db-semantic-planner/commit/722f2e5491a966a164e4b9d2c732ff7b2da038b3)), closes [#2221](https://github.com/oorabona/db-semantic-planner/issues/2221)
* **adapter-sqlite:** Support declared vectors and exact distances (Fixes [#2328](https://github.com/oorabona/db-semantic-planner/issues/2328)) ([535ec6d](https://github.com/oorabona/db-semantic-planner/commit/535ec6dee071d7adf75f3dafab555d324bd3f9d0))
* **adapter-sqlite:** Use computed filters in ordinary writes ([#2280](https://github.com/oorabona/db-semantic-planner/issues/2280)) ([41da235](https://github.com/oorabona/db-semantic-planner/commit/41da2359b049f90ec7f4562846c03c60e147e499))
* **adapter-sqlite:** Write from NQL bindings and compose final reads ([#2311](https://github.com/oorabona/db-semantic-planner/issues/2311)) ([4163887](https://github.com/oorabona/db-semantic-planner/commit/416388709a188e5b3ba93b431b4a32e952688f4c)), closes [#2223](https://github.com/oorabona/db-semantic-planner/issues/2223)


### Bug Fixes

* **adapter-pgsql:** Bind authored JSONB key parameters ([#2281](https://github.com/oorabona/db-semantic-planner/issues/2281)) ([390db7c](https://github.com/oorabona/db-semantic-planner/commit/390db7cbdc3400ec846d57f6e9139d2d6a6b0fe9))
* **adapter-pgsql:** Qualify recursive depth bounds by binding (Fixes [#2282](https://github.com/oorabona/db-semantic-planner/issues/2282)) ([3f3c6e5](https://github.com/oorabona/db-semantic-planner/commit/3f3c6e5c46d295de1cadb7398acfccaa35299d0f))
* **adapter-pgsql:** Seek by the full composite cursor key (Fixes [#2288](https://github.com/oorabona/db-semantic-planner/issues/2288)) ([#2291](https://github.com/oorabona/db-semantic-planner/issues/2291)) ([d9b0249](https://github.com/oorabona/db-semantic-planner/commit/d9b0249bfe06f6cc3349c9548cae6619355e2973))
* **adapter-sqlite:** Admit supported schema declarations (Fixes [#2257](https://github.com/oorabona/db-semantic-planner/issues/2257)) ([a1b8b06](https://github.com/oorabona/db-semantic-planner/commit/a1b8b06df79bfd66e757ce7a169d778c01394915)), closes [#2236](https://github.com/oorabona/db-semantic-planner/issues/2236)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 12.2.0
    * @dbsp/types bumped to 11.2.0

## [14.1.1](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v14.1.0...adapter-pgsql-v14.1.1) (2026-12-26)


### Bug Fixes

* **adapter-pgsql,cli:** Name the object that dbsp apply refuses ([#2211](https://github.com/oorabona/db-semantic-planner/issues/2211)) ([43fe9cc](https://github.com/oorabona/db-semantic-planner/commit/43fe9cc5d0de5e847919d4360eb70a7817687f33)), closes [#1782](https://github.com/oorabona/db-semantic-planner/issues/1782)
* **adapter-pgsql:** Compare a respelled index through PostgreSQL ([#2193](https://github.com/oorabona/db-semantic-planner/issues/2193)) ([b9b47d2](https://github.com/oorabona/db-semantic-planner/commit/b9b47d25e8f6d3b7680560170cda6900853cf3c4)), closes [#1276](https://github.com/oorabona/db-semantic-planner/issues/1276)
* **adapter-pgsql:** Create a smallserial column again from an export ([#2203](https://github.com/oorabona/db-semantic-planner/issues/2203)) ([491f0c7](https://github.com/oorabona/db-semantic-planner/commit/491f0c75ac62b8e2ccdce337daf7e53e525d7f2a)), closes [#2087](https://github.com/oorabona/db-semantic-planner/issues/2087)
* **adapter-pgsql:** Refuse a relation of a grouped binding that its key cannot reach ([#2214](https://github.com/oorabona/db-semantic-planner/issues/2214)) ([30003ce](https://github.com/oorabona/db-semantic-planner/commit/30003ceccb80b1cada2f124423f684578ccb67e2)), closes [#2178](https://github.com/oorabona/db-semantic-planner/issues/2178)
* **cli:** Hold the connection of a transaction opened by a raw BEGIN ([#2185](https://github.com/oorabona/db-semantic-planner/issues/2185)) ([40e0a62](https://github.com/oorabona/db-semantic-planner/commit/40e0a620ad485e52b00d64e6337d096dc71e55e1)), closes [#2184](https://github.com/oorabona/db-semantic-planner/issues/2184) [#2188](https://github.com/oorabona/db-semantic-planner/issues/2188)
* **cli:** Run the statements of a program that writes one after the other ([#2218](https://github.com/oorabona/db-semantic-planner/issues/2218)) ([110dff7](https://github.com/oorabona/db-semantic-planner/commit/110dff72a0d209f1b961dd00e775af82caa0a14b))
* **core,adapter-pgsql,cli:** Correct what a schema comparison answers ([#2195](https://github.com/oorabona/db-semantic-planner/issues/2195)) ([916e9f0](https://github.com/oorabona/db-semantic-planner/commit/916e9f0cd74f64e32b0b38bdea6df61220b1e3a8)), closes [#2165](https://github.com/oorabona/db-semantic-planner/issues/2165) [#2171](https://github.com/oorabona/db-semantic-planner/issues/2171) [#1970](https://github.com/oorabona/db-semantic-planner/issues/1970) [#2150](https://github.com/oorabona/db-semantic-planner/issues/2150) [#2092](https://github.com/oorabona/db-semantic-planner/issues/2092) [#2076](https://github.com/oorabona/db-semantic-planner/issues/2076) [#2017](https://github.com/oorabona/db-semantic-planner/issues/2017)
* **core,adapter-pgsql:** Order an include by a UNIQUE constraint of several columns ([#2196](https://github.com/oorabona/db-semantic-planner/issues/2196)) ([5e4705d](https://github.com/oorabona/db-semantic-planner/commit/5e4705d2d870ecd0e14a1f70071d73f63fd592bc)), closes [#2172](https://github.com/oorabona/db-semantic-planner/issues/2172)
* **core:** Read the relation a typed reference names in conditions ([#2198](https://github.com/oorabona/db-semantic-planner/issues/2198)) ([24ca5e8](https://github.com/oorabona/db-semantic-planner/commit/24ca5e827942b2c8418626dbcf67c771bbfae7b1))
* **nql:** Compile or refuse by name the expressions and columns NQL misread ([#2210](https://github.com/oorabona/db-semantic-planner/issues/2210)) ([22e3f31](https://github.com/oorabona/db-semantic-planner/commit/22e3f31891bc17fc313fa25db4c95cc50c028117)), closes [#2009](https://github.com/oorabona/db-semantic-planner/issues/2009) [#1109](https://github.com/oorabona/db-semantic-planner/issues/1109) [#2045](https://github.com/oorabona/db-semantic-planner/issues/2045) [#1858](https://github.com/oorabona/db-semantic-planner/issues/1858) [#2000](https://github.com/oorabona/db-semantic-planner/issues/2000) [#1876](https://github.com/oorabona/db-semantic-planner/issues/1876) [#1845](https://github.com/oorabona/db-semantic-planner/issues/1845)
* **types,adapter-pgsql:** Keep the exact rows of a bind between statements ([#2213](https://github.com/oorabona/db-semantic-planner/issues/2213)) ([8f505cc](https://github.com/oorabona/db-semantic-planner/commit/8f505ccc6b0e2855fc6b8adc852b5e002aeeafb8)), closes [#2181](https://github.com/oorabona/db-semantic-planner/issues/2181) [#2183](https://github.com/oorabona/db-semantic-planner/issues/2183) [#1645](https://github.com/oorabona/db-semantic-planner/issues/1645)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 12.1.1
    * @dbsp/types bumped to 11.1.1

## [14.1.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v14.0.0...adapter-pgsql-v14.1.0) (2026-12-25)


### Features

* **adapter-pgsql:** Adopt a table that lacks declared parts ([#2119](https://github.com/oorabona/db-semantic-planner/issues/2119)) ([cc2459c](https://github.com/oorabona/db-semantic-planner/commit/cc2459c460bd8e45b99dfd65f27d0f3896784320)), closes [#2052](https://github.com/oorabona/db-semantic-planner/issues/2052)
* **adapter-pgsql:** Write the parameters of every connection of a pool ([#2132](https://github.com/oorabona/db-semantic-planner/issues/2132)) ([80a7bf2](https://github.com/oorabona/db-semantic-planner/commit/80a7bf25f8491eb4892e9e0dce3c9e805ec1468f)), closes [#2125](https://github.com/oorabona/db-semantic-planner/issues/2125)
* **core,adapter-pgsql,cli:** Declare the order and name of a primary key, or none ([#2176](https://github.com/oorabona/db-semantic-planner/issues/2176)) ([fb66573](https://github.com/oorabona/db-semantic-planner/commit/fb66573a886442c05b932f6951381a0458b0bd13)), closes [#1933](https://github.com/oorabona/db-semantic-planner/issues/1933) [#1742](https://github.com/oorabona/db-semantic-planner/issues/1742) [#1969](https://github.com/oorabona/db-semantic-planner/issues/1969)
* **core,types,adapter-pgsql,cli:** Export types, enums, CHECKs and sequences ([#2102](https://github.com/oorabona/db-semantic-planner/issues/2102)) ([5662809](https://github.com/oorabona/db-semantic-planner/commit/56628092a9b007cd0dd0a1fe86082fee57befa80)), closes [#1932](https://github.com/oorabona/db-semantic-planner/issues/1932) [#2104](https://github.com/oorabona/db-semantic-planner/issues/2104)
* **core,types,adapter-pgsql,cli:** Name what an exported schema cannot say ([#2146](https://github.com/oorabona/db-semantic-planner/issues/2146)) ([dcf38f6](https://github.com/oorabona/db-semantic-planner/commit/dcf38f62e50066ae21c63135b670b2d2863b9623)), closes [#1786](https://github.com/oorabona/db-semantic-planner/issues/1786) [#1790](https://github.com/oorabona/db-semantic-planner/issues/1790)


### Bug Fixes

* **adapter-pgsql,cli:** Name what dbsp apply did before a removal is refused ([#2166](https://github.com/oorabona/db-semantic-planner/issues/2166)) ([89dd46a](https://github.com/oorabona/db-semantic-planner/commit/89dd46add7cb9d5189239889311a0cd3f019a889)), closes [#2144](https://github.com/oorabona/db-semantic-planner/issues/2144)
* **adapter-pgsql,cli:** Read every column for the commands, and only what the role reads for a model ([#2160](https://github.com/oorabona/db-semantic-planner/issues/2160)) ([9ea9763](https://github.com/oorabona/db-semantic-planner/commit/9ea97633a2d1a31cb72d01018808e67c772bcdd5)), closes [#1740](https://github.com/oorabona/db-semantic-planner/issues/1740) [#2162](https://github.com/oorabona/db-semantic-planner/issues/2162)
* **adapter-pgsql,cli:** Rename a declared re-address, alone, and say it handled only the address ([#2079](https://github.com/oorabona/db-semantic-planner/issues/2079)) ([e4f1039](https://github.com/oorabona/db-semantic-planner/commit/e4f1039a1eef118998e24f4297e9d4147a570d76)), closes [#1793](https://github.com/oorabona/db-semantic-planner/issues/1793) [#2097](https://github.com/oorabona/db-semantic-planner/issues/2097)
* **adapter-pgsql,core:** Compare an array column with a list of arrays ([#2050](https://github.com/oorabona/db-semantic-planner/issues/2050)) ([69d1074](https://github.com/oorabona/db-semantic-planner/commit/69d1074496d6907cb20855d12b46e2bb25ec6849)), closes [#2040](https://github.com/oorabona/db-semantic-planner/issues/2040)
* **adapter-pgsql:** Accept the limits of a stream inside transaction() ([#2081](https://github.com/oorabona/db-semantic-planner/issues/2081)) ([c955231](https://github.com/oorabona/db-semantic-planner/commit/c955231a4d05e4664194aed42f9ecc6400f8ef0e)), closes [#1852](https://github.com/oorabona/db-semantic-planner/issues/1852)
* **adapter-pgsql:** Ask for a replan only when the closure moved under the lock ([#2149](https://github.com/oorabona/db-semantic-planner/issues/2149)) ([08bdaa9](https://github.com/oorabona/db-semantic-planner/commit/08bdaa9392521e3e882e7c5f2414e33e0621f374)), closes [#2126](https://github.com/oorabona/db-semantic-planner/issues/2126)
* **adapter-pgsql:** Leave a view or a foreign table the schema does not declare ([#2121](https://github.com/oorabona/db-semantic-planner/issues/2121)) ([56a4e83](https://github.com/oorabona/db-semantic-planner/commit/56a4e83b068315061f88b33378d69907d13a96fc)), closes [#1722](https://github.com/oorabona/db-semantic-planner/issues/1722)
* **adapter-pgsql:** Name the object in an ownership refusal ([#2137](https://github.com/oorabona/db-semantic-planner/issues/2137)) ([99ba2e4](https://github.com/oorabona/db-semantic-planner/commit/99ba2e4f0387a3a2e2ac6c180ae506e811d05063)), closes [#1919](https://github.com/oorabona/db-semantic-planner/issues/1919)
* **adapter-pgsql:** Re-read the postcondition before a replay skips a creation ([#1999](https://github.com/oorabona/db-semantic-planner/issues/1999)) ([9b9f9f9](https://github.com/oorabona/db-semantic-planner/commit/9b9f9f97b67b8379450401803c1c19bf3cc723dd)), closes [#556](https://github.com/oorabona/db-semantic-planner/issues/556)
* **adapter-pgsql:** Read every re-addressed member declaration by the root's rule ([#2105](https://github.com/oorabona/db-semantic-planner/issues/2105)) ([3ebd551](https://github.com/oorabona/db-semantic-planner/commit/3ebd55152d03dd663b7bb0c52f8ee3e51ac88917)), closes [#1215](https://github.com/oorabona/db-semantic-planner/issues/1215) [#583](https://github.com/oorabona/db-semantic-planner/issues/583)
* **adapter-pgsql:** Read related rows under distinct ([#2151](https://github.com/oorabona/db-semantic-planner/issues/2151)) ([4ea5f1c](https://github.com/oorabona/db-semantic-planner/commit/4ea5f1c2559a5fc1d1b624482f10278b081925ef)), closes [#2117](https://github.com/oorabona/db-semantic-planner/issues/2117)
* **adapter-pgsql:** Read the column types of a nested query in its own schema ([#2059](https://github.com/oorabona/db-semantic-planner/issues/2059)) ([3633884](https://github.com/oorabona/db-semantic-planner/commit/3633884ec8271fa205555153eb146f89c8a70f19)), closes [#2044](https://github.com/oorabona/db-semantic-planner/issues/2044)
* **adapter-pgsql:** Read the range type of a column through a CTE ([#2080](https://github.com/oorabona/db-semantic-planner/issues/2080)) ([7d71449](https://github.com/oorabona/db-semantic-planner/commit/7d714499e24717f305076d158a56f914fc23def1)), closes [#2061](https://github.com/oorabona/db-semantic-planner/issues/2061)
* **adapter-pgsql:** Read the visible CTE in a filtered lateral include ([#2141](https://github.com/oorabona/db-semantic-planner/issues/2141)) ([a70080a](https://github.com/oorabona/db-semantic-planner/commit/a70080ab114ce5f191dc996f45c3060df5d05fba)), closes [#1196](https://github.com/oorabona/db-semantic-planner/issues/1196)
* **adapter-pgsql:** Record an index whose predicate has two texts ([#2143](https://github.com/oorabona/db-semantic-planner/issues/2143)) ([e8e90f1](https://github.com/oorabona/db-semantic-planner/commit/e8e90f1c5bbc948060ecdee151cc351bc1533905)), closes [#2046](https://github.com/oorabona/db-semantic-planner/issues/2046)
* **adapter-pgsql:** Refuse two depths of a hierarchy under one name ([#2139](https://github.com/oorabona/db-semantic-planner/issues/2139)) ([34464a9](https://github.com/oorabona/db-semantic-planner/commit/34464a98549f280e9f1bb16248201c57f3600e8a)), closes [#2123](https://github.com/oorabona/db-semantic-planner/issues/2123)
* **adapter-pgsql:** Remove a NOT NULL column on PostgreSQL 18 ([#2111](https://github.com/oorabona/db-semantic-planner/issues/2111)) ([528432c](https://github.com/oorabona/db-semantic-planner/commit/528432cbc00fcd52c0e1be048866b0e688a317f4)), closes [#2107](https://github.com/oorabona/db-semantic-planner/issues/2107) [#2133](https://github.com/oorabona/db-semantic-planner/issues/2133)
* **adapter-pgsql:** Send a document wherever the type is JSON ([#2004](https://github.com/oorabona/db-semantic-planner/issues/2004)) ([2cc816d](https://github.com/oorabona/db-semantic-planner/commit/2cc816da1ac013e783d1353f48226286dd8440c3)), closes [#1964](https://github.com/oorabona/db-semantic-planner/issues/1964)
* **adapter-pgsql:** Write the schema of every table that an NQL column reads ([#2187](https://github.com/oorabona/db-semantic-planner/issues/2187)) ([9c82336](https://github.com/oorabona/db-semantic-planner/commit/9c823367dd1e4af47ed57b032ff0940cd8cb1a92))
* **cli:** Print the numbers inside a value as PostgreSQL wrote them ([#2094](https://github.com/oorabona/db-semantic-planner/issues/2094)) ([70ca044](https://github.com/oorabona/db-semantic-planner/commit/70ca0449ed528aa6326173fd7856039af388f4da)), closes [#2075](https://github.com/oorabona/db-semantic-planner/issues/2075)
* **core,adapter-pgsql:** Apply the scope of an acceptance to every removal ([#2168](https://github.com/oorabona/db-semantic-planner/issues/2168)) ([d60a9b7](https://github.com/oorabona/db-semantic-planner/commit/d60a9b77e9e84906e1961aef62138e6d2e011f4e)), closes [#2163](https://github.com/oorabona/db-semantic-planner/issues/2163)
* **core,adapter-pgsql:** Read every column of a relation from a bind after a with ([#2170](https://github.com/oorabona/db-semantic-planner/issues/2170)) ([3550890](https://github.com/oorabona/db-semantic-planner/commit/3550890f2a5324322ae93c6d4aef342aeff13cf7)), closes [#2140](https://github.com/oorabona/db-semantic-planner/issues/2140)
* **core:** Join a binding's relation by the key that the binding renames ([#2156](https://github.com/oorabona/db-semantic-planner/issues/2156)) ([03b8785](https://github.com/oorabona/db-semantic-planner/commit/03b8785400c0560dc6aa9ba30e0e784b25602646)), closes [#2136](https://github.com/oorabona/db-semantic-planner/issues/2136) [#2114](https://github.com/oorabona/db-semantic-planner/issues/2114)
* **core:** Read the relations after a bind with json_agg whatever their hint ([#2134](https://github.com/oorabona/db-semantic-planner/issues/2134)) ([93951d4](https://github.com/oorabona/db-semantic-planner/commit/93951d488b21178a7fe1d91cf17f83b9869aa2d3))
* **core:** Refuse a relation column over a binding when its table is filtered ([#2157](https://github.com/oorabona/db-semantic-planner/issues/2157)) ([6eccf64](https://github.com/oorabona/db-semantic-planner/commit/6eccf64304071002df375aca051dda7de1436225))
* **nql,core:** Follow the hierarchy that a role names after a bind ([#2108](https://github.com/oorabona/db-semantic-planner/issues/2108)) ([0f22354](https://github.com/oorabona/db-semantic-planner/commit/0f22354f9ed5a6f9ac6d7c1a39174e6ff7321db9))
* **nql,core:** Read a name on the right of a condition as a column ([#2084](https://github.com/oorabona/db-semantic-planner/issues/2084)) ([c38c4f7](https://github.com/oorabona/db-semantic-planner/commit/c38c4f7d19d98919b58bd5c798ef53b62e714a34)), closes [#2082](https://github.com/oorabona/db-semantic-planner/issues/2082)
* **types,core,adapter-pgsql,cli:** Compare a replayed creation with the recorded one ([#2063](https://github.com/oorabona/db-semantic-planner/issues/2063)) ([893d11c](https://github.com/oorabona/db-semantic-planner/commit/893d11c2c74b24f753e54afa08307db088edcfd6)), closes [#1998](https://github.com/oorabona/db-semantic-planner/issues/1998)


### Performance Improvements

* **adapter-pgsql:** Read application steps together in a check ([#2083](https://github.com/oorabona/db-semantic-planner/issues/2083)) ([95f2b13](https://github.com/oorabona/db-semantic-planner/commit/95f2b1378c0817b1d6703525791048ee6c24a8e3))
* **adapter-pgsql:** Read columns and indexes with fewer catalogue joins ([#2101](https://github.com/oorabona/db-semantic-planner/issues/2101)) ([f611c3e](https://github.com/oorabona/db-semantic-planner/commit/f611c3e697e59745c264ca8d629fc6cc6524273d))
* **adapter-pgsql:** Send no savepoint that PostgreSQL refuses in a check ([#2091](https://github.com/oorabona/db-semantic-planner/issues/2091)) ([6e5976f](https://github.com/oorabona/db-semantic-planner/commit/6e5976fd4cfcf1cf61fc8b0913e38a3f2cb36cf7)), closes [#2054](https://github.com/oorabona/db-semantic-planner/issues/2054)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 12.1.0
    * @dbsp/types bumped to 11.1.0

## [14.0.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v13.2.0...adapter-pgsql-v14.0.0) (2026-12-25)


### ⚠ BREAKING CHANGES

* **nql:** a program where a with clause and a bind share a name is refused, also when it was right. Rename one of the two queries, and every use of it.
* **core:** a column name that the queried tables do not declare no longer compiles, nor does a name in a string variable: columnName(table, name) checks it at run time and returns it typed. After count(), sum(), avg(), min(), max() or coalesce(), the row has only the columns the SQL returns, and count() is a bigint. An alias must be given before it is used. The guide page "Column names" lists each call that stops compiling with what to write instead.
* **nql,core,adapter-pgsql,types:** in an NQL quantifier with an alias, a name written without the alias no longer reads the related row, without an error: `departments | where some(staff as s, name = 'x')` compares the name of the department. Write `s.name` for the employee. The name of a table that several aliased rows could mean, `count(*)` in the condition of a quantifier, a JSON condition on an unknown column and a column as the value of `@>` or `<@` are refused.
* **core,types,adapter-pgsql,cli:** getSchemaFromDb() no longer uses the relation names of adapter.introspect(): include('posts') on users becomes include('author_posts'). With dbCasing "snake_case", column author_id becomes authorId. A recursive include with direction 'ancestors' through the inverse of a UNIQUE foreign key to the same table is refused: use 'descendants'.
* **adapter-pgsql:** dbsp verify fails on a foreign key whose name differs from the declared one. A missing foreign key is added under its declared name instead of the derived one. ChangeKind has two new members.
* **core,adapter-pgsql:** beside a relation path, `ref()`, `exprRef()` and typed columns read the row the condition is written on, and `outerRef()` reads the query around it. To compare inside the related table, write `exists('department', { where: eq('name', ref('name')) })`. Replace an `outerRef()` that meant the condition's own row by `ref()`.
* **adapter-pgsql:** the elements of a numeric[] are strings instead of numbers, and those of an int8[] are bigint instead of strings, which JSON.stringify() refuses. A parser registered on the pool for one of these arrays is no longer called by compiled queries.
* **adapter-pgsql,cli:** ChangeKind gains enum_value_order. generateMigrationSQL() and generateDownSQL() throw DataMigrationRequiredError for a diff whose enum labels are in another order, which they rendered as nothing before. dbsp apply and migratePg refuse it, and dbsp verify reports it as a warning.
* **nql,adapter-pgsql:** round(2.5) is 3 and no longer 2, and salary / 7.0 is no longer an integer division; write salary / 7 to keep it. PostgreSQL now refuses a number where text goes: write lower('42'), coalesce(name, '0').
* **core,adapter-pgsql,types:** a non-recursive include with the cte strategy throws InvalidOperationError instead of returning rows without the relation; ResolvedIncludeNode.cteRange is removed.
* **adapter-pgsql:** an included date or timestamp is a Date, an infinite one is a number, bytea is a Buffer, and intervals, points and arrays are what the parser of the connection returns. The SQL of dump() changes for them.
* **adapter-pgsql,cli:** under dbCasing snake_case, the target of ref() with a schema option is no longer converted. Write database names, such as ref('user_accounts', { schema: 'auth', references: ['account_id'] }), or export the schema again. An export that is now refused works with --db-casing preserve.
* **core,adapter-pgsql,types:** paginate() totals now equal the rows all() returns for distinct, grouped, aggregate, joined and inner-include reads and under beforeQuery hooks, so totals that were wrong change value. paginate() on a locked read now runs instead of failing. An adapter that does not call enableCountReads() refuses paginate() unless withCount is false. An afterQuery hook that replaces the count rows must leave one row with a whole non-negative _count.
* **core:** a comparison now reports a foreign key whose MATCH FULL, ON DELETE column list or DEFERRABLE INITIALLY IMMEDIATE is missing from the schema, and migratePg refuses it. Declare the attribute in ref(), as dbsp introspect writes it.
* **core,adapter-pgsql:** a name that several includes or joins can answer is refused, and the message lists the names to write, such as 'manager.mentor'. A name that no range of the query answers is refused before the SQL is sent. relationColumn() with the path of an include puts its value in the row of that include. A typed path in the where of an include names the relation only. A table joined under the name of a CTE is read by its own columns. Some queries read another row without an error: a relation name reads the root's own include whatever the order of the includes, and before a table of that name joined under another alias; a scalar body in a relation predicate reads the includes of that predicate first. The pull request lists the five cases.
* **adapter-pgsql:** a database with an undeclared UNIQUE constraint over several columns no longer compares as equal to the schema. Declare the constraint in uniqueConstraints to keep it; dbsp introspect writes these declarations.
* **adapter-pgsql:** relations read from a database where two foreign keys derive one name have other names: with posts.author_id and posts.editor_id to users, posts on users becomes author_posts and editor_posts. A query with a former name is refused, and the refusal lists the relations. Write the new name, or declare the schema with ref() and its as and inverse options.
* **core:** an onError hook that reads afterQuery or beforeMutation to find a database failure must read execute, for explain() too. HookPhase gains prepare, execute and hydrate, which an exhaustive switch must handle. onError runs for more failures: exists(), planning, compiling and hydration.
* **nql,types,adapter-pgsql:** NqlNumberLiteral.value is the text written, and LiteralExpressionIntent.value may be an ExactNumber. limit, offset, a depth and the offset of lag and lead refuse a number that is not whole or is above 9007199254740991: limit 1.9 was read as 1; limit 1.0 stays limit 1. A text function needs such a whole number or decimal quoted: write lower('9007199254740993') for text, 9007199254740993 for a number. A JSON key written as a large number is no longer rounded.
* **adapter-pgsql:** a migration that relied on CASCADE fails with 2BP01. Before, `ALTER TABLE "hr"."employees" DROP COLUMN "badge" CASCADE;` also removed a view that reads the column; after, it has no CASCADE and is refused: remove or change that view first. A changed partitioning and a removed enum value are the changes partition_change and enum_value_removal, in place of drop_table with isPartitionChange and drop_enum with isValueRemoval: generateMigrationSQL() and generateDownSQL() throw DataMigrationRequiredError, or leave them out with includeDestructive: false. dbsp verify reports partition_mismatch, enum_value_mismatch and undeclared_partition. Removing a table that is a partition or has some needs the right to lock it. A new enum, sequence or extension under the name of a removed one needs two migrations when the plan also changes an existing column.
* **core,types,adapter-pgsql:** count(*), sum() over integer and other bigint outputs are returned as bigint instead of a string, and numeric outputs as their exact text. Use .as(name, { js: 'string' }) or { js: 'number' } for another type. Compiled queries no longer call the pool's int8 and numeric parsers, and a pool with binary: true gets text results.
* **core:** `join('allReports')` on a recursive role throws. For the same rows, join the direct role under the same alias: `join('reports', { as: 'allReports' })`, and name the columns of the joined rows by alias. To read the hierarchy, use `orm.recursive()` or `include()`.
* **adapter-pgsql:** an extension is declared with its schema: `{ name: 'vector', schema: 'public' }` instead of `'vector'`. Use the schema where it is installed. `ModelIR.extensions` holds these objects. `migratePg` and `dbsp verify` report an extension installed in another schema.
* **core:** write the name of the relation where a table name or a camelCase form was accepted; rows are then under that name. strictMode, withStrictMode, disambiguate and the ambiguous relation errors are removed; use via or the name of the relation. In the where of an include, a typed path reads a join of its relation, an include first, and is refused when there is none, so it can filter on another row than before. An existsSubquery body built by an ORM with another schema follows that schema in its includes, so an UPDATE or DELETE can reach other rows.
* **adapter-pgsql:** generated SQL writes `"public"."shade"` where it wrote `"shade"`. Update stored SQL snapshots. A batch declared `status` for a column of type `public.status` is cast to `"public".status`. When DDL generation refuses a model for its schema scope, pass
* **adapter-pgsql:** indexes.drop() refuses an index of another table, and a name that designates two indexes. An absent index is an InvalidOperationError instead of a PostgreSQL error. An adapter provides dropIndex() in place of generateDropIndex(), and PgAdapter.generateTableDropIndex() is removed. An adapter that implements listIndexes() returns the database identifier of each index: before `{ name, definition, ... }`, after `{ id: '16421', name, definition, ... }`, the oid as text on PostgreSQL.
* **core:** `exists`, `some`, `every`, `none` and dotted columns on an `ancestors` or `descendants` role match rows at every level, so an update or a delete can reach more rows; name the direct role (`parent` or `children`) for one level. Grouped queries must group by the columns the condition reads from the starting row. A depth written in an NQL condition is refused; remove it.
* **core:** reading a column that `.columns()` did not select no longer compiles, select it. A row read through a list of unknown length or an entry chosen at run time has optional keys, check them. A column of another table, and the alias of `.coalesce()` when every field is nullable, can be `null`. Remove the type arguments of `.columns()` and of `.coalesce()` on the builder: `columns(['id'])` replaces `columns<'id'>(['id'])`.
* **adapter-pgsql:** `@dbsp/adapter-pgsql` no longer exports `buildExplain`, `buildExplainPlan`, `buildExplainAnalyzeJson`, `buildExplainVerbose`, `parseExplainJson`, `getRowEstimates`, `getTotalExecutionTime` and the types `ExplainOptions`, `ExplainFormat` and `ExplainPlan`. Call `.explain()` on the read, with `{ analyze: true, format: 'json' }` for the measured plan as data. Read a saved JSON plan with `JSON.parse`. For other options, XML, YAML or a write, send the `EXPLAIN` command with `orm.sql()`.
* **core:** the suppressDxWarnings option of createOrm, the DBSP_SUPPRESS_DX_WARNINGS variable and the WarningCategory type are removed. emitWarning() takes only the message: remove both the category and the options object, and decide before the call whether to warn. setLogger() stays the global policy.
* **adapter-pgsql:** appendTransitionAuthorization() takes the run opened by openPgTransitionJournalRun() in place of an executor. A completion or an observation given only a run ID is refused when that run has no event yet: pass the run, as the fourth argument of writeCompletionJournal() or as intent.run of the observation. One given a run is refused when that run or its plan is no longer the stored one.
* **core:** an aggregate of subquery() that follows .select() of another column or of an expression throws. Remove the .select(): .select('id').max('score') becomes .max('score'), with the same SQL.
* **adapter-pgsql:** compileUpdate(), compileDelete(), and compile() with a mutation bundle throw UnsafeOperationError for an intent without where. Add the missing where, or allowAll: true to write every row. The builders and NQL are unchanged.
* **core,types:** replace rawExists() with existsSubquery() and rawNotExists() with notExistsSubquery(). In hand-written intents, the kinds rawExists and rawNotExists become existsSubquery and notExistsSubquery, and the types WhereRawExistsIntent and WhereRawNotExistsIntent become WhereExistsSubqueryIntent and WhereNotExistsSubqueryIntent. The SQL is unchanged.
* **core:** parentId is read. A call whose parentId is not a single-column self-referencing foreign key column of the table, as declared in the schema (managerId, not manager_id, when the schema says managerId), or that omits it, now throws InvalidOperationError instead of following the first self-reference declared; write one of the columns the message lists. On a table with several self-references, the rows now come from the hierarchy of the column given.
* **adapter-pgsql:** `readPgObservationContextFromLessor` and `readPgObservationContextFromClient` require their `schema` argument. Pass the schema the transition targets, for example `'public'`.

### Features

* **adapter-pgsql:** Plan the removal of an undeclared UNIQUE constraint ([#1928](https://github.com/oorabona/db-semantic-planner/issues/1928)) ([421ea72](https://github.com/oorabona/db-semantic-planner/commit/421ea7230dad20f3de8b788575352248798a9997)), closes [#1784](https://github.com/oorabona/db-semantic-planner/issues/1784)
* **adapter-pgsql:** Remove the EXPLAIN helpers that explain() replaces ([#1908](https://github.com/oorabona/db-semantic-planner/issues/1908)) ([7d6c055](https://github.com/oorabona/db-semantic-planner/commit/7d6c055623c48e4f8bd2ecc4dba29a3e6a3abca3))
* **adapter-pgsql:** Use the declared name of a foreign key ([#2007](https://github.com/oorabona/db-semantic-planner/issues/2007)) ([262780a](https://github.com/oorabona/db-semantic-planner/commit/262780abf8faabceab7c61f744526a03ebe62e31))
* **core,types,adapter-pgsql,cli:** Name an introspected schema like its export ([#2051](https://github.com/oorabona/db-semantic-planner/issues/2051)) ([bbe26dc](https://github.com/oorabona/db-semantic-planner/commit/bbe26dc7f701ef583a74e882064f20e48c54243f))
* **core,types,adapter-pgsql:** Read expression outputs by their PostgreSQL type ([#1865](https://github.com/oorabona/db-semantic-planner/issues/1865)) ([f387a69](https://github.com/oorabona/db-semantic-planner/commit/f387a69caa0278db8102fc902fad845ecc7a36b8)), closes [#1733](https://github.com/oorabona/db-semantic-planner/issues/1733) [#1474](https://github.com/oorabona/db-semantic-planner/issues/1474) [#1476](https://github.com/oorabona/db-semantic-planner/issues/1476)
* **core,types:** Rename rawExists to existsSubquery ([#1806](https://github.com/oorabona/db-semantic-planner/issues/1806)) ([0bba7b8](https://github.com/oorabona/db-semantic-planner/commit/0bba7b8ab0a8bd683742465f2b88452ca66a8e15)), closes [#1730](https://github.com/oorabona/db-semantic-planner/issues/1730) [#1140](https://github.com/oorabona/db-semantic-planner/issues/1140)
* **core:** Accept only declared column names in a typed query ([#1944](https://github.com/oorabona/db-semantic-planner/issues/1944)) ([f955db9](https://github.com/oorabona/db-semantic-planner/commit/f955db9fdf9c2622ee6669717851a3d9860d6fcb))
* **core:** Carry the attributes of foreign keys ([#1917](https://github.com/oorabona/db-semantic-planner/issues/1917)) ([5cf8ac2](https://github.com/oorabona/db-semantic-planner/commit/5cf8ac2826aca4582da490f1b124ecc6eda5fed1)), closes [#1255](https://github.com/oorabona/db-semantic-planner/issues/1255) [#1762](https://github.com/oorabona/db-semantic-planner/issues/1762)
* **core:** Export count, sum, avg, min and max as expressions ([#1938](https://github.com/oorabona/db-semantic-planner/issues/1938)) ([4250836](https://github.com/oorabona/db-semantic-planner/commit/42508363364e4a6d48467f7351c0aa9fa4da2fb2)), closes [#1920](https://github.com/oorabona/db-semantic-planner/issues/1920)
* **core:** Remove the warning controls that silence nothing ([#1827](https://github.com/oorabona/db-semantic-planner/issues/1827)) ([062dae1](https://github.com/oorabona/db-semantic-planner/commit/062dae11d0a36a4d1cdb1b927fd9cc482c49200e)), closes [#1780](https://github.com/oorabona/db-semantic-planner/issues/1780)
* **core:** Type the rows of columns() by their entries ([#1843](https://github.com/oorabona/db-semantic-planner/issues/1843)) ([924406e](https://github.com/oorabona/db-semantic-planner/commit/924406e71969035e6590f1c97628c0a586c2b2f1)), closes [#1732](https://github.com/oorabona/db-semantic-planner/issues/1732) [#1849](https://github.com/oorabona/db-semantic-planner/issues/1849)


### Bug Fixes

* **adapter-pgsql,cli:** Keep the database names that dbCasing does not give back ([#1946](https://github.com/oorabona/db-semantic-planner/issues/1946)) ([948d2e5](https://github.com/oorabona/db-semantic-planner/commit/948d2e59f39a0a78c7000e284c636ac1b8312f66)), closes [#1522](https://github.com/oorabona/db-semantic-planner/issues/1522) [#1520](https://github.com/oorabona/db-semantic-planner/issues/1520)
* **adapter-pgsql,cli:** Keep the declared order of enum labels ([#1996](https://github.com/oorabona/db-semantic-planner/issues/1996)) ([47e2cf1](https://github.com/oorabona/db-semantic-planner/commit/47e2cf10a2b68b9f2d37d2fab4d07697c2ae01cc)), closes [#1831](https://github.com/oorabona/db-semantic-planner/issues/1831) [#1846](https://github.com/oorabona/db-semantic-planner/issues/1846)
* **adapter-pgsql:** Accept both texts PostgreSQL gives one expression ([#1962](https://github.com/oorabona/db-semantic-planner/issues/1962)) ([53b25ae](https://github.com/oorabona/db-semantic-planner/commit/53b25aed0246c8c30683db3b6fcdff3da59da000)), closes [#1951](https://github.com/oorabona/db-semantic-planner/issues/1951)
* **adapter-pgsql:** Bind every ledger write to its run ([#1890](https://github.com/oorabona/db-semantic-planner/issues/1890)) ([beb378c](https://github.com/oorabona/db-semantic-planner/commit/beb378ce6240338e56a69700d3e97335b5e0a1e1)), closes [#1674](https://github.com/oorabona/db-semantic-planner/issues/1674)
* **adapter-pgsql:** Compare a JSON column with a document in filters ([#1958](https://github.com/oorabona/db-semantic-planner/issues/1958)) ([1e52360](https://github.com/oorabona/db-semantic-planner/commit/1e523607fd4bcc7222ba0246b888ac4ee76ddbe8)), closes [#1916](https://github.com/oorabona/db-semantic-planner/issues/1916)
* **adapter-pgsql:** Declare and install extensions in a chosen schema ([#1867](https://github.com/oorabona/db-semantic-planner/issues/1867)) ([c41c861](https://github.com/oorabona/db-semantic-planner/commit/c41c861e0028f030662b2cdcf84ea5a6de5b59b3))
* **adapter-pgsql:** List sequences, enums, checks and policies by name ([#2071](https://github.com/oorabona/db-semantic-planner/issues/2071)) ([6716b1d](https://github.com/oorabona/db-semantic-planner/commit/6716b1d7cf4aa2ccdc2324305e9d8f0c975b29d4))
* **adapter-pgsql:** Name the refused expression in the fallback warning ([#2013](https://github.com/oorabona/db-semantic-planner/issues/2013)) ([be972ca](https://github.com/oorabona/db-semantic-planner/commit/be972ca5ac15fd54da9c1d1d3cc38e1e3f7f3a77)), closes [#1832](https://github.com/oorabona/db-semantic-planner/issues/1832)
* **adapter-pgsql:** Never give a relation name to another foreign key ([#1755](https://github.com/oorabona/db-semantic-planner/issues/1755)) ([6b00398](https://github.com/oorabona/db-semantic-planner/commit/6b00398b5a178439e892b74824e6143db8ebc8d1)), closes [#1523](https://github.com/oorabona/db-semantic-planner/issues/1523) [#1814](https://github.com/oorabona/db-semantic-planner/issues/1814) [#1750](https://github.com/oorabona/db-semantic-planner/issues/1750)
* **adapter-pgsql:** Order the changes of a table and its partitions ([#1906](https://github.com/oorabona/db-semantic-planner/issues/1906)) ([ba191b9](https://github.com/oorabona/db-semantic-planner/commit/ba191b927617b1bd103eb0a89930a78cdb1bf7b8)), closes [#1807](https://github.com/oorabona/db-semantic-planner/issues/1807)
* **adapter-pgsql:** Qualify custom types of the public schema ([#1836](https://github.com/oorabona/db-semantic-planner/issues/1836)) ([8633332](https://github.com/oorabona/db-semantic-planner/commit/8633332bf89f946c4a92a1682106cc2f9f475158))
* **adapter-pgsql:** Read an included column like a selected one ([#1960](https://github.com/oorabona/db-semantic-planner/issues/1960)) ([bb66803](https://github.com/oorabona/db-semantic-planner/commit/bb668033245dddf64d92dca53bd1ca1d385ac6bd)), closes [#1915](https://github.com/oorabona/db-semantic-planner/issues/1915)
* **adapter-pgsql:** Read and compare the roles of a policy ([#2138](https://github.com/oorabona/db-semantic-planner/issues/2138)) ([ae15981](https://github.com/oorabona/db-semantic-planner/commit/ae15981913cfe5511976cf59d428417abdfc9586)), closes [#2074](https://github.com/oorabona/db-semantic-planner/issues/2074)
* **adapter-pgsql:** Read the elements of numeric[] and int8[] like their column ([#2020](https://github.com/oorabona/db-semantic-planner/issues/2020)) ([052a92e](https://github.com/oorabona/db-semantic-planner/commit/052a92ef369f165915c825ad359f614c2cb3a385)), closes [#2006](https://github.com/oorabona/db-semantic-planner/issues/2006)
* **adapter-pgsql:** Refuse a direct whole-table update or delete ([#1841](https://github.com/oorabona/db-semantic-planner/issues/1841)) ([7691afa](https://github.com/oorabona/db-semantic-planner/commit/7691afa7d996e220ccdb9e39bdcb08844d4e68db)), closes [#1686](https://github.com/oorabona/db-semantic-planner/issues/1686)
* **adapter-pgsql:** Refuse a table name that a sort reads under another alias ([#2115](https://github.com/oorabona/db-semantic-planner/issues/2115)) ([42be04d](https://github.com/oorabona/db-semantic-planner/commit/42be04d65e54a21b178395434d1239bf27aae6f6))
* **adapter-pgsql:** Refuse to remove a table without its partitions ([#2118](https://github.com/oorabona/db-semantic-planner/issues/2118)) ([5790fe4](https://github.com/oorabona/db-semantic-planner/commit/5790fe43d1d43459a00a56f744794763e018540a)), closes [#2110](https://github.com/oorabona/db-semantic-planner/issues/2110)
* **adapter-pgsql:** Remove a primary key under its live name ([#1967](https://github.com/oorabona/db-semantic-planner/issues/1967)) ([a17665a](https://github.com/oorabona/db-semantic-planner/commit/a17665ab29348e8d52cda198bab3063184ccfce2)), closes [#1847](https://github.com/oorabona/db-semantic-planner/issues/1847)
* **adapter-pgsql:** Remove only the index that the caller names ([#1907](https://github.com/oorabona/db-semantic-planner/issues/1907)) ([504c436](https://github.com/oorabona/db-semantic-planner/commit/504c436c179c0c39a6b7e89c9dcd0ce9d4f3e4cc)), closes [#1704](https://github.com/oorabona/db-semantic-planner/issues/1704)
* **adapter-pgsql:** Remove only what the migration plan names ([#1868](https://github.com/oorabona/db-semantic-planner/issues/1868)) ([bd83c18](https://github.com/oorabona/db-semantic-planner/commit/bd83c186f7a584119b94fdc24231abef93e633c6)), closes [#1653](https://github.com/oorabona/db-semantic-planner/issues/1653) [#1655](https://github.com/oorabona/db-semantic-planner/issues/1655) [#1656](https://github.com/oorabona/db-semantic-planner/issues/1656) [#1658](https://github.com/oorabona/db-semantic-planner/issues/1658) [#1665](https://github.com/oorabona/db-semantic-planner/issues/1665) [#1585](https://github.com/oorabona/db-semantic-planner/issues/1585) [#1800](https://github.com/oorabona/db-semantic-planner/issues/1800)
* **adapter-pgsql:** Report the own primary key of a partition ([#2003](https://github.com/oorabona/db-semantic-planner/issues/2003)) ([1b17039](https://github.com/oorabona/db-semantic-planner/commit/1b17039fd408393387a41e94bb48c87a2f4db108))
* **adapter-pgsql:** Require the target schema of managed operations ([#1808](https://github.com/oorabona/db-semantic-planner/issues/1808)) ([061a4ae](https://github.com/oorabona/db-semantic-planner/commit/061a4aee9d2a235cf6ffba6ca9ab5f292d7a0d44))
* **adapter-pgsql:** Sort by the relation that has the SQL name of the root ([#2131](https://github.com/oorabona/db-semantic-planner/issues/2131)) ([226712d](https://github.com/oorabona/db-semantic-planner/commit/226712d8d4b617f1d7735d1cf1c60b0a53cf1972)), closes [#2130](https://github.com/oorabona/db-semantic-planner/issues/2130)
* **core,adapter-pgsql,types:** Count the rows the paginated read returns ([#1956](https://github.com/oorabona/db-semantic-planner/issues/1956)) ([56d12a8](https://github.com/oorabona/db-semantic-planner/commit/56d12a8670d150de63355f6cc82bc67cb10e4343))
* **core,adapter-pgsql,types:** Refuse the cte strategy on a non-recursive include ([#1989](https://github.com/oorabona/db-semantic-planner/issues/1989)) ([f85dd0b](https://github.com/oorabona/db-semantic-planner/commit/f85dd0bc03aaea097416ae237d9529947ca3ea01)), closes [#1776](https://github.com/oorabona/db-semantic-planner/issues/1776)
* **core,adapter-pgsql:** Find a joined relation and a CTE by name in every form ([#1961](https://github.com/oorabona/db-semantic-planner/issues/1961)) ([86012b2](https://github.com/oorabona/db-semantic-planner/commit/86012b2b20bc55bdcfc0bc5f10807f733227c60b)), closes [#1949](https://github.com/oorabona/db-semantic-planner/issues/1949)
* **core,adapter-pgsql:** Read each reference from the one range it names ([#1895](https://github.com/oorabona/db-semantic-planner/issues/1895)) ([78bd7dc](https://github.com/oorabona/db-semantic-planner/commit/78bd7dc6e03a674b44d1dbe895b2e6bae34e0daf)), closes [#1086](https://github.com/oorabona/db-semantic-planner/issues/1086) [#1259](https://github.com/oorabona/db-semantic-planner/issues/1259) [#1266](https://github.com/oorabona/db-semantic-planner/issues/1266) [#1328](https://github.com/oorabona/db-semantic-planner/issues/1328) [#1417](https://github.com/oorabona/db-semantic-planner/issues/1417) [#1503](https://github.com/oorabona/db-semantic-planner/issues/1503) [#1532](https://github.com/oorabona/db-semantic-planner/issues/1532) [#1576](https://github.com/oorabona/db-semantic-planner/issues/1576) [#1577](https://github.com/oorabona/db-semantic-planner/issues/1577) [#1813](https://github.com/oorabona/db-semantic-planner/issues/1813) [#1924](https://github.com/oorabona/db-semantic-planner/issues/1924)
* **core,adapter-pgsql:** Read the right side of a condition on its own row ([#2030](https://github.com/oorabona/db-semantic-planner/issues/2030)) ([abc0ae2](https://github.com/oorabona/db-semantic-planner/commit/abc0ae2184b1d74aff516aa91c2ee09f2742a0d3)), closes [#1990](https://github.com/oorabona/db-semantic-planner/issues/1990)
* **core:** Follow the self-reference parentId names in listAncestors and listDescendants ([#1891](https://github.com/oorabona/db-semantic-planner/issues/1891)) ([6a0c1f2](https://github.com/oorabona/db-semantic-planner/commit/6a0c1f28fa29fa5947de0be42e53dc7d36c2afe5)), closes [#1833](https://github.com/oorabona/db-semantic-planner/issues/1833)
* **core:** Name the stage that failed in onError ([#1872](https://github.com/oorabona/db-semantic-planner/issues/1872)) ([b0a355c](https://github.com/oorabona/db-semantic-planner/commit/b0a355c329a98df1307ff8f527fab2dfdb6c3f8c)), closes [#638](https://github.com/oorabona/db-semantic-planner/issues/638) [#1292](https://github.com/oorabona/db-semantic-planner/issues/1292) [#1687](https://github.com/oorabona/db-semantic-planner/issues/1687)
* **core:** Read every level in a condition on a recursive role ([#1861](https://github.com/oorabona/db-semantic-planner/issues/1861)) ([c935d23](https://github.com/oorabona/db-semantic-planner/commit/c935d23ca57964f0380d6178e5ee995313d6fe2a)), closes [#1706](https://github.com/oorabona/db-semantic-planner/issues/1706)
* **core:** Refuse a name that no declared relation bears ([#1866](https://github.com/oorabona/db-semantic-planner/issues/1866)) ([fbe3573](https://github.com/oorabona/db-semantic-planner/commit/fbe357377153997247634a0d54e218c41b1b66c3)), closes [#1688](https://github.com/oorabona/db-semantic-planner/issues/1688) [#1679](https://github.com/oorabona/db-semantic-planner/issues/1679) [#1811](https://github.com/oorabona/db-semantic-planner/issues/1811) [#1820](https://github.com/oorabona/db-semantic-planner/issues/1820) [#1575](https://github.com/oorabona/db-semantic-planner/issues/1575)
* **core:** Refuse an aggregate that replaces another selected column ([#1822](https://github.com/oorabona/db-semantic-planner/issues/1822)) ([980bbe5](https://github.com/oorabona/db-semantic-planner/commit/980bbe5ed87f5a544a79dc170da9f4cad102002d))
* **core:** Refuse to join a recursive role ([#1899](https://github.com/oorabona/db-semantic-planner/issues/1899)) ([740be61](https://github.com/oorabona/db-semantic-planner/commit/740be618b3e61e2d263029e8455bbc98d6fd1bee)), closes [#1812](https://github.com/oorabona/db-semantic-planner/issues/1812)
* **nql,adapter-pgsql:** Write numbers in expressions as constants ([#1981](https://github.com/oorabona/db-semantic-planner/issues/1981)) ([f7e513d](https://github.com/oorabona/db-semantic-planner/commit/f7e513dc6325160569105352e803d0ab421b2e76)), closes [#1837](https://github.com/oorabona/db-semantic-planner/issues/1837)
* **nql,core,adapter-pgsql,types:** Read a name in a quantifier on one row ([#1992](https://github.com/oorabona/db-semantic-planner/issues/1992)) ([8de53c9](https://github.com/oorabona/db-semantic-planner/commit/8de53c924c5007ba31002dcb5864b0b99b4652bc)), closes [#1874](https://github.com/oorabona/db-semantic-planner/issues/1874) [#1878](https://github.com/oorabona/db-semantic-planner/issues/1878) [#1886](https://github.com/oorabona/db-semantic-planner/issues/1886) [#1887](https://github.com/oorabona/db-semantic-planner/issues/1887)
* **nql,types,adapter-pgsql:** Keep the number written in an NQL literal ([#1910](https://github.com/oorabona/db-semantic-planner/issues/1910)) ([7020c3e](https://github.com/oorabona/db-semantic-planner/commit/7020c3e52b10c775010bd26bbf784e1503abf910)), closes [#1628](https://github.com/oorabona/db-semantic-planner/issues/1628)
* **nql:** Refuse a with clause that takes the name of a bind ([#2098](https://github.com/oorabona/db-semantic-planner/issues/2098)) ([88f0c70](https://github.com/oorabona/db-semantic-planner/commit/88f0c700c534b325b80e8fc96dadda9f71163acc)), closes [#2096](https://github.com/oorabona/db-semantic-planner/issues/2096)


### Performance Improvements

* **adapter-pgsql:** Copy a table once to compare its expressions ([#2070](https://github.com/oorabona/db-semantic-planner/issues/2070)) ([9cf237b](https://github.com/oorabona/db-semantic-planner/commit/9cf237bc3fc3e7195f310518ee33cdf167ac06bd)), closes [#1950](https://github.com/oorabona/db-semantic-planner/issues/1950)
* **adapter-pgsql:** Read the indexes of a schema in linear time ([#1954](https://github.com/oorabona/db-semantic-planner/issues/1954)) ([d6d1b44](https://github.com/oorabona/db-semantic-planner/commit/d6d1b4442014675fa3e85dee1a92a795f556cf0e)), closes [#1952](https://github.com/oorabona/db-semantic-planner/issues/1952)
* **adapter-pgsql:** Read the ledger of all objects together in a check ([#2057](https://github.com/oorabona/db-semantic-planner/issues/2057)) ([0877353](https://github.com/oorabona/db-semantic-planner/commit/0877353d44d61fec3e787786acf08a1789f41c55)), closes [#1950](https://github.com/oorabona/db-semantic-planner/issues/1950)
* **adapter-pgsql:** Send the expressions of all tables together ([#2032](https://github.com/oorabona/db-semantic-planner/issues/2032)) ([c2fe459](https://github.com/oorabona/db-semantic-planner/commit/c2fe4590e21759a5a5d92fb97e559a3a881fa391)), closes [#2022](https://github.com/oorabona/db-semantic-planner/issues/2022) [#1950](https://github.com/oorabona/db-semantic-planner/issues/1950)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 12.0.0
    * @dbsp/types bumped to 11.0.0

## [13.2.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v13.1.0...adapter-pgsql-v13.2.0) (2026-12-24)


### Features

* **adapter-pgsql:** Set PostgreSQL parameters for one transaction ([#1787](https://github.com/oorabona/db-semantic-planner/issues/1787)) ([3073c80](https://github.com/oorabona/db-semantic-planner/commit/3073c80c339e2258425182f34aa05cfdf6fdf0a3)), closes [#1311](https://github.com/oorabona/db-semantic-planner/issues/1311)
* **core,adapter-pgsql,types:** Ask for the plan of a read with explain() ([#1818](https://github.com/oorabona/db-semantic-planner/issues/1818)) ([#1889](https://github.com/oorabona/db-semantic-planner/issues/1889)) ([2f0913c](https://github.com/oorabona/db-semantic-planner/commit/2f0913c02143c329f0c447a662b45cc1dfd5ffda))
* **core:** Declare UNIQUE constraints over several columns ([#1804](https://github.com/oorabona/db-semantic-planner/issues/1804)) ([cf28501](https://github.com/oorabona/db-semantic-planner/commit/cf285018399d50f48c68df4a3fca1939a32f96ea)), closes [#1763](https://github.com/oorabona/db-semantic-planner/issues/1763)


### Bug Fixes

* **adapter-pgsql:** Address live foreign keys by their catalogue name ([#1791](https://github.com/oorabona/db-semantic-planner/issues/1791)) ([1a097ac](https://github.com/oorabona/db-semantic-planner/commit/1a097acf58e4e653a475830e99b883dafaf66f28)), closes [#1247](https://github.com/oorabona/db-semantic-planner/issues/1247) [#1435](https://github.com/oorabona/db-semantic-planner/issues/1435) [#1528](https://github.com/oorabona/db-semantic-planner/issues/1528) [#1749](https://github.com/oorabona/db-semantic-planner/issues/1749)
* **adapter-pgsql:** Keep a backslash in migrated comments and enum labels ([58810f5](https://github.com/oorabona/db-semantic-planner/commit/58810f5ea1de59866659ba16f95f6034667e36f6))
* **adapter-pgsql:** Survive the loss of a connection taken from a pool ([#1801](https://github.com/oorabona/db-semantic-planner/issues/1801)) ([a1a29a7](https://github.com/oorabona/db-semantic-planner/commit/a1a29a7bcd30cca82c7b9399c4ac9d4271980983)), closes [#1789](https://github.com/oorabona/db-semantic-planner/issues/1789) [#1573](https://github.com/oorabona/db-semantic-planner/issues/1573)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 11.2.0
    * @dbsp/types bumped to 10.2.0

## [13.1.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v13.0.1...adapter-pgsql-v13.1.0) (2026-12-23)


### Features

* **core:** Accept a subquery() body in rawExists ([#1772](https://github.com/oorabona/db-semantic-planner/issues/1772)) ([2a14449](https://github.com/oorabona/db-semantic-planner/commit/2a14449756ea63fbf7bd7c40d96bcfd0a21cfff2)), closes [#1734](https://github.com/oorabona/db-semantic-planner/issues/1734)
* **core:** Choose whether a CTE is materialized ([#1760](https://github.com/oorabona/db-semantic-planner/issues/1760)) ([526815f](https://github.com/oorabona/db-semantic-planner/commit/526815f2c9935ace01da9fb00314dfddf1ea459a)), closes [#1735](https://github.com/oorabona/db-semantic-planner/issues/1735)


### Bug Fixes

* **adapter-pgsql:** Compute windows before the cursor boundary ([#1773](https://github.com/oorabona/db-semantic-planner/issues/1773)) ([e679b01](https://github.com/oorabona/db-semantic-planner/commit/e679b0141f6b06675ac08d9d574988cddf323716)), closes [#1607](https://github.com/oorabona/db-semantic-planner/issues/1607)
* **adapter-pgsql:** End the wait for a pool connection on abort ([#1748](https://github.com/oorabona/db-semantic-planner/issues/1748)) ([222ab5d](https://github.com/oorabona/db-semantic-planner/commit/222ab5db982250e613809474192f31ad8ecc8831)), closes [#1737](https://github.com/oorabona/db-semantic-planner/issues/1737)
* **adapter-pgsql:** Keep a backslash in a string constant under every setting ([#1788](https://github.com/oorabona/db-semantic-planner/issues/1788)) ([9101487](https://github.com/oorabona/db-semantic-planner/commit/9101487c0c25c2313b50e71264d4267ece3e6bb4))
* **adapter-pgsql:** Keep a JSON null when an NQL binding is written back ([#1765](https://github.com/oorabona/db-semantic-planner/issues/1765)) ([6500394](https://github.com/oorabona/db-semantic-planner/commit/650039404a2c73e91fde219e9e4e55f3b1ff8b0c)), closes [#1633](https://github.com/oorabona/db-semantic-planner/issues/1633)
* **adapter-pgsql:** Keep configured settings when an event trigger changes them ([#1744](https://github.com/oorabona/db-semantic-planner/issues/1744)) ([324fbc6](https://github.com/oorabona/db-semantic-planner/commit/324fbc606f4ab8256bc160fa3c64ce3478749237)), closes [#1612](https://github.com/oorabona/db-semantic-planner/issues/1612) [#1745](https://github.com/oorabona/db-semantic-planner/issues/1745)
* **adapter-pgsql:** Keep the numeric parser selected for each result position ([#1746](https://github.com/oorabona/db-semantic-planner/issues/1746)) ([e881e4c](https://github.com/oorabona/db-semantic-planner/commit/e881e4c25549ba247091f105dd34f3800e3e93ed)), closes [#1622](https://github.com/oorabona/db-semantic-planner/issues/1622)
* **adapter-pgsql:** Match table pattern punctuation literally ([#1757](https://github.com/oorabona/db-semantic-planner/issues/1757)) ([e8dbec1](https://github.com/oorabona/db-semantic-planner/commit/e8dbec1b52b47fd331bcecc7b22ce791162b6efc)), closes [#1548](https://github.com/oorabona/db-semantic-planner/issues/1548)
* **adapter-pgsql:** Match the owning table in the primary-key join ([#1738](https://github.com/oorabona/db-semantic-planner/issues/1738)) ([7b83b59](https://github.com/oorabona/db-semantic-planner/commit/7b83b592feeaac04a23cfa312ad15974dfe47eea)), closes [#1524](https://github.com/oorabona/db-semantic-planner/issues/1524)
* **adapter-pgsql:** Recreate multi-column UNIQUE constraints from a snapshot ([#1774](https://github.com/oorabona/db-semantic-planner/issues/1774)) ([9317cfc](https://github.com/oorabona/db-semantic-planner/commit/9317cfc3456cac7d8355f680ee9c4417ea77e600)), closes [#1531](https://github.com/oorabona/db-semantic-planner/issues/1531)
* **core:** Keep an authored condition equal to the default filter ([#1739](https://github.com/oorabona/db-semantic-planner/issues/1739)) ([26f96e9](https://github.com/oorabona/db-semantic-planner/commit/26f96e92da5aa3bc7bb4a014cea2e66436ccbbef)), closes [#1514](https://github.com/oorabona/db-semantic-planner/issues/1514)
* **core:** Keep an include key on its include in an include filter ([#1775](https://github.com/oorabona/db-semantic-planner/issues/1775)) ([19c679b](https://github.com/oorabona/db-semantic-planner/commit/19c679bd1eb3094ef4fe20197c5e9e9fd07b5803)), closes [#1593](https://github.com/oorabona/db-semantic-planner/issues/1593)
* **core:** Keep NOT IN when the outer key can be NULL ([#1758](https://github.com/oorabona/db-semantic-planner/issues/1758)) ([c252679](https://github.com/oorabona/db-semantic-planner/commit/c252679cea03cc6a11920428a7429fcd719ea66e)), closes [#1562](https://github.com/oorabona/db-semantic-planner/issues/1562) [#1578](https://github.com/oorabona/db-semantic-planner/issues/1578)
* **core:** Return a declared column before a member of its table ref ([#1779](https://github.com/oorabona/db-semantic-planner/issues/1779)) ([1191b80](https://github.com/oorabona/db-semantic-planner/commit/1191b803b086d0cb6871f3d9fab5f3e87dfa2ae2)), closes [#1703](https://github.com/oorabona/db-semantic-planner/issues/1703) [#1707](https://github.com/oorabona/db-semantic-planner/issues/1707) [#1728](https://github.com/oorabona/db-semantic-planner/issues/1728) [#1699](https://github.com/oorabona/db-semantic-planner/issues/1699)


### Performance Improvements

* **adapter-pgsql:** Read the catalogue less often while adopting tables ([#1777](https://github.com/oorabona/db-semantic-planner/issues/1777)) ([ba141a0](https://github.com/oorabona/db-semantic-planner/commit/ba141a05357a48832fa30a62234d929604668c49)), closes [#852](https://github.com/oorabona/db-semantic-planner/issues/852)
* **core:** Prepare bulk insert rows with fewer copies ([#1769](https://github.com/oorabona/db-semantic-planner/issues/1769)) ([5594a3b](https://github.com/oorabona/db-semantic-planner/commit/5594a3bd6535e6a6b05ab30d2007cfb314f296b3)), closes [#1314](https://github.com/oorabona/db-semantic-planner/issues/1314)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 11.1.0
    * @dbsp/types bumped to 10.1.0

## [13.0.1](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v13.0.0...adapter-pgsql-v13.0.1) (2026-12-20)


### Bug Fixes

* **adapter-pgsql:** Preserve equivalent adopted lookup indexes ([#1721](https://github.com/oorabona/db-semantic-planner/issues/1721)) ([f2664d2](https://github.com/oorabona/db-semantic-planner/commit/f2664d28470e837d6327cb2c15ee721c73d9582b))

## [13.0.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v12.0.1...adapter-pgsql-v13.0.0) (2026-12-19)


### ⚠ BREAKING CHANGES

* **core:** Table maps created with a schema expose relations whose names and cardinalities are declared. Add a literal as for a forward relation or an inverse object with name and many for a reverse relation. String inverses, derived names, shortcuts, constraint relations and many-to-many relations remain available at runtime through their existing paths and string APIs. ORM table maps now reject unknown column and relation properties at compile time. Drop explicit type arguments from some, every and none so the relation supplies its target and column types. Declare extra callback columns in the schema and pass the inferred table-map relation instead of annotating those columns by hand. Use the concrete relation type or an inline callback when forwarding a predicate through a generic quantifier wrapper. Declare table constraints under own enumerable string table keys. Inherited entries are ignored during model construction.
* **core,adapter-pgsql:** PostgreSQL index options move under dialectOptions in TypeScript. Adapters must expose the relevant DDL generators, and PostgreSQL wrappers must forward the create-index execution argument. Adapter-backed identifier checks now propagate the adapter diagnostic.
* **core,cli:** schema() rejects declared relation names that are empty, contain a dot, use a reserved name, or collide with a column, another relation, or a qualified relation key. Give competing names distinct aliases. Use roles alone on a self-referencing column foreign key and omit roles on table-level foreign keys.
* **core:** orm.raw() is removed from the runtime and public ORM types. Build statements with orm.sql(), then call all() for rows or declared output conversion, or execute() for completion. dump() returns the original SQL text and ordered params without submitting the statement.
* **core:** MutationDump and NQL mutation dumps expose bound values as params instead of parameters. Read or destructure params for both query and mutation dumps, and use the intent field to distinguish the mutation variant of an NQL dump.
* **core:** handle the new `invalid-target` proof and direct application or recovery result. Its assessment reason identifies the rejected target declaration without a schema context fact.
* **adapter-pgsql:** require a persisted run handle for journal intents ([#1675](https://github.com/oorabona/db-semantic-planner/issues/1675))
* **adapter-pgsql:** PostgreSQL runtime bindings verify replay of native array cells. Unproved values fail with a binding error. Present arrays require matching client encodings at the proof instants, and non-null temporal arrays are refused. Captured mutations execute in a data-modifying CTE and report its returned row count. Captured after-hooks receive the SQL used for execution. PostgreSQL's target-list budget applies to the private proof target and any hidden sort targets. Ordered snapshots that lock rows at the same SELECT level are refused.
* **adapter-pgsql:** Generated forward SQL reports a stale whole-enum drop or identity removal as a PostgreSQL error when the planned target is already absent.
* **adapter-pgsql,cli:** explicit PostgreSQL 10 through 14 targets are rejected by `derivePgCapabilitiesForVersion()` and `dbsp generate ddl --postgresql-version`. Upgrade to a supported PostgreSQL major before generating DDL. Transition plans retain their own recorded version requirements.
* **adapter-pgsql:** Mutations reject Set or Map without a JSON serializer in a declared JSON domain assignment, candidate arrays carrying a toPostgres method the driver would ignore, and evaluated native array-domain assignments that would store SQL NULL as text. Convert collections to JSON data explicitly, pass the intended array value directly, and use array_nulls=on for native arrays containing SQL NULL.
* **adapter-pgsql:** NQL insert-from and upsert-from read the declared table and apply its configured source filter when a distinct binding or CTE uses the table's emitted name. To copy from the binding, name it explicitly and project its output columns. Compile the complete NQL bundle or provide captured bindings when calling the adapter with an extracted mutation that depends on a lexical producer or WHERE peer. A write predicate cannot use a model relation supplied only by a physical table that shares the local source's name. Give a CTE a distinct name if compilation reports an unresolved collision, and alias every output or pass explicit columns if a later producer's projection is incomplete.
* **core:** PostgreSQL cursor pagination requires a unique order by supported source columns and effective SQL bounds that permit the page and its lookahead, except for an explicit SQL limit of zero. The after-query phase starts with the hydrated page rows. Restart a traversal if an older cursor captured a different output or lost precision, and order by a unique tuple such as timestamp and ID.
* **adapter-pgsql:** PostgreSQL clients checked out by migratePg or by an adapter-owned rollback-only scratch scope are discarded when their work ends. Configure session defaults when the pool opens a connection. Supply a caller-owned client where the API supports it when work must share session state, and manage its cleanup after DDL event triggers.
* **adapter-pgsql:** PostgreSQL `compareSchemata` and `comparePgDatabaseSchema` now preserve installed extensions absent from the model by default. Pass `{ ignoreUnmanagedExtensions: false }` to restore the previous full-list comparison, including destructive drops for installed extensions absent from the model.
* **core:** Planning rejects a manual join alias that matches another join hop's relation path or the public key of a join-backed include. Rename that join's alias and update its qualified references.
* **adapter-pgsql:** PostgreSQL introspection without a schema uses the configured adapter schema when available, then the current PostgreSQL schema. Pass `{ schema: 'public' }` to retain the former selection. Await each introspection before starting another on the same pinned connection. Await ambient introspection before issuing other statements there. When borrowing a client through transaction-mode pooling, call ambient introspection inside the caller's transaction. A failure rejects waiting introspections on the pinned checkout with the first error as their cause. Passing the literal `pg_temp` alias throws a synchronous argument error. If an earlier introspection's transaction is still active when the pinned callback exits, the callback reports the unawaited transaction error. To target a temporary schema, pass its concrete catalog name on the owning connection.
* **adapter-pgsql:** A bigint column without js now reads as a JavaScript BigInt, which JSON.stringify rejects; choose js: 'number' for exactly representable integers or js: 'string' for serializable exact text. Exact decimal and numeric columns now read as strings by default; js: 'number' requires an exactly representable value preserved by an ordinary JavaScript SQL parameter. Decimal js: 'bigint' and js overrides on explicitly floating storage are rejected. Numeric references that read as strings expose their storage type to SQL expressions, and references with unresolved targets use unknown read types.
* **adapter-pgsql:** Local relation reads retain PostgreSQL output positions and server keys; ambiguous or unnamed downstream references and inferred writes from open or unnamed sources are refused before submission. Local physical-star inclusions expose undeclared keys with PostgreSQL JSON values, and flat reads expose them under relation-qualified keys.
* **core:** EXISTS and NOT EXISTS predicate subqueries require an omitted projection. Use a projection-free ORM select or SubqueryExpression to test the same filtered source rows. To test rows produced by the projection, put it in a separate source and query it with a projection-free body. Malformed scalar and IN projections are refused before execution.
* **cli:** The shared-primary-key inverse accessors `parents.child` and `parents.id_child` return a row or null instead of an array. Replace array handling with a null check. The type-only `parents.childs` accessor is removed. Use `parents.child` instead.
* **adapter-pgsql:** Replace convergePg with migratePg(pool, program, { mode, initialize }). Supply program.physical from createPgPhysicalModel in the same loaded adapter instance and put external indexes, application steps and adoption and index policies in the program. Keep initialization and write approvals in the run options. Use the renamed PgMigrate types and handle invalid calls as promise rejections. Physical model collection views are ordinary read-only objects rather than native Map or Set instances: use their get, has, entries and other exposed reads, or copy a map view with new Map(view.entries()). The previous entry point has no alias.
* **adapter-pgsql:** PostgreSQL compiled execution refuses duplicate public keys, including on empty results and in hydrated includes. The decoder preserves distinct explicit public keys when PostgreSQL returns equal names. Existing identifier restrictions still apply to NQL bindings, final reads of an earlier binding, direct simple NQL compilation, and mutation RETURNING. SDK-built PostgreSQL queries with legacy result maps must be recompiled or expressed as projectionless SQL, and changing the SQL of a query with an adapter result projection requires recompilation.
* **adapter-pgsql:** PostgreSQL schema comparison can report missing automatic foreign-key indexes on existing tables and destructive removal of undeclared surplus lookups. Converge requires actual lookup coverage for fresh foreign keys. CLI apply rejects pending explicit adoption combined with changes whose proof and approval contract the generator cannot preserve.
* **core:** Compose PostgreSQL builders with matching effective schema scopes and naming conventions. Use the same withSchema() scope and dbCasing for the statement and its issued bodies. A fluent withCte() chain also requires its direct SELECT closer to use the chain's schema() model, like the callback form.

### Features

* **adapter-pgsql:** Migrate PostgreSQL schemas from a program ([d4a20ae](https://github.com/oorabona/db-semantic-planner/commit/d4a20aee8d6958cd0295490488a1b4c51aafa486))
* **core:** Replace eager raw SQL with orm.sql ([#1697](https://github.com/oorabona/db-semantic-planner/issues/1697)) ([058e01e](https://github.com/oorabona/db-semantic-planner/commit/058e01e3c00fcccb6ca2235c97419dd7d1803bd9))


### Bug Fixes

* **adapter-pgsql,cli:** Require PostgreSQL 15 targets ([79251f6](https://github.com/oorabona/db-semantic-planner/commit/79251f65a5a88022494170e9878cd9736ec0ce90))
* **adapter-pgsql:** Close cursors through scope recovery ([ef7e045](https://github.com/oorabona/db-semantic-planner/commit/ef7e045f733491b289f8cb3a85b89a37fb77c9c3))
* **adapter-pgsql:** Decode compiled PostgreSQL results by position ([e1ccdd7](https://github.com/oorabona/db-semantic-planner/commit/e1ccdd7131e2b6b62fbce530a9a2de4d535acc50))
* **adapter-pgsql:** Define default bigint and decimal read types ([#1567](https://github.com/oorabona/db-semantic-planner/issues/1567)) ([aef36a0](https://github.com/oorabona/db-semantic-planner/commit/aef36a0097039937be622a4be1f83aba0f335c22))
* **adapter-pgsql:** Discard migration and scratch clients after use ([aaccfc2](https://github.com/oorabona/db-semantic-planner/commit/aaccfc20bf7038b70783e159043cf3b7260451db))
* **adapter-pgsql:** Honor PostgreSQL introspection schema selection ([#1574](https://github.com/oorabona/db-semantic-planner/issues/1574)) ([74d7044](https://github.com/oorabona/db-semantic-planner/commit/74d70442f3a46057d43b6a12faf21a53215bf09e))
* **adapter-pgsql:** Keep zero-column tables in introspection ([23aec52](https://github.com/oorabona/db-semantic-planner/commit/23aec5294322c66427c3c8773f59744b1cc2828e))
* **adapter-pgsql:** Materialize automatic foreign-key index allocations ([#1471](https://github.com/oorabona/db-semantic-planner/issues/1471)) ([6726364](https://github.com/oorabona/db-semantic-planner/commit/6726364ad093b810bf0e85e4365e5bde4a5a2c5b))
* **adapter-pgsql:** Preserve local projection targets and producer types ([23b7a0a](https://github.com/oorabona/db-semantic-planner/commit/23b7a0acc68077db7ec0aef1adcc4268c54ded24)), closes [#1223](https://github.com/oorabona/db-semantic-planner/issues/1223) [#1237](https://github.com/oorabona/db-semantic-planner/issues/1237) [#1265](https://github.com/oorabona/db-semantic-planner/issues/1265) [#1412](https://github.com/oorabona/db-semantic-planner/issues/1412) [#1441](https://github.com/oorabona/db-semantic-planner/issues/1441) [#1458](https://github.com/oorabona/db-semantic-planner/issues/1458) [#1460](https://github.com/oorabona/db-semantic-planner/issues/1460) [#1462](https://github.com/oorabona/db-semantic-planner/issues/1462) [#1463](https://github.com/oorabona/db-semantic-planner/issues/1463) [#1494](https://github.com/oorabona/db-semantic-planner/issues/1494) [#1499](https://github.com/oorabona/db-semantic-planner/issues/1499) [#1500](https://github.com/oorabona/db-semantic-planner/issues/1500) [#1501](https://github.com/oorabona/db-semantic-planner/issues/1501) [#1502](https://github.com/oorabona/db-semantic-planner/issues/1502) [#1505](https://github.com/oorabona/db-semantic-planner/issues/1505) [#1506](https://github.com/oorabona/db-semantic-planner/issues/1506) [#1507](https://github.com/oorabona/db-semantic-planner/issues/1507) [#1508](https://github.com/oorabona/db-semantic-planner/issues/1508) [#1509](https://github.com/oorabona/db-semantic-planner/issues/1509) [#1510](https://github.com/oorabona/db-semantic-planner/issues/1510) [#1511](https://github.com/oorabona/db-semantic-planner/issues/1511) [#1513](https://github.com/oorabona/db-semantic-planner/issues/1513) [#1517](https://github.com/oorabona/db-semantic-planner/issues/1517) [#1525](https://github.com/oorabona/db-semantic-planner/issues/1525) [#1526](https://github.com/oorabona/db-semantic-planner/issues/1526) [#1534](https://github.com/oorabona/db-semantic-planner/issues/1534) [#1535](https://github.com/oorabona/db-semantic-planner/issues/1535) [#1536](https://github.com/oorabona/db-semantic-planner/issues/1536) [#1537](https://github.com/oorabona/db-semantic-planner/issues/1537) [#1538](https://github.com/oorabona/db-semantic-planner/issues/1538) [#1539](https://github.com/oorabona/db-semantic-planner/issues/1539) [#1541](https://github.com/oorabona/db-semantic-planner/issues/1541) [#1543](https://github.com/oorabona/db-semantic-planner/issues/1543) [#1544](https://github.com/oorabona/db-semantic-planner/issues/1544) [#1546](https://github.com/oorabona/db-semantic-planner/issues/1546) [#1547](https://github.com/oorabona/db-semantic-planner/issues/1547) [#1551](https://github.com/oorabona/db-semantic-planner/issues/1551) [#1552](https://github.com/oorabona/db-semantic-planner/issues/1552) [#1553](https://github.com/oorabona/db-semantic-planner/issues/1553) [#1555](https://github.com/oorabona/db-semantic-planner/issues/1555) [#1556](https://github.com/oorabona/db-semantic-planner/issues/1556) [#1557](https://github.com/oorabona/db-semantic-planner/issues/1557) [#1558](https://github.com/oorabona/db-semantic-planner/issues/1558)
* **adapter-pgsql:** Preserve lookups for foreign keys retained by schema apply ([#1483](https://github.com/oorabona/db-semantic-planner/issues/1483)) ([2fb1678](https://github.com/oorabona/db-semantic-planner/commit/2fb16788ebcc899ca6b093e83198f4bbfc6d192f))
* **adapter-pgsql:** Preserve native array values in NQL bindings ([cea88c3](https://github.com/oorabona/db-semantic-planner/commit/cea88c30df26f43af252ba54d5db377426427162))
* **adapter-pgsql:** Preserve PostgreSQL array transport identity ([#1590](https://github.com/oorabona/db-semantic-planner/issues/1590)) ([aa8e052](https://github.com/oorabona/db-semantic-planner/commit/aa8e05249b92e756c8d839d56a07fd7697c70b17))
* **adapter-pgsql:** Preserve selected NQL write sources ([a2b4d0a](https://github.com/oorabona/db-semantic-planner/commit/a2b4d0adf59e19aa4a65d763c18eb4d47b150c4c))
* **adapter-pgsql:** Preserve transactions after cursor conversion errors ([#1443](https://github.com/oorabona/db-semantic-planner/issues/1443)) ([fe4ec15](https://github.com/oorabona/db-semantic-planner/commit/fe4ec152dd2dedb96b5871d2ab2c8226c8f39792))
* **adapter-pgsql:** Preserve undeclared PostgreSQL extensions by default ([b75cf9a](https://github.com/oorabona/db-semantic-planner/commit/b75cf9af4672fb97e7c7d136c4fd622198cf8b2c))
* **adapter-pgsql:** Require a persisted run handle for journal intents ([#1675](https://github.com/oorabona/db-semantic-planner/issues/1675)) ([a5b1679](https://github.com/oorabona/db-semantic-planner/commit/a5b16795cad0dbab6ed928edef895b7b592d376e)), closes [#1433](https://github.com/oorabona/db-semantic-planner/issues/1433)
* **adapter-pgsql:** Resolve PostgreSQL domain assignment binds ([88ab19a](https://github.com/oorabona/db-semantic-planner/commit/88ab19ab7802b1bb167a05012718b80b9eb19569)), closes [#1389](https://github.com/oorabona/db-semantic-planner/issues/1389) [#1341](https://github.com/oorabona/db-semantic-planner/issues/1341) [#1637](https://github.com/oorabona/db-semantic-planner/issues/1637) [#1638](https://github.com/oorabona/db-semantic-planner/issues/1638) [#1643](https://github.com/oorabona/db-semantic-planner/issues/1643)
* **adapter-pgsql:** Surface stale forward enum and identity drops ([e0e57c9](https://github.com/oorabona/db-semantic-planner/commit/e0e57c9faf31510ac03932093763a013659e5e81))
* **cli:** Preserve foreign keys in PostgreSQL schema exports ([bc11398](https://github.com/oorabona/db-semantic-planner/commit/bc11398a7d354519df0af5aa501e40d2e522424b))
* **core,cli:** Require reachable declared relation names ([47e6326](https://github.com/oorabona/db-semantic-planner/commit/47e6326a08dba55ecc0fcf6948e360e959296174)), closes [#1668](https://github.com/oorabona/db-semantic-planner/issues/1668) [#1602](https://github.com/oorabona/db-semantic-planner/issues/1602) [#1695](https://github.com/oorabona/db-semantic-planner/issues/1695)
* **core:** Classify invalid transition targets ([#1683](https://github.com/oorabona/db-semantic-planner/issues/1683)) ([bb9231d](https://github.com/oorabona/db-semantic-planner/commit/bb9231d4d66eebd99db6a7bbc6bb7cedee2db5bb)), closes [#402](https://github.com/oorabona/db-semantic-planner/issues/402)
* **core:** Expose bound dump values as params ([#1689](https://github.com/oorabona/db-semantic-planner/issues/1689)) ([fdf32e8](https://github.com/oorabona/db-semantic-planner/commit/fdf32e8767f2357710529c7c86d49a7a4bfddea2))
* **core:** Preserve the issuing context of composed queries ([#1472](https://github.com/oorabona/db-semantic-planner/issues/1472)) ([1c5e226](https://github.com/oorabona/db-semantic-planner/commit/1c5e2262f2816bbb887037861761006c8ccaac35)), closes [#1078](https://github.com/oorabona/db-semantic-planner/issues/1078) [#1388](https://github.com/oorabona/db-semantic-planner/issues/1388) [#963](https://github.com/oorabona/db-semantic-planner/issues/963) [#1134](https://github.com/oorabona/db-semantic-planner/issues/1134) [#1270](https://github.com/oorabona/db-semantic-planner/issues/1270) [#1378](https://github.com/oorabona/db-semantic-planner/issues/1378) [#1425](https://github.com/oorabona/db-semantic-planner/issues/1425) [#1442](https://github.com/oorabona/db-semantic-planner/issues/1442) [#1450](https://github.com/oorabona/db-semantic-planner/issues/1450) [#1451](https://github.com/oorabona/db-semantic-planner/issues/1451) [#1453](https://github.com/oorabona/db-semantic-planner/issues/1453) [#1454](https://github.com/oorabona/db-semantic-planner/issues/1454) [#1455](https://github.com/oorabona/db-semantic-planner/issues/1455) [#1456](https://github.com/oorabona/db-semantic-planner/issues/1456) [#1457](https://github.com/oorabona/db-semantic-planner/issues/1457) [#1461](https://github.com/oorabona/db-semantic-planner/issues/1461) [#1465](https://github.com/oorabona/db-semantic-planner/issues/1465) [#1466](https://github.com/oorabona/db-semantic-planner/issues/1466) [#1467](https://github.com/oorabona/db-semantic-planner/issues/1467) [#1468](https://github.com/oorabona/db-semantic-planner/issues/1468)
* **core:** Preserve the relation key pair in IN rewrites ([#1563](https://github.com/oorabona/db-semantic-planner/issues/1563)) ([9685bdc](https://github.com/oorabona/db-semantic-planner/commit/9685bdc47bba495c674dbac24e271df776416059))
* **core:** Refuse ambiguous manual join qualifiers ([#1595](https://github.com/oorabona/db-semantic-planner/issues/1595)) ([6d2b83b](https://github.com/oorabona/db-semantic-planner/commit/6d2b83baf33357fdb48ae23ece85f2d9427bbadc))
* **core:** Resume cursor pages from compiled order keys ([92e0ed9](https://github.com/oorabona/db-semantic-planner/commit/92e0ed98d299935d9506396be2b9e29e462213dc)), closes [#1131](https://github.com/oorabona/db-semantic-planner/issues/1131) [#1613](https://github.com/oorabona/db-semantic-planner/issues/1613)
* **core:** Type table map relations from declared cardinality ([a4d8d4c](https://github.com/oorabona/db-semantic-planner/commit/a4d8d4c81dd132ca7010a087bca355a2c2df7d35)), closes [#1315](https://github.com/oorabona/db-semantic-planner/issues/1315) [#621](https://github.com/oorabona/db-semantic-planner/issues/621) [#1672](https://github.com/oorabona/db-semantic-planner/issues/1672) [#1676](https://github.com/oorabona/db-semantic-planner/issues/1676)
* **core:** Validate structural predicate subquery bodies ([#1560](https://github.com/oorabona/db-semantic-planner/issues/1560)) ([f67d045](https://github.com/oorabona/db-semantic-planner/commit/f67d04564a249aa855f5314e256b88a6a421aa3e))


### Code Refactoring

* **core,adapter-pgsql:** Move SQL helper policy to the adapter ([#1709](https://github.com/oorabona/db-semantic-planner/issues/1709)) ([a722fff](https://github.com/oorabona/db-semantic-planner/commit/a722fff39f4c34a492bed409f28fc8a72958010b)), closes [#883](https://github.com/oorabona/db-semantic-planner/issues/883)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 11.0.0
    * @dbsp/types bumped to 10.0.0

## [12.0.1](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v12.0.0...adapter-pgsql-v12.0.1) (2026-12-15)


### Bug Fixes

* **adapter-pgsql:** Accept named event triggers for column removal ([0defb9d](https://github.com/oorabona/db-semantic-planner/commit/0defb9da715d16c7f12c3b74b9ebd3c069af507c))

## [12.0.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v11.1.1...adapter-pgsql-v12.0.0) (2026-12-15)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** PostgreSQL JSON assignments in values(), set() and doUpdate() reject Set, Map, WeakSet and WeakMap when inspection finds no serializer. A BEFORE trigger that rewrites the value or ON CONFLICT DO NOTHING that skips the row no longer makes such an assignment succeed. Pass [...value] for a Set and Object.fromEntries(value) or [...value] for a Map. Pass the original data as a plain JSON value for weak collections.
* **adapter-pgsql:** comparisons of numeric columns with JavaScript numbers are exact. Matches that relied on float8 rounding disappear. Round explicitly or declare a double-precision comparison when needed. For a real column, PostgreSQL binds the array as real. A JavaScript 0.1 matches a row stored as 0.1::real. Cast both operands to double precision to compare at that precision. Narrow inferred arrays reject out-of-range values. Filter such values or use an explicitly wider comparison type.
* **core:** Mixed value positions recognize expressions and builders by their library-issued identity. Plain parameter-shaped documents (`{ kind: 'param', value }`) and outer-reference-shaped documents (`{ kind: 'ref', column, outer: true }`) bind whole where the carrier accepts data. Use `param()` or `outerRef()` for expression behavior.
* **adapter-pgsql:** Direct NQL insert-from through the NQL tag or PostgreSQL NQL bundle compiler now maps source and target columns by their declared logical names. Use a binding with explicit column aliases for intentional positional copies.
* **adapter-pgsql:** With array_nulls=off, known array parameters whose SQL NULL elements would be stored as text now fail with 22P02. Editing input or published CompiledQuery parameters after compilation no longer changes the values sent at execution.
* **adapter-pgsql:** Native `json` columns receive exact authored text through these array writes. Expression indexes, CHECK constraints, triggers, and conflict detection observe the supplied text. Native `json` accepts escaped U+0000 unless an expression needs JSONB. An NQL program can still roll back on subsequent JSONB rematerialization. A mixed write to native `json` can fail with `54000` and write nothing when the binary envelope for a generated document exceeds PostgreSQL's JSONB size limit of about 256 MiB. Write that generated value in a separate batch with `dbType: 'pg_catalog.jsonb'` to retain the historical transport, and keep authored strings in the inferred batch to preserve their exact text. PostgreSQL's per-value rendering limits apply near 1 GiB. The textual envelope used for physical `text` can hit those limits before a direct assignment. Use explicit `pg_catalog.jsonb` for such a value. Unsupported inferred application scalars can fail at Bind (for example `22P02`) or assignment (`22023`). An implicit array mismatch can give `42804` at Parse. A shadowing application `jsonb` can give `42846` in the update projection or `22023` at assignment. Use an explicit schema-qualified `dbType` for the intended transport and declare the actual array and use VALUES or scalar SET for a database array. Record population can evaluate neighboring application domains and raise `23502`, `23514`, or a domain-function `42501`. Use explicit `pg_catalog.json` or `pg_catalog.jsonb` to bypass population. Qualify the table when a same-named type shadows its row type, including a table named `text`. Inferred arrays use unnamed statements. Split batches that exceed PostgreSQL's Bind message limit.
* **adapter-pgsql:** Physical table reads in conflict actions can now see the table when the source binding shares its name; the affected upsert updates one row where it previously updated zero. Native UUID ANY lists use pg_catalog.uuid[] instead of the application's uuid = text operator: canonical UUIDs now match where an application operator filtered them out, URNs fail with 22P02, and a true NULL in a negated list fails with 22P02 under array_nulls=off where the former comparison wrote a row. Opaque SQL fragments in scopes affected by the private name now fail compilation, including fragments that could read the public CTE name, opaque constants and unrelated opaque reads in those scopes; use a structured reference or read the source table directly.
* **adapter-pgsql:** the public convergePg refuses with invalid-options, before connecting, an options object carrying any own key outside ConvergePgOptions and ConvergePgCheckOptions. A typed caller passing a shared const or a spread that carries an extra key (a label, schema or dbCasing) used to have that key ignored. Migration: pass only mode, initialize, externalIndexes, steps and existingTableIndexes; the target schema and casing come from the physical model.
* **core:** A schema column that combines autoIncrement: true with an authored default now throws a validation error. PostgreSQL SERIAL pseudo-types also reject authored defaults during DDL generation.

### Features

* **adapter-pgsql:** Add session-ending transaction timeouts ([6dbbc48](https://github.com/oorabona/db-semantic-planner/commit/6dbbc480b34d8ffc675075b7004cdb15ed0f21cd)), closes [#445](https://github.com/oorabona/db-semantic-planner/issues/445)
* **adapter-pgsql:** Opt in to converging managed column removals ([#1396](https://github.com/oorabona/db-semantic-planner/issues/1396)) ([1779ffd](https://github.com/oorabona/db-semantic-planner/commit/1779ffdc498c24c33007d7dffc5394413f7fdf0d)), closes [#1390](https://github.com/oorabona/db-semantic-planner/issues/1390)


### Bug Fixes

* **adapter-pgsql:** Accept apply-or-check options in convergePg ([#1362](https://github.com/oorabona/db-semantic-planner/issues/1362)) ([2b5ab1a](https://github.com/oorabona/db-semantic-planner/commit/2b5ab1a312e43f7cf969b67cbe0e9b5284403e5c)), closes [#837](https://github.com/oorabona/db-semantic-planner/issues/837)
* **adapter-pgsql:** Apply default filters to NQL write sources ([6fd51e9](https://github.com/oorabona/db-semantic-planner/commit/6fd51e99d32e470888b893a7876b6550283824a4))
* **adapter-pgsql:** Guard known array parameter NULL elements ([#1397](https://github.com/oorabona/db-semantic-planner/issues/1397)) ([c2c2966](https://github.com/oorabona/db-semantic-planner/commit/c2c296608fda1f88a448e3423f720cc5d586603d))
* **adapter-pgsql:** Ignore implicit plpgsql during schema comparison ([#1365](https://github.com/oorabona/db-semantic-planner/issues/1365)) ([7e2f387](https://github.com/oorabona/db-semantic-planner/commit/7e2f387715dfd70d2bfd0747f4b0b8bf9ef62662)), closes [#453](https://github.com/oorabona/db-semantic-planner/issues/453)
* **adapter-pgsql:** Isolate bound NQL write sources ([#1395](https://github.com/oorabona/db-semantic-planner/issues/1395)) ([d736550](https://github.com/oorabona/db-semantic-planner/commit/d73655098aae9f6e690ca2e7befb39494fbdd6d9))
* **adapter-pgsql:** Keep full foreign-key indexes alongside partial indexes ([6a2b953](https://github.com/oorabona/db-semantic-planner/commit/6a2b953f3c4817a29765f1f8aa041055192a8da7)), closes [#309](https://github.com/oorabona/db-semantic-planner/issues/309)
* **adapter-pgsql:** Let PostgreSQL infer contextual parameter types ([5ed22b0](https://github.com/oorabona/db-semantic-planner/commit/5ed22b0b0fa6d9264bbe04e825d505f642404647))
* **adapter-pgsql:** Match direct NQL insert-from columns by name ([fdbc11d](https://github.com/oorabona/db-semantic-planner/commit/fdbc11d3e127968dc4f3fd7bd6165ad6c9534acc)), closes [#1345](https://github.com/oorabona/db-semantic-planner/issues/1345)
* **adapter-pgsql:** Preserve authored JSON in column-array writes ([3adaf0a](https://github.com/oorabona/db-semantic-planner/commit/3adaf0a930bf3221798044cef88bfbb2f1ca3533))
* **adapter-pgsql:** Preserve converge application callback errors ([#1361](https://github.com/oorabona/db-semantic-planner/issues/1361)) ([f185880](https://github.com/oorabona/db-semantic-planner/commit/f1858801a6a388a9e1499a97ac7844b0a0efa401)), closes [#856](https://github.com/oorabona/db-semantic-planner/issues/856)
* **adapter-pgsql:** Refuse convergePg options outside the published types ([#1358](https://github.com/oorabona/db-semantic-planner/issues/1358)) ([b771a08](https://github.com/oorabona/db-semantic-planner/commit/b771a086f40e158d8028422abdf5c711c7d9f411))
* **adapter-pgsql:** Refuse unsupported JSON collection binds by brand ([7117234](https://github.com/oorabona/db-semantic-planner/commit/7117234ea7a6c67c7f77b76a3d1258dd32721346))
* **adapter-pgsql:** Reject corrupted nulls in column arrays ([60e7da1](https://github.com/oorabona/db-semantic-planner/commit/60e7da1e8f54058f074a0843b154481d48803583))
* **core:** Recognize value expressions by issued identity ([ea86927](https://github.com/oorabona/db-semantic-planner/commit/ea869271674f24053167f128786c647bf89c772c))
* **core:** Reject authored defaults on auto-increment columns ([#1372](https://github.com/oorabona/db-semantic-planner/issues/1372)) ([4f528f1](https://github.com/oorabona/db-semantic-planner/commit/4f528f147149a4ae928e45567bcbf2fc57f1fa75)), closes [#610](https://github.com/oorabona/db-semantic-planner/issues/610)
* **core:** Reuse fluent read statements from owned snapshots ([#1376](https://github.com/oorabona/db-semantic-planner/issues/1376)) ([4502b2f](https://github.com/oorabona/db-semantic-planner/commit/4502b2fd2fa15d311f1a297914a40ddae3fe7c87))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 10.0.0
    * @dbsp/types bumped to 9.0.0

## [11.1.1](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v11.1.0...adapter-pgsql-v11.1.1) (2026-12-14)


### Bug Fixes

* **adapter-pgsql:** Allow converge to relax column nullability ([50206fb](https://github.com/oorabona/db-semantic-planner/commit/50206fb97f9d857c25c4618302460b95696a28eb))
* **adapter-pgsql:** Keep nullability changes within verified column bounds ([fe1cd7a](https://github.com/oorabona/db-semantic-planner/commit/fe1cd7a595e1d67d33eae7c55ba908bb1df72697))
* **core:** Reject duplicate batch output columns ([#1339](https://github.com/oorabona/db-semantic-planner/issues/1339)) ([cc0f504](https://github.com/oorabona/db-semantic-planner/commit/cc0f50434bb68b5c00e0d565cec47f7914f75d0f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 9.4.1

## [11.1.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v11.0.0...adapter-pgsql-v11.1.0) (2026-12-13)


### Features

* **core:** Add distinct and group by to recursive reads ([f87e133](https://github.com/oorabona/db-semantic-planner/commit/f87e133c9db773b595f3dcea817407d554f115cc))


### Bug Fixes

* **core:** Honor written aliases in join include filters ([f1fa6c9](https://github.com/oorabona/db-semantic-planner/commit/f1fa6c90993a4ba8be17e49ab61d4f3aa48870f9))
* **core:** Normalize predicate expressions in WHERE positions ([a99abb4](https://github.com/oorabona/db-semantic-planner/commit/a99abb4be8769cdfd2c1b10c90f545cdfef134df))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 9.4.0
    * @dbsp/types bumped to 8.3.1

## [11.0.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v10.2.0...adapter-pgsql-v11.0.0) (2026-12-04)


### ⚠ BREAKING CHANGES

* **adapter-pgsql,cli:** ChangeKind gains two values and these foreign-key states are no longer reported in sync.

### Features

* **adapter-pgsql,cli:** Compare live foreign keys with their catalogue facts ([#1254](https://github.com/oorabona/db-semantic-planner/issues/1254)) ([38b4b82](https://github.com/oorabona/db-semantic-planner/commit/38b4b82b967351bcdaf0f76cc12ec09b3db96bfa)), closes [#1244](https://github.com/oorabona/db-semantic-planner/issues/1244) [#1241](https://github.com/oorabona/db-semantic-planner/issues/1241)
* **adapter-pgsql:** Converge indexes and foreign keys on existing tables ([#1285](https://github.com/oorabona/db-semantic-planner/issues/1285)) ([d01a85d](https://github.com/oorabona/db-semantic-planner/commit/d01a85dd75a2194c5bd89c3488e498558fec145e))
* **adapter-pgsql:** Match returned insert rows to their inputs ([eb6401b](https://github.com/oorabona/db-semantic-planner/commit/eb6401b4b48bb3c8a65d907d8202ca91f719dfca))
* **adapter-pgsql:** Re-record a declared index after a concurrent reindex ([#1229](https://github.com/oorabona/db-semantic-planner/issues/1229)) ([487551a](https://github.com/oorabona/db-semantic-planner/commit/487551aa21402690a3f06db71f793a0190c69d7c)), closes [#1187](https://github.com/oorabona/db-semantic-planner/issues/1187)
* **core,adapter-pgsql:** End a withCte chain with an insert or upsert from a CTE ([#1246](https://github.com/oorabona/db-semantic-planner/issues/1246)) ([7d2fc02](https://github.com/oorabona/db-semantic-planner/commit/7d2fc02a3e7ea776a9e3cbc375dff2f6b41a48ff)), closes [#1212](https://github.com/oorabona/db-semantic-planner/issues/1212)
* **core,adapter-pgsql:** Insert and upsert from a batch of values ([#1231](https://github.com/oorabona/db-semantic-planner/issues/1231)) ([04872b8](https://github.com/oorabona/db-semantic-planner/commit/04872b8fce8eedb8b7c21d331c424e31d67c983c)), closes [#1189](https://github.com/oorabona/db-semantic-planner/issues/1189)
* **core:** Every executed read runs the query hooks ([#1274](https://github.com/oorabona/db-semantic-planner/issues/1274)) ([83dbbd6](https://github.com/oorabona/db-semantic-planner/commit/83dbbd654a2b438a8d33a4ec068f12123139c42e))
* **core:** Name a query as a CTE with withCte(name).as(query) ([#1227](https://github.com/oorabona/db-semantic-planner/issues/1227)) ([f94de4e](https://github.com/oorabona/db-semantic-planner/commit/f94de4ed6161be6f4e4f222662685278ca3d891b))
* **core:** Order, limit and offset a set operation ([#1287](https://github.com/oorabona/db-semantic-planner/issues/1287)) ([02aec3d](https://github.com/oorabona/db-semantic-planner/commit/02aec3d3e63bb2635e4bc105faac3a6945a30179))


### Bug Fixes

* **adapter-pgsql:** Apply a js read type where positional branches agree ([#1249](https://github.com/oorabona/db-semantic-planner/issues/1249)) ([2ce5e11](https://github.com/oorabona/db-semantic-planner/commit/2ce5e119cf2b628bd0936b07a570ff10d2f3b876)), closes [#352](https://github.com/oorabona/db-semantic-planner/issues/352)
* **adapter-pgsql:** Keep a composite batch cell in one column ([#1258](https://github.com/oorabona/db-semantic-planner/issues/1258)) ([b745956](https://github.com/oorabona/db-semantic-planner/commit/b7459562a45bc4322c0df4bf37d6906f529fa841))
* **adapter-pgsql:** Project an exprRef to a source column like the column ([#1222](https://github.com/oorabona/db-semantic-planner/issues/1222)) ([693102a](https://github.com/oorabona/db-semantic-planner/commit/693102a00d1a07d06dc924b440ad1fd5227a536e))
* **adapter-pgsql:** Read a CTE field selected by logical name at its source label ([#1213](https://github.com/oorabona/db-semantic-planner/issues/1213)) ([9c01599](https://github.com/oorabona/db-semantic-planner/commit/9c0159957945fd531ed1e4e0df04fc695a93bb32))
* **adapter-pgsql:** Refuse a declared length on a batch that feeds an insert ([#1281](https://github.com/oorabona/db-semantic-planner/issues/1281)) ([0b150b0](https://github.com/oorabona/db-semantic-planner/commit/0b150b02a4ea091bf450fab0b433341362a5d2f3))
* **adapter-pgsql:** Resolve a column qualifier to the aliased table ([#1234](https://github.com/oorabona/db-semantic-planner/issues/1234)) ([f7b19dd](https://github.com/oorabona/db-semantic-planner/commit/f7b19dd9a34bd034a7ef7a65599e1a68b29b9823)), closes [#1233](https://github.com/oorabona/db-semantic-planner/issues/1233)
* **core:** Preserve bigint cursor pagination keys ([#1216](https://github.com/oorabona/db-semantic-planner/issues/1216)) ([3bbc5ea](https://github.com/oorabona/db-semantic-planner/commit/3bbc5eae81dfbc2899a3438523ab4eba176baafa))


### Performance Improvements

* **adapter-pgsql:** Build result rows without a property definition per cell ([#1306](https://github.com/oorabona/db-semantic-planner/issues/1306)) ([726bb00](https://github.com/oorabona/db-semantic-planner/commit/726bb007e6e9a24d3eb13e3cdd12262f662142ee)), closes [#1305](https://github.com/oorabona/db-semantic-planner/issues/1305)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 9.3.0
    * @dbsp/types bumped to 8.3.0

## [10.2.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v10.1.0...adapter-pgsql-v10.2.0) (2026-11-30)


### Features

* **adapter-pgsql:** Add an opt-in duplicate match check to batchSet ([#1198](https://github.com/oorabona/db-semantic-planner/issues/1198)) ([4bc0cae](https://github.com/oorabona/db-semantic-planner/commit/4bc0caed707e785a1a81ad2ad5c7cde5ece85863)), closes [#1178](https://github.com/oorabona/db-semantic-planner/issues/1178)


### Bug Fixes

* **adapter-pgsql,cli:** Refuse a declared index with a hidden definition difference ([8279dde](https://github.com/oorabona/db-semantic-planner/commit/8279dde4cdea78ea95e2d91e25412bec250516b7)), closes [#1148](https://github.com/oorabona/db-semantic-planner/issues/1148)
* **adapter-pgsql:** Keep the PostgreSQL error when a ledger lock query fails ([df6527a](https://github.com/oorabona/db-semantic-planner/commit/df6527aadc4aa878975ed5c0e7d796fa1986d18d)), closes [#1202](https://github.com/oorabona/db-semantic-planner/issues/1202)
* **adapter-pgsql:** Rebind returned json values of a runtime binding as JSON text ([#1183](https://github.com/oorabona/db-semantic-planner/issues/1183)) ([5f979a7](https://github.com/oorabona/db-semantic-planner/commit/5f979a794cea61d071d047e2ad21ebba6a998746)), closes [#1171](https://github.com/oorabona/db-semantic-planner/issues/1171)
* **adapter-pgsql:** Rebind the columns the driver decoded from JSON ([#1207](https://github.com/oorabona/db-semantic-planner/issues/1207)) ([6e0e77c](https://github.com/oorabona/db-semantic-planner/commit/6e0e77c45481bb5fb52c4c67d33484b6d8dd171e)), closes [#1181](https://github.com/oorabona/db-semantic-planner/issues/1181)
* **adapter-pgsql:** Refuse an NQL statement whose bindings pass the parameter limit ([#1188](https://github.com/oorabona/db-semantic-planner/issues/1188)) ([46d2c6c](https://github.com/oorabona/db-semantic-planner/commit/46d2c6ca854dc1554631d0d5d94132c6ed2f68a6)), closes [#1156](https://github.com/oorabona/db-semantic-planner/issues/1156)
* **core,adapter-pgsql:** Plan default filters from one source classification ([#1199](https://github.com/oorabona/db-semantic-planner/issues/1199)) ([70ac66f](https://github.com/oorabona/db-semantic-planner/commit/70ac66f46b2c3dad76c906f0e4e1a6d554d6f79f))
* **core:** Plan an NQL final statement over the bindings it emits ([#1208](https://github.com/oorabona/db-semantic-planner/issues/1208)) ([a42f790](https://github.com/oorabona/db-semantic-planner/commit/a42f7905ca6f486ea10ba4ec56fd27762dfdc9c7))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 9.2.0
    * @dbsp/types bumped to 8.2.0

## [10.1.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v10.0.0...adapter-pgsql-v10.1.0) (2026-11-29)


### Features

* **adapter-pgsql,cli,core,types:** Converge records and drops the indexes it manages ([5a27f80](https://github.com/oorabona/db-semantic-planner/commit/5a27f804b438b626d1cdcd578a5fb8fb2f1a7f5d)), closes [#1128](https://github.com/oorabona/db-semantic-planner/issues/1128)


### Bug Fixes

* **adapter-pgsql,core,nql:** Batch cells store what set() stores; no empty DO UPDATE SET ([#1155](https://github.com/oorabona/db-semantic-planner/issues/1155)) ([a24afdc](https://github.com/oorabona/db-semantic-planner/commit/a24afdcad5e6a7db7d0720bfb620f0169933ba9a)), closes [#1089](https://github.com/oorabona/db-semantic-planner/issues/1089) [#1096](https://github.com/oorabona/db-semantic-planner/issues/1096) [#1101](https://github.com/oorabona/db-semantic-planner/issues/1101) [#1042](https://github.com/oorabona/db-semantic-planner/issues/1042) [#1025](https://github.com/oorabona/db-semantic-planner/issues/1025)
* **adapter-pgsql:** Bind a JavaScript array in a json column as its JSON text ([#1175](https://github.com/oorabona/db-semantic-planner/issues/1175)) ([944e0b6](https://github.com/oorabona/db-semantic-planner/commit/944e0b6269032069cf156e5617c2c6f094ae401d)), closes [#1135](https://github.com/oorabona/db-semantic-planner/issues/1135) [#1130](https://github.com/oorabona/db-semantic-planner/issues/1130)
* **adapter-pgsql:** Insert from a binding inserts the binding's columns ([#1169](https://github.com/oorabona/db-semantic-planner/issues/1169)) ([fbca02c](https://github.com/oorabona/db-semantic-planner/commit/fbca02cd2c2506ba3b89a43ed97902d8b1e9af5d)), closes [#1139](https://github.com/oorabona/db-semantic-planner/issues/1139)
* **adapter-pgsql:** Refuse a batchSet whose rows repeat a match key ([#1165](https://github.com/oorabona/db-semantic-planner/issues/1165)) ([60aee44](https://github.com/oorabona/db-semantic-planner/commit/60aee44b57673f5af2d6010cbbca1494f40b2128)), closes [#1136](https://github.com/oorabona/db-semantic-planner/issues/1136)
* **adapter-pgsql:** Refuse ON CONFLICT DO UPDATE without a conflict target ([#1167](https://github.com/oorabona/db-semantic-planner/issues/1167)) ([bc041ed](https://github.com/oorabona/db-semantic-planner/commit/bc041edb2159f83be4b5c663311d4effcbeb5317)), closes [#1137](https://github.com/oorabona/db-semantic-planner/issues/1137)
* **core,adapter-pgsql:** Refuse or compile six silent-loss paths ([#1164](https://github.com/oorabona/db-semantic-planner/issues/1164)) ([2878adf](https://github.com/oorabona/db-semantic-planner/commit/2878adf525bd78d1c4bec2885fda85acd57d770e)), closes [#1093](https://github.com/oorabona/db-semantic-planner/issues/1093) [#1084](https://github.com/oorabona/db-semantic-planner/issues/1084) [#1075](https://github.com/oorabona/db-semantic-planner/issues/1075) [#1095](https://github.com/oorabona/db-semantic-planner/issues/1095) [#1009](https://github.com/oorabona/db-semantic-planner/issues/1009) [#1044](https://github.com/oorabona/db-semantic-planner/issues/1044) [#1145](https://github.com/oorabona/db-semantic-planner/issues/1145) [#1166](https://github.com/oorabona/db-semantic-planner/issues/1166)
* **core:** Execute beforeMutation data and guard hooks per async chain ([#1149](https://github.com/oorabona/db-semantic-planner/issues/1149)) ([0e6f8b2](https://github.com/oorabona/db-semantic-planner/commit/0e6f8b2d5c8dd9bd4cc8a29d9ec82c2277773510)), closes [#636](https://github.com/oorabona/db-semantic-planner/issues/636) [#637](https://github.com/oorabona/db-semantic-planner/issues/637) [#648](https://github.com/oorabona/db-semantic-planner/issues/648)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 9.1.0
    * @dbsp/types bumped to 8.1.0

## [10.0.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v9.0.0...adapter-pgsql-v10.0.0) (2026-11-28)


### ⚠ BREAKING CHANGES

* **adapter-pgsql,core:** @dbsp/adapter-pgsql no longer exports compileUpdate, compileDelete, compileUpsert, buildOnConflictClause, compileMutation, conditionalUpdate, excludedRef, UpdateConfig, DeleteConfig, UpsertConfig, ConflictTarget, ConflictAction, WhereDispatcher or WhereHandler, and CompilerContext has no createWhereDispatcher member. compileRecursive refuses a recursive report whose start.where core did not resolve.
* **core:** SelectExecution.localConditions is removed from @dbsp/types; bodies on query-local sources use core's aliases and refuse a root outerRef() beside them.
* **adapter-pgsql:** bm25Search is no longer exported from @dbsp/adapter-pgsql; use fullTextSearch from @dbsp/core. A number[] vector is bound as its pgvector text instead of as an array, and a vector array holding anything but finite numbers is refused.
* **core,adapter-pgsql:** an expression object in a typed function intent's arguments is refused instead of bound or compiled; the extension helpers compile an expression query or vector instead of binding it, and refuse non-string table and field names and null or object column arguments.
* **core:** resolve a typed ref inside a body from its origin range ([#1117](https://github.com/oorabona/db-semantic-planner/issues/1117))

### Features

* **adapter-pgsql,core:** Delete the shared legacy WHERE lowering ([#1127](https://github.com/oorabona/db-semantic-planner/issues/1127)) ([048931f](https://github.com/oorabona/db-semantic-planner/commit/048931fba3267d9022773287de4e0b1d8b343530))
* **adapter-pgsql:** Remove bm25Search, bind a number[] vector as pgvector text ([#1124](https://github.com/oorabona/db-semantic-planner/issues/1124)) ([909962b](https://github.com/oorabona/db-semantic-planner/commit/909962b082c5c08ca6a5606a04bc5aa6f4a29da6)), closes [#1119](https://github.com/oorabona/db-semantic-planner/issues/1119) [#1120](https://github.com/oorabona/db-semantic-planner/issues/1120)
* **core,adapter-pgsql:** Refuse expression objects in typed function args, coerce extension leaves ([#1122](https://github.com/oorabona/db-semantic-planner/issues/1122)) ([42e0564](https://github.com/oorabona/db-semantic-planner/commit/42e0564bae81596265cd4ec300dae1e3eea5c52f)), closes [#1116](https://github.com/oorabona/db-semantic-planner/issues/1116) [#1082](https://github.com/oorabona/db-semantic-planner/issues/1082)
* **core:** Plan a scalar body on a query-local source as a nested select ([#1125](https://github.com/oorabona/db-semantic-planner/issues/1125)) ([71ed4ab](https://github.com/oorabona/db-semantic-planner/commit/71ed4ab94b12590c4c77573a0fd391fa39bce021))
* **core:** Resolve a typed ref inside a body from its origin range ([#1117](https://github.com/oorabona/db-semantic-planner/issues/1117)) ([a241394](https://github.com/oorabona/db-semantic-planner/commit/a2413944492b98db93d2c35421150f7f04c2e4c6)), closes [#1014](https://github.com/oorabona/db-semantic-planner/issues/1014)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 9.0.0
    * @dbsp/types bumped to 8.0.0

## [9.0.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v8.1.0...adapter-pgsql-v9.0.0) (2026-11-27)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** @dbsp/adapter-pgsql/internal no longer exports compilePlan, PlanCompiler, SimplifiedPlanReport, PlanDecision, CompiledResult, CompilerOptions or the join-decision types and guards. adapter.compile refuses an NQL bundle whose plan was not planned by this loaded copy, and the unplanned-report message no longer mentions compilePlan.
* **adapter-pgsql:** compile, compileSelectExpression, compileInsert, compileInsertFrom, compileUpdate, compileBatchUpdate, compileDelete, compileUpsert, compileUpsertFrom, compileCteQuery and compile() on an NQL bundle throw "PgAdapter compilation requires a ModelIR; pass { model } to the adapter or to the compile options." when neither the adapter nor the compile options carry a ModelIR.
* **core:** expression and param() arguments of fullTextSearch, the range helpers and their bounds are compiled instead of bound as objects. A range value compiles to the column's range constructor and is refused on a column without a declared range type. subquery(t).count(null) is refused. Raw CTE columns/orderBy refuse a ColumnRef, null and a subquery. compileSelectExpression emits the intent's alias. The resolved range condition value gains a rangeConstructor variant.

### Features

* **adapter-pgsql:** Compile only plans built from a planned report ([#1113](https://github.com/oorabona/db-semantic-planner/issues/1113)) ([c01f7a5](https://github.com/oorabona/db-semantic-planner/commit/c01f7a546b823f52cd5ddb44bb025b7b11b5d1c6))
* **adapter-pgsql:** Refuse compilation without a model ([#1108](https://github.com/oorabona/db-semantic-planner/issues/1108)) ([c532395](https://github.com/oorabona/db-semantic-planner/commit/c5323951d5206daeefe5d7fd3018e498d3adf4fc))
* **core:** Coerce the leaves of the composite helpers ([#1100](https://github.com/oorabona/db-semantic-planner/issues/1100)) ([1850078](https://github.com/oorabona/db-semantic-planner/commit/18500787688369e1df8291770607d2f138d2e093)), closes [#1047](https://github.com/oorabona/db-semantic-planner/issues/1047)
* **core:** Compile expression values in set, values, doUpdate and batchSet set ([#1099](https://github.com/oorabona/db-semantic-planner/issues/1099)) ([24046b9](https://github.com/oorabona/db-semantic-planner/commit/24046b992d9b0711bfdf7a5b315d494232a712b2)), closes [#1038](https://github.com/oorabona/db-semantic-planner/issues/1038) [#1048](https://github.com/oorabona/db-semantic-planner/issues/1048)
* **core:** Raise not-yet refusals as NotYetSupportedError ([#1102](https://github.com/oorabona/db-semantic-planner/issues/1102)) ([92d0a39](https://github.com/oorabona/db-semantic-planner/commit/92d0a39259d28cb6d117ef6d6bf18d124beec742)), closes [#1027](https://github.com/oorabona/db-semantic-planner/issues/1027)
* **core:** Resolve selectExpression through core's condition resolver ([#1110](https://github.com/oorabona/db-semantic-planner/issues/1110)) ([0487dcb](https://github.com/oorabona/db-semantic-planner/commit/0487dcbd749d4919650b214aef512b9aa72cac07)), closes [#1002](https://github.com/oorabona/db-semantic-planner/issues/1002) [#1104](https://github.com/oorabona/db-semantic-planner/issues/1104)
* **core:** Turn query builders into subquery leaves that keep their filter policy ([#1098](https://github.com/oorabona/db-semantic-planner/issues/1098)) ([4cdbc2a](https://github.com/oorabona/db-semantic-planner/commit/4cdbc2a2ec632488867f589ff2a0c7750580483c)), closes [#1053](https://github.com/oorabona/db-semantic-planner/issues/1053) [#1034](https://github.com/oorabona/db-semantic-planner/issues/1034) [#1035](https://github.com/oorabona/db-semantic-planner/issues/1035) [#994](https://github.com/oorabona/db-semantic-planner/issues/994) [#1068](https://github.com/oorabona/db-semantic-planner/issues/1068)


### Bug Fixes

* **core:** Resolve every HAVING, CASE WHEN and FILTER condition root through core ([#1097](https://github.com/oorabona/db-semantic-planner/issues/1097)) ([9b4f1d0](https://github.com/oorabona/db-semantic-planner/commit/9b4f1d04e5e4ba967ed00e333d2afbbb301313e8)), closes [#1003](https://github.com/oorabona/db-semantic-planner/issues/1003) [#1037](https://github.com/oorabona/db-semantic-planner/issues/1037)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 8.0.0
    * @dbsp/types bumped to 7.0.0

## [8.1.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v8.0.0...adapter-pgsql-v8.1.0) (2026-11-27)


### Features

* **core:** Accept ColumnRef leaves in ordering, grouping, aggregate and window positions ([#1076](https://github.com/oorabona/db-semantic-planner/issues/1076)) ([0b82340](https://github.com/oorabona/db-semantic-planner/commit/0b82340d4d389a89c3e1d4621513b1f841b5dac3)), closes [#1032](https://github.com/oorabona/db-semantic-planner/issues/1032) [#1045](https://github.com/oorabona/db-semantic-planner/issues/1045)
* **core:** Route filter operands through the value and reference leaf rules ([#1067](https://github.com/oorabona/db-semantic-planner/issues/1067)) ([c4b2afa](https://github.com/oorabona/db-semantic-planner/commit/c4b2afa972a938e5f6ba2ea7dfadba1cf92eec43)), closes [#1045](https://github.com/oorabona/db-semantic-planner/issues/1045) [#1033](https://github.com/oorabona/db-semantic-planner/issues/1033) [#624](https://github.com/oorabona/db-semantic-planner/issues/624) [#1011](https://github.com/oorabona/db-semantic-planner/issues/1011) [#956](https://github.com/oorabona/db-semantic-planner/issues/956)


### Bug Fixes

* **core:** Combine successive where() calls with AND on mutations, subqueries and raw CTEs ([#1070](https://github.com/oorabona/db-semantic-planner/issues/1070)) ([9f206a8](https://github.com/oorabona/db-semantic-planner/commit/9f206a8986511455f608e3b582af31dc56a0237e)), closes [#1063](https://github.com/oorabona/db-semantic-planner/issues/1063) [#1028](https://github.com/oorabona/db-semantic-planner/issues/1028)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 7.1.0

## [8.0.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v7.3.0...adapter-pgsql-v8.0.0) (2026-11-20)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** createLeafCompileFn, LeafCompileFn and the module-level compileSetOperation are removed; use adapter.compileSetOperation(intent, model, options). A multi-statement NQL program dump keeps each statement in sequence, and its top-level sql and params are the last statement's. Composed SQL changes form (parentheses, CTE layout, CAST parameter casts).

### Features

* **core:** Coerce expression-constructor arguments through one reference rule ([#1054](https://github.com/oorabona/db-semantic-planner/issues/1054)) ([003bdfa](https://github.com/oorabona/db-semantic-planner/commit/003bdfa8770f7e5aa87fbd490d11f6c9f5a0021e))


### Bug Fixes

* **adapter-pgsql:** Compile each statement into one AST ([#1059](https://github.com/oorabona/db-semantic-planner/issues/1059)) ([704c384](https://github.com/oorabona/db-semantic-planner/commit/704c38430b8727c77b6c0f422351e8aeffcef9ae))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 7.0.0
    * @dbsp/types bumped to 6.4.0

## [7.3.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v7.2.0...adapter-pgsql-v7.3.0) (2026-11-19)


### Features

* **core:** Resolve scalar subquery bodies as nested selects ([#1041](https://github.com/oorabona/db-semantic-planner/issues/1041)) ([5af94ed](https://github.com/oorabona/db-semantic-planner/commit/5af94ed7e558c9dc2069a42508367fe222c32263))


### Bug Fixes

* **adapter-pgsql:** Resolve batchSet guards and insert/upsert-from WHERE through core ([#1023](https://github.com/oorabona/db-semantic-planner/issues/1023)) ([d41cfeb](https://github.com/oorabona/db-semantic-planner/commit/d41cfeb07cb0d551a8df053f7b882ce9e663a59f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 6.3.0
    * @dbsp/types bumped to 6.3.0

## [7.2.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v7.1.3...adapter-pgsql-v7.2.0) (2026-11-19)


### Features

* **core:** Resolve HAVING field references per occurrence ([#1005](https://github.com/oorabona/db-semantic-planner/issues/1005)) ([#1020](https://github.com/oorabona/db-semantic-planner/issues/1020)) ([a89fba4](https://github.com/oorabona/db-semantic-planner/commit/a89fba48a4ea589754b7a5c869969f19acc4db64)), closes [#1004](https://github.com/oorabona/db-semantic-planner/issues/1004)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 6.2.0
    * @dbsp/types bumped to 6.2.0

## [7.1.3](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v7.1.2...adapter-pgsql-v7.1.3) (2026-11-19)


### Bug Fixes

* **core:** A typed ColumnRef addresses the range its table or relation binds ([#993](https://github.com/oorabona/db-semantic-planner/issues/993)) ([9ac0704](https://github.com/oorabona/db-semantic-planner/commit/9ac0704447794a11c51cc0c7a2d025203582a333)), closes [#991](https://github.com/oorabona/db-semantic-planner/issues/991)
* **core:** Columns() keeps string columns beside builder aggregates and refuses expressions ([#1015](https://github.com/oorabona/db-semantic-planner/issues/1015)) ([#1016](https://github.com/oorabona/db-semantic-planner/issues/1016)) ([96df131](https://github.com/oorabona/db-semantic-planner/commit/96df1314cf93adb86c90cbbbe2f13a0edea2129e))
* **core:** Resolve HAVING, CASE WHEN and aggregate FILTER conditions through core ([#1006](https://github.com/oorabona/db-semantic-planner/issues/1006)) ([152cd26](https://github.com/oorabona/db-semantic-planner/commit/152cd260e9138b8b0ab4972f991cab669ae7c05b))
* **core:** Resolve recursive start.where through core ([#1012](https://github.com/oorabona/db-semantic-planner/issues/1012)) ([a015bae](https://github.com/oorabona/db-semantic-planner/commit/a015bae091e590cc7ad2792f351e8a6797b82328)), closes [#891](https://github.com/oorabona/db-semantic-planner/issues/891)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 6.1.2
    * @dbsp/types bumped to 6.1.1

## [7.1.2](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v7.1.1...adapter-pgsql-v7.1.2) (2026-11-16)


### Bug Fixes

* **adapter-pgsql:** Resolve mutation WHERE through the root resolver ([#997](https://github.com/oorabona/db-semantic-planner/issues/997)) ([baffe00](https://github.com/oorabona/db-semantic-planner/commit/baffe001f650b64742aaa0673421c3197f2a9d53)), closes [#891](https://github.com/oorabona/db-semantic-planner/issues/891)
* **core:** SelectExpression bodies and nested builders keep their read policy ([#995](https://github.com/oorabona/db-semantic-planner/issues/995)) ([c233189](https://github.com/oorabona/db-semantic-planner/commit/c233189892fdfeb080d771c3b16b6f85ceb629a3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 6.1.1

## [7.1.1](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v7.1.0...adapter-pgsql-v7.1.1) (2026-11-15)


### Bug Fixes

* **adapter-pgsql:** Resolve a qualified aggOrderBy field through the query scope ([#987](https://github.com/oorabona/db-semantic-planner/issues/987)) ([89e4e50](https://github.com/oorabona/db-semantic-planner/commit/89e4e50f72aecc8f10504d198b858f19e5a98b3e)), closes [#986](https://github.com/oorabona/db-semantic-planner/issues/986)
* **adapter-pgsql:** Resolve qualified window fields through the query scope ([#990](https://github.com/oorabona/db-semantic-planner/issues/990)) ([6ffe5f8](https://github.com/oorabona/db-semantic-planner/commit/6ffe5f82c0a34327782f15be02e243302a69aaa7))

## [7.1.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v7.0.0...adapter-pgsql-v7.1.0) (2026-11-13)


### Features

* **core:** Join a dotted relation path with one range per hop ([#984](https://github.com/oorabona/db-semantic-planner/issues/984)) ([c34a3ee](https://github.com/oorabona/db-semantic-planner/commit/c34a3ee732516d090fa7425e4409419b9973b099))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 6.1.0
    * @dbsp/types bumped to 6.1.0

## [7.0.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v6.0.0...adapter-pgsql-v7.0.0) (2026-10-06)


### ⚠ BREAKING CHANGES

* **core:** included rows, joined tables, relation predicates, subqueries, recursive walks and NQL reads now honour schema default filters.
* **core:** include-where and mixed-strategy refusals surface at plan(), and a nested include's unqualified outerRef() binds its parent, not the root.
* **core:** a recursive relation predicate in a join ON condition now refuses instead of compiling a plain EXISTS, a qualifier naming a later join refuses, and ON refusals surface at plan().
* **adapter-pgsql:** internal decision compiler and in-process rule for every select condition ([#952](https://github.com/oorabona/db-semantic-planner/issues/952))
* **core:** the root where compiles from a typed resolved condition tree planned once ([#949](https://github.com/oorabona/db-semantic-planner/issues/949))
* **core:** explicit joins resolve at plan() and compile from their resolved ranges ([#947](https://github.com/oorabona/db-semantic-planner/issues/947))
* **core:** relation predicates always compile as exists; the filter join is removed ([#946](https://github.com/oorabona/db-semantic-planner/issues/946))
* **core:** relations in a model resolve keys from their declaration or the referenced primary key ([#945](https://github.com/oorabona/db-semantic-planner/issues/945))
* **adapter-pgsql:** includes compile from resolved include nodes planned once ([#944](https://github.com/oorabona/db-semantic-planner/issues/944))
* **core:** schema() declares many-to-many relations; relation paths resolve from declared keys ([#940](https://github.com/oorabona/db-semantic-planner/issues/940))
* **adapter-pgsql:** recursive includes walk the tree per root row ([#937](https://github.com/oorabona/db-semantic-planner/issues/937))
* **core:** plan() and adapter.compile() apply one set of include rules ([#934](https://github.com/oorabona/db-semantic-planner/issues/934))
* **adapter-pgsql:** having, case when and select subquery bodies use the one compiler ([#932](https://github.com/oorabona/db-semantic-planner/issues/932))
* **core:** orm.nql plans with dialect capabilities and returns the requested nested or flat output ([#930](https://github.com/oorabona/db-semantic-planner/issues/930))
* **adapter-pgsql:** join includes return data instead of the primary key only, and to-many join includes are refused; use exists() to filter roots and .join() for a flat relational join.
* **adapter-pgsql:** subquery bodies compile through the one condition compiler ([#926](https://github.com/oorabona/db-semantic-planner/issues/926))
* **core:** expression, predicate and ref brands are non-enumerable Symbol.for properties ([#924](https://github.com/oorabona/db-semantic-planner/issues/924))
* **adapter-pgsql:** requested relation names at every depth, enumerated jsonb_build_object payloads, relation.column flat labels, and model-free compilation refused when the report cannot establish keys or read types.
* **adapter-pgsql:** root WHERE and relation predicates compile through the one compiler ([#921](https://github.com/oorabona/db-semantic-planner/issues/921))
* **adapter-pgsql:** an upsert inserts its values() row and applies doUpdate(set) only on conflict ([#919](https://github.com/oorabona/db-semantic-planner/issues/919))
* **adapter-pgsql:** a literal null comparison compiles to IS NULL in every position ([#916](https://github.com/oorabona/db-semantic-planner/issues/916))
* **core:** include ordering accepts field orderings only (IncludeOrderByIntent); strategy conflicts and unsupported include options are refused instead of ignored.
* **core:** the subquery include strategy is removed. IncludeStrategy no longer has 'subquery'; SubqueryIncludeInfo, CompileResultWithIncludes, PgAdapter.compileSubqueryInclude and ResultHydrator.hydrateIncludes are removed. 'subquery' as a default, per-include strategy or plan decision is refused, and a recursive include on a dialect without recursive CTEs is refused. SQL subqueries are unchanged.
* **core:** names used only by adapters and the CLI are importable from @dbsp/core/internal and @dbsp/types/internal, no longer from the roots, and root exports no consumer referenced are removed.
* **adapter-pgsql:** createPgsqlAdapter is createPgAdapter, createPgsqlCompileOnlyAdapter is createPgCompileOnlyAdapter, PgsqlAdapter is PgAdapter, comparePgsqlDatabaseSchema is comparePgDatabaseSchema, the Pgsql*Error classes are Pg*Error, RollbackOnlyPgsqlScope is PgRollbackOnlyScope and derivePostgresqlCapabilitiesForVersion is derivePgCapabilitiesForVersion. The full table is in PR #897.
* **adapter-pgsql:** result keys follow the declared logical name, with no camel/snake inference; an undeclared table, column or ON CONFLICT ON CONSTRAINT name refuses compilation; compiling without a model works only under dbCasing 'preserve'; recursive edgeTable takes the logical table name; alias and CTE SQL text changes under non-preserve casing; NamingPlugin no longer serves query compilation.

### Features

* **adapter-pgsql:** A join include carries the related row with a private presence marker ([#928](https://github.com/oorabona/db-semantic-planner/issues/928)) ([88a9e69](https://github.com/oorabona/db-semantic-planner/commit/88a9e692cac376374eb54b6f957a3d113f574828))
* **adapter-pgsql:** Include payload keys resolve once, before SQL and hydration ([#922](https://github.com/oorabona/db-semantic-planner/issues/922)) ([59a85e9](https://github.com/oorabona/db-semantic-planner/commit/59a85e9265737ead76b4dd45973bc3c0616a7d87)), closes [#907](https://github.com/oorabona/db-semantic-planner/issues/907)
* **adapter-pgsql:** Internal decision compiler and in-process rule for every select condition ([#952](https://github.com/oorabona/db-semantic-planner/issues/952)) ([c050a01](https://github.com/oorabona/db-semantic-planner/commit/c050a015eb75f203fe66a17b3a9022092da267c4)), closes [#891](https://github.com/oorabona/db-semantic-planner/issues/891)
* **adapter-pgsql:** Query compilation resolves names through the physical model ([#875](https://github.com/oorabona/db-semantic-planner/issues/875)) ([1b3c383](https://github.com/oorabona/db-semantic-planner/commit/1b3c3838d1d88698ca2759b5c5995e3cddacc86f))
* **core:** Default filters apply to every table scan of a read ([#964](https://github.com/oorabona/db-semantic-planner/issues/964)) ([c4de280](https://github.com/oorabona/db-semantic-planner/commit/c4de280cedd088be22574823f7f892bf1afaf120))
* **core:** Explicit joins resolve at plan() and compile from their resolved ranges ([#947](https://github.com/oorabona/db-semantic-planner/issues/947)) ([7dd3a6b](https://github.com/oorabona/db-semantic-planner/commit/7dd3a6bae996842027881d736fd50abe67bbb9ab)), closes [#891](https://github.com/oorabona/db-semantic-planner/issues/891)
* **core:** Include limit, orderBy and select are honoured or refused per strategy, with one strategy precedence ([#912](https://github.com/oorabona/db-semantic-planner/issues/912)) ([e30dd38](https://github.com/oorabona/db-semantic-planner/commit/e30dd38249248a78211aad11327db2d9496d12bd))
* **core:** Include where resolves at plan() and compiles from the typed condition union ([#960](https://github.com/oorabona/db-semantic-planner/issues/960)) ([64d30f2](https://github.com/oorabona/db-semantic-planner/commit/64d30f21381f03a6afd0613b9e32fe8a3835941f))
* **core:** Join on conditions resolve at plan() and compile from the typed condition union ([#955](https://github.com/oorabona/db-semantic-planner/issues/955)) ([ac6f64b](https://github.com/oorabona/db-semantic-planner/commit/ac6f64bbf94c43dc9faffa263282e02c1cfe1287))
* **core:** Relation predicates always compile as exists; the filter join is removed ([#946](https://github.com/oorabona/db-semantic-planner/issues/946)) ([2a10ef0](https://github.com/oorabona/db-semantic-planner/commit/2a10ef0a535e17eb834556708effc3e37bb65939)), closes [#891](https://github.com/oorabona/db-semantic-planner/issues/891)
* **core:** Schema() declares many-to-many relations; relation paths resolve from declared keys ([#940](https://github.com/oorabona/db-semantic-planner/issues/940)) ([55f76aa](https://github.com/oorabona/db-semantic-planner/commit/55f76aa4fbad117ba63a1140f9eec1c0830b15fa)), closes [#936](https://github.com/oorabona/db-semantic-planner/issues/936) [#787](https://github.com/oorabona/db-semantic-planner/issues/787)
* **core:** The root where compiles from a typed resolved condition tree planned once ([#949](https://github.com/oorabona/db-semantic-planner/issues/949)) ([af3dc90](https://github.com/oorabona/db-semantic-planner/commit/af3dc907cb4847c3be0248a32f3ba779c93ad38f)), closes [#891](https://github.com/oorabona/db-semantic-planner/issues/891)


### Bug Fixes

* **adapter-pgsql:** A literal null comparison compiles to IS NULL in every position ([#916](https://github.com/oorabona/db-semantic-planner/issues/916)) ([cdaa694](https://github.com/oorabona/db-semantic-planner/commit/cdaa694c8cda2eccff6791a691c411535eaa007f))
* **adapter-pgsql:** A relation predicate's include refuses a many-to-many relation ([#941](https://github.com/oorabona/db-semantic-planner/issues/941)) ([6f6d333](https://github.com/oorabona/db-semantic-planner/commit/6f6d333503fcecb7978609324158cc9f62fd0d3f)), closes [#939](https://github.com/oorabona/db-semantic-planner/issues/939)
* **adapter-pgsql:** Aggregate FILTER compiles through the one condition compiler ([#904](https://github.com/oorabona/db-semantic-planner/issues/904)) ([cda597f](https://github.com/oorabona/db-semantic-planner/commit/cda597f9d7f862014fe6df01916f23834fcfb59d)), closes [#296](https://github.com/oorabona/db-semantic-planner/issues/296)
* **adapter-pgsql:** An upsert inserts its values() row and applies doUpdate(set) only on conflict ([#919](https://github.com/oorabona/db-semantic-planner/issues/919)) ([3712f76](https://github.com/oorabona/db-semantic-planner/commit/3712f76543259587d18177785c29d0a8a13037e2)), closes [#914](https://github.com/oorabona/db-semantic-planner/issues/914)
* **adapter-pgsql:** Batch mutations write what each row carries ([#890](https://github.com/oorabona/db-semantic-planner/issues/890)) ([1ff4fb1](https://github.com/oorabona/db-semantic-planner/commit/1ff4fb15e0cfcc5ce7448a2d792d80d02289d16a)), closes [#646](https://github.com/oorabona/db-semantic-planner/issues/646) [#649](https://github.com/oorabona/db-semantic-planner/issues/649) [#650](https://github.com/oorabona/db-semantic-planner/issues/650) [#878](https://github.com/oorabona/db-semantic-planner/issues/878) [#889](https://github.com/oorabona/db-semantic-planner/issues/889)
* **adapter-pgsql:** Empty condition groups are constants on every path ([#896](https://github.com/oorabona/db-semantic-planner/issues/896)) ([9b0e401](https://github.com/oorabona/db-semantic-planner/commit/9b0e401e75d52449dfc06543308090728582ac81)), closes [#888](https://github.com/oorabona/db-semantic-planner/issues/888)
* **adapter-pgsql:** Expression text is physical SQL; generated policies put AS before FOR ([#882](https://github.com/oorabona/db-semantic-planner/issues/882)) ([c2f6aa6](https://github.com/oorabona/db-semantic-planner/commit/c2f6aa6cbb06ef669887815ac9f50ef3f6119126)), closes [#318](https://github.com/oorabona/db-semantic-planner/issues/318)
* **adapter-pgsql:** Mutation relation guards correlate on the relation's declared keys ([#959](https://github.com/oorabona/db-semantic-planner/issues/959)) ([b67790c](https://github.com/oorabona/db-semantic-planner/commit/b67790cce57a8583ab744be3a1422297c8a88ed1))
* **adapter-pgsql:** Qualified outerRef resolves every emitted range and refuses ambiguity ([#931](https://github.com/oorabona/db-semantic-planner/issues/931)) ([e4eb17e](https://github.com/oorabona/db-semantic-planner/commit/e4eb17e61c7fb2d20900a1e22d0038ad4b620c7a))
* **adapter-pgsql:** Recursive includes walk the tree per root row ([#937](https://github.com/oorabona/db-semantic-planner/issues/937)) ([ec596b0](https://github.com/oorabona/db-semantic-planner/commit/ec596b033459b931d3426e8c1f16c3cb65417dc0)), closes [#877](https://github.com/oorabona/db-semantic-planner/issues/877) [#933](https://github.com/oorabona/db-semantic-planner/issues/933)
* **adapter-pgsql:** Relation columns are consumed by exact include path, with one output name at every depth ([#909](https://github.com/oorabona/db-semantic-planner/issues/909)) ([a5f5b2c](https://github.com/oorabona/db-semantic-planner/commit/a5f5b2c5551842423b0d9ad49ba964280ca294d3))
* **adapter-pgsql:** Residual of physical-model query compilation ([#879](https://github.com/oorabona/db-semantic-planner/issues/879)) ([fd26adb](https://github.com/oorabona/db-semantic-planner/commit/fd26adbb8fa8f4a47b96501d1c4920f968d0c0b1)), closes [#874](https://github.com/oorabona/db-semantic-planner/issues/874)
* **core:** Expression, predicate and ref brands are non-enumerable Symbol.for properties ([#924](https://github.com/oorabona/db-semantic-planner/issues/924)) ([2e8f121](https://github.com/oorabona/db-semantic-planner/commit/2e8f121ebd91e2e955452eb00d7bf443a892b88a))
* **core:** Nested aliases own their object's keys; the cli plans binding reads like the tag ([#935](https://github.com/oorabona/db-semantic-planner/issues/935)) ([2c9ff92](https://github.com/oorabona/db-semantic-planner/commit/2c9ff924d654515db547a0f71eec14a4c083ed06)), closes [#929](https://github.com/oorabona/db-semantic-planner/issues/929)
* **core:** Orm.nql plans with dialect capabilities and returns the requested nested or flat output ([#930](https://github.com/oorabona/db-semantic-planner/issues/930)) ([6c64d7b](https://github.com/oorabona/db-semantic-planner/commit/6c64d7bbe602dc510582dcee6168fc8ebe9635a8))
* **core:** Plan() and adapter.compile() apply one set of include rules ([#934](https://github.com/oorabona/db-semantic-planner/issues/934)) ([8753a14](https://github.com/oorabona/db-semantic-planner/commit/8753a1408a884548925853c5373fefff8e7569a7)), closes [#915](https://github.com/oorabona/db-semantic-planner/issues/915) [#917](https://github.com/oorabona/db-semantic-planner/issues/917) [#927](https://github.com/oorabona/db-semantic-planner/issues/927)
* **core:** Plan(), public types and the adapter agree on every include option ([#918](https://github.com/oorabona/db-semantic-planner/issues/918)) ([a0a1492](https://github.com/oorabona/db-semantic-planner/commit/a0a1492fab6c85ad2285b3688a1b7ab11f47e203)), closes [#911](https://github.com/oorabona/db-semantic-planner/issues/911)
* **core:** Relations in a model resolve keys from their declaration or the referenced primary key ([#945](https://github.com/oorabona/db-semantic-planner/issues/945)) ([9bf24a9](https://github.com/oorabona/db-semantic-planner/commit/9bf24a9085e93ad705dc0f4837b8d61d5570d4dc)), closes [#943](https://github.com/oorabona/db-semantic-planner/issues/943)
* **core:** Renamed include keys keep their qualifier and generated aliases fit in 63 bytes ([#950](https://github.com/oorabona/db-semantic-planner/issues/950)) ([0c556e4](https://github.com/oorabona/db-semantic-planner/commit/0c556e4010d9395fd710554fb46c7b938a50debc)), closes [#948](https://github.com/oorabona/db-semantic-planner/issues/948)
* **core:** Schema default filters accept conditions on their own table only ([#962](https://github.com/oorabona/db-semantic-planner/issues/962)) ([46a9b60](https://github.com/oorabona/db-semantic-planner/commit/46a9b60c0476f2c058590ffc685fd8775a13480e))


### Code Refactoring

* **adapter-pgsql:** Having, case when and select subquery bodies use the one compiler ([#932](https://github.com/oorabona/db-semantic-planner/issues/932)) ([e537c37](https://github.com/oorabona/db-semantic-planner/commit/e537c37f7d6bdc07877d557079a7373248f988b1)), closes [#891](https://github.com/oorabona/db-semantic-planner/issues/891)
* **adapter-pgsql:** Includes compile from resolved include nodes planned once ([#944](https://github.com/oorabona/db-semantic-planner/issues/944)) ([5af444e](https://github.com/oorabona/db-semantic-planner/commit/5af444e8802aea122fea1b32ae4813f58b88adfc)), closes [#891](https://github.com/oorabona/db-semantic-planner/issues/891)
* **adapter-pgsql:** Root WHERE and relation predicates compile through the one compiler ([#921](https://github.com/oorabona/db-semantic-planner/issues/921)) ([b3d8c32](https://github.com/oorabona/db-semantic-planner/commit/b3d8c32d3c61b50eaba6353952d783477c0b5a11))
* **adapter-pgsql:** Spell the PostgreSQL marker Pg in every export ([#897](https://github.com/oorabona/db-semantic-planner/issues/897)) ([866014b](https://github.com/oorabona/db-semantic-planner/commit/866014b8f57d4a6c60ce523db0da36ba612f848c))
* **adapter-pgsql:** Subquery bodies compile through the one condition compiler ([#926](https://github.com/oorabona/db-semantic-planner/issues/926)) ([f80c627](https://github.com/oorabona/db-semantic-planner/commit/f80c6273de31a72b8d47842e65d2c722625a453a))
* **core:** Keep adapter-only exports behind /internal and drop unused ones ([#898](https://github.com/oorabona/db-semantic-planner/issues/898)) ([94a17bd](https://github.com/oorabona/db-semantic-planner/commit/94a17bda7ecef508cbcd4653d15940c9fd67544f)), closes [#860](https://github.com/oorabona/db-semantic-planner/issues/860)
* **core:** Remove the subquery include strategy; nested includes keep one strategy per branch ([#901](https://github.com/oorabona/db-semantic-planner/issues/901)) ([3e423ff](https://github.com/oorabona/db-semantic-planner/commit/3e423ff155f9f9d03fe199bec893b5d8979f46e2))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 6.0.0
    * @dbsp/types bumped to 6.0.0

## [6.0.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v5.0.0...adapter-pgsql-v6.0.0) (2026-10-01)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** generateDDL, compareSchemata, generateMigrationSQL, generateDownSQL, comparePgsqlDatabaseSchema, convergePg and planPgTransitionRun take a PgPhysicalModel built with createPgPhysicalModel; the per-call schema, dbCasing, naming and fkAutoIndex options move to it. declarationSetFromModel takes no naming. DeclarationNamingStrategy, DDLGeneratingAdapter, supportsDDLGeneration and SetNotNullRuleOptions are removed. convergePg honours fkAutoIndex, default true.

### Features

* **adapter-pgsql:** A primary key or leading-column index covers a foreign key ([#833](https://github.com/oorabona/db-semantic-planner/issues/833)) ([133eac6](https://github.com/oorabona/db-semantic-planner/commit/133eac65dff53b7939c7f5b898f2d76af62ac8de))
* **adapter-pgsql:** An assert's inspect receives the state of each owned CHECK ([#857](https://github.com/oorabona/db-semantic-planner/issues/857)) ([946ed66](https://github.com/oorabona/db-semantic-planner/commit/946ed66cbce2eb09b02bf5f37b6c69ed7facd4b3)), closes [#855](https://github.com/oorabona/db-semantic-planner/issues/855) [#837](https://github.com/oorabona/db-semantic-planner/issues/837)
* **adapter-pgsql:** Auto-increment transitions are reported and refused by name ([#802](https://github.com/oorabona/db-semantic-planner/issues/802)) ([d02e01d](https://github.com/oorabona/db-semantic-planner/commit/d02e01dce74f868ce6217e49338c2a3956a6f6fe))
* **adapter-pgsql:** Converge a declared model onto a live schema ([#786](https://github.com/oorabona/db-semantic-planner/issues/786)) ([be4c57f](https://github.com/oorabona/db-semantic-planner/commit/be4c57fd74e53561c707f4f2deab5c2a0c2cfba9))
* **adapter-pgsql:** Converge adds NOT NULL columns with a literal default to managed tables ([#808](https://github.com/oorabona/db-semantic-planner/issues/808)) ([7d95da4](https://github.com/oorabona/db-semantic-planner/commit/7d95da4fdc0c09b6886328cd287b51445e69a8f7))
* **adapter-pgsql:** Converge creates a whole declared schema on a fresh install ([#805](https://github.com/oorabona/db-semantic-planner/issues/805)) ([5c61f2b](https://github.com/oorabona/db-semantic-planner/commit/5c61f2bb8ea1f9c70101f8b7a487076d358f22a0))
* **adapter-pgsql:** Converge leaves alone the indexes its caller names as external ([#809](https://github.com/oorabona/db-semantic-planner/issues/809)) ([033aac7](https://github.com/oorabona/db-semantic-planner/commit/033aac771c534807ef9ca27bdd64124b844ee4e6))
* **adapter-pgsql:** ConvergePg adopts an existing declared table marked adopt ([#816](https://github.com/oorabona/db-semantic-planner/issues/816)) ([9688a36](https://github.com/oorabona/db-semantic-planner/commit/9688a3621f25eb5a080d34a6defcfa5091401d4e))
* **adapter-pgsql:** ConvergePg adopts existing standalone sequences ([#834](https://github.com/oorabona/db-semantic-planner/issues/834)) ([72da9f0](https://github.com/oorabona/db-semantic-planner/commit/72da9f099226a62c480c622fd530863c4684e2ca))
* **adapter-pgsql:** ConvergePg assert steps own CHECKs, column types and indexes ([#854](https://github.com/oorabona/db-semantic-planner/issues/854)) ([68000e4](https://github.com/oorabona/db-semantic-planner/commit/68000e438420bef26ab72cca8b9af7b68bef51cf)), closes [#837](https://github.com/oorabona/db-semantic-planner/issues/837)
* **adapter-pgsql:** ConvergePg check mode plans without applying ([#838](https://github.com/oorabona/db-semantic-planner/issues/838)) ([ac4d6dc](https://github.com/oorabona/db-semantic-planner/commit/ac4d6dc841419e7e477454430148cf99353e1a19))
* **adapter-pgsql:** ConvergePg creates a fresh table and everything on it in one transaction ([#814](https://github.com/oorabona/db-semantic-planner/issues/814)) ([a08db11](https://github.com/oorabona/db-semantic-planner/commit/a08db11d26d255f78dc5506dcad1fa19836290e5))
* **adapter-pgsql:** ConvergePg initializes an absent ledger on request ([#840](https://github.com/oorabona/db-semantic-planner/issues/840)) ([327caec](https://github.com/oorabona/db-semantic-planner/commit/327caec3ddba8f70874b79dc1aa66fb6544d5b94))
* **adapter-pgsql:** ConvergePg never starts over another writer's open claim ([#813](https://github.com/oorabona/db-semantic-planner/issues/813)) ([3aebf09](https://github.com/oorabona/db-semantic-planner/commit/3aebf0953b7f83cecfbe9e24478a614207b50c40))
* **adapter-pgsql:** ConvergePg runs once and assert application steps ([#844](https://github.com/oorabona/db-semantic-planner/issues/844)) ([491698e](https://github.com/oorabona/db-semantic-planner/commit/491698e2879d81815280a9b9567c8eed4006be8a))
* **adapter-pgsql:** One PostgreSQL physical name authority for schema generation, comparison and converge ([#865](https://github.com/oorabona/db-semantic-planner/issues/865)) ([662d66f](https://github.com/oorabona/db-semantic-planner/commit/662d66f6242ec9092acfd00345fcc7a2185e551d)), closes [#784](https://github.com/oorabona/db-semantic-planner/issues/784)
* **adapter-pgsql:** ReconcilePgTransitionRun resolves a run's open claims without the CLI ([#812](https://github.com/oorabona/db-semantic-planner/issues/812)) ([4c44f5a](https://github.com/oorabona/db-semantic-planner/commit/4c44f5a5c0649097270f6c1bcfd6518ca57c2c83))
* **adapter-pgsql:** The pristine guard refuses with its own code ([#842](https://github.com/oorabona/db-semantic-planner/issues/842)) ([46967cc](https://github.com/oorabona/db-semantic-planner/commit/46967cc9c600a26e3816a966ccf9ab3e4898324d))
* **adapter-pgsql:** The reinitialize preflight creates and owns the transition journal ([#811](https://github.com/oorabona/db-semantic-planner/issues/811)) ([8fd7fca](https://github.com/oorabona/db-semantic-planner/commit/8fd7fca7d392d78c6fd4384ebcd18566db461b5a))


### Bug Fixes

* **adapter-pgsql:** A ledger check no longer changes the search_path of the step it guards ([#798](https://github.com/oorabona/db-semantic-planner/issues/798)) ([78e0c63](https://github.com/oorabona/db-semantic-planner/commit/78e0c63f65285989d1ac1c883e01455ec4903e9a))
* **adapter-pgsql:** A registration is dispatchable, or refused whole ([#722](https://github.com/oorabona/db-semantic-planner/issues/722)) ([9390704](https://github.com/oorabona/db-semantic-planner/commit/9390704b8a8ccca0a3fffb7b1d6c67c80e3b52de))
* **adapter-pgsql:** A relation column needs an alias a join emitted ([#794](https://github.com/oorabona/db-semantic-planner/issues/794)) ([19a3ea4](https://github.com/oorabona/db-semantic-planner/commit/19a3ea43e1ff4cdb7c4b9cef22e459734674df6f))
* **adapter-pgsql:** A relation target resolved to a CTE uses that CTE's projection ([#772](https://github.com/oorabona/db-semantic-planner/issues/772)) ([b93f976](https://github.com/oorabona/db-semantic-planner/commit/b93f9769676cbdd7404d31469db509781379b811))
* **adapter-pgsql:** Adopt tables whose foreign keys reference other tables ([#832](https://github.com/oorabona/db-semantic-planner/issues/832)) ([53c7295](https://github.com/oorabona/db-semantic-planner/commit/53c7295fd5f15895127b758dc7d313118aff5bf5))
* **adapter-pgsql:** Application steps resolve names in the converged schema ([#848](https://github.com/oorabona/db-semantic-planner/issues/848)) ([cf4aab5](https://github.com/oorabona/db-semantic-planner/commit/cf4aab5b3e3b74e2fe77fc54453a89af57092829))
* **adapter-pgsql:** Application-step planning admits every step before anything runs ([#846](https://github.com/oorabona/db-semantic-planner/issues/846)) ([8412f92](https://github.com/oorabona/db-semantic-planner/commit/8412f92a857aa958544bee4f17756cdc3623a0da))
* **adapter-pgsql:** Converge admits a foreign key whenever generation needs no automatic index ([#836](https://github.com/oorabona/db-semantic-planner/issues/836)) ([2cfb487](https://github.com/oorabona/db-semantic-planner/commit/2cfb487c5f795a7549c08e4009174eed0415b781))
* **adapter-pgsql:** Converge refuses read-only targets; one adoption comparison; index before FK ([#824](https://github.com/oorabona/db-semantic-planner/issues/824)) ([933ac76](https://github.com/oorabona/db-semantic-planner/commit/933ac767195bc930dfcb0e3293a12e7b62969195))
* **adapter-pgsql:** Converge reports every live index and its real failure cause ([#868](https://github.com/oorabona/db-semantic-planner/issues/868)) ([0ee2301](https://github.com/oorabona/db-semantic-planner/commit/0ee2301abded8dac106ea73bd7c3f85447a4a6e1)), closes [#863](https://github.com/oorabona/db-semantic-planner/issues/863) [#864](https://github.com/oorabona/db-semantic-planner/issues/864) [#866](https://github.com/oorabona/db-semantic-planner/issues/866) [#867](https://github.com/oorabona/db-semantic-planner/issues/867)
* **adapter-pgsql:** ConvergePg compares only the enums the model declares ([#820](https://github.com/oorabona/db-semantic-planner/issues/820)) ([2c266e7](https://github.com/oorabona/db-semantic-planner/commit/2c266e7ae018d06addaa9f648ed1862c09f2df98))
* **adapter-pgsql:** Declared sequence names follow dbCasing everywhere they are decided ([#826](https://github.com/oorabona/db-semantic-planner/issues/826)) ([60073ef](https://github.com/oorabona/db-semantic-planner/commit/60073ef361aa75e0cfc317e9979d3772a0b14e30))
* **adapter-pgsql:** Diagnostics print caller-supplied identifiers on one escaped line ([#760](https://github.com/oorabona/db-semantic-planner/issues/760)) ([c3a3cc7](https://github.com/oorabona/db-semantic-planner/commit/c3a3cc704123abeb0c3708032ea368a775f7212c)), closes [#585](https://github.com/oorabona/db-semantic-planner/issues/585)
* **adapter-pgsql:** Enforce noImplicitOverride like the other six packages ([#738](https://github.com/oorabona/db-semantic-planner/issues/738)) ([5886ec6](https://github.com/oorabona/db-semantic-planner/commit/5886ec609cf1373268ccaa666814a23020190220))
* **adapter-pgsql:** Generated postconditions compare user-defined column types by catalog namespace ([#821](https://github.com/oorabona/db-semantic-planner/issues/821)) ([e1b5e5d](https://github.com/oorabona/db-semantic-planner/commit/e1b5e5d83e5136a64a651c4b4df5f38d0ef559c8))
* **adapter-pgsql:** Refuse to render the removal of a key a live foreign key references ([#828](https://github.com/oorabona/db-semantic-planner/issues/828)) ([abc9be5](https://github.com/oorabona/db-semantic-planner/commit/abc9be539b1b23a130081a0aef8ed9dc3c8f1fed))
* **adapter-pgsql:** Relation paths inside NQL CTE queries get their joins ([#767](https://github.com/oorabona/db-semantic-planner/issues/767)) ([2663476](https://github.com/oorabona/db-semantic-planner/commit/266347619e02c0710cb5253d17a2b934a7978bd5))
* **adapter-pgsql:** The live comparison reaches a fixed point on a schema dbsp generated ([#801](https://github.com/oorabona/db-semantic-planner/issues/801)) ([dbace4e](https://github.com/oorabona/db-semantic-planner/commit/dbace4ec04aac02c3eb725211201375b0b6c85dd))
* **adapter-pgsql:** The step search_path setup resolves only pg_catalog objects ([#853](https://github.com/oorabona/db-semantic-planner/issues/853)) ([da05417](https://github.com/oorabona/db-semantic-planner/commit/da0541730e408fc4d06019642caebc7d2221d294))
* **core:** Declared enum names stay physical under every dbCasing ([#827](https://github.com/oorabona/db-semantic-planner/issues/827)) ([b4d5d04](https://github.com/oorabona/db-semantic-planner/commit/b4d5d0416390719e912ceddb0595ce85706aed1b))
* **core:** Orm.nql runs the CTE and set-operation queries the NQL guide documents ([#756](https://github.com/oorabona/db-semantic-planner/issues/756)) ([2ec48e3](https://github.com/oorabona/db-semantic-planner/commit/2ec48e379acca1989bc9d8594f00897c336c875d))
* **gui:** Schema Apply runs only non-destructive changes on the compared connection ([#765](https://github.com/oorabona/db-semantic-planner/issues/765)) ([01b3a10](https://github.com/oorabona/db-semantic-planner/commit/01b3a1098c0dd556d63e1fe6bf6e7f5895e362f6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 5.0.0
    * @dbsp/types bumped to 5.0.0

## [5.0.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v4.0.0...adapter-pgsql-v5.0.0) (2026-09-05)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** compileInsert, compileUpdate, compileDelete, compileMutation and compileUpsert return PostgreSQL 18 AST nodes: a RETURNING projection is now `returningClause.exprs` instead of `returningList`, and the published @pgsql/types dependency is the 18 major. Emitted SQL is unchanged; code that reads the returned nodes must read returningClause.exprs.

### Features

* **adapter-pgsql:** PostgreSQL 18 grammar via pgsql-parser 18 ([#700](https://github.com/oorabona/db-semantic-planner/issues/700)) ([6d72dc3](https://github.com/oorabona/db-semantic-planner/commit/6d72dc39a864af4f593fcb2facb16a3c6cf014ff))


### Bug Fixes

* **adapter-pgsql:** A handler family is initialized once its handlers are installed ([#719](https://github.com/oorabona/db-semantic-planner/issues/719)) ([061f46b](https://github.com/oorabona/db-semantic-planner/commit/061f46bdb8632c66c0af4b5e65f73de6d20611e5)), closes [#711](https://github.com/oorabona/db-semantic-planner/issues/711)
* **adapter-pgsql:** One builder for a string constant, and none for the dead recursive path ([#716](https://github.com/oorabona/db-semantic-planner/issues/716)) ([9882a5d](https://github.com/oorabona/db-semantic-planner/commit/9882a5da7442cb3400dc5174cce85b71c5591691)), closes [#713](https://github.com/oorabona/db-semantic-planner/issues/713)
* **adapter-pgsql:** One operator resolver decides every comparison, and no handler defaults to equality ([#704](https://github.com/oorabona/db-semantic-planner/issues/704)) ([a9c1ab7](https://github.com/oorabona/db-semantic-planner/commit/a9c1ab77abc9a05873ee1ecefcadbc3923114484))
* **adapter-pgsql:** Resolve an operator without building a registry map ([#712](https://github.com/oorabona/db-semantic-planner/issues/712)) ([f93681f](https://github.com/oorabona/db-semantic-planner/commit/f93681f81937341533f8fd07ca1fc213fbf4158c)), closes [#703](https://github.com/oorabona/db-semantic-planner/issues/703) [#702](https://github.com/oorabona/db-semantic-planner/issues/702)

## [4.0.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v3.4.0...adapter-pgsql-v4.0.0) (2026-08-25)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** replayInvalidatedPlans is accepted only by pool-owning adapter constructors; borrowed-client and compile-only constructors reject it.
* **adapter-pgsql:** SequenceIR and schema DSL sequence fields (startWith, incrementBy, minValue, maxValue) accept number | string; strict decimal strings carry exact int64 values.
* **adapter-pgsql:** dbsp push and dbsp migrate removed. Use apply <run-id> to execute recorded plans or apply for unrecorded intents. CLI version 3.0.0.

### Features

* **adapter-pgsql:** A named statement the backend lost is replayed unnamed within the same call ([#656](https://github.com/oorabona/db-semantic-planner/issues/656)) ([d3fb303](https://github.com/oorabona/db-semantic-planner/commit/d3fb30331b750939db8189f8604a581ffa31da91))
* **adapter-pgsql:** Address-free v3 postconditions with explicit target binding ([#665](https://github.com/oorabona/db-semantic-planner/issues/665)) ([aa5daa8](https://github.com/oorabona/db-semantic-planner/commit/aa5daa899cc95640d92a90ebb3b4217b1e34a426))
* **adapter-pgsql:** Canonical payload digests and exact int64 sequence contracts ([#672](https://github.com/oorabona/db-semantic-planner/issues/672)) ([afa6d24](https://github.com/oorabona/db-semantic-planner/commit/afa6d24f6902cd68ced15e02aefe737ad4cc362a))
* **adapter-pgsql:** Managed-state ledger delivery 2 — admission, recovery, destructive authority ([#516](https://github.com/oorabona/db-semantic-planner/issues/516)) ([d5979c0](https://github.com/oorabona/db-semantic-planner/commit/d5979c0d7184ffb8b66ca4f9ddc1b148dd2c22b9))
* **adapter-pgsql:** Opt-in server-side prepared statements for compiled queries ([#525](https://github.com/oorabona/db-semantic-planner/issues/525)) ([9c53928](https://github.com/oorabona/db-semantic-planner/commit/9c53928b58f4830fbfb5611d1c24377af8d1b6c9))
* **core:** Execute a reviewed plan against a target it can prove is the one ([#479](https://github.com/oorabona/db-semantic-planner/issues/479)) ([e89f2be](https://github.com/oorabona/db-semantic-planner/commit/e89f2bee7206aeb4f21e8b06adde18aa984beb58)), closes [#394](https://github.com/oorabona/db-semantic-planner/issues/394)
* **core:** Mutations are keyed by the schema and their payloads are typed by the table ([#652](https://github.com/oorabona/db-semantic-planner/issues/652)) ([ce7b8f1](https://github.com/oorabona/db-semantic-planner/commit/ce7b8f1939101119e82d4c386ead2a168b0e4091))
* **core:** Observers observe, transformers preserve, and the execution port stops lying ([#645](https://github.com/oorabona/db-semantic-planner/issues/645)) ([0720c01](https://github.com/oorabona/db-semantic-planner/commit/0720c0179a13f09a54829efb672969f3c1ae7b76))


### Bug Fixes

* **adapter-pgsql:** Budgeted replay snapshots and a documentation that matches the runtime ([#687](https://github.com/oorabona/db-semantic-planner/issues/687)) ([abf38c7](https://github.com/oorabona/db-semantic-planner/commit/abf38c7331aa6bf6ee31457a6d3bb459a321bc44))
* **adapter-pgsql:** Defaults compare in the server representation and serial defaults are expected ([fcb9fb1](https://github.com/oorabona/db-semantic-planner/commit/fcb9fb16d6ee92617e86d480eef59764c823759f)), closes [#566](https://github.com/oorabona/db-semantic-planner/issues/566)
* **adapter-pgsql:** Emit CREATE INDEX without IF NOT EXISTS ([#483](https://github.com/oorabona/db-semantic-planner/issues/483)) ([b1c1863](https://github.com/oorabona/db-semantic-planner/commit/b1c1863a30b8944b687f63b4213700ad1b9702ec)), closes [#419](https://github.com/oorabona/db-semantic-planner/issues/419)
* **adapter-pgsql:** Identity-bound quarantine, faithful replay, exact sequence introspection ([#677](https://github.com/oorabona/db-semantic-planner/issues/677)) ([9c64e05](https://github.com/oorabona/db-semantic-planner/commit/9c64e05b62b72bc752bc72571c97d951f8a9abdb))
* **adapter-pgsql:** Identity, proof, and append hold one object from first read to commit ([#616](https://github.com/oorabona/db-semantic-planner/issues/616)) ([b6ddca3](https://github.com/oorabona/db-semantic-planner/commit/b6ddca3a21be3b328a33802300b809bd4891ecbe))
* **adapter-pgsql:** Ledger recovery outcomes are explicit, attempt-bound, and session-safe ([#548](https://github.com/oorabona/db-semantic-planner/issues/548)) ([0bab857](https://github.com/oorabona/db-semantic-planner/commit/0bab857d2434f88234ce07cb105fdcb7852202e1))
* **adapter-pgsql:** One adapter home for the v2 decoder and a table proof refusing contradictions ([#573](https://github.com/oorabona/db-semantic-planner/issues/573)) ([50eece0](https://github.com/oorabona/db-semantic-planner/commit/50eece0a5ac6930730728fb2af0f5b93b329c113))
* **adapter-pgsql:** Per-client statement quarantine with verified admission ([#532](https://github.com/oorabona/db-semantic-planner/issues/532)) ([d0616bc](https://github.com/oorabona/db-semantic-planner/commit/d0616bc2144ae9f9c753a748fd32d29f96789af6))
* **adapter-pgsql:** Port the 3.x evidence rules to main with an executor-neutral registry contract ([#596](https://github.com/oorabona/db-semantic-planner/issues/596)) ([804faa8](https://github.com/oorabona/db-semantic-planner/commit/804faa8cdb6cd86e11cb9829352bf7d7ac12dc89))
* **adapter-pgsql:** Postconditions are structural catalogue proofs, not rendered-text comparison ([#565](https://github.com/oorabona/db-semantic-planner/issues/565)) ([b67dbb2](https://github.com/oorabona/db-semantic-planner/commit/b67dbb2ca9b49416676e1882456aa31e66a8ca51))
* **adapter-pgsql:** Readdress proves the object it renames and release the object it relinquishes ([#586](https://github.com/oorabona/db-semantic-planner/issues/586)) ([4dcd1cc](https://github.com/oorabona/db-semantic-planner/commit/4dcd1cc5dab62b9b9b83bf61a295108fae0a452e))
* **adapter-pgsql:** Reinitialize, index read-back, and key-list verification hardening ([#560](https://github.com/oorabona/db-semantic-planner/issues/560)) ([31e0e55](https://github.com/oorabona/db-semantic-planner/commit/31e0e55bfcd014ccd7837384308678f6590395c2))
* **adapter-pgsql:** Session revocation is one core-owned latch per physical client ([#555](https://github.com/oorabona/db-semantic-planner/issues/555)) ([f115b95](https://github.com/oorabona/db-semantic-planner/commit/f115b953f2cce283d8b316dc25042fd4aa9b66d0))
* **adapter-pgsql:** The postcondition session capability has a lifetime and one proof at a time ([#590](https://github.com/oorabona/db-semantic-planner/issues/590)) ([7d1bed1](https://github.com/oorabona/db-semantic-planner/commit/7d1bed13936c1be1079e5ea398e46419941b5c4b))
* **core:** Leave a run pristine when a step is refused before any DDL ([#487](https://github.com/oorabona/db-semantic-planner/issues/487)) ([ca1501e](https://github.com/oorabona/db-semantic-planner/commit/ca1501e3b21117f685f7b97390a5b16ef6bbf6db)), closes [#476](https://github.com/oorabona/db-semantic-planner/issues/476) [#485](https://github.com/oorabona/db-semantic-planner/issues/485)
* **core:** Reminted lessors carry the source revocation capability across module instances ([#591](https://github.com/oorabona/db-semantic-planner/issues/591)) ([b730e94](https://github.com/oorabona/db-semantic-planner/commit/b730e949de83dfbd140684360f0ec2e14c55820b))
* **core:** The typed path infers the row type and IndexMethod matches the runtime allowlist ([#622](https://github.com/oorabona/db-semantic-planner/issues/622)) ([72b8878](https://github.com/oorabona/db-semantic-planner/commit/72b8878657f9da8e338cd10a79ae5125e7220cd5))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 4.0.0
    * @dbsp/types bumped to 4.0.0

## [3.4.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v3.3.0...adapter-pgsql-v3.4.0) (2026-07-31)


### Features

* **adapter-pgsql:** Let PostgreSQL canonicalise column defaults so they converge ([#427](https://github.com/oorabona/db-semantic-planner/issues/427)) ([e49104e](https://github.com/oorabona/db-semantic-planner/commit/e49104e81a98952f1c87efa4a67e65290b28581f)), closes [#382](https://github.com/oorabona/db-semantic-planner/issues/382)
* **adapter-pgsql:** Make a recorded plan describe a target it can identify ([#435](https://github.com/oorabona/db-semantic-planner/issues/435)) ([5217c4a](https://github.com/oorabona/db-semantic-planner/commit/5217c4ab3491f0a54aa2878adeca50383e47273e)), closes [#394](https://github.com/oorabona/db-semantic-planner/issues/394)
* **cli:** Compute a transition plan and make it durable before anything runs ([#432](https://github.com/oorabona/db-semantic-planner/issues/432)) ([50beccf](https://github.com/oorabona/db-semantic-planner/commit/50beccfca3393c542f259b7b5ff8c4d82364102d)), closes [#394](https://github.com/oorabona/db-semantic-planner/issues/394)
* **core:** Make a transition run's proven plan durable ([#416](https://github.com/oorabona/db-semantic-planner/issues/416)) ([acaa1b1](https://github.com/oorabona/db-semantic-planner/commit/acaa1b1f6cb4c3bf5cc9f824e69a531e2c62f592)), closes [#394](https://github.com/oorabona/db-semantic-planner/issues/394)


### Bug Fixes

* **adapter-pgsql:** Expose full connectionless adapter ([#436](https://github.com/oorabona/db-semantic-planner/issues/436)) ([#440](https://github.com/oorabona/db-semantic-planner/issues/440)) ([53336bd](https://github.com/oorabona/db-semantic-planner/commit/53336bdb5fb0e877f0551655d69c01bfbeba89d8))
* **gui:** Preview with the comparator push actually uses ([#460](https://github.com/oorabona/db-semantic-planner/issues/460)) ([bd7c625](https://github.com/oorabona/db-semantic-planner/commit/bd7c625eee8fd913a8e4f03bbc9eacf09219774c)), closes [#420](https://github.com/oorabona/db-semantic-planner/issues/420)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 3.4.0
    * @dbsp/types bumped to 3.4.0

## [3.3.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v3.2.2...adapter-pgsql-v3.3.0) (2026-07-27)


### Features

* **core:** Declare the transition target instead of guessing it ([#408](https://github.com/oorabona/db-semantic-planner/issues/408)) ([ea11e5b](https://github.com/oorabona/db-semantic-planner/commit/ea11e5b3b845b96512cf721eb6339cb902cd5911))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 3.3.0
    * @dbsp/types bumped to 3.3.0

## [3.2.2](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v3.2.1...adapter-pgsql-v3.2.2) (2026-07-26)


### Bug Fixes

* **deps:** One catalog for every dependency range, enforced at source and in the tarball ([#398](https://github.com/oorabona/db-semantic-planner/issues/398)) ([7db9979](https://github.com/oorabona/db-semantic-planner/commit/7db9979b82315f1348024d1a9de71e5022a3c3c7))

## [3.2.1](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v3.2.0...adapter-pgsql-v3.2.1) (2026-07-22)


### Bug Fixes

* **adapter-pgsql:** Any() casts by declared column type without originalDbType ([#379](https://github.com/oorabona/db-semantic-planner/issues/379)) ([66547f5](https://github.com/oorabona/db-semantic-planner/commit/66547f55bd6685f7265305e992cd412e42af01cf))

## [3.2.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v3.1.0...adapter-pgsql-v3.2.0) (2026-07-22)


### Features

* **adapter-pgsql:** Abort a pool-owned transaction via AbortSignal ([#363](https://github.com/oorabona/db-semantic-planner/issues/363)) ([#369](https://github.com/oorabona/db-semantic-planner/issues/369)) ([e61d4b5](https://github.com/oorabona/db-semantic-planner/commit/e61d4b58ec1790b86497fd8d8fb15e7ca1aabc07))
* **adapter-pgsql:** Add transaction isolation, access mode & timeouts ([#360](https://github.com/oorabona/db-semantic-planner/issues/360), [#361](https://github.com/oorabona/db-semantic-planner/issues/361)) ([#368](https://github.com/oorabona/db-semantic-planner/issues/368)) ([74cc335](https://github.com/oorabona/db-semantic-planner/commit/74cc33511d7e501b7bea8915e68bf8955ec9efc4))
* **adapter-pgsql:** Add withAdvisoryLock and route withMigrationLock through it ([#341](https://github.com/oorabona/db-semantic-planner/issues/341)) ([#378](https://github.com/oorabona/db-semantic-planner/issues/378)) ([89b2cde](https://github.com/oorabona/db-semantic-planner/commit/89b2cdef13f97f400487bb303b8a3c1d7ccf5fb3))
* **adapter-pgsql:** Add withPinnedConnection for a bounded pinned-connection scope ([#341](https://github.com/oorabona/db-semantic-planner/issues/341)) ([#373](https://github.com/oorabona/db-semantic-planner/issues/373)) ([c1bdc7d](https://github.com/oorabona/db-semantic-planner/commit/c1bdc7d9e8a5e3388f86264b292a7849a61f659b))
* **adapter-pgsql:** Apply isolation and timeout options to the streaming BEGIN ([#364](https://github.com/oorabona/db-semantic-planner/issues/364)) ([#372](https://github.com/oorabona/db-semantic-planner/issues/372)) ([6dbf579](https://github.com/oorabona/db-semantic-planner/commit/6dbf57970733848bf5689725040fa6888af940fd))
* **adapter-pgsql:** Make schema a required argument on the DDL generator port ([#331](https://github.com/oorabona/db-semantic-planner/issues/331)) ([#375](https://github.com/oorabona/db-semantic-planner/issues/375)) ([d106f9e](https://github.com/oorabona/db-semantic-planner/commit/d106f9e0534cf0a70215f0f6d562f596ba64514b))
* **core:** Expose mutation rowCount via affectedRows() and executeWithMeta ([#362](https://github.com/oorabona/db-semantic-planner/issues/362)) ([#366](https://github.com/oorabona/db-semantic-planner/issues/366)) ([3ee7575](https://github.com/oorabona/db-semantic-planner/commit/3ee75752ef15a8c90e01903c1ad57fa3a2979b54))


### Bug Fixes

* **adapter-pgsql:** Cast any(col, array) by the column's DB type, not JS values ([#347](https://github.com/oorabona/db-semantic-planner/issues/347)) ([#374](https://github.com/oorabona/db-semantic-planner/issues/374)) ([3fe7c0e](https://github.com/oorabona/db-semantic-planner/commit/3fe7c0e4748f3de130e8c65861cf183fd46a6786))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 3.2.0
    * @dbsp/types bumped to 3.2.0

## [3.1.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v3.0.0...adapter-pgsql-v3.1.0) (2026-07-20)


### Features

* **adapter-pgsql:** Version-gate index features via ADR-0003 capability model ([#349](https://github.com/oorabona/db-semantic-planner/issues/349)) ([618f07b](https://github.com/oorabona/db-semantic-planner/commit/618f07b69968b988a005627568b8da6f9bc27937)), closes [#245](https://github.com/oorabona/db-semantic-planner/issues/245)
* **core:** ADR-0003 rule-based schema-transition planner ([#348](https://github.com/oorabona/db-semantic-planner/issues/348)) ([6d41829](https://github.com/oorabona/db-semantic-planner/commit/6d418299f6a9700298aa67bbde56ac91ea42e268))
* **core:** Opt-in js: read-side JS type for bigint columns ([#354](https://github.com/oorabona/db-semantic-planner/issues/354)) ([70b9405](https://github.com/oorabona/db-semantic-planner/commit/70b9405e0c745788b6001f05c59fcd5af6e3abb1)), closes [#310](https://github.com/oorabona/db-semantic-planner/issues/310)
* **types:** Make CompiledQuery a constructor-only, runtime-branded capability ([#356](https://github.com/oorabona/db-semantic-planner/issues/356)) ([421ae11](https://github.com/oorabona/db-semantic-planner/commit/421ae113d52a71a96fb0be9efc0819ce75f78c4b)), closes [#353](https://github.com/oorabona/db-semantic-planner/issues/353)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 3.1.0
    * @dbsp/types bumped to 3.1.0

## [3.0.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v2.0.0...adapter-pgsql-v3.0.0) (2026-07-14)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** dbsp no longer savepoints each statement inside a transaction it opened. PostgreSQL's own semantics stand — a failed statement poisons the transaction. 2.0.0 rolled back the one statement and committed the rest, turning a fail-closed database error into a durable partial business transaction; catching an error inside `transaction()` and continuing no longer works, and that is the point. A nested `transaction()` that was never awaited is refused rather than guessed about. `inTransaction` and `supportsTransactions` are now required members of the adapter contract: an adapter that cannot state whether a transaction is open is one dbsp will not run concurrent DDL through. A `PoolClient` must be declared with `borrowedClient: true`, and `introspect()` takes a `Pool`.

### Features

* **adapter-pgsql:** The caller declares who owns the connection ([#330](https://github.com/oorabona/db-semantic-planner/issues/330)) ([8077cd2](https://github.com/oorabona/db-semantic-planner/commit/8077cd249452ca30ac003dbb4470d1002397e89a)), closes [#325](https://github.com/oorabona/db-semantic-planner/issues/325)


### Bug Fixes

* **adapter-pgsql:** Let PostgreSQL canonicalise CHECK expressions so migrations converge ([#335](https://github.com/oorabona/db-semantic-planner/issues/335)) ([5cbed9c](https://github.com/oorabona/db-semantic-planner/commit/5cbed9c663afec724a62f738429f67287ec8e44a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 3.0.0
    * @dbsp/types bumped to 3.0.0

## [2.0.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.11.2...adapter-pgsql-v2.0.0) (2026-07-12)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** Removed the deprecated exports. From @dbsp/adapter-pgsql: acquireMigrationLock and releaseMigrationLock — use withMigrationLock, which holds and releases the lock on a single connection. From @dbsp/cli: generateSchemaFile and the deprecated warnings option on its codegen interface — use generateSchemaFileWithDiagnostics, which returns the generated code together with every warning, so no diagnostic can be lost silently. From @dbsp/types: the ScalarSubqueryIntent alias — use QueryIntent. The string-based orm.select('table') is NOT deprecated and is not going anywhere.

### Features

* **adapter-pgsql:** Drop the deprecated surface, and prove orm.from() works ([#316](https://github.com/oorabona/db-semantic-planner/issues/316)) ([c3f4871](https://github.com/oorabona/db-semantic-planner/commit/c3f48719bd1ca10877561da6faa2acecbe9ba684))


### Bug Fixes

* **adapter-pgsql:** Correct DOWN rollback for RLS policy replacement and comment changes ([#300](https://github.com/oorabona/db-semantic-planner/issues/300)) ([9c72d13](https://github.com/oorabona/db-semantic-planner/commit/9c72d13b0050ddf255a8390ac809b0b531a4c948)), closes [#264](https://github.com/oorabona/db-semantic-planner/issues/264)
* **adapter-pgsql:** Honor fn().filter() FILTER in every expression position ([#297](https://github.com/oorabona/db-semantic-planner/issues/297)) ([d0fc7bc](https://github.com/oorabona/db-semantic-planner/commit/d0fc7bc9b516169bdabaa280259a9da1d03deb1d)), closes [#251](https://github.com/oorabona/db-semantic-planner/issues/251) [#296](https://github.com/oorabona/db-semantic-planner/issues/296)
* **adapter-pgsql:** Lower multi-hop dotted WHERE via nested EXISTS with per-hop aliases ([#295](https://github.com/oorabona/db-semantic-planner/issues/295)) ([399ab8e](https://github.com/oorabona/db-semantic-planner/commit/399ab8e37107dbd79af9a42eb89ff61f6b84cb97)), closes [#256](https://github.com/oorabona/db-semantic-planner/issues/256)
* **adapter-pgsql:** Require an explicit schemaName for schema-scoped DDL ([#305](https://github.com/oorabona/db-semantic-planner/issues/305)) ([280bb0c](https://github.com/oorabona/db-semantic-planner/commit/280bb0c7e56a15cdc23940df768b435308402072))
* **adapter-pgsql:** Resolve catalog-read schema search_path-aware, not literal 'public' ([5927878](https://github.com/oorabona/db-semantic-planner/commit/5927878517c98b2ea47932b46a79ebc6f8326435)), closes [#283](https://github.com/oorabona/db-semantic-planner/issues/283)
* **adapter-pgsql:** Schema-aware custom type identity for multi-tenant DDL ([#304](https://github.com/oorabona/db-semantic-planner/issues/304)) ([5e16d79](https://github.com/oorabona/db-semantic-planner/commit/5e16d7948d47ff4f2311043f56bf46f3a1e4c6df)), closes [#285](https://github.com/oorabona/db-semantic-planner/issues/285)
* **cli:** Keep the database's indexes when regenerating a schema ([#306](https://github.com/oorabona/db-semantic-planner/issues/306)) ([7dcfaad](https://github.com/oorabona/db-semantic-planner/commit/7dcfaadf22b88f2c7f92cd38e973fa489f6ad772))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 2.0.0
    * @dbsp/types bumped to 2.0.0

## [1.11.2](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.11.1...adapter-pgsql-v1.11.2) (2026-07-10)


### Bug Fixes

* **adapter-pgsql:** Faithful array/modifier introspection + SQL-safe catalog type rendering ([15b998b](https://github.com/oorabona/db-semantic-planner/commit/15b998b3cda5d10e692bd3fa14a076cfeb56b77d)), closes [#261](https://github.com/oorabona/db-semantic-planner/issues/261) [#262](https://github.com/oorabona/db-semantic-planner/issues/262) [#284](https://github.com/oorabona/db-semantic-planner/issues/284) [#285](https://github.com/oorabona/db-semantic-planner/issues/285) [#286](https://github.com/oorabona/db-semantic-planner/issues/286)

## [1.11.1](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.11.0...adapter-pgsql-v1.11.1) (2026-07-09)


### Bug Fixes

* **adapter-pgsql:** Thread bound params in JOIN ON and CASE THEN/ELSE expressions ([38d0461](https://github.com/oorabona/db-semantic-planner/commit/38d0461749f3cb165f08c1ed105570d0c3e92034)), closes [#267](https://github.com/oorabona/db-semantic-planner/issues/267) [#268](https://github.com/oorabona/db-semantic-planner/issues/268) [#279](https://github.com/oorabona/db-semantic-planner/issues/279)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.11.1

## [1.11.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.10.2...adapter-pgsql-v1.11.0) (2026-07-09)


### Features

* **adapter-pgsql:** Cross-schema FK references and column-unique introspection ([e65854c](https://github.com/oorabona/db-semantic-planner/commit/e65854c62b6bdd8639ccfffacc68187edcc521e9)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)


### Bug Fixes

* **adapter-pgsql:** Accept safe escaped literals in CHECK constraint validation ([a024fdf](https://github.com/oorabona/db-semantic-planner/commit/a024fdf54d9d7b0a45fd2d5c3056d2e17465c278)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)
* **adapter-pgsql:** Detect column-level UNIQUE changes in schema diff ([d934e57](https://github.com/oorabona/db-semantic-planner/commit/d934e57c5462f2d206908d96a57871260e97716b)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)
* **adapter-pgsql:** Emit FK schema verbatim and gate destructive unique down-migrations ([1cc4937](https://github.com/oorabona/db-semantic-planner/commit/1cc493761e7e8a56a2be38d0520330b4e6f246c0)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)
* **adapter-pgsql:** Mark unique-constraint drops destructive; key FKs by table+name ([dcca2d7](https://github.com/oorabona/db-semantic-planner/commit/dcca2d717de42b9e04c06c9b9a64efa5ef0490ae)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)
* **adapter-pgsql:** Reject non-string CHECK constraint expressions ([0aba1bd](https://github.com/oorabona/db-semantic-planner/commit/0aba1bd35063121b07b62657f2c15abae0c86e3c)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)
* **adapter-pgsql:** Reject non-string identifiers before quoting ([dbc2324](https://github.com/oorabona/db-semantic-planner/commit/dbc2324b3f702c3e49d7e2f454e03363dccc599f)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)
* **adapter-pgsql:** Reject non-string values across SQL expression, name and literal helpers ([39420d4](https://github.com/oorabona/db-semantic-planner/commit/39420d49f44c875c1ca352d424dec6eaf9e0941d)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)
* **adapter-pgsql:** Reliable cross-schema FK casing, unique drop, CHECK lexer ([aafd0ec](https://github.com/oorabona/db-semantic-planner/commit/aafd0ecfbe89635d24fe72e12b949eddf3c68ba9)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)
* **adapter-pgsql:** Restore previous primary key on PK-change rollback ([09f18f0](https://github.com/oorabona/db-semantic-planner/commit/09f18f06ebe18a6c533a629afacdf6cbf36150a9)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)
* **adapter-pgsql:** Sanitize IR values interpolated into migration warning comments ([7221c93](https://github.com/oorabona/db-semantic-planner/commit/7221c937bc74df924f108190f4dc0c01a04d5edf)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)
* **adapter-pgsql:** Schema-aware relation inference and faithful unique-constraint rollback ([a3702ba](https://github.com/oorabona/db-semantic-planner/commit/a3702ba915fc07cb30289bc85620d94350121552)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)
* **adapter-pgsql:** Snapshot CHECK expression before validate and render ([06eb3dc](https://github.com/oorabona/db-semantic-planner/commit/06eb3dc181a87c8489c0f8fbdff9223b08ae6310)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)
* **adapter-pgsql:** Validate storage-parameter, sequence, and type-name values before SQL ([fd7ffa9](https://github.com/oorabona/db-semantic-planner/commit/fd7ffa9547ae07df0aa7ce6c28807c943d99a63d)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.11.0
    * @dbsp/types bumped to 1.9.0

## [1.10.2](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.10.1...adapter-pgsql-v1.10.2) (2026-07-07)


### Bug Fixes

* **adapter-pgsql:** Preserve any values and resolve dotted orderBy on joined columns ([236de07](https://github.com/oorabona/db-semantic-planner/commit/236de07e6a62ef4f356a90b89177f7ba61d18710))

## [1.10.1](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.10.0...adapter-pgsql-v1.10.1) (2026-07-07)


### Bug Fixes

* **adapter-pgsql:** Propagate DISTINCT flag through aggregate compilation ([f6dc756](https://github.com/oorabona/db-semantic-planner/commit/f6dc756f9d5f1eb63e35ff82fbf06409fa413614))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.10.1
    * @dbsp/types bumped to 1.8.1

## [1.10.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.9.0...adapter-pgsql-v1.10.0) (2026-07-06)


### Features

* **core:** Support nulls-not-distinct indexes and external table refs ([be02788](https://github.com/oorabona/db-semantic-planner/commit/be027887d4e103cf904a755333c8451122c0390c))


### Bug Fixes

* **repo:** Scope release-please commits for commitlint, require node &gt;=22 ([#243](https://github.com/oorabona/db-semantic-planner/issues/243)) ([0fe03f7](https://github.com/oorabona/db-semantic-planner/commit/0fe03f7a80c650e2066641d39707a829cb6aa15e)), closes [#242](https://github.com/oorabona/db-semantic-planner/issues/242)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.10.0
    * @dbsp/types bumped to 1.8.0

## [1.9.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.8.2...adapter-pgsql-v1.9.0) (2026-07-06)


### Features

* **core:** Add ergonomic control over DX warnings ([#237](https://github.com/oorabona/db-semantic-planner/issues/237)) ([21c3d3b](https://github.com/oorabona/db-semantic-planner/commit/21c3d3b0c05796591a30660c8c5c3fe99391db46)), closes [#159](https://github.com/oorabona/db-semantic-planner/issues/159)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.9.0

## [1.8.2](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.8.1...adapter-pgsql-v1.8.2) (2026-07-03)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.8.0

## [1.8.1](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.8.0...adapter-pgsql-v1.8.1) (2026-07-03)


### Bug Fixes

* **nql:** Emit aliased mutation RETURNING through the source column ([#220](https://github.com/oorabona/db-semantic-planner/issues/220)) ([f4213a0](https://github.com/oorabona/db-semantic-planner/commit/f4213a0f3e23463b5a8f48e379d4ade9ce516232))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.7.1
    * @dbsp/types bumped to 1.7.1

## [1.8.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.7.0...adapter-pgsql-v1.8.0) (2026-07-02)


### Features

* **nql:** Generalize read-bind snapshots to aliased, transitive, and count columns ([#218](https://github.com/oorabona/db-semantic-planner/issues/218)) ([0b4b315](https://github.com/oorabona/db-semantic-planner/commit/0b4b315a17427f358aa0f7dd076d0e1b152fdf07))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.7.0
    * @dbsp/types bumped to 1.7.0

## [1.7.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.6.0...adapter-pgsql-v1.7.0) (2026-06-20)


### Features

* **nql:** Recursive self-referential relation columns from a binding-final read ([#209](https://github.com/oorabona/db-semantic-planner/issues/209)) ([047ff3c](https://github.com/oorabona/db-semantic-planner/commit/047ff3c29dd786864061d884ef2054db25e90053)), closes [#193](https://github.com/oorabona/db-semantic-planner/issues/193)
* **nql:** Snapshot read-only bindings referenced across an intervening mutation ([#212](https://github.com/oorabona/db-semantic-planner/issues/212)) ([00055eb](https://github.com/oorabona/db-semantic-planner/commit/00055eb6a15de86e1cd21ad01ec09b4eba76d9df)), closes [#186](https://github.com/oorabona/db-semantic-planner/issues/186)
* **nql:** Support manyToMany relation columns from a binding-final read ([#207](https://github.com/oorabona/db-semantic-planner/issues/207)) ([bf3a830](https://github.com/oorabona/db-semantic-planner/commit/bf3a830e73dcb229f6d13f5c7184d765f30a0044)), closes [#192](https://github.com/oorabona/db-semantic-planner/issues/192)


### Bug Fixes

* **cli:** Make destructive-rollback guard fail-safe and metadata-driven ([#210](https://github.com/oorabona/db-semantic-planner/issues/210)) ([0aa6b61](https://github.com/oorabona/db-semantic-planner/commit/0aa6b613422d8a8f302279ca22008a8b8400ac84)), closes [#155](https://github.com/oorabona/db-semantic-planner/issues/155)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.6.0
    * @dbsp/types bumped to 1.6.0

## [1.6.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.5.0...adapter-pgsql-v1.6.0) (2026-06-20)


### Features

* **adapter-pgsql:** Correlate composite (multi-column) foreign keys end-to-end ([#202](https://github.com/oorabona/db-semantic-planner/issues/202)) ([6b4422d](https://github.com/oorabona/db-semantic-planner/commit/6b4422d79768f8bd4cf70d95eecc484ebb034e92)), closes [#179](https://github.com/oorabona/db-semantic-planner/issues/179)
* **adapter-pgsql:** Deterministically order include json_agg arrays by primary key ([#203](https://github.com/oorabona/db-semantic-planner/issues/203)) ([8e6da3a](https://github.com/oorabona/db-semantic-planner/commit/8e6da3a035c292a36ac98cf1ef18a76203ecfa51)), closes [#196](https://github.com/oorabona/db-semantic-planner/issues/196)
* **nql:** Support hasMany relation columns from a binding-final read ([#194](https://github.com/oorabona/db-semantic-planner/issues/194)) ([da0d49b](https://github.com/oorabona/db-semantic-planner/commit/da0d49b12e517e2f15676e17ef8809405cedbde2)), closes [#192](https://github.com/oorabona/db-semantic-planner/issues/192)
* **nql:** Support include() hydration from a binding-final read ([#197](https://github.com/oorabona/db-semantic-planner/issues/197)) ([9e1a07d](https://github.com/oorabona/db-semantic-planner/commit/9e1a07da0f448474966542854cd56a2ec8da9d3a)), closes [#192](https://github.com/oorabona/db-semantic-planner/issues/192)
* **nql:** Support multi-level include() from a binding-final read ([#198](https://github.com/oorabona/db-semantic-planner/issues/198)) ([831ddc7](https://github.com/oorabona/db-semantic-planner/commit/831ddc7360d4af30eab3ea2132b0cfea47ba279d)), closes [#192](https://github.com/oorabona/db-semantic-planner/issues/192)
* **nql:** Support scalar multi-hop relation columns from a binding-final read ([#200](https://github.com/oorabona/db-semantic-planner/issues/200)) ([66062e3](https://github.com/oorabona/db-semantic-planner/commit/66062e3320d59540cbba4e8aeb329c2f0029ee44)), closes [#192](https://github.com/oorabona/db-semantic-planner/issues/192)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.5.0
    * @dbsp/types bumped to 1.5.0

## [1.5.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.4.0...adapter-pgsql-v1.5.0) (2026-06-19)


### Features

* **nql:** Support relation filters from single-source binding reads ([#189](https://github.com/oorabona/db-semantic-planner/issues/189)) ([fb76c10](https://github.com/oorabona/db-semantic-planner/commit/fb76c10dc6540971524e87cae37d4f6e35df85d2)), closes [#182](https://github.com/oorabona/db-semantic-planner/issues/182)
* **nql:** Support scalar relation columns from single-source binding reads ([#191](https://github.com/oorabona/db-semantic-planner/issues/191)) ([f6d0ad4](https://github.com/oorabona/db-semantic-planner/commit/f6d0ad4eb50101f8270ad8b78320e63fa69f8c5f)), closes [#182](https://github.com/oorabona/db-semantic-planner/issues/182)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.4.0
    * @dbsp/types bumped to 1.4.0

## [1.4.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.3.0...adapter-pgsql-v1.4.0) (2026-06-18)


### Features

* **adapter-pgsql:** Gate NQL text surface by dialect capabilities ([#187](https://github.com/oorabona/db-semantic-planner/issues/187)) ([f536b9a](https://github.com/oorabona/db-semantic-planner/commit/f536b9a809f627007fc2586d66e87e8aa3060cd5)), closes [#183](https://github.com/oorabona/db-semantic-planner/issues/183)
* **nql:** Support binding-final tag queries ([#184](https://github.com/oorabona/db-semantic-planner/issues/184)) ([f4ccf6d](https://github.com/oorabona/db-semantic-planner/commit/f4ccf6d32a7c65afc9a1ada9506877a827f92c2a)), closes [#176](https://github.com/oorabona/db-semantic-planner/issues/176)
* **nql:** Support ordered multi-mutation tag programs ([#185](https://github.com/oorabona/db-semantic-planner/issues/185)) ([7ddebfa](https://github.com/oorabona/db-semantic-planner/commit/7ddebfa4b2c6c5f7a234c0f94e9dd98753c8074f)), closes [#173](https://github.com/oorabona/db-semantic-planner/issues/173)


### Bug Fixes

* **adapter-pgsql:** Fail loud on composite FK mutation exists guards ([#180](https://github.com/oorabona/db-semantic-planner/issues/180)) ([f5898b0](https://github.com/oorabona/db-semantic-planner/commit/f5898b0ce42d75d2c44c15650484ffe9ec3a806e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.3.0
    * @dbsp/types bumped to 1.3.0

## [1.3.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.2.1...adapter-pgsql-v1.3.0) (2026-06-16)


### Features

* **adapter-pgsql:** Support conditional upsert ON CONFLICT DO UPDATE SET ... WHERE ([#172](https://github.com/oorabona/db-semantic-planner/issues/172)) ([ddf5d2c](https://github.com/oorabona/db-semantic-planner/commit/ddf5d2c69178dbd6e231955a922bf99853763b3a)), closes [#160](https://github.com/oorabona/db-semantic-planner/issues/160)
* **nql:** Support tagged template mutations ([#175](https://github.com/oorabona/db-semantic-planner/issues/175)) ([c78e89e](https://github.com/oorabona/db-semantic-planner/commit/c78e89e00479359f67f50a3c00edf7fdc63aec18))


### Bug Fixes

* **adapter-pgsql:** Resolve relation aliases in distinctOn() columns ([#169](https://github.com/oorabona/db-semantic-planner/issues/169)) ([bc5ea35](https://github.com/oorabona/db-semantic-planner/commit/bc5ea351f85af0b57b3b0777eb18cbea91e37e9f)), closes [#168](https://github.com/oorabona/db-semantic-planner/issues/168)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.2.0
    * @dbsp/types bumped to 1.2.0

## [1.2.1](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.2.0...adapter-pgsql-v1.2.1) (2026-06-12)


### Bug Fixes

* **adapter-pgsql:** Reserve manual join aliases to prevent include collision ([#166](https://github.com/oorabona/db-semantic-planner/issues/166)) ([1f53f86](https://github.com/oorabona/db-semantic-planner/commit/1f53f86381214ddfb6f6f5ecf450cceec126ecf4)), closes [#162](https://github.com/oorabona/db-semantic-planner/issues/162)

## [1.2.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.1.1...adapter-pgsql-v1.2.0) (2026-06-12)


### Features

* **nql:** General named parameters, tag binding, and nqlRaw() ([#165](https://github.com/oorabona/db-semantic-planner/issues/165)) ([905c323](https://github.com/oorabona/db-semantic-planner/commit/905c323f6a9a907dd39a86950e746d8dd5822a61)), closes [#134](https://github.com/oorabona/db-semantic-planner/issues/134)


### Bug Fixes

* **adapter-pgsql:** Multi-path join aliasing and result hydration ([#163](https://github.com/oorabona/db-semantic-planner/issues/163)) ([130f53f](https://github.com/oorabona/db-semantic-planner/commit/130f53f0630c5655ac13f8b755f8730c22c59b41)), closes [#154](https://github.com/oorabona/db-semantic-planner/issues/154)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.1.0
    * @dbsp/types bumped to 1.1.0

## [1.1.1](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.1.0...adapter-pgsql-v1.1.1) (2026-06-10)


### Bug Fixes

* **adapter-pgsql:** Validate escape-hatch and DDL token surfaces against injection ([7487b7b](https://github.com/oorabona/db-semantic-planner/commit/7487b7b0f681c51984186c91b5aef63737ae15a8))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.0.5

## [1.1.0](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.0.3...adapter-pgsql-v1.1.0) (2026-06-05)


### Features

* **adapter-pgsql:** Support cast() expressions in SELECT column lists ([c88742a](https://github.com/oorabona/db-semantic-planner/commit/c88742a428f9cf6ca73fb29656ee6c3218bb0e27))


### Bug Fixes

* **adapter-pgsql:** CompareSchemata ignoreUnmanagedExtensions option (+ e2e image bump) ([4028937](https://github.com/oorabona/db-semantic-planner/commit/402893747061157f6794e445e3155bdbb63e289c))
* **adapter-pgsql:** Guard subquery modifiers on every path via an emission chokepoint ([fc85e55](https://github.com/oorabona/db-semantic-planner/commit/fc85e550ea407121bb90c71c3bbc97eeffcab22e))
* **core:** IN-to-EXISTS done properly + inline-EXISTS refactor ([db38526](https://github.com/oorabona/db-semantic-planner/commit/db3852655e870e328a23dee3c1eb117e252474d7))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.0.4
    * @dbsp/types bumped to 1.0.3

## [1.0.3](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.0.2...adapter-pgsql-v1.0.3) (2026-06-04)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.0.3
    * @dbsp/types bumped to 1.0.2

## [1.0.2](https://github.com/oorabona/db-semantic-planner/compare/adapter-pgsql-v1.0.1...adapter-pgsql-v1.0.2) (2026-06-04)


### Bug Fixes

* Launch-gating correctness & injection-hardening for 1.0.2 ([#135](https://github.com/oorabona/db-semantic-planner/issues/135)) ([cbcd22e](https://github.com/oorabona/db-semantic-planner/commit/cbcd22e2e105b9bb86a4496733442d70d05a28cc))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/core bumped to 1.0.2
