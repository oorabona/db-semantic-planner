# Changelog

## [12.0.0](https://github.com/oorabona/db-semantic-planner/compare/types-v11.2.1...types-v12.0.0) (2027-01-02)


### ⚠ BREAKING CHANGES

* **core,types,adapter-pgsql,adapter-sqlite:** an adapter needs the method `resolveIncludeStrategy()`. `createOrm()` accepts an adapter without it, and then plans only joins where the application chose no strategy.
* **core,types,adapter-pgsql,adapter-sqlite:** an adapter declares `answers` on its compiled statements. Gone are `supportsArrayType`, `supportsRangeTypes`, `supportsJsonOperators`, `supportsRowLevelLocks`, `supportsLockWaitPolicies`, `supportsSetOperationTail`, `supportsInsertMatchInput`, `supportsBatchDuplicateMatchCheck` and `nqlRefusal`. The compile methods refuse the option `dialectCapabilities`. The upgrade guide says what an author of an adapter writes.
* **core,types,adapter-pgsql:** a hook that reads these intents sees the kind `operation`, with the name `textSearch`, `textScore` or `range`, and `ExpressionIntent` has one more member. An adapter compiles the three operations or refuses them. The upgrade guide gives their data.
* **types,core,adapter-pgsql:** `AdapterCapabilities` loses `supportsReturning`, `supportsSchemas`, `supportsWindowFunctions`, `supportsArrayType` and `supportsRecursiveCTE`. `DialectCapabilities` loses `supportsReturning`, `supportsSchemas`, `supportsWindowFunctions`, `supportsJsonType`, `supportsTransactionTimeout`, `recursivePathStyle`, `stringConcatStyle`, `identifierQuote`, `parameterStyle`, `limitStyle` and `booleanStyle`. An application that reads one of them from an adapter gets `undefined`. `@dbsp/types` no longer exports `FeatureTranslator`, `TranslationContext`, `DDLFeatureElementMap` and `DDLFeatureVersionRange`. `@dbsp/core/internal` no longer exports `MYSQL_CAPABILITIES`, `DUCKDB_CAPABILITIES` and `MSSQL_CAPABILITIES`. The upgrade guide lists what to delete.
* **adapter-pgsql,core,types,cli:** a model that still has rlsEnabled or policies is refused, and so are these names in the options of schema(): write them in an entry of withRowSecurity(). @dbsp/types loses PolicyIR, TableIR.rlsEnabled, TableIR.policies, the DDL feature rowLevelSecurity and the capability supportsDDLRowLevelSecurity. The name of a policy is the one of the database, as written: dbCasing does not change it. SQLite refuses any declaration of row-level security. The upgrading guide has the whole list.
* **nql,core,adapter-pgsql,types:** a bind, a with, withCte() and recursive() refuse the name of a table, declared or as stored in the database. Give the query another name. To keep some rows of a related table, write the condition in the relation. A schema that declares a table only to give types to a query of that name must drop the table or rename the query.
* **adapter-pgsql:** after a bind in NQL, the lists of a to-many relation or of a hierarchy hold the values of a direct select: a bigint, the exact text of a decimal, a Date, a Buffer or NaN where they had JSON numbers and strings. JSON.stringify() refuses a bigint. A list of a bigint column declared
* **core,types,adapter-pgsql:** createPgPhysicalModel() accepts these schemas; the refusal comes from generateDDL() and from the comparison. PgPhysicalModel has a new required field, computedNameCollisions. SchemaTranslationAnswers loses primaryKeyName and uniqueConstraintName. dbsp introspect and getSchemaFromDb() return the constraints that they left out. onConflictConstraint('pk_<table>') is refused when no constraint is declared under that exact name and another constraint of the table has it after dbCasing. PG_CREATION_DIGEST_FORMAT is no longer the format of a
* **core:** an include of a to-many relation with nested output refuses the lateral strategy. Remove the default or change the hint, and read the relation as an array.
* **core,types,adapter-pgsql:** schema() refuses exportCsv and importCsv as the declared name of a relation, as it does for storageSize. Give the relation another name.
* Node.js 22 is no longer supported. Run Node.js 24 or later.

### Features

* **adapter-pgsql,core,types,cli:** Declare row-level security in the PostgreSQL adapter ([#2379](https://github.com/oorabona/db-semantic-planner/issues/2379)) ([bf75374](https://github.com/oorabona/db-semantic-planner/commit/bf753744e59c8d2eed7f8887afb2dab22822ab3f)), closes [#2122](https://github.com/oorabona/db-semantic-planner/issues/2122)
* **core,types,adapter-pgsql,adapter-sqlite:** Let a compiled statement say what it does ([#2396](https://github.com/oorabona/db-semantic-planner/issues/2396)) ([816d683](https://github.com/oorabona/db-semantic-planner/commit/816d68386021d5d3858302a5ce47d5223ec9e9b5))
* **core,types,adapter-pgsql,adapter-sqlite:** Let the adapter choose how to read an include ([#2399](https://github.com/oorabona/db-semantic-planner/issues/2399)) ([3aa0f25](https://github.com/oorabona/db-semantic-planner/commit/3aa0f25b63e07c4f18046aa7d6bfee4b6f377018))
* **core,types,adapter-pgsql:** Export and import a table as CSV ([#2366](https://github.com/oorabona/db-semantic-planner/issues/2366)) ([291671e](https://github.com/oorabona/db-semantic-planner/commit/291671ea61ef593ed51069ea39e647d7b776453e))
* **core,types,adapter-pgsql:** Let the adapter write a text search and a range ([#2387](https://github.com/oorabona/db-semantic-planner/issues/2387)) ([ff747e7](https://github.com/oorabona/db-semantic-planner/commit/ff747e7edd78ebf6407ca0edbb8acab0d71b5564)), closes [#1692](https://github.com/oorabona/db-semantic-planner/issues/1692)
* **nql,core,adapter-pgsql,types:** Refuse a query that has the name of a table ([#2371](https://github.com/oorabona/db-semantic-planner/issues/2371)) ([dedd355](https://github.com/oorabona/db-semantic-planner/commit/dedd35505b0ec26a6cd4ec858ef9641a41e8be40)), closes [#2012](https://github.com/oorabona/db-semantic-planner/issues/2012) [#2068](https://github.com/oorabona/db-semantic-planner/issues/2068) [#2201](https://github.com/oorabona/db-semantic-planner/issues/2201) [#2301](https://github.com/oorabona/db-semantic-planner/issues/2301) [#2316](https://github.com/oorabona/db-semantic-planner/issues/2316) [#1013](https://github.com/oorabona/db-semantic-planner/issues/1013) [#1469](https://github.com/oorabona/db-semantic-planner/issues/1469) [#1439](https://github.com/oorabona/db-semantic-planner/issues/1439) [#1209](https://github.com/oorabona/db-semantic-planner/issues/1209) [#1350](https://github.com/oorabona/db-semantic-planner/issues/1350) [#1618](https://github.com/oorabona/db-semantic-planner/issues/1618) [#1871](https://github.com/oorabona/db-semantic-planner/issues/1871) [#1860](https://github.com/oorabona/db-semantic-planner/issues/1860) [#2175](https://github.com/oorabona/db-semantic-planner/issues/2175) [#2179](https://github.com/oorabona/db-semantic-planner/issues/2179) [#2208](https://github.com/oorabona/db-semantic-planner/issues/2208)
* **types,core,adapter-pgsql:** Remove the adapter declarations that nothing reads ([#2383](https://github.com/oorabona/db-semantic-planner/issues/2383)) ([b0202b6](https://github.com/oorabona/db-semantic-planner/commit/b0202b67a1bea7cedd8da92578a0e311f85c1da3))


### Bug Fixes

* **adapter-pgsql,core,types:** List the policies of a read schema in boundTo ([#2376](https://github.com/oorabona/db-semantic-planner/issues/2376)) ([60ab8d3](https://github.com/oorabona/db-semantic-planner/commit/60ab8d358959855335525bfaff27c32a658a19ef))
* **adapter-pgsql:** Read the lists that follow a bind as their column ([#2145](https://github.com/oorabona/db-semantic-planner/issues/2145)) ([75d63f2](https://github.com/oorabona/db-semantic-planner/commit/75d63f21efd488925e54b62a1e7794cd12ef3e90)), closes [#2113](https://github.com/oorabona/db-semantic-planner/issues/2113)
* **core,types,adapter-pgsql:** Count computed names only on creation ([#2067](https://github.com/oorabona/db-semantic-planner/issues/2067)) ([0644653](https://github.com/oorabona/db-semantic-planner/commit/06446532b81b98ff09ca0016637845eefe9a92a8)), closes [#1881](https://github.com/oorabona/db-semantic-planner/issues/1881)
* **core:** Refuse lateral on a to-many include with nested output ([#2109](https://github.com/oorabona/db-semantic-planner/issues/2109)) ([73ad4d8](https://github.com/oorabona/db-semantic-planner/commit/73ad4d82082e0b05420ca1a8142e219291eaaa81)), closes [#1987](https://github.com/oorabona/db-semantic-planner/issues/1987)


### Build System

* Require Node.js 24 or later ([#2350](https://github.com/oorabona/db-semantic-planner/issues/2350)) ([a7811e0](https://github.com/oorabona/db-semantic-planner/commit/a7811e0b01f2f7a3d5bacb0e165debd2b4ae3f6f)), closes [#2230](https://github.com/oorabona/db-semantic-planner/issues/2230)

## [11.2.1](https://github.com/oorabona/db-semantic-planner/compare/types-v11.2.0...types-v11.2.1) (2027-01-01)


### Bug Fixes

* **core,adapter-pgsql:** Reach the table the ORM reads from the table helpers ([#2355](https://github.com/oorabona/db-semantic-planner/issues/2355)) ([56b9c4d](https://github.com/oorabona/db-semantic-planner/commit/56b9c4d8de07534663cb26abbc705d36c2156561)), closes [#2347](https://github.com/oorabona/db-semantic-planner/issues/2347)

## [11.2.0](https://github.com/oorabona/db-semantic-planner/compare/types-v11.1.1...types-v11.2.0) (2026-12-31)


### Features

* **adapter-sqlite:** Add direct schema and table maintenance helpers ([#2319](https://github.com/oorabona/db-semantic-planner/issues/2319)) ([dd242f0](https://github.com/oorabona/db-semantic-planner/commit/dd242f09ebcad12420d14f12ec8c84dea3e65ff9))
* **adapter-sqlite:** Execute composed NQL reads ([#2302](https://github.com/oorabona/db-semantic-planner/issues/2302)) ([fd56ca7](https://github.com/oorabona/db-semantic-planner/commit/fd56ca7b2c48c95e63965bde8b4a3174e4f74e2a)), closes [#2223](https://github.com/oorabona/db-semantic-planner/issues/2223)
* **adapter-sqlite:** Execute ordered NQL programs with scalar bindings ([#2310](https://github.com/oorabona/db-semantic-planner/issues/2310)) ([b43ea34](https://github.com/oorabona/db-semantic-planner/commit/b43ea34c67e4cd427231f0ca97d32fce58f3fe3d)), closes [#2223](https://github.com/oorabona/db-semantic-planner/issues/2223)
* **adapter-sqlite:** Execute ordinary NQL reads ([#2299](https://github.com/oorabona/db-semantic-planner/issues/2299)) ([b0bb5aa](https://github.com/oorabona/db-semantic-planner/commit/b0bb5aa5203292fe96a8bd6b10aeaad71e0fc696)), closes [#2223](https://github.com/oorabona/db-semantic-planner/issues/2223)
* **adapter-sqlite:** Expose native execution and offline compilation ([2702a18](https://github.com/oorabona/db-semantic-planner/commit/2702a18e974d903e34d140214e1a964d29f83507))
* **adapter-sqlite:** Read NQL relations through bindings ([b7c2af2](https://github.com/oorabona/db-semantic-planner/commit/b7c2af2f10aa0c25a3f19e0de01bdffb9e4b6331)), closes [#2223](https://github.com/oorabona/db-semantic-planner/issues/2223) [#2236](https://github.com/oorabona/db-semantic-planner/issues/2236)
* **adapter-sqlite:** Read ordinary relation includes ([#2278](https://github.com/oorabona/db-semantic-planner/issues/2278)) ([c85533b](https://github.com/oorabona/db-semantic-planner/commit/c85533bd803acb0eb47300df5827e3d47bbd8890))
* **adapter-sqlite:** Run portable queries and transactions ([#2231](https://github.com/oorabona/db-semantic-planner/issues/2231)) ([722f2e5](https://github.com/oorabona/db-semantic-planner/commit/722f2e5491a966a164e4b9d2c732ff7b2da038b3)), closes [#2221](https://github.com/oorabona/db-semantic-planner/issues/2221)
* **adapter-sqlite:** Stream typed SQLite reads ([#2273](https://github.com/oorabona/db-semantic-planner/issues/2273)) ([3c3976f](https://github.com/oorabona/db-semantic-planner/commit/3c3976f88133445bcf6f36bdf7f0062f8157bad5))
* **adapter-sqlite:** Write from NQL bindings and compose final reads ([#2311](https://github.com/oorabona/db-semantic-planner/issues/2311)) ([4163887](https://github.com/oorabona/db-semantic-planner/commit/416388709a188e5b3ba93b431b4a32e952688f4c)), closes [#2223](https://github.com/oorabona/db-semantic-planner/issues/2223)
* **cli:** Generate, verify, and introspect SQLite schemas (Fixes [#2322](https://github.com/oorabona/db-semantic-planner/issues/2322)) ([cf39fc9](https://github.com/oorabona/db-semantic-planner/commit/cf39fc941064d8d6d77085e1787b388f9158371c))


### Bug Fixes

* **adapter-sqlite:** Admit supported schema declarations (Fixes [#2257](https://github.com/oorabona/db-semantic-planner/issues/2257)) ([a1b8b06](https://github.com/oorabona/db-semantic-planner/commit/a1b8b06df79bfd66e757ce7a169d778c01394915)), closes [#2236](https://github.com/oorabona/db-semantic-planner/issues/2236)

## [11.1.1](https://github.com/oorabona/db-semantic-planner/compare/types-v11.1.0...types-v11.1.1) (2026-12-26)


### Bug Fixes

* **cli:** Run the statements of a program that writes one after the other ([#2218](https://github.com/oorabona/db-semantic-planner/issues/2218)) ([110dff7](https://github.com/oorabona/db-semantic-planner/commit/110dff72a0d209f1b961dd00e775af82caa0a14b))
* **core,adapter-pgsql:** Order an include by a UNIQUE constraint of several columns ([#2196](https://github.com/oorabona/db-semantic-planner/issues/2196)) ([5e4705d](https://github.com/oorabona/db-semantic-planner/commit/5e4705d2d870ecd0e14a1f70071d73f63fd592bc)), closes [#2172](https://github.com/oorabona/db-semantic-planner/issues/2172)
* **core,types,cli:** Announce no CTE that the statement lacks ([#2189](https://github.com/oorabona/db-semantic-planner/issues/2189)) ([97dc809](https://github.com/oorabona/db-semantic-planner/commit/97dc8094f3d8482cc016e43c8611059c85ffb92c)), closes [#2182](https://github.com/oorabona/db-semantic-planner/issues/2182)
* **nql:** Compile or refuse by name the expressions and columns NQL misread ([#2210](https://github.com/oorabona/db-semantic-planner/issues/2210)) ([22e3f31](https://github.com/oorabona/db-semantic-planner/commit/22e3f31891bc17fc313fa25db4c95cc50c028117)), closes [#2009](https://github.com/oorabona/db-semantic-planner/issues/2009) [#1109](https://github.com/oorabona/db-semantic-planner/issues/1109) [#2045](https://github.com/oorabona/db-semantic-planner/issues/2045) [#1858](https://github.com/oorabona/db-semantic-planner/issues/1858) [#2000](https://github.com/oorabona/db-semantic-planner/issues/2000) [#1876](https://github.com/oorabona/db-semantic-planner/issues/1876) [#1845](https://github.com/oorabona/db-semantic-planner/issues/1845)
* **types,adapter-pgsql:** Keep the exact rows of a bind between statements ([#2213](https://github.com/oorabona/db-semantic-planner/issues/2213)) ([8f505cc](https://github.com/oorabona/db-semantic-planner/commit/8f505ccc6b0e2855fc6b8adc852b5e002aeeafb8)), closes [#2181](https://github.com/oorabona/db-semantic-planner/issues/2181) [#2183](https://github.com/oorabona/db-semantic-planner/issues/2183) [#1645](https://github.com/oorabona/db-semantic-planner/issues/1645)
* **types,nql,core,docs:** Run a final with or set operation after a write ([#2215](https://github.com/oorabona/db-semantic-planner/issues/2215)) ([158b000](https://github.com/oorabona/db-semantic-planner/commit/158b000c01b40cfccb8f434e46ee85bd364353a8))

## [11.1.0](https://github.com/oorabona/db-semantic-planner/compare/types-v11.0.0...types-v11.1.0) (2026-12-25)


### Features

* **core,adapter-pgsql,cli:** Declare the order and name of a primary key, or none ([#2176](https://github.com/oorabona/db-semantic-planner/issues/2176)) ([fb66573](https://github.com/oorabona/db-semantic-planner/commit/fb66573a886442c05b932f6951381a0458b0bd13)), closes [#1933](https://github.com/oorabona/db-semantic-planner/issues/1933) [#1742](https://github.com/oorabona/db-semantic-planner/issues/1742) [#1969](https://github.com/oorabona/db-semantic-planner/issues/1969)
* **core,types,adapter-pgsql,cli:** Export types, enums, CHECKs and sequences ([#2102](https://github.com/oorabona/db-semantic-planner/issues/2102)) ([5662809](https://github.com/oorabona/db-semantic-planner/commit/56628092a9b007cd0dd0a1fe86082fee57befa80)), closes [#1932](https://github.com/oorabona/db-semantic-planner/issues/1932) [#2104](https://github.com/oorabona/db-semantic-planner/issues/2104)
* **core,types,adapter-pgsql,cli:** Name what an exported schema cannot say ([#2146](https://github.com/oorabona/db-semantic-planner/issues/2146)) ([dcf38f6](https://github.com/oorabona/db-semantic-planner/commit/dcf38f62e50066ae21c63135b670b2d2863b9623)), closes [#1786](https://github.com/oorabona/db-semantic-planner/issues/1786) [#1790](https://github.com/oorabona/db-semantic-planner/issues/1790)


### Bug Fixes

* **adapter-pgsql:** Leave a view or a foreign table the schema does not declare ([#2121](https://github.com/oorabona/db-semantic-planner/issues/2121)) ([56a4e83](https://github.com/oorabona/db-semantic-planner/commit/56a4e83b068315061f88b33378d69907d13a96fc)), closes [#1722](https://github.com/oorabona/db-semantic-planner/issues/1722)
* **types,core,adapter-pgsql,cli:** Compare a replayed creation with the recorded one ([#2063](https://github.com/oorabona/db-semantic-planner/issues/2063)) ([893d11c](https://github.com/oorabona/db-semantic-planner/commit/893d11c2c74b24f753e54afa08307db088edcfd6)), closes [#1998](https://github.com/oorabona/db-semantic-planner/issues/1998)
* **types,nql,core:** Test both bounds of a period on one related row ([#2078](https://github.com/oorabona/db-semantic-planner/issues/2078)) ([b6813c0](https://github.com/oorabona/db-semantic-planner/commit/b6813c03608bed6bd7027fdb4530f2baabce00eb)), closes [#2011](https://github.com/oorabona/db-semantic-planner/issues/2011)

## [11.0.0](https://github.com/oorabona/db-semantic-planner/compare/types-v10.2.0...types-v11.0.0) (2026-12-25)


### ⚠ BREAKING CHANGES

* **core:** a column name that the queried tables do not declare no longer compiles, nor does a name in a string variable: columnName(table, name) checks it at run time and returns it typed. After count(), sum(), avg(), min(), max() or coalesce(), the row has only the columns the SQL returns, and count() is a bigint. An alias must be given before it is used. The guide page "Column names" lists each call that stops compiling with what to write instead.
* **nql,core,adapter-pgsql,types:** in an NQL quantifier with an alias, a name written without the alias no longer reads the related row, without an error: `departments | where some(staff as s, name = 'x')` compares the name of the department. Write `s.name` for the employee. The name of a table that several aliased rows could mean, `count(*)` in the condition of a quantifier, a JSON condition on an unknown column and a column as the value of `@>` or `<@` are refused.
* **core,types,adapter-pgsql,cli:** getSchemaFromDb() no longer uses the relation names of adapter.introspect(): include('posts') on users becomes include('author_posts'). With dbCasing "snake_case", column author_id becomes authorId. A recursive include with direction 'ancestors' through the inverse of a UNIQUE foreign key to the same table is refused: use 'descendants'.
* **adapter-pgsql:** dbsp verify fails on a foreign key whose name differs from the declared one. A missing foreign key is added under its declared name instead of the derived one. ChangeKind has two new members.
* **core,adapter-pgsql,types:** a non-recursive include with the cte strategy throws InvalidOperationError instead of returning rows without the relation; ResolvedIncludeNode.cteRange is removed.
* **adapter-pgsql:** an included date or timestamp is a Date, an infinite one is a number, bytea is a Buffer, and intervals, points and arrays are what the parser of the connection returns. The SQL of dump() changes for them.
* **core,adapter-pgsql,types:** paginate() totals now equal the rows all() returns for distinct, grouped, aggregate, joined and inner-include reads and under beforeQuery hooks, so totals that were wrong change value. paginate() on a locked read now runs instead of failing. An adapter that does not call enableCountReads() refuses paginate() unless withCount is false. An afterQuery hook that replaces the count rows must leave one row with a whole non-negative _count.
* **core:** a comparison now reports a foreign key whose MATCH FULL, ON DELETE column list or DEFERRABLE INITIALLY IMMEDIATE is missing from the schema, and migratePg refuses it. Declare the attribute in ref(), as dbsp introspect writes it.
* **core,adapter-pgsql:** a name that several includes or joins can answer is refused, and the message lists the names to write, such as 'manager.mentor'. A name that no range of the query answers is refused before the SQL is sent. relationColumn() with the path of an include puts its value in the row of that include. A typed path in the where of an include names the relation only. A table joined under the name of a CTE is read by its own columns. Some queries read another row without an error: a relation name reads the root's own include whatever the order of the includes, and before a table of that name joined under another alias; a scalar body in a relation predicate reads the includes of that predicate first. The pull request lists the five cases.
* **adapter-pgsql:** relations read from a database where two foreign keys derive one name have other names: with posts.author_id and posts.editor_id to users, posts on users becomes author_posts and editor_posts. A query with a former name is refused, and the refusal lists the relations. Write the new name, or declare the schema with ref() and its as and inverse options.
* **nql,types,adapter-pgsql:** NqlNumberLiteral.value is the text written, and LiteralExpressionIntent.value may be an ExactNumber. limit, offset, a depth and the offset of lag and lead refuse a number that is not whole or is above 9007199254740991: limit 1.9 was read as 1; limit 1.0 stays limit 1. A text function needs such a whole number or decimal quoted: write lower('9007199254740993') for text, 9007199254740993 for a number. A JSON key written as a large number is no longer rounded.
* **adapter-pgsql:** a migration that relied on CASCADE fails with 2BP01. Before, `ALTER TABLE "hr"."employees" DROP COLUMN "badge" CASCADE;` also removed a view that reads the column; after, it has no CASCADE and is refused: remove or change that view first. A changed partitioning and a removed enum value are the changes partition_change and enum_value_removal, in place of drop_table with isPartitionChange and drop_enum with isValueRemoval: generateMigrationSQL() and generateDownSQL() throw DataMigrationRequiredError, or leave them out with includeDestructive: false. dbsp verify reports partition_mismatch, enum_value_mismatch and undeclared_partition. Removing a table that is a partition or has some needs the right to lock it. A new enum, sequence or extension under the name of a removed one needs two migrations when the plan also changes an existing column.
* **core,types,adapter-pgsql:** count(*), sum() over integer and other bigint outputs are returned as bigint instead of a string, and numeric outputs as their exact text. Use .as(name, { js: 'string' }) or { js: 'number' } for another type. Compiled queries no longer call the pool's int8 and numeric parsers, and a pool with binary: true gets text results.
* **adapter-pgsql:** an extension is declared with its schema: `{ name: 'vector', schema: 'public' }` instead of `'vector'`. Use the schema where it is installed. `ModelIR.extensions` holds these objects. `migratePg` and `dbsp verify` report an extension installed in another schema.
* **core:** write the name of the relation where a table name or a camelCase form was accepted; rows are then under that name. strictMode, withStrictMode, disambiguate and the ambiguous relation errors are removed; use via or the name of the relation. In the where of an include, a typed path reads a join of its relation, an include first, and is refused when there is none, so it can filter on another row than before. An existsSubquery body built by an ORM with another schema follows that schema in its includes, so an UPDATE or DELETE can reach other rows.
* **adapter-pgsql:** indexes.drop() refuses an index of another table, and a name that designates two indexes. An absent index is an InvalidOperationError instead of a PostgreSQL error. An adapter provides dropIndex() in place of generateDropIndex(), and PgAdapter.generateTableDropIndex() is removed. An adapter that implements listIndexes() returns the database identifier of each index: before `{ name, definition, ... }`, after `{ id: '16421', name, definition, ... }`, the oid as text on PostgreSQL.
* **core:** `exists`, `some`, `every`, `none` and dotted columns on an `ancestors` or `descendants` role match rows at every level, so an update or a delete can reach more rows; name the direct role (`parent` or `children`) for one level. Grouped queries must group by the columns the condition reads from the starting row. A depth written in an NQL condition is refused; remove it.
* **core,types:** replace rawExists() with existsSubquery() and rawNotExists() with notExistsSubquery(). In hand-written intents, the kinds rawExists and rawNotExists become existsSubquery and notExistsSubquery, and the types WhereRawExistsIntent and WhereRawNotExistsIntent become WhereExistsSubqueryIntent and WhereNotExistsSubqueryIntent. The SQL is unchanged.

### Features

* **adapter-pgsql:** Use the declared name of a foreign key ([#2007](https://github.com/oorabona/db-semantic-planner/issues/2007)) ([262780a](https://github.com/oorabona/db-semantic-planner/commit/262780abf8faabceab7c61f744526a03ebe62e31))
* **core,types,adapter-pgsql,cli:** Name an introspected schema like its export ([#2051](https://github.com/oorabona/db-semantic-planner/issues/2051)) ([bbe26dc](https://github.com/oorabona/db-semantic-planner/commit/bbe26dc7f701ef583a74e882064f20e48c54243f))
* **core,types,adapter-pgsql:** Read expression outputs by their PostgreSQL type ([#1865](https://github.com/oorabona/db-semantic-planner/issues/1865)) ([f387a69](https://github.com/oorabona/db-semantic-planner/commit/f387a69caa0278db8102fc902fad845ecc7a36b8)), closes [#1733](https://github.com/oorabona/db-semantic-planner/issues/1733) [#1474](https://github.com/oorabona/db-semantic-planner/issues/1474) [#1476](https://github.com/oorabona/db-semantic-planner/issues/1476)
* **core,types:** Rename rawExists to existsSubquery ([#1806](https://github.com/oorabona/db-semantic-planner/issues/1806)) ([0bba7b8](https://github.com/oorabona/db-semantic-planner/commit/0bba7b8ab0a8bd683742465f2b88452ca66a8e15)), closes [#1730](https://github.com/oorabona/db-semantic-planner/issues/1730) [#1140](https://github.com/oorabona/db-semantic-planner/issues/1140)
* **core:** Accept only declared column names in a typed query ([#1944](https://github.com/oorabona/db-semantic-planner/issues/1944)) ([f955db9](https://github.com/oorabona/db-semantic-planner/commit/f955db9fdf9c2622ee6669717851a3d9860d6fcb))
* **core:** Carry the attributes of foreign keys ([#1917](https://github.com/oorabona/db-semantic-planner/issues/1917)) ([5cf8ac2](https://github.com/oorabona/db-semantic-planner/commit/5cf8ac2826aca4582da490f1b124ecc6eda5fed1)), closes [#1255](https://github.com/oorabona/db-semantic-planner/issues/1255) [#1762](https://github.com/oorabona/db-semantic-planner/issues/1762)


### Bug Fixes

* **adapter-pgsql:** Declare and install extensions in a chosen schema ([#1867](https://github.com/oorabona/db-semantic-planner/issues/1867)) ([c41c861](https://github.com/oorabona/db-semantic-planner/commit/c41c861e0028f030662b2cdcf84ea5a6de5b59b3))
* **adapter-pgsql:** Never give a relation name to another foreign key ([#1755](https://github.com/oorabona/db-semantic-planner/issues/1755)) ([6b00398](https://github.com/oorabona/db-semantic-planner/commit/6b00398b5a178439e892b74824e6143db8ebc8d1)), closes [#1523](https://github.com/oorabona/db-semantic-planner/issues/1523) [#1814](https://github.com/oorabona/db-semantic-planner/issues/1814) [#1750](https://github.com/oorabona/db-semantic-planner/issues/1750)
* **adapter-pgsql:** Order the changes of a table and its partitions ([#1906](https://github.com/oorabona/db-semantic-planner/issues/1906)) ([ba191b9](https://github.com/oorabona/db-semantic-planner/commit/ba191b927617b1bd103eb0a89930a78cdb1bf7b8)), closes [#1807](https://github.com/oorabona/db-semantic-planner/issues/1807)
* **adapter-pgsql:** Read an included column like a selected one ([#1960](https://github.com/oorabona/db-semantic-planner/issues/1960)) ([bb66803](https://github.com/oorabona/db-semantic-planner/commit/bb668033245dddf64d92dca53bd1ca1d385ac6bd)), closes [#1915](https://github.com/oorabona/db-semantic-planner/issues/1915)
* **adapter-pgsql:** Remove a primary key under its live name ([#1967](https://github.com/oorabona/db-semantic-planner/issues/1967)) ([a17665a](https://github.com/oorabona/db-semantic-planner/commit/a17665ab29348e8d52cda198bab3063184ccfce2)), closes [#1847](https://github.com/oorabona/db-semantic-planner/issues/1847)
* **adapter-pgsql:** Remove only the index that the caller names ([#1907](https://github.com/oorabona/db-semantic-planner/issues/1907)) ([504c436](https://github.com/oorabona/db-semantic-planner/commit/504c436c179c0c39a6b7e89c9dcd0ce9d4f3e4cc)), closes [#1704](https://github.com/oorabona/db-semantic-planner/issues/1704)
* **adapter-pgsql:** Remove only what the migration plan names ([#1868](https://github.com/oorabona/db-semantic-planner/issues/1868)) ([bd83c18](https://github.com/oorabona/db-semantic-planner/commit/bd83c186f7a584119b94fdc24231abef93e633c6)), closes [#1653](https://github.com/oorabona/db-semantic-planner/issues/1653) [#1655](https://github.com/oorabona/db-semantic-planner/issues/1655) [#1656](https://github.com/oorabona/db-semantic-planner/issues/1656) [#1658](https://github.com/oorabona/db-semantic-planner/issues/1658) [#1665](https://github.com/oorabona/db-semantic-planner/issues/1665) [#1585](https://github.com/oorabona/db-semantic-planner/issues/1585) [#1800](https://github.com/oorabona/db-semantic-planner/issues/1800)
* **core,adapter-pgsql,types:** Count the rows the paginated read returns ([#1956](https://github.com/oorabona/db-semantic-planner/issues/1956)) ([56d12a8](https://github.com/oorabona/db-semantic-planner/commit/56d12a8670d150de63355f6cc82bc67cb10e4343))
* **core,adapter-pgsql,types:** Refuse the cte strategy on a non-recursive include ([#1989](https://github.com/oorabona/db-semantic-planner/issues/1989)) ([f85dd0b](https://github.com/oorabona/db-semantic-planner/commit/f85dd0bc03aaea097416ae237d9529947ca3ea01)), closes [#1776](https://github.com/oorabona/db-semantic-planner/issues/1776)
* **core,adapter-pgsql:** Read each reference from the one range it names ([#1895](https://github.com/oorabona/db-semantic-planner/issues/1895)) ([78bd7dc](https://github.com/oorabona/db-semantic-planner/commit/78bd7dc6e03a674b44d1dbe895b2e6bae34e0daf)), closes [#1086](https://github.com/oorabona/db-semantic-planner/issues/1086) [#1259](https://github.com/oorabona/db-semantic-planner/issues/1259) [#1266](https://github.com/oorabona/db-semantic-planner/issues/1266) [#1328](https://github.com/oorabona/db-semantic-planner/issues/1328) [#1417](https://github.com/oorabona/db-semantic-planner/issues/1417) [#1503](https://github.com/oorabona/db-semantic-planner/issues/1503) [#1532](https://github.com/oorabona/db-semantic-planner/issues/1532) [#1576](https://github.com/oorabona/db-semantic-planner/issues/1576) [#1577](https://github.com/oorabona/db-semantic-planner/issues/1577) [#1813](https://github.com/oorabona/db-semantic-planner/issues/1813) [#1924](https://github.com/oorabona/db-semantic-planner/issues/1924)
* **core:** Read every level in a condition on a recursive role ([#1861](https://github.com/oorabona/db-semantic-planner/issues/1861)) ([c935d23](https://github.com/oorabona/db-semantic-planner/commit/c935d23ca57964f0380d6178e5ee995313d6fe2a)), closes [#1706](https://github.com/oorabona/db-semantic-planner/issues/1706)
* **core:** Refuse a name that no declared relation bears ([#1866](https://github.com/oorabona/db-semantic-planner/issues/1866)) ([fbe3573](https://github.com/oorabona/db-semantic-planner/commit/fbe357377153997247634a0d54e218c41b1b66c3)), closes [#1688](https://github.com/oorabona/db-semantic-planner/issues/1688) [#1679](https://github.com/oorabona/db-semantic-planner/issues/1679) [#1811](https://github.com/oorabona/db-semantic-planner/issues/1811) [#1820](https://github.com/oorabona/db-semantic-planner/issues/1820) [#1575](https://github.com/oorabona/db-semantic-planner/issues/1575)
* **nql,core,adapter-pgsql,types:** Read a name in a quantifier on one row ([#1992](https://github.com/oorabona/db-semantic-planner/issues/1992)) ([8de53c9](https://github.com/oorabona/db-semantic-planner/commit/8de53c924c5007ba31002dcb5864b0b99b4652bc)), closes [#1874](https://github.com/oorabona/db-semantic-planner/issues/1874) [#1878](https://github.com/oorabona/db-semantic-planner/issues/1878) [#1886](https://github.com/oorabona/db-semantic-planner/issues/1886) [#1887](https://github.com/oorabona/db-semantic-planner/issues/1887)
* **nql,types,adapter-pgsql:** Keep the number written in an NQL literal ([#1910](https://github.com/oorabona/db-semantic-planner/issues/1910)) ([7020c3e](https://github.com/oorabona/db-semantic-planner/commit/7020c3e52b10c775010bd26bbf784e1503abf910)), closes [#1628](https://github.com/oorabona/db-semantic-planner/issues/1628)

## [10.2.0](https://github.com/oorabona/db-semantic-planner/compare/types-v10.1.0...types-v10.2.0) (2026-12-24)


### Features

* **core,adapter-pgsql,types:** Ask for the plan of a read with explain() ([#1818](https://github.com/oorabona/db-semantic-planner/issues/1818)) ([#1889](https://github.com/oorabona/db-semantic-planner/issues/1889)) ([2f0913c](https://github.com/oorabona/db-semantic-planner/commit/2f0913c02143c329f0c447a662b45cc1dfd5ffda))
* **core:** Declare UNIQUE constraints over several columns ([#1804](https://github.com/oorabona/db-semantic-planner/issues/1804)) ([cf28501](https://github.com/oorabona/db-semantic-planner/commit/cf285018399d50f48c68df4a3fca1939a32f96ea)), closes [#1763](https://github.com/oorabona/db-semantic-planner/issues/1763)

## [10.1.0](https://github.com/oorabona/db-semantic-planner/compare/types-v10.0.0...types-v10.1.0) (2026-12-23)


### Features

* **core:** Choose whether a CTE is materialized ([#1760](https://github.com/oorabona/db-semantic-planner/issues/1760)) ([526815f](https://github.com/oorabona/db-semantic-planner/commit/526815f2c9935ace01da9fb00314dfddf1ea459a)), closes [#1735](https://github.com/oorabona/db-semantic-planner/issues/1735)


### Bug Fixes

* **adapter-pgsql:** Compute windows before the cursor boundary ([#1773](https://github.com/oorabona/db-semantic-planner/issues/1773)) ([e679b01](https://github.com/oorabona/db-semantic-planner/commit/e679b0141f6b06675ac08d9d574988cddf323716)), closes [#1607](https://github.com/oorabona/db-semantic-planner/issues/1607)
* **adapter-pgsql:** End the wait for a pool connection on abort ([#1748](https://github.com/oorabona/db-semantic-planner/issues/1748)) ([222ab5d](https://github.com/oorabona/db-semantic-planner/commit/222ab5db982250e613809474192f31ad8ecc8831)), closes [#1737](https://github.com/oorabona/db-semantic-planner/issues/1737)
* **adapter-pgsql:** Keep a JSON null when an NQL binding is written back ([#1765](https://github.com/oorabona/db-semantic-planner/issues/1765)) ([6500394](https://github.com/oorabona/db-semantic-planner/commit/650039404a2c73e91fde219e9e4e55f3b1ff8b0c)), closes [#1633](https://github.com/oorabona/db-semantic-planner/issues/1633)
* **adapter-pgsql:** Match table pattern punctuation literally ([#1757](https://github.com/oorabona/db-semantic-planner/issues/1757)) ([e8dbec1](https://github.com/oorabona/db-semantic-planner/commit/e8dbec1b52b47fd331bcecc7b22ce791162b6efc)), closes [#1548](https://github.com/oorabona/db-semantic-planner/issues/1548)

## [10.0.0](https://github.com/oorabona/db-semantic-planner/compare/types-v9.0.0...types-v10.0.0) (2026-12-19)


### ⚠ BREAKING CHANGES

* **core,adapter-pgsql:** PostgreSQL index options move under dialectOptions in TypeScript. Adapters must expose the relevant DDL generators, and PostgreSQL wrappers must forward the create-index execution argument. Adapter-backed identifier checks now propagate the adapter diagnostic.
* **core:** DeleteBuilder.cascade(), its constructor option, and DeleteIntent.cascade are removed. Configure ON DELETE CASCADE on the deployed foreign key to delete related rows.
* **core:** handle the new `invalid-target` proof and direct application or recovery result. Its assessment reason identifies the rejected target declaration without a schema context fact.
* **types:** remove SerializedProvenPlan
* **adapter-pgsql:** PostgreSQL runtime bindings verify replay of native array cells. Unproved values fail with a binding error. Present arrays require matching client encodings at the proof instants, and non-null temporal arrays are refused. Captured mutations execute in a data-modifying CTE and report its returned row count. Captured after-hooks receive the SQL used for execution. PostgreSQL's target-list budget applies to the private proof target and any hidden sort targets. Ordered snapshots that lock rows at the same SELECT level are refused.
* **adapter-pgsql:** NQL insert-from and upsert-from read the declared table and apply its configured source filter when a distinct binding or CTE uses the table's emitted name. To copy from the binding, name it explicitly and project its output columns. Compile the complete NQL bundle or provide captured bindings when calling the adapter with an extracted mutation that depends on a lexical producer or WHERE peer. A write predicate cannot use a model relation supplied only by a physical table that shares the local source's name. Give a CTE a distinct name if compilation reports an unresolved collision, and alias every output or pass explicit columns if a later producer's projection is incomplete.
* **core:** PostgreSQL cursor pagination requires a unique order by supported source columns and effective SQL bounds that permit the page and its lookahead, except for an explicit SQL limit of zero. The after-query phase starts with the hydrated page rows. Restart a traversal if an older cursor captured a different output or lost precision, and order by a unique tuple such as timestamp and ID.
* **adapter-pgsql:** PostgreSQL introspection without a schema uses the configured adapter schema when available, then the current PostgreSQL schema. Pass `{ schema: 'public' }` to retain the former selection. Await each introspection before starting another on the same pinned connection. Await ambient introspection before issuing other statements there. When borrowing a client through transaction-mode pooling, call ambient introspection inside the caller's transaction. A failure rejects waiting introspections on the pinned checkout with the first error as their cause. Passing the literal `pg_temp` alias throws a synchronous argument error. If an earlier introspection's transaction is still active when the pinned callback exits, the callback reports the unawaited transaction error. To target a temporary schema, pass its concrete catalog name on the owning connection.
* **adapter-pgsql:** A bigint column without js now reads as a JavaScript BigInt, which JSON.stringify rejects; choose js: 'number' for exactly representable integers or js: 'string' for serializable exact text. Exact decimal and numeric columns now read as strings by default; js: 'number' requires an exactly representable value preserved by an ordinary JavaScript SQL parameter. Decimal js: 'bigint' and js overrides on explicitly floating storage are rejected. Numeric references that read as strings expose their storage type to SQL expressions, and references with unresolved targets use unknown read types.
* **core:** EXISTS and NOT EXISTS predicate subqueries require an omitted projection. Use a projection-free ORM select or SubqueryExpression to test the same filtered source rows. To test rows produced by the projection, put it in a separate source and query it with a projection-free body. Malformed scalar and IN projections are refused before execution.
* **adapter-pgsql:** PostgreSQL compiled execution refuses duplicate public keys, including on empty results and in hydrated includes. The decoder preserves distinct explicit public keys when PostgreSQL returns equal names. Existing identifier restrictions still apply to NQL bindings, final reads of an earlier binding, direct simple NQL compilation, and mutation RETURNING. SDK-built PostgreSQL queries with legacy result maps must be recompiled or expressed as projectionless SQL, and changing the SQL of a query with an adapter result projection requires recompilation.

### Features

* **core:** Remove the delete cascade API ([#1685](https://github.com/oorabona/db-semantic-planner/issues/1685)) ([f66393e](https://github.com/oorabona/db-semantic-planner/commit/f66393ecfb89fad34a65c49460186629ef6c177d)), closes [#1159](https://github.com/oorabona/db-semantic-planner/issues/1159)
* **types:** Remove SerializedProvenPlan ([4354171](https://github.com/oorabona/db-semantic-planner/commit/4354171930076c545c4796374f7de0aadc913393))


### Bug Fixes

* **adapter-pgsql:** Decode compiled PostgreSQL results by position ([e1ccdd7](https://github.com/oorabona/db-semantic-planner/commit/e1ccdd7131e2b6b62fbce530a9a2de4d535acc50))
* **adapter-pgsql:** Define default bigint and decimal read types ([#1567](https://github.com/oorabona/db-semantic-planner/issues/1567)) ([aef36a0](https://github.com/oorabona/db-semantic-planner/commit/aef36a0097039937be622a4be1f83aba0f335c22))
* **adapter-pgsql:** Honor PostgreSQL introspection schema selection ([#1574](https://github.com/oorabona/db-semantic-planner/issues/1574)) ([74d7044](https://github.com/oorabona/db-semantic-planner/commit/74d70442f3a46057d43b6a12faf21a53215bf09e))
* **adapter-pgsql:** Preserve native array values in NQL bindings ([cea88c3](https://github.com/oorabona/db-semantic-planner/commit/cea88c30df26f43af252ba54d5db377426427162))
* **adapter-pgsql:** Preserve selected NQL write sources ([a2b4d0a](https://github.com/oorabona/db-semantic-planner/commit/a2b4d0adf59e19aa4a65d763c18eb4d47b150c4c))
* **core:** Classify invalid transition targets ([#1683](https://github.com/oorabona/db-semantic-planner/issues/1683)) ([bb9231d](https://github.com/oorabona/db-semantic-planner/commit/bb9231d4d66eebd99db6a7bbc6bb7cedee2db5bb)), closes [#402](https://github.com/oorabona/db-semantic-planner/issues/402)
* **core:** Resume cursor pages from compiled order keys ([92e0ed9](https://github.com/oorabona/db-semantic-planner/commit/92e0ed98d299935d9506396be2b9e29e462213dc)), closes [#1131](https://github.com/oorabona/db-semantic-planner/issues/1131) [#1613](https://github.com/oorabona/db-semantic-planner/issues/1613)
* **core:** Validate structural predicate subquery bodies ([#1560](https://github.com/oorabona/db-semantic-planner/issues/1560)) ([f67d045](https://github.com/oorabona/db-semantic-planner/commit/f67d04564a249aa855f5314e256b88a6a421aa3e))


### Code Refactoring

* **core,adapter-pgsql:** Move SQL helper policy to the adapter ([#1709](https://github.com/oorabona/db-semantic-planner/issues/1709)) ([a722fff](https://github.com/oorabona/db-semantic-planner/commit/a722fff39f4c34a492bed409f28fc8a72958010b)), closes [#883](https://github.com/oorabona/db-semantic-planner/issues/883)

## [9.0.0](https://github.com/oorabona/db-semantic-planner/compare/types-v8.3.1...types-v9.0.0) (2026-12-15)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** comparisons of numeric columns with JavaScript numbers are exact. Matches that relied on float8 rounding disappear. Round explicitly or declare a double-precision comparison when needed. For a real column, PostgreSQL binds the array as real. A JavaScript 0.1 matches a row stored as 0.1::real. Cast both operands to double precision to compare at that precision. Narrow inferred arrays reject out-of-range values. Filter such values or use an explicitly wider comparison type.
* **core:** Mixed value positions recognize expressions and builders by their library-issued identity. Plain parameter-shaped documents (`{ kind: 'param', value }`) and outer-reference-shaped documents (`{ kind: 'ref', column, outer: true }`) bind whole where the carrier accepts data. Use `param()` or `outerRef()` for expression behavior.
* **adapter-pgsql:** Direct NQL insert-from through the NQL tag or PostgreSQL NQL bundle compiler now maps source and target columns by their declared logical names. Use a binding with explicit column aliases for intentional positional copies.
* **adapter-pgsql:** With array_nulls=off, known array parameters whose SQL NULL elements would be stored as text now fail with 22P02. Editing input or published CompiledQuery parameters after compilation no longer changes the values sent at execution.
* **adapter-pgsql:** Native `json` columns receive exact authored text through these array writes. Expression indexes, CHECK constraints, triggers, and conflict detection observe the supplied text. Native `json` accepts escaped U+0000 unless an expression needs JSONB. An NQL program can still roll back on subsequent JSONB rematerialization. A mixed write to native `json` can fail with `54000` and write nothing when the binary envelope for a generated document exceeds PostgreSQL's JSONB size limit of about 256 MiB. Write that generated value in a separate batch with `dbType: 'pg_catalog.jsonb'` to retain the historical transport, and keep authored strings in the inferred batch to preserve their exact text. PostgreSQL's per-value rendering limits apply near 1 GiB. The textual envelope used for physical `text` can hit those limits before a direct assignment. Use explicit `pg_catalog.jsonb` for such a value. Unsupported inferred application scalars can fail at Bind (for example `22P02`) or assignment (`22023`). An implicit array mismatch can give `42804` at Parse. A shadowing application `jsonb` can give `42846` in the update projection or `22023` at assignment. Use an explicit schema-qualified `dbType` for the intended transport and declare the actual array and use VALUES or scalar SET for a database array. Record population can evaluate neighboring application domains and raise `23502`, `23514`, or a domain-function `42501`. Use explicit `pg_catalog.json` or `pg_catalog.jsonb` to bypass population. Qualify the table when a same-named type shadows its row type, including a table named `text`. Inferred arrays use unnamed statements. Split batches that exceed PostgreSQL's Bind message limit.

### Features

* **adapter-pgsql:** Add session-ending transaction timeouts ([6dbbc48](https://github.com/oorabona/db-semantic-planner/commit/6dbbc480b34d8ffc675075b7004cdb15ed0f21cd)), closes [#445](https://github.com/oorabona/db-semantic-planner/issues/445)


### Bug Fixes

* **adapter-pgsql:** Apply default filters to NQL write sources ([6fd51e9](https://github.com/oorabona/db-semantic-planner/commit/6fd51e99d32e470888b893a7876b6550283824a4))
* **adapter-pgsql:** Guard known array parameter NULL elements ([#1397](https://github.com/oorabona/db-semantic-planner/issues/1397)) ([c2c2966](https://github.com/oorabona/db-semantic-planner/commit/c2c296608fda1f88a448e3423f720cc5d586603d))
* **adapter-pgsql:** Let PostgreSQL infer contextual parameter types ([5ed22b0](https://github.com/oorabona/db-semantic-planner/commit/5ed22b0b0fa6d9264bbe04e825d505f642404647))
* **adapter-pgsql:** Match direct NQL insert-from columns by name ([fdbc11d](https://github.com/oorabona/db-semantic-planner/commit/fdbc11d3e127968dc4f3fd7bd6165ad6c9534acc)), closes [#1345](https://github.com/oorabona/db-semantic-planner/issues/1345)
* **adapter-pgsql:** Preserve authored JSON in column-array writes ([3adaf0a](https://github.com/oorabona/db-semantic-planner/commit/3adaf0a930bf3221798044cef88bfbb2f1ca3533))
* **core:** Recognize value expressions by issued identity ([ea86927](https://github.com/oorabona/db-semantic-planner/commit/ea869271674f24053167f128786c647bf89c772c))
* **core:** Reuse fluent read statements from owned snapshots ([#1376](https://github.com/oorabona/db-semantic-planner/issues/1376)) ([4502b2f](https://github.com/oorabona/db-semantic-planner/commit/4502b2fd2fa15d311f1a297914a40ddae3fe7c87))

## [8.3.1](https://github.com/oorabona/db-semantic-planner/compare/types-v8.3.0...types-v8.3.1) (2026-12-13)


### Bug Fixes

* **core:** Normalize predicate expressions in WHERE positions ([a99abb4](https://github.com/oorabona/db-semantic-planner/commit/a99abb4be8769cdfd2c1b10c90f545cdfef134df))

## [8.3.0](https://github.com/oorabona/db-semantic-planner/compare/types-v8.2.0...types-v8.3.0) (2026-12-04)


### Features

* **adapter-pgsql:** Match returned insert rows to their inputs ([eb6401b](https://github.com/oorabona/db-semantic-planner/commit/eb6401b4b48bb3c8a65d907d8202ca91f719dfca))
* **adapter-pgsql:** Re-record a declared index after a concurrent reindex ([#1229](https://github.com/oorabona/db-semantic-planner/issues/1229)) ([487551a](https://github.com/oorabona/db-semantic-planner/commit/487551aa21402690a3f06db71f793a0190c69d7c)), closes [#1187](https://github.com/oorabona/db-semantic-planner/issues/1187)
* **core,adapter-pgsql:** End a withCte chain with an insert or upsert from a CTE ([#1246](https://github.com/oorabona/db-semantic-planner/issues/1246)) ([7d2fc02](https://github.com/oorabona/db-semantic-planner/commit/7d2fc02a3e7ea776a9e3cbc375dff2f6b41a48ff)), closes [#1212](https://github.com/oorabona/db-semantic-planner/issues/1212)
* **core,adapter-pgsql:** Insert and upsert from a batch of values ([#1231](https://github.com/oorabona/db-semantic-planner/issues/1231)) ([04872b8](https://github.com/oorabona/db-semantic-planner/commit/04872b8fce8eedb8b7c21d331c424e31d67c983c)), closes [#1189](https://github.com/oorabona/db-semantic-planner/issues/1189)
* **core:** Name a query as a CTE with withCte(name).as(query) ([#1227](https://github.com/oorabona/db-semantic-planner/issues/1227)) ([f94de4e](https://github.com/oorabona/db-semantic-planner/commit/f94de4ed6161be6f4e4f222662685278ca3d891b))
* **core:** Order, limit and offset a set operation ([#1287](https://github.com/oorabona/db-semantic-planner/issues/1287)) ([02aec3d](https://github.com/oorabona/db-semantic-planner/commit/02aec3d3e63bb2635e4bc105faac3a6945a30179))


### Bug Fixes

* **adapter-pgsql:** Keep a composite batch cell in one column ([#1258](https://github.com/oorabona/db-semantic-planner/issues/1258)) ([b745956](https://github.com/oorabona/db-semantic-planner/commit/b7459562a45bc4322c0df4bf37d6906f529fa841))

## [8.2.0](https://github.com/oorabona/db-semantic-planner/compare/types-v8.1.0...types-v8.2.0) (2026-11-30)


### Features

* **adapter-pgsql:** Add an opt-in duplicate match check to batchSet ([#1198](https://github.com/oorabona/db-semantic-planner/issues/1198)) ([4bc0cae](https://github.com/oorabona/db-semantic-planner/commit/4bc0caed707e785a1a81ad2ad5c7cde5ece85863)), closes [#1178](https://github.com/oorabona/db-semantic-planner/issues/1178)


### Bug Fixes

* **adapter-pgsql:** Rebind the columns the driver decoded from JSON ([#1207](https://github.com/oorabona/db-semantic-planner/issues/1207)) ([6e0e77c](https://github.com/oorabona/db-semantic-planner/commit/6e0e77c45481bb5fb52c4c67d33484b6d8dd171e)), closes [#1181](https://github.com/oorabona/db-semantic-planner/issues/1181)
* **core,adapter-pgsql:** Plan default filters from one source classification ([#1199](https://github.com/oorabona/db-semantic-planner/issues/1199)) ([70ac66f](https://github.com/oorabona/db-semantic-planner/commit/70ac66f46b2c3dad76c906f0e4e1a6d554d6f79f))

## [8.1.0](https://github.com/oorabona/db-semantic-planner/compare/types-v8.0.0...types-v8.1.0) (2026-11-29)


### Features

* **adapter-pgsql,cli,core,types:** Converge records and drops the indexes it manages ([5a27f80](https://github.com/oorabona/db-semantic-planner/commit/5a27f804b438b626d1cdcd578a5fb8fb2f1a7f5d)), closes [#1128](https://github.com/oorabona/db-semantic-planner/issues/1128)


### Bug Fixes

* **adapter-pgsql,core,nql:** Batch cells store what set() stores; no empty DO UPDATE SET ([#1155](https://github.com/oorabona/db-semantic-planner/issues/1155)) ([a24afdc](https://github.com/oorabona/db-semantic-planner/commit/a24afdcad5e6a7db7d0720bfb620f0169933ba9a)), closes [#1089](https://github.com/oorabona/db-semantic-planner/issues/1089) [#1096](https://github.com/oorabona/db-semantic-planner/issues/1096) [#1101](https://github.com/oorabona/db-semantic-planner/issues/1101) [#1042](https://github.com/oorabona/db-semantic-planner/issues/1042) [#1025](https://github.com/oorabona/db-semantic-planner/issues/1025)
* **core,adapter-pgsql:** Refuse or compile six silent-loss paths ([#1164](https://github.com/oorabona/db-semantic-planner/issues/1164)) ([2878adf](https://github.com/oorabona/db-semantic-planner/commit/2878adf525bd78d1c4bec2885fda85acd57d770e)), closes [#1093](https://github.com/oorabona/db-semantic-planner/issues/1093) [#1084](https://github.com/oorabona/db-semantic-planner/issues/1084) [#1075](https://github.com/oorabona/db-semantic-planner/issues/1075) [#1095](https://github.com/oorabona/db-semantic-planner/issues/1095) [#1009](https://github.com/oorabona/db-semantic-planner/issues/1009) [#1044](https://github.com/oorabona/db-semantic-planner/issues/1044) [#1145](https://github.com/oorabona/db-semantic-planner/issues/1145) [#1166](https://github.com/oorabona/db-semantic-planner/issues/1166)
* **core:** Refuse DeleteBuilder.cascade(), which deleted no related rows ([#1161](https://github.com/oorabona/db-semantic-planner/issues/1161)) ([1a63195](https://github.com/oorabona/db-semantic-planner/commit/1a63195d4d543a5287c9af62054b0cc1d3a03dc9)), closes [#1129](https://github.com/oorabona/db-semantic-planner/issues/1129)

## [8.0.0](https://github.com/oorabona/db-semantic-planner/compare/types-v7.0.0...types-v8.0.0) (2026-11-28)


### ⚠ BREAKING CHANGES

* **adapter-pgsql,core:** @dbsp/adapter-pgsql no longer exports compileUpdate, compileDelete, compileUpsert, buildOnConflictClause, compileMutation, conditionalUpdate, excludedRef, UpdateConfig, DeleteConfig, UpsertConfig, ConflictTarget, ConflictAction, WhereDispatcher or WhereHandler, and CompilerContext has no createWhereDispatcher member. compileRecursive refuses a recursive report whose start.where core did not resolve.
* **core:** SelectExecution.localConditions is removed from @dbsp/types; bodies on query-local sources use core's aliases and refuse a root outerRef() beside them.
* **core:** resolve a typed ref inside a body from its origin range ([#1117](https://github.com/oorabona/db-semantic-planner/issues/1117))

### Features

* **adapter-pgsql,core:** Delete the shared legacy WHERE lowering ([#1127](https://github.com/oorabona/db-semantic-planner/issues/1127)) ([048931f](https://github.com/oorabona/db-semantic-planner/commit/048931fba3267d9022773287de4e0b1d8b343530))
* **core:** Plan a scalar body on a query-local source as a nested select ([#1125](https://github.com/oorabona/db-semantic-planner/issues/1125)) ([71ed4ab](https://github.com/oorabona/db-semantic-planner/commit/71ed4ab94b12590c4c77573a0fd391fa39bce021))
* **core:** Resolve a typed ref inside a body from its origin range ([#1117](https://github.com/oorabona/db-semantic-planner/issues/1117)) ([a241394](https://github.com/oorabona/db-semantic-planner/commit/a2413944492b98db93d2c35421150f7f04c2e4c6)), closes [#1014](https://github.com/oorabona/db-semantic-planner/issues/1014)

## [7.0.0](https://github.com/oorabona/db-semantic-planner/compare/types-v6.4.0...types-v7.0.0) (2026-11-27)


### ⚠ BREAKING CHANGES

* **core:** expression and param() arguments of fullTextSearch, the range helpers and their bounds are compiled instead of bound as objects. A range value compiles to the column's range constructor and is refused on a column without a declared range type. subquery(t).count(null) is refused. Raw CTE columns/orderBy refuse a ColumnRef, null and a subquery. compileSelectExpression emits the intent's alias. The resolved range condition value gains a rangeConstructor variant.

### Features

* **core:** Coerce the leaves of the composite helpers ([#1100](https://github.com/oorabona/db-semantic-planner/issues/1100)) ([1850078](https://github.com/oorabona/db-semantic-planner/commit/18500787688369e1df8291770607d2f138d2e093)), closes [#1047](https://github.com/oorabona/db-semantic-planner/issues/1047)
* **core:** Raise not-yet refusals as NotYetSupportedError ([#1102](https://github.com/oorabona/db-semantic-planner/issues/1102)) ([92d0a39](https://github.com/oorabona/db-semantic-planner/commit/92d0a39259d28cb6d117ef6d6bf18d124beec742)), closes [#1027](https://github.com/oorabona/db-semantic-planner/issues/1027)
* **core:** Resolve selectExpression through core's condition resolver ([#1110](https://github.com/oorabona/db-semantic-planner/issues/1110)) ([0487dcb](https://github.com/oorabona/db-semantic-planner/commit/0487dcbd749d4919650b214aef512b9aa72cac07)), closes [#1002](https://github.com/oorabona/db-semantic-planner/issues/1002) [#1104](https://github.com/oorabona/db-semantic-planner/issues/1104)
* **core:** Turn query builders into subquery leaves that keep their filter policy ([#1098](https://github.com/oorabona/db-semantic-planner/issues/1098)) ([4cdbc2a](https://github.com/oorabona/db-semantic-planner/commit/4cdbc2a2ec632488867f589ff2a0c7750580483c)), closes [#1053](https://github.com/oorabona/db-semantic-planner/issues/1053) [#1034](https://github.com/oorabona/db-semantic-planner/issues/1034) [#1035](https://github.com/oorabona/db-semantic-planner/issues/1035) [#994](https://github.com/oorabona/db-semantic-planner/issues/994) [#1068](https://github.com/oorabona/db-semantic-planner/issues/1068)


### Bug Fixes

* **core:** Resolve every HAVING, CASE WHEN and FILTER condition root through core ([#1097](https://github.com/oorabona/db-semantic-planner/issues/1097)) ([9b4f1d0](https://github.com/oorabona/db-semantic-planner/commit/9b4f1d04e5e4ba967ed00e333d2afbbb301313e8)), closes [#1003](https://github.com/oorabona/db-semantic-planner/issues/1003) [#1037](https://github.com/oorabona/db-semantic-planner/issues/1037)

## [6.4.0](https://github.com/oorabona/db-semantic-planner/compare/types-v6.3.0...types-v6.4.0) (2026-11-20)


### Features

* **core:** Coerce expression-constructor arguments through one reference rule ([#1054](https://github.com/oorabona/db-semantic-planner/issues/1054)) ([003bdfa](https://github.com/oorabona/db-semantic-planner/commit/003bdfa8770f7e5aa87fbd490d11f6c9f5a0021e))

## [6.3.0](https://github.com/oorabona/db-semantic-planner/compare/types-v6.2.0...types-v6.3.0) (2026-11-19)


### Features

* **core:** Resolve scalar subquery bodies as nested selects ([#1041](https://github.com/oorabona/db-semantic-planner/issues/1041)) ([5af94ed](https://github.com/oorabona/db-semantic-planner/commit/5af94ed7e558c9dc2069a42508367fe222c32263))

## [6.2.0](https://github.com/oorabona/db-semantic-planner/compare/types-v6.1.1...types-v6.2.0) (2026-11-19)


### Features

* **core:** Resolve HAVING field references per occurrence ([#1005](https://github.com/oorabona/db-semantic-planner/issues/1005)) ([#1020](https://github.com/oorabona/db-semantic-planner/issues/1020)) ([a89fba4](https://github.com/oorabona/db-semantic-planner/commit/a89fba48a4ea589754b7a5c869969f19acc4db64)), closes [#1004](https://github.com/oorabona/db-semantic-planner/issues/1004)

## [6.1.1](https://github.com/oorabona/db-semantic-planner/compare/types-v6.1.0...types-v6.1.1) (2026-11-19)


### Bug Fixes

* **core:** A typed ColumnRef addresses the range its table or relation binds ([#993](https://github.com/oorabona/db-semantic-planner/issues/993)) ([9ac0704](https://github.com/oorabona/db-semantic-planner/commit/9ac0704447794a11c51cc0c7a2d025203582a333)), closes [#991](https://github.com/oorabona/db-semantic-planner/issues/991)
* **core:** Resolve recursive start.where through core ([#1012](https://github.com/oorabona/db-semantic-planner/issues/1012)) ([a015bae](https://github.com/oorabona/db-semantic-planner/commit/a015bae091e590cc7ad2792f351e8a6797b82328)), closes [#891](https://github.com/oorabona/db-semantic-planner/issues/891)

## [6.1.0](https://github.com/oorabona/db-semantic-planner/compare/types-v6.0.0...types-v6.1.0) (2026-11-13)


### Features

* **core:** Join a dotted relation path with one range per hop ([#984](https://github.com/oorabona/db-semantic-planner/issues/984)) ([c34a3ee](https://github.com/oorabona/db-semantic-planner/commit/c34a3ee732516d090fa7425e4409419b9973b099))

## [6.0.0](https://github.com/oorabona/db-semantic-planner/compare/types-v5.0.0...types-v6.0.0) (2026-10-06)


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
* **core:** orm.nql plans with dialect capabilities and returns the requested nested or flat output ([#930](https://github.com/oorabona/db-semantic-planner/issues/930))
* **adapter-pgsql:** join includes return data instead of the primary key only, and to-many join includes are refused; use exists() to filter roots and .join() for a flat relational join.
* **core:** expression, predicate and ref brands are non-enumerable Symbol.for properties ([#924](https://github.com/oorabona/db-semantic-planner/issues/924))
* **adapter-pgsql:** requested relation names at every depth, enumerated jsonb_build_object payloads, relation.column flat labels, and model-free compilation refused when the report cannot establish keys or read types.
* **core:** include ordering accepts field orderings only (IncludeOrderByIntent); strategy conflicts and unsupported include options are refused instead of ignored.
* **core:** the subquery include strategy is removed. IncludeStrategy no longer has 'subquery'; SubqueryIncludeInfo, CompileResultWithIncludes, PgAdapter.compileSubqueryInclude and ResultHydrator.hydrateIncludes are removed. 'subquery' as a default, per-include strategy or plan decision is refused, and a recursive include on a dialect without recursive CTEs is refused. SQL subqueries are unchanged.
* **core:** names used only by adapters and the CLI are importable from @dbsp/core/internal and @dbsp/types/internal, no longer from the roots, and root exports no consumer referenced are removed.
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

* **adapter-pgsql:** Empty condition groups are constants on every path ([#896](https://github.com/oorabona/db-semantic-planner/issues/896)) ([9b0e401](https://github.com/oorabona/db-semantic-planner/commit/9b0e401e75d52449dfc06543308090728582ac81)), closes [#888](https://github.com/oorabona/db-semantic-planner/issues/888)
* **adapter-pgsql:** Expression text is physical SQL; generated policies put AS before FOR ([#882](https://github.com/oorabona/db-semantic-planner/issues/882)) ([c2f6aa6](https://github.com/oorabona/db-semantic-planner/commit/c2f6aa6cbb06ef669887815ac9f50ef3f6119126)), closes [#318](https://github.com/oorabona/db-semantic-planner/issues/318)
* **adapter-pgsql:** Recursive includes walk the tree per root row ([#937](https://github.com/oorabona/db-semantic-planner/issues/937)) ([ec596b0](https://github.com/oorabona/db-semantic-planner/commit/ec596b033459b931d3426e8c1f16c3cb65417dc0)), closes [#877](https://github.com/oorabona/db-semantic-planner/issues/877) [#933](https://github.com/oorabona/db-semantic-planner/issues/933)
* **core:** Expression, predicate and ref brands are non-enumerable Symbol.for properties ([#924](https://github.com/oorabona/db-semantic-planner/issues/924)) ([2e8f121](https://github.com/oorabona/db-semantic-planner/commit/2e8f121ebd91e2e955452eb00d7bf443a892b88a))
* **core:** Orm.nql plans with dialect capabilities and returns the requested nested or flat output ([#930](https://github.com/oorabona/db-semantic-planner/issues/930)) ([6c64d7b](https://github.com/oorabona/db-semantic-planner/commit/6c64d7bbe602dc510582dcee6168fc8ebe9635a8))
* **core:** Plan() and adapter.compile() apply one set of include rules ([#934](https://github.com/oorabona/db-semantic-planner/issues/934)) ([8753a14](https://github.com/oorabona/db-semantic-planner/commit/8753a1408a884548925853c5373fefff8e7569a7)), closes [#915](https://github.com/oorabona/db-semantic-planner/issues/915) [#917](https://github.com/oorabona/db-semantic-planner/issues/917) [#927](https://github.com/oorabona/db-semantic-planner/issues/927)
* **core:** Plan(), public types and the adapter agree on every include option ([#918](https://github.com/oorabona/db-semantic-planner/issues/918)) ([a0a1492](https://github.com/oorabona/db-semantic-planner/commit/a0a1492fab6c85ad2285b3688a1b7ab11f47e203)), closes [#911](https://github.com/oorabona/db-semantic-planner/issues/911)
* **core:** Relations in a model resolve keys from their declaration or the referenced primary key ([#945](https://github.com/oorabona/db-semantic-planner/issues/945)) ([9bf24a9](https://github.com/oorabona/db-semantic-planner/commit/9bf24a9085e93ad705dc0f4837b8d61d5570d4dc)), closes [#943](https://github.com/oorabona/db-semantic-planner/issues/943)
* **core:** Renamed include keys keep their qualifier and generated aliases fit in 63 bytes ([#950](https://github.com/oorabona/db-semantic-planner/issues/950)) ([0c556e4](https://github.com/oorabona/db-semantic-planner/commit/0c556e4010d9395fd710554fb46c7b938a50debc)), closes [#948](https://github.com/oorabona/db-semantic-planner/issues/948)
* **nql:** Relation columns are validated against the final target of their path ([#913](https://github.com/oorabona/db-semantic-planner/issues/913)) ([8b8e84f](https://github.com/oorabona/db-semantic-planner/commit/8b8e84ff1f64563117fb01cfe8e39a7f167a8e17))


### Code Refactoring

* **adapter-pgsql:** Includes compile from resolved include nodes planned once ([#944](https://github.com/oorabona/db-semantic-planner/issues/944)) ([5af444e](https://github.com/oorabona/db-semantic-planner/commit/5af444e8802aea122fea1b32ae4813f58b88adfc)), closes [#891](https://github.com/oorabona/db-semantic-planner/issues/891)
* **core:** Keep adapter-only exports behind /internal and drop unused ones ([#898](https://github.com/oorabona/db-semantic-planner/issues/898)) ([94a17bd](https://github.com/oorabona/db-semantic-planner/commit/94a17bda7ecef508cbcd4653d15940c9fd67544f)), closes [#860](https://github.com/oorabona/db-semantic-planner/issues/860)
* **core:** Remove the subquery include strategy; nested includes keep one strategy per branch ([#901](https://github.com/oorabona/db-semantic-planner/issues/901)) ([3e423ff](https://github.com/oorabona/db-semantic-planner/commit/3e423ff155f9f9d03fe199bec893b5d8979f46e2))

## [5.0.0](https://github.com/oorabona/db-semantic-planner/compare/types-v4.0.0...types-v5.0.0) (2026-10-01)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** generateDDL, compareSchemata, generateMigrationSQL, generateDownSQL, comparePgsqlDatabaseSchema, convergePg and planPgTransitionRun take a PgPhysicalModel built with createPgPhysicalModel; the per-call schema, dbCasing, naming and fkAutoIndex options move to it. declarationSetFromModel takes no naming. DeclarationNamingStrategy, DDLGeneratingAdapter, supportsDDLGeneration and SetNotNullRuleOptions are removed. convergePg honours fkAutoIndex, default true.

### Features

* **adapter-pgsql:** ConvergePg adopts existing standalone sequences ([#834](https://github.com/oorabona/db-semantic-planner/issues/834)) ([72da9f0](https://github.com/oorabona/db-semantic-planner/commit/72da9f099226a62c480c622fd530863c4684e2ca))
* **adapter-pgsql:** ConvergePg runs once and assert application steps ([#844](https://github.com/oorabona/db-semantic-planner/issues/844)) ([491698e](https://github.com/oorabona/db-semantic-planner/commit/491698e2879d81815280a9b9567c8eed4006be8a))
* **adapter-pgsql:** One PostgreSQL physical name authority for schema generation, comparison and converge ([#865](https://github.com/oorabona/db-semantic-planner/issues/865)) ([662d66f](https://github.com/oorabona/db-semantic-planner/commit/662d66f6242ec9092acfd00345fcc7a2185e551d)), closes [#784](https://github.com/oorabona/db-semantic-planner/issues/784)


### Bug Fixes

* **adapter-pgsql:** A relation column needs an alias a join emitted ([#794](https://github.com/oorabona/db-semantic-planner/issues/794)) ([19a3ea4](https://github.com/oorabona/db-semantic-planner/commit/19a3ea43e1ff4cdb7c4b9cef22e459734674df6f))
* **adapter-pgsql:** A relation target resolved to a CTE uses that CTE's projection ([#772](https://github.com/oorabona/db-semantic-planner/issues/772)) ([b93f976](https://github.com/oorabona/db-semantic-planner/commit/b93f9769676cbdd7404d31469db509781379b811))
* **core:** Declared enum names stay physical under every dbCasing ([#827](https://github.com/oorabona/db-semantic-planner/issues/827)) ([b4d5d04](https://github.com/oorabona/db-semantic-planner/commit/b4d5d0416390719e912ceddb0595ce85706aed1b))

## [4.0.0](https://github.com/oorabona/db-semantic-planner/compare/types-v3.4.0...types-v4.0.0) (2026-08-25)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** replayInvalidatedPlans is accepted only by pool-owning adapter constructors; borrowed-client and compile-only constructors reject it.
* **adapter-pgsql:** SequenceIR and schema DSL sequence fields (startWith, incrementBy, minValue, maxValue) accept number | string; strict decimal strings carry exact int64 values.
* **adapter-pgsql:** dbsp push and dbsp migrate removed. Use apply <run-id> to execute recorded plans or apply for unrecorded intents. CLI version 3.0.0.

### Features

* **adapter-pgsql:** Canonical payload digests and exact int64 sequence contracts ([#672](https://github.com/oorabona/db-semantic-planner/issues/672)) ([afa6d24](https://github.com/oorabona/db-semantic-planner/commit/afa6d24f6902cd68ced15e02aefe737ad4cc362a))
* **adapter-pgsql:** Managed-state ledger delivery 2 — admission, recovery, destructive authority ([#516](https://github.com/oorabona/db-semantic-planner/issues/516)) ([d5979c0](https://github.com/oorabona/db-semantic-planner/commit/d5979c0d7184ffb8b66ca4f9ddc1b148dd2c22b9))
* **core:** Execute a reviewed plan against a target it can prove is the one ([#479](https://github.com/oorabona/db-semantic-planner/issues/479)) ([e89f2be](https://github.com/oorabona/db-semantic-planner/commit/e89f2bee7206aeb4f21e8b06adde18aa984beb58)), closes [#394](https://github.com/oorabona/db-semantic-planner/issues/394)
* **core:** Observers observe, transformers preserve, and the execution port stops lying ([#645](https://github.com/oorabona/db-semantic-planner/issues/645)) ([0720c01](https://github.com/oorabona/db-semantic-planner/commit/0720c0179a13f09a54829efb672969f3c1ae7b76))
* **core:** Where() accepts branded predicates and rejects every other expression ([#635](https://github.com/oorabona/db-semantic-planner/issues/635)) ([5f8fceb](https://github.com/oorabona/db-semantic-planner/commit/5f8fceb78e249f1e2b2c3f079f46b595b44858b7))


### Bug Fixes

* **adapter-pgsql:** Identity-bound quarantine, faithful replay, exact sequence introspection ([#677](https://github.com/oorabona/db-semantic-planner/issues/677)) ([9c64e05](https://github.com/oorabona/db-semantic-planner/commit/9c64e05b62b72bc752bc72571c97d951f8a9abdb))
* **adapter-pgsql:** Ledger recovery outcomes are explicit, attempt-bound, and session-safe ([#548](https://github.com/oorabona/db-semantic-planner/issues/548)) ([0bab857](https://github.com/oorabona/db-semantic-planner/commit/0bab857d2434f88234ce07cb105fdcb7852202e1))
* **core:** The typed path infers the row type and IndexMethod matches the runtime allowlist ([#622](https://github.com/oorabona/db-semantic-planner/issues/622)) ([72b8878](https://github.com/oorabona/db-semantic-planner/commit/72b8878657f9da8e338cd10a79ae5125e7220cd5))

## [3.4.0](https://github.com/oorabona/db-semantic-planner/compare/types-v3.3.0...types-v3.4.0) (2026-07-31)


### Features

* **adapter-pgsql:** Make a recorded plan describe a target it can identify ([#435](https://github.com/oorabona/db-semantic-planner/issues/435)) ([5217c4a](https://github.com/oorabona/db-semantic-planner/commit/5217c4ab3491f0a54aa2878adeca50383e47273e)), closes [#394](https://github.com/oorabona/db-semantic-planner/issues/394)
* **core:** Make a transition run's proven plan durable ([#416](https://github.com/oorabona/db-semantic-planner/issues/416)) ([acaa1b1](https://github.com/oorabona/db-semantic-planner/commit/acaa1b1f6cb4c3bf5cc9f824e69a531e2c62f592)), closes [#394](https://github.com/oorabona/db-semantic-planner/issues/394)


### Bug Fixes

* **adapter-pgsql:** Expose full connectionless adapter ([#436](https://github.com/oorabona/db-semantic-planner/issues/436)) ([#440](https://github.com/oorabona/db-semantic-planner/issues/440)) ([53336bd](https://github.com/oorabona/db-semantic-planner/commit/53336bdb5fb0e877f0551655d69c01bfbeba89d8))

## [3.3.0](https://github.com/oorabona/db-semantic-planner/compare/types-v3.2.0...types-v3.3.0) (2026-07-27)


### Features

* **core:** Declare the transition target instead of guessing it ([#408](https://github.com/oorabona/db-semantic-planner/issues/408)) ([ea11e5b](https://github.com/oorabona/db-semantic-planner/commit/ea11e5b3b845b96512cf721eb6339cb902cd5911))

## [3.2.0](https://github.com/oorabona/db-semantic-planner/compare/types-v3.1.0...types-v3.2.0) (2026-07-22)


### Features

* **adapter-pgsql:** Abort a pool-owned transaction via AbortSignal ([#363](https://github.com/oorabona/db-semantic-planner/issues/363)) ([#369](https://github.com/oorabona/db-semantic-planner/issues/369)) ([e61d4b5](https://github.com/oorabona/db-semantic-planner/commit/e61d4b58ec1790b86497fd8d8fb15e7ca1aabc07))
* **adapter-pgsql:** Add transaction isolation, access mode & timeouts ([#360](https://github.com/oorabona/db-semantic-planner/issues/360), [#361](https://github.com/oorabona/db-semantic-planner/issues/361)) ([#368](https://github.com/oorabona/db-semantic-planner/issues/368)) ([74cc335](https://github.com/oorabona/db-semantic-planner/commit/74cc33511d7e501b7bea8915e68bf8955ec9efc4))
* **adapter-pgsql:** Add withPinnedConnection for a bounded pinned-connection scope ([#341](https://github.com/oorabona/db-semantic-planner/issues/341)) ([#373](https://github.com/oorabona/db-semantic-planner/issues/373)) ([c1bdc7d](https://github.com/oorabona/db-semantic-planner/commit/c1bdc7d9e8a5e3388f86264b292a7849a61f659b))
* **adapter-pgsql:** Apply isolation and timeout options to the streaming BEGIN ([#364](https://github.com/oorabona/db-semantic-planner/issues/364)) ([#372](https://github.com/oorabona/db-semantic-planner/issues/372)) ([6dbf579](https://github.com/oorabona/db-semantic-planner/commit/6dbf57970733848bf5689725040fa6888af940fd))
* **adapter-pgsql:** Make schema a required argument on the DDL generator port ([#331](https://github.com/oorabona/db-semantic-planner/issues/331)) ([#375](https://github.com/oorabona/db-semantic-planner/issues/375)) ([d106f9e](https://github.com/oorabona/db-semantic-planner/commit/d106f9e0534cf0a70215f0f6d562f596ba64514b))
* **core:** Expose mutation rowCount via affectedRows() and executeWithMeta ([#362](https://github.com/oorabona/db-semantic-planner/issues/362)) ([#366](https://github.com/oorabona/db-semantic-planner/issues/366)) ([3ee7575](https://github.com/oorabona/db-semantic-planner/commit/3ee75752ef15a8c90e01903c1ad57fa3a2979b54))

## [3.1.0](https://github.com/oorabona/db-semantic-planner/compare/types-v3.0.0...types-v3.1.0) (2026-07-20)


### Features

* **adapter-pgsql:** Version-gate index features via ADR-0003 capability model ([#349](https://github.com/oorabona/db-semantic-planner/issues/349)) ([618f07b](https://github.com/oorabona/db-semantic-planner/commit/618f07b69968b988a005627568b8da6f9bc27937)), closes [#245](https://github.com/oorabona/db-semantic-planner/issues/245)
* **core:** ADR-0003 rule-based schema-transition planner ([#348](https://github.com/oorabona/db-semantic-planner/issues/348)) ([6d41829](https://github.com/oorabona/db-semantic-planner/commit/6d418299f6a9700298aa67bbde56ac91ea42e268))
* **core:** Opt-in js: read-side JS type for bigint columns ([#354](https://github.com/oorabona/db-semantic-planner/issues/354)) ([70b9405](https://github.com/oorabona/db-semantic-planner/commit/70b9405e0c745788b6001f05c59fcd5af6e3abb1)), closes [#310](https://github.com/oorabona/db-semantic-planner/issues/310)
* **types:** Make CompiledQuery a constructor-only, runtime-branded capability ([#356](https://github.com/oorabona/db-semantic-planner/issues/356)) ([421ae11](https://github.com/oorabona/db-semantic-planner/commit/421ae113d52a71a96fb0be9efc0819ce75f78c4b)), closes [#353](https://github.com/oorabona/db-semantic-planner/issues/353)

## [3.0.0](https://github.com/oorabona/db-semantic-planner/compare/types-v2.0.0...types-v3.0.0) (2026-07-14)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** dbsp no longer savepoints each statement inside a transaction it opened. PostgreSQL's own semantics stand — a failed statement poisons the transaction. 2.0.0 rolled back the one statement and committed the rest, turning a fail-closed database error into a durable partial business transaction; catching an error inside `transaction()` and continuing no longer works, and that is the point. A nested `transaction()` that was never awaited is refused rather than guessed about. `inTransaction` and `supportsTransactions` are now required members of the adapter contract: an adapter that cannot state whether a transaction is open is one dbsp will not run concurrent DDL through. A `PoolClient` must be declared with `borrowedClient: true`, and `introspect()` takes a `Pool`.

### Features

* **adapter-pgsql:** The caller declares who owns the connection ([#330](https://github.com/oorabona/db-semantic-planner/issues/330)) ([8077cd2](https://github.com/oorabona/db-semantic-planner/commit/8077cd249452ca30ac003dbb4470d1002397e89a)), closes [#325](https://github.com/oorabona/db-semantic-planner/issues/325)


### Bug Fixes

* **adapter-pgsql:** Let PostgreSQL canonicalise CHECK expressions so migrations converge ([#335](https://github.com/oorabona/db-semantic-planner/issues/335)) ([5cbed9c](https://github.com/oorabona/db-semantic-planner/commit/5cbed9c663afec724a62f738429f67287ec8e44a))

## [2.0.0](https://github.com/oorabona/db-semantic-planner/compare/types-v1.9.0...types-v2.0.0) (2026-07-12)


### ⚠ BREAKING CHANGES

* **types:** `BaseAdapter` now requires `inTransaction: boolean`, and transaction-capable adapters must declare `capabilities.supportsTransactions: true`; dbsp treats these as explicit adapter facts rather than inferring them from optional methods.
* **adapter-pgsql:** Removed the deprecated exports. From @dbsp/adapter-pgsql: acquireMigrationLock and releaseMigrationLock — use withMigrationLock, which holds and releases the lock on a single connection. From @dbsp/cli: generateSchemaFile and the deprecated warnings option on its codegen interface — use generateSchemaFileWithDiagnostics, which returns the generated code together with every warning, so no diagnostic can be lost silently. From @dbsp/types: the ScalarSubqueryIntent alias — use QueryIntent. The string-based orm.select('table') is NOT deprecated and is not going anywhere.
* **core:** The legacy schema surface is gone. Removed from @dbsp/core: defineSchema, ResolvedSchema and its Schema* definition types, isBelongsTo, isHasMany, isManyToMany, DEFAULT_CONVENTIONS, detectForeignKeys, detectManyToMany, inferRelationsFromSchema, OrmOptionsWithSchema, GeneratedSchema and its Generated* types, ColumnTypeToTS, InferRowType, InferDBFromSchema, buildModelFromSchema, buildModelFromResolvedSchema, isGeneratedSchema, isResolvedSchema, normalizeSchema, ResolvedSchemaValidation, ValidatedResolvedSchema, SchemaConversionResult, resolvedSchemaToGeneratedSchema and assertResolvedSchemaToGeneratedSchema. Removed from @dbsp/cli: generateManifest and its manifest types. The exported name SchemaColumnType now refers to the IR column-type union, which is wider than the legacy DSL union it used to name — it gains number and datetime. Define schemas with schema() and ref() from @dbsp/core.

### Features

* **adapter-pgsql:** Drop the deprecated surface, and prove orm.from() works ([#316](https://github.com/oorabona/db-semantic-planner/issues/316)) ([c3f4871](https://github.com/oorabona/db-semantic-planner/commit/c3f48719bd1ca10877561da6faa2acecbe9ba684))
* **core:** Remove the legacy defineSchema and GeneratedSchema surface ([#312](https://github.com/oorabona/db-semantic-planner/issues/312)) ([f743b28](https://github.com/oorabona/db-semantic-planner/commit/f743b289200444e65e28bb6840df012d59710078))


### Bug Fixes

* **adapter-pgsql:** Schema-aware custom type identity for multi-tenant DDL ([#304](https://github.com/oorabona/db-semantic-planner/issues/304)) ([5e16d79](https://github.com/oorabona/db-semantic-planner/commit/5e16d7948d47ff4f2311043f56bf46f3a1e4c6df)), closes [#285](https://github.com/oorabona/db-semantic-planner/issues/285)
* **cli:** Keep the database's indexes when regenerating a schema ([#306](https://github.com/oorabona/db-semantic-planner/issues/306)) ([7dcfaad](https://github.com/oorabona/db-semantic-planner/commit/7dcfaadf22b88f2c7f92cd38e973fa489f6ad772))
* **mcp-server:** Accept the same schema format as the CLI ([#311](https://github.com/oorabona/db-semantic-planner/issues/311)) ([b25fed4](https://github.com/oorabona/db-semantic-planner/commit/b25fed40fbda2e19e114b6981bc133c070322ae0))

## [1.9.0](https://github.com/oorabona/db-semantic-planner/compare/types-v1.8.1...types-v1.9.0) (2026-07-09)


### Features

* **types:** Add optional referenced schema to ForeignKeyIR ([51684b0](https://github.com/oorabona/db-semantic-planner/commit/51684b0ebde28c5de941fc747a9fb3ecb7bb5cd5)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)
* **types:** Carry introspected unique-constraint name on ColumnIR ([f79f126](https://github.com/oorabona/db-semantic-planner/commit/f79f126d8cb8d13bc0509b7a5de4097fba36a439)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)

## [1.8.1](https://github.com/oorabona/db-semantic-planner/compare/types-v1.8.0...types-v1.8.1) (2026-07-07)


### Bug Fixes

* **adapter-pgsql:** Propagate DISTINCT flag through aggregate compilation ([f6dc756](https://github.com/oorabona/db-semantic-planner/commit/f6dc756f9d5f1eb63e35ff82fbf06409fa413614))

## [1.8.0](https://github.com/oorabona/db-semantic-planner/compare/types-v1.7.1...types-v1.8.0) (2026-07-06)


### Features

* **core:** Support nulls-not-distinct indexes and external table refs ([be02788](https://github.com/oorabona/db-semantic-planner/commit/be027887d4e103cf904a755333c8451122c0390c))


### Bug Fixes

* **repo:** Scope release-please commits for commitlint, require node &gt;=22 ([#243](https://github.com/oorabona/db-semantic-planner/issues/243)) ([0fe03f7](https://github.com/oorabona/db-semantic-planner/commit/0fe03f7a80c650e2066641d39707a829cb6aa15e)), closes [#242](https://github.com/oorabona/db-semantic-planner/issues/242)

## [1.7.1](https://github.com/oorabona/db-semantic-planner/compare/types-v1.7.0...types-v1.7.1) (2026-07-03)


### Bug Fixes

* **nql:** Emit aliased mutation RETURNING through the source column ([#220](https://github.com/oorabona/db-semantic-planner/issues/220)) ([f4213a0](https://github.com/oorabona/db-semantic-planner/commit/f4213a0f3e23463b5a8f48e379d4ade9ce516232))

## [1.7.0](https://github.com/oorabona/db-semantic-planner/compare/types-v1.6.0...types-v1.7.0) (2026-07-02)


### Features

* **nql:** Generalize read-bind snapshots to aliased, transitive, and count columns ([#218](https://github.com/oorabona/db-semantic-planner/issues/218)) ([0b4b315](https://github.com/oorabona/db-semantic-planner/commit/0b4b315a17427f358aa0f7dd076d0e1b152fdf07))

## [1.6.0](https://github.com/oorabona/db-semantic-planner/compare/types-v1.5.0...types-v1.6.0) (2026-06-20)


### Features

* **nql:** Recursive self-referential relation columns from a binding-final read ([#209](https://github.com/oorabona/db-semantic-planner/issues/209)) ([047ff3c](https://github.com/oorabona/db-semantic-planner/commit/047ff3c29dd786864061d884ef2054db25e90053)), closes [#193](https://github.com/oorabona/db-semantic-planner/issues/193)
* **nql:** Snapshot read-only bindings referenced across an intervening mutation ([#212](https://github.com/oorabona/db-semantic-planner/issues/212)) ([00055eb](https://github.com/oorabona/db-semantic-planner/commit/00055eb6a15de86e1cd21ad01ec09b4eba76d9df)), closes [#186](https://github.com/oorabona/db-semantic-planner/issues/186)
* **nql:** Support manyToMany relation columns from a binding-final read ([#207](https://github.com/oorabona/db-semantic-planner/issues/207)) ([bf3a830](https://github.com/oorabona/db-semantic-planner/commit/bf3a830e73dcb229f6d13f5c7184d765f30a0044)), closes [#192](https://github.com/oorabona/db-semantic-planner/issues/192)

## [1.5.0](https://github.com/oorabona/db-semantic-planner/compare/types-v1.4.0...types-v1.5.0) (2026-06-20)


### Features

* **adapter-pgsql:** Correlate composite (multi-column) foreign keys end-to-end ([#202](https://github.com/oorabona/db-semantic-planner/issues/202)) ([6b4422d](https://github.com/oorabona/db-semantic-planner/commit/6b4422d79768f8bd4cf70d95eecc484ebb034e92)), closes [#179](https://github.com/oorabona/db-semantic-planner/issues/179)
* **adapter-pgsql:** Deterministically order include json_agg arrays by primary key ([#203](https://github.com/oorabona/db-semantic-planner/issues/203)) ([8e6da3a](https://github.com/oorabona/db-semantic-planner/commit/8e6da3a035c292a36ac98cf1ef18a76203ecfa51)), closes [#196](https://github.com/oorabona/db-semantic-planner/issues/196)
* **nql:** Support hasMany relation columns from a binding-final read ([#194](https://github.com/oorabona/db-semantic-planner/issues/194)) ([da0d49b](https://github.com/oorabona/db-semantic-planner/commit/da0d49b12e517e2f15676e17ef8809405cedbde2)), closes [#192](https://github.com/oorabona/db-semantic-planner/issues/192)
* **nql:** Support include() hydration from a binding-final read ([#197](https://github.com/oorabona/db-semantic-planner/issues/197)) ([9e1a07d](https://github.com/oorabona/db-semantic-planner/commit/9e1a07da0f448474966542854cd56a2ec8da9d3a)), closes [#192](https://github.com/oorabona/db-semantic-planner/issues/192)
* **nql:** Support multi-level include() from a binding-final read ([#198](https://github.com/oorabona/db-semantic-planner/issues/198)) ([831ddc7](https://github.com/oorabona/db-semantic-planner/commit/831ddc7360d4af30eab3ea2132b0cfea47ba279d)), closes [#192](https://github.com/oorabona/db-semantic-planner/issues/192)
* **nql:** Support scalar multi-hop relation columns from a binding-final read ([#200](https://github.com/oorabona/db-semantic-planner/issues/200)) ([66062e3](https://github.com/oorabona/db-semantic-planner/commit/66062e3320d59540cbba4e8aeb329c2f0029ee44)), closes [#192](https://github.com/oorabona/db-semantic-planner/issues/192)

## [1.4.0](https://github.com/oorabona/db-semantic-planner/compare/types-v1.3.0...types-v1.4.0) (2026-06-19)


### Features

* **nql:** Support relation filters from single-source binding reads ([#189](https://github.com/oorabona/db-semantic-planner/issues/189)) ([fb76c10](https://github.com/oorabona/db-semantic-planner/commit/fb76c10dc6540971524e87cae37d4f6e35df85d2)), closes [#182](https://github.com/oorabona/db-semantic-planner/issues/182)
* **nql:** Support scalar relation columns from single-source binding reads ([#191](https://github.com/oorabona/db-semantic-planner/issues/191)) ([f6d0ad4](https://github.com/oorabona/db-semantic-planner/commit/f6d0ad4eb50101f8270ad8b78320e63fa69f8c5f)), closes [#182](https://github.com/oorabona/db-semantic-planner/issues/182)

## [1.3.0](https://github.com/oorabona/db-semantic-planner/compare/types-v1.2.0...types-v1.3.0) (2026-06-18)


### Features

* **adapter-pgsql:** Gate NQL text surface by dialect capabilities ([#187](https://github.com/oorabona/db-semantic-planner/issues/187)) ([f536b9a](https://github.com/oorabona/db-semantic-planner/commit/f536b9a809f627007fc2586d66e87e8aa3060cd5)), closes [#183](https://github.com/oorabona/db-semantic-planner/issues/183)
* **nql:** Support binding-final tag queries ([#184](https://github.com/oorabona/db-semantic-planner/issues/184)) ([f4ccf6d](https://github.com/oorabona/db-semantic-planner/commit/f4ccf6d32a7c65afc9a1ada9506877a827f92c2a)), closes [#176](https://github.com/oorabona/db-semantic-planner/issues/176)
* **nql:** Support ordered multi-mutation tag programs ([#185](https://github.com/oorabona/db-semantic-planner/issues/185)) ([7ddebfa](https://github.com/oorabona/db-semantic-planner/commit/7ddebfa4b2c6c5f7a234c0f94e9dd98753c8074f)), closes [#173](https://github.com/oorabona/db-semantic-planner/issues/173)

## [1.2.0](https://github.com/oorabona/db-semantic-planner/compare/types-v1.1.0...types-v1.2.0) (2026-06-16)


### Features

* **nql:** Support tagged template mutations ([#175](https://github.com/oorabona/db-semantic-planner/issues/175)) ([c78e89e](https://github.com/oorabona/db-semantic-planner/commit/c78e89e00479359f67f50a3c00edf7fdc63aec18))

## [1.1.0](https://github.com/oorabona/db-semantic-planner/compare/types-v1.0.3...types-v1.1.0) (2026-06-12)


### Features

* **nql:** General named parameters, tag binding, and nqlRaw() ([#165](https://github.com/oorabona/db-semantic-planner/issues/165)) ([905c323](https://github.com/oorabona/db-semantic-planner/commit/905c323f6a9a907dd39a86950e746d8dd5822a61)), closes [#134](https://github.com/oorabona/db-semantic-planner/issues/134)

## [1.0.3](https://github.com/oorabona/db-semantic-planner/compare/types-v1.0.2...types-v1.0.3) (2026-06-05)


### Bug Fixes

* **core:** IN-to-EXISTS done properly + inline-EXISTS refactor ([db38526](https://github.com/oorabona/db-semantic-planner/commit/db3852655e870e328a23dee3c1eb117e252474d7))

## [1.0.2](https://github.com/oorabona/db-semantic-planner/compare/types-v1.0.1...types-v1.0.2) (2026-06-04)


### Bug Fixes

* **types:** Tighten public contract so impossible states are unrepresentable ([#131](https://github.com/oorabona/db-semantic-planner/issues/131)) ([5055c1d](https://github.com/oorabona/db-semantic-planner/commit/5055c1dd6e51c190b9600b6bd9adb72f1b2e6975))
