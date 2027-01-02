# Changelog

## [10.0.0](https://github.com/oorabona/db-semantic-planner/compare/cli-v9.2.1...cli-v10.0.0) (2027-01-02)


### ⚠ BREAKING CHANGES

* **adapter-pgsql,cli:** `generateDDL()` refuses the option `dialectCapabilities`. Remove it.
* **core,types,adapter-pgsql,adapter-sqlite:** an adapter needs the method `resolveIncludeStrategy()`. `createOrm()` accepts an adapter without it, and then plans only joins where the application chose no strategy.
* **adapter-pgsql,cli:** `includeDestructive: false` no longer renders DROP POLICY, DISABLE ROW LEVEL SECURITY or the CREATE POLICY of a changed policy, and `hasDestructive` is true for these changes. `dbsp apply` refuses a table with `replace: true` whose row-level security is on in the database, unless the schema declares `enabled: false` for it.
* **adapter-pgsql,core,types,cli:** a model that still has rlsEnabled or policies is refused, and so are these names in the options of schema(): write them in an entry of withRowSecurity(). @dbsp/types loses PolicyIR, TableIR.rlsEnabled, TableIR.policies, the DDL feature rowLevelSecurity and the capability supportsDDLRowLevelSecurity. The name of a policy is the one of the database, as written: dbCasing does not change it. SQLite refuses any declaration of row-level security. The upgrading guide has the whole list.
* **cli:** an empty cell is NULL and "" is an empty text; the format of a file is not guessed; an unknown column is refused; .load takes the declared tables only; without .use both commands use the schema public; a dump has the declared columns under their declared names. A DbConnection given to processDotCommand needs runTransfer(). The upgrading guide has the whole list.
* **nql,core,adapter-pgsql,types:** a bind, a with, withCte() and recursive() refuse the name of a table, declared or as stored in the database. Give the query another name. To keep some rows of a related table, write the condition in the relation. A schema that declares a table only to give types to a query of that name must drop the table or rename the query.
* **adapter-pgsql:** after a bind in NQL, the lists of a to-many relation or of a hierarchy hold the values of a direct select: a bigint, the exact text of a decimal, a Date, a Buffer or NaN where they had JSON numbers and strings. JSON.stringify() refuses a bigint. A list of a bigint column declared
* **core,types,adapter-pgsql:** createPgPhysicalModel() accepts these schemas; the refusal comes from generateDDL() and from the comparison. PgPhysicalModel has a new required field, computedNameCollisions. SchemaTranslationAnswers loses primaryKeyName and uniqueConstraintName. dbsp introspect and getSchemaFromDb() return the constraints that they left out. onConflictConstraint('pk_<table>') is refused when no constraint is declared under that exact name and another constraint of the table has it after dbCasing. PG_CREATION_DIGEST_FORMAT is no longer the format of a
* Node.js 22 is no longer supported. Run Node.js 24 or later.

### Features

* **adapter-pgsql,cli:** Write the DDL without the flags of a dialect ([#2409](https://github.com/oorabona/db-semantic-planner/issues/2409)) ([be7e1dc](https://github.com/oorabona/db-semantic-planner/commit/be7e1dc14098418ecc9f49c18cb1cd0cbab2c5e3))
* **adapter-pgsql,core,types,cli:** Declare row-level security in the PostgreSQL adapter ([#2379](https://github.com/oorabona/db-semantic-planner/issues/2379)) ([bf75374](https://github.com/oorabona/db-semantic-planner/commit/bf753744e59c8d2eed7f8887afb2dab22822ab3f)), closes [#2122](https://github.com/oorabona/db-semantic-planner/issues/2122)
* **adapter-sqlite:** Include related records in more reads and read a schema from a file ([#2398](https://github.com/oorabona/db-semantic-planner/issues/2398)) ([34307ef](https://github.com/oorabona/db-semantic-planner/commit/34307ef1c5360fe6407469e0040bd510669dd3d3))
* **adapter-sqlite:** Remove a table and its references in one migration, and ask before rounding decimals ([#2401](https://github.com/oorabona/db-semantic-planner/issues/2401)) ([ea7305f](https://github.com/oorabona/db-semantic-planner/commit/ea7305f4dd55dba89eacd02200875a0ce04cc11f))
* **cli:** Dump and load the tables of a SQLite file ([#2381](https://github.com/oorabona/db-semantic-planner/issues/2381)) ([38ea8e6](https://github.com/oorabona/db-semantic-planner/commit/38ea8e680296a0aee7876a67e79db9cb4456223b))
* **cli:** Give the same rows back after .dump and .load ([#2377](https://github.com/oorabona/db-semantic-planner/issues/2377)) ([e6094e7](https://github.com/oorabona/db-semantic-planner/commit/e6094e7637a27a16ce8d3b15096568ec83019603)), closes [#2047](https://github.com/oorabona/db-semantic-planner/issues/2047) [#2048](https://github.com/oorabona/db-semantic-planner/issues/2048) [#2049](https://github.com/oorabona/db-semantic-planner/issues/2049)
* **core,types,adapter-pgsql,adapter-sqlite:** Let the adapter choose how to read an include ([#2399](https://github.com/oorabona/db-semantic-planner/issues/2399)) ([3aa0f25](https://github.com/oorabona/db-semantic-planner/commit/3aa0f25b63e07c4f18046aa7d6bfee4b6f377018))
* **nql,core,adapter-pgsql,types:** Refuse a query that has the name of a table ([#2371](https://github.com/oorabona/db-semantic-planner/issues/2371)) ([dedd355](https://github.com/oorabona/db-semantic-planner/commit/dedd35505b0ec26a6cd4ec858ef9641a41e8be40)), closes [#2012](https://github.com/oorabona/db-semantic-planner/issues/2012) [#2068](https://github.com/oorabona/db-semantic-planner/issues/2068) [#2201](https://github.com/oorabona/db-semantic-planner/issues/2201) [#2301](https://github.com/oorabona/db-semantic-planner/issues/2301) [#2316](https://github.com/oorabona/db-semantic-planner/issues/2316) [#1013](https://github.com/oorabona/db-semantic-planner/issues/1013) [#1469](https://github.com/oorabona/db-semantic-planner/issues/1469) [#1439](https://github.com/oorabona/db-semantic-planner/issues/1439) [#1209](https://github.com/oorabona/db-semantic-planner/issues/1209) [#1350](https://github.com/oorabona/db-semantic-planner/issues/1350) [#1618](https://github.com/oorabona/db-semantic-planner/issues/1618) [#1871](https://github.com/oorabona/db-semantic-planner/issues/1871) [#1860](https://github.com/oorabona/db-semantic-planner/issues/1860) [#2175](https://github.com/oorabona/db-semantic-planner/issues/2175) [#2179](https://github.com/oorabona/db-semantic-planner/issues/2179) [#2208](https://github.com/oorabona/db-semantic-planner/issues/2208)


### Bug Fixes

* **adapter-pgsql,cli:** Keep row-level security on when removals are left out ([#2386](https://github.com/oorabona/db-semantic-planner/issues/2386)) ([4e6aafe](https://github.com/oorabona/db-semantic-planner/commit/4e6aafeabb14a95042566e45bc861cd463110377)), closes [#2122](https://github.com/oorabona/db-semantic-planner/issues/2122)
* **adapter-pgsql:** Read the lists that follow a bind as their column ([#2145](https://github.com/oorabona/db-semantic-planner/issues/2145)) ([75d63f2](https://github.com/oorabona/db-semantic-planner/commit/75d63f21efd488925e54b62a1e7794cd12ef3e90)), closes [#2113](https://github.com/oorabona/db-semantic-planner/issues/2113)
* **core,types,adapter-pgsql:** Count computed names only on creation ([#2067](https://github.com/oorabona/db-semantic-planner/issues/2067)) ([0644653](https://github.com/oorabona/db-semantic-planner/commit/06446532b81b98ff09ca0016637845eefe9a92a8)), closes [#1881](https://github.com/oorabona/db-semantic-planner/issues/1881)


### Build System

* Require Node.js 24 or later ([#2350](https://github.com/oorabona/db-semantic-planner/issues/2350)) ([a7811e0](https://github.com/oorabona/db-semantic-planner/commit/a7811e0b01f2f7a3d5bacb0e165debd2b4ae3f6f)), closes [#2230](https://github.com/oorabona/db-semantic-planner/issues/2230)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 15.0.0
    * @dbsp/core bumped to 13.0.0
    * @dbsp/nql bumped to 7.0.0
    * @dbsp/types bumped to 12.0.0

## [9.2.1](https://github.com/oorabona/db-semantic-planner/compare/cli-v9.2.0...cli-v9.2.1) (2027-01-01)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 14.2.1
    * @dbsp/core bumped to 12.2.1
    * @dbsp/nql bumped to 6.1.1
    * @dbsp/types bumped to 11.2.1

## [9.2.0](https://github.com/oorabona/db-semantic-planner/compare/cli-v9.1.1...cli-v9.2.0) (2026-12-31)


### Features

* **cli:** Check and apply SQLite schema migrations (Fixes [#2325](https://github.com/oorabona/db-semantic-planner/issues/2325)) ([ba97105](https://github.com/oorabona/db-semantic-planner/commit/ba97105043b4b21a326fedfa54c04e3ec3f402a4))
* **cli:** Generate, verify, and introspect SQLite schemas (Fixes [#2322](https://github.com/oorabona/db-semantic-planner/issues/2322)) ([cf39fc9](https://github.com/oorabona/db-semantic-planner/commit/cf39fc941064d8d6d77085e1787b388f9158371c))
* **cli:** Run NQL batches against SQLite (Fixes [#2317](https://github.com/oorabona/db-semantic-planner/issues/2317)) ([dc1aa5d](https://github.com/oorabona/db-semantic-planner/commit/dc1aa5db893607918d0cd75d528b1150cc00e539))
* **cli:** Run the interactive REPL against SQLite (Fixes [#2333](https://github.com/oorabona/db-semantic-planner/issues/2333)) ([1571fdf](https://github.com/oorabona/db-semantic-planner/commit/1571fdf04d4d73f88350078a9303362882b645b9))


### Bug Fixes

* **cli:** Restore PostgreSQL tables in the installed REPL (Fixes [#2337](https://github.com/oorabona/db-semantic-planner/issues/2337)) ([63847b3](https://github.com/oorabona/db-semantic-planner/commit/63847b30178acd21395510c3834492efb5191148))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 14.2.0
    * @dbsp/core bumped to 12.2.0
    * @dbsp/nql bumped to 6.1.0
    * @dbsp/types bumped to 11.2.0

## [9.1.1](https://github.com/oorabona/db-semantic-planner/compare/cli-v9.1.0...cli-v9.1.1) (2026-12-26)


### Bug Fixes

* **adapter-pgsql,cli:** Name the object that dbsp apply refuses ([#2211](https://github.com/oorabona/db-semantic-planner/issues/2211)) ([43fe9cc](https://github.com/oorabona/db-semantic-planner/commit/43fe9cc5d0de5e847919d4360eb70a7817687f33)), closes [#1782](https://github.com/oorabona/db-semantic-planner/issues/1782)
* **cli:** Hold the connection of a transaction opened by a raw BEGIN ([#2185](https://github.com/oorabona/db-semantic-planner/issues/2185)) ([40e0a62](https://github.com/oorabona/db-semantic-planner/commit/40e0a620ad485e52b00d64e6337d096dc71e55e1)), closes [#2184](https://github.com/oorabona/db-semantic-planner/issues/2184) [#2188](https://github.com/oorabona/db-semantic-planner/issues/2188)
* **cli:** Keep an identity that the schema file does not declare ([#2204](https://github.com/oorabona/db-semantic-planner/issues/2204)) ([2fd0d0f](https://github.com/oorabona/db-semantic-planner/commit/2fd0d0f339d46c220d83dae543946e0502afc7ea)), closes [#2164](https://github.com/oorabona/db-semantic-planner/issues/2164)
* **cli:** Run the statements of a program that writes one after the other ([#2218](https://github.com/oorabona/db-semantic-planner/issues/2218)) ([110dff7](https://github.com/oorabona/db-semantic-planner/commit/110dff72a0d209f1b961dd00e775af82caa0a14b))
* **core,adapter-pgsql,cli:** Correct what a schema comparison answers ([#2195](https://github.com/oorabona/db-semantic-planner/issues/2195)) ([916e9f0](https://github.com/oorabona/db-semantic-planner/commit/916e9f0cd74f64e32b0b38bdea6df61220b1e3a8)), closes [#2165](https://github.com/oorabona/db-semantic-planner/issues/2165) [#2171](https://github.com/oorabona/db-semantic-planner/issues/2171) [#1970](https://github.com/oorabona/db-semantic-planner/issues/1970) [#2150](https://github.com/oorabona/db-semantic-planner/issues/2150) [#2092](https://github.com/oorabona/db-semantic-planner/issues/2092) [#2076](https://github.com/oorabona/db-semantic-planner/issues/2076) [#2017](https://github.com/oorabona/db-semantic-planner/issues/2017)
* **core,types,cli:** Announce no CTE that the statement lacks ([#2189](https://github.com/oorabona/db-semantic-planner/issues/2189)) ([97dc809](https://github.com/oorabona/db-semantic-planner/commit/97dc8094f3d8482cc016e43c8611059c85ffb92c)), closes [#2182](https://github.com/oorabona/db-semantic-planner/issues/2182)
* **types,nql,core,docs:** Run a final with or set operation after a write ([#2215](https://github.com/oorabona/db-semantic-planner/issues/2215)) ([158b000](https://github.com/oorabona/db-semantic-planner/commit/158b000c01b40cfccb8f434e46ee85bd364353a8))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 14.1.1
    * @dbsp/core bumped to 12.1.1
    * @dbsp/nql bumped to 6.0.2
    * @dbsp/types bumped to 11.1.1

## [9.1.0](https://github.com/oorabona/db-semantic-planner/compare/cli-v9.0.0...cli-v9.1.0) (2026-12-25)


### Features

* **core,adapter-pgsql,cli:** Declare the order and name of a primary key, or none ([#2176](https://github.com/oorabona/db-semantic-planner/issues/2176)) ([fb66573](https://github.com/oorabona/db-semantic-planner/commit/fb66573a886442c05b932f6951381a0458b0bd13)), closes [#1933](https://github.com/oorabona/db-semantic-planner/issues/1933) [#1742](https://github.com/oorabona/db-semantic-planner/issues/1742) [#1969](https://github.com/oorabona/db-semantic-planner/issues/1969)
* **core,types,adapter-pgsql,cli:** Export types, enums, CHECKs and sequences ([#2102](https://github.com/oorabona/db-semantic-planner/issues/2102)) ([5662809](https://github.com/oorabona/db-semantic-planner/commit/56628092a9b007cd0dd0a1fe86082fee57befa80)), closes [#1932](https://github.com/oorabona/db-semantic-planner/issues/1932) [#2104](https://github.com/oorabona/db-semantic-planner/issues/2104)
* **core,types,adapter-pgsql,cli:** Name what an exported schema cannot say ([#2146](https://github.com/oorabona/db-semantic-planner/issues/2146)) ([dcf38f6](https://github.com/oorabona/db-semantic-planner/commit/dcf38f62e50066ae21c63135b670b2d2863b9623)), closes [#1786](https://github.com/oorabona/db-semantic-planner/issues/1786) [#1790](https://github.com/oorabona/db-semantic-planner/issues/1790)


### Bug Fixes

* **adapter-pgsql,cli:** Name what dbsp apply did before a removal is refused ([#2166](https://github.com/oorabona/db-semantic-planner/issues/2166)) ([89dd46a](https://github.com/oorabona/db-semantic-planner/commit/89dd46add7cb9d5189239889311a0cd3f019a889)), closes [#2144](https://github.com/oorabona/db-semantic-planner/issues/2144)
* **adapter-pgsql,cli:** Read every column for the commands, and only what the role reads for a model ([#2160](https://github.com/oorabona/db-semantic-planner/issues/2160)) ([9ea9763](https://github.com/oorabona/db-semantic-planner/commit/9ea97633a2d1a31cb72d01018808e67c772bcdd5)), closes [#1740](https://github.com/oorabona/db-semantic-planner/issues/1740) [#2162](https://github.com/oorabona/db-semantic-planner/issues/2162)
* **adapter-pgsql,cli:** Rename a declared re-address, alone, and say it handled only the address ([#2079](https://github.com/oorabona/db-semantic-planner/issues/2079)) ([e4f1039](https://github.com/oorabona/db-semantic-planner/commit/e4f1039a1eef118998e24f4297e9d4147a570d76)), closes [#1793](https://github.com/oorabona/db-semantic-planner/issues/1793) [#2097](https://github.com/oorabona/db-semantic-planner/issues/2097)
* **cli:** Print control characters in a readable form on a terminal ([#2153](https://github.com/oorabona/db-semantic-planner/issues/2153)) ([43cd65c](https://github.com/oorabona/db-semantic-planner/commit/43cd65c21f424468bbbc673c2f217408490ab004))
* **cli:** Print the numbers inside a value as PostgreSQL wrote them ([#2094](https://github.com/oorabona/db-semantic-planner/issues/2094)) ([70ca044](https://github.com/oorabona/db-semantic-planner/commit/70ca0449ed528aa6326173fd7856039af388f4da)), closes [#2075](https://github.com/oorabona/db-semantic-planner/issues/2075)
* **cli:** Report every statement of a batch as executed, compiled, failed or not run ([#1971](https://github.com/oorabona/db-semantic-planner/issues/1971)) ([24f17b3](https://github.com/oorabona/db-semantic-planner/commit/24f17b38ef2d5bcc704c735bc7452c5dde5e1d4c)), closes [#1404](https://github.com/oorabona/db-semantic-planner/issues/1404) [#1579](https://github.com/oorabona/db-semantic-planner/issues/1579) [#1583](https://github.com/oorabona/db-semantic-planner/issues/1583) [#1625](https://github.com/oorabona/db-semantic-planner/issues/1625) [#1627](https://github.com/oorabona/db-semantic-planner/issues/1627) [#1630](https://github.com/oorabona/db-semantic-planner/issues/1630)
* **cli:** Show each column when columns have the same name ([#2073](https://github.com/oorabona/db-semantic-planner/issues/2073)) ([d3047f6](https://github.com/oorabona/db-semantic-planner/commit/d3047f62bbfe84451b68f9122f24091a309972f7)), closes [#2055](https://github.com/oorabona/db-semantic-planner/issues/2055)
* **cli:** Show the rows a statement writes and an error without a message ([#1983](https://github.com/oorabona/db-semantic-planner/issues/1983)) ([88b6b31](https://github.com/oorabona/db-semantic-planner/commit/88b6b312802c5d6abee1ea6368623b000d6aacc5)), closes [#1582](https://github.com/oorabona/db-semantic-planner/issues/1582) [#1631](https://github.com/oorabona/db-semantic-planner/issues/1631) [#2056](https://github.com/oorabona/db-semantic-planner/issues/2056)
* **cli:** Use the exact file path of a REPL command ([#1980](https://github.com/oorabona/db-semantic-planner/issues/1980)) ([1bae364](https://github.com/oorabona/db-semantic-planner/commit/1bae364db59974d7816147a6664998985d6f6c73)), closes [#1584](https://github.com/oorabona/db-semantic-planner/issues/1584)
* **core,adapter-pgsql:** Read every column of a relation from a bind after a with ([#2170](https://github.com/oorabona/db-semantic-planner/issues/2170)) ([3550890](https://github.com/oorabona/db-semantic-planner/commit/3550890f2a5324322ae93c6d4aef342aeff13cf7)), closes [#2140](https://github.com/oorabona/db-semantic-planner/issues/2140)
* **types,core,adapter-pgsql,cli:** Compare a replayed creation with the recorded one ([#2063](https://github.com/oorabona/db-semantic-planner/issues/2063)) ([893d11c](https://github.com/oorabona/db-semantic-planner/commit/893d11c2c74b24f753e54afa08307db088edcfd6)), closes [#1998](https://github.com/oorabona/db-semantic-planner/issues/1998)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 14.1.0
    * @dbsp/core bumped to 12.1.0
    * @dbsp/nql bumped to 6.0.1
    * @dbsp/types bumped to 11.1.0

## [9.0.0](https://github.com/oorabona/db-semantic-planner/compare/cli-v8.1.0...cli-v9.0.0) (2026-12-25)


### ⚠ BREAKING CHANGES

* **nql:** a program where a with clause and a bind share a name is refused, also when it was right. Rename one of the two queries, and every use of it.
* **core,types,adapter-pgsql,cli:** getSchemaFromDb() no longer uses the relation names of adapter.introspect(): include('posts') on users becomes include('author_posts'). With dbCasing "snake_case", column author_id becomes authorId. A recursive include with direction 'ancestors' through the inverse of a UNIQUE foreign key to the same table is refused: use 'descendants'.
* **adapter-pgsql:** dbsp verify fails on a foreign key whose name differs from the declared one. A missing foreign key is added under its declared name instead of the derived one. ChangeKind has two new members.
* **adapter-pgsql,cli:** ChangeKind gains enum_value_order. generateMigrationSQL() and generateDownSQL() throw DataMigrationRequiredError for a diff whose enum labels are in another order, which they rendered as nothing before. dbsp apply and migratePg refuse it, and dbsp verify reports it as a warning.
* **core:** a ref() without `references` to a table whose `id` is not the primary key now has the type of `id`, not the type of the primary key. Set `type` on the ref() to keep another type.
* **adapter-pgsql:** an included date or timestamp is a Date, an infinite one is a number, bytea is a Buffer, and intervals, points and arrays are what the parser of the connection returns. The SQL of dump() changes for them.
* **cli:** some relations of an exported schema have another name. With two foreign keys (tenant_id, buyer_id) and (tenant_id, seller_id) to `members`, `tenant` and `tenant_ref` become `tenant_buyer` and `tenant_seller`. Export the schema again and use the name that the error lists.
* **adapter-pgsql,cli:** under dbCasing snake_case, the target of ref() with a schema option is no longer converted. Write database names, such as ref('user_accounts', { schema: 'auth', references: ['account_id'] }), or export the schema again. An export that is now refused works with --db-casing preserve.
* **core:** a comparison now reports a foreign key whose MATCH FULL, ON DELETE column list or DEFERRABLE INITIALLY IMMEDIATE is missing from the schema, and migratePg refuses it. Declare the attribute in ref(), as dbsp introspect writes it.
* **adapter-pgsql:** a database with an undeclared UNIQUE constraint over several columns no longer compares as equal to the schema. Declare the constraint in uniqueConstraints to keep it; dbsp introspect writes these declarations.
* **adapter-pgsql:** a migration that relied on CASCADE fails with 2BP01. Before, `ALTER TABLE "hr"."employees" DROP COLUMN "badge" CASCADE;` also removed a view that reads the column; after, it has no CASCADE and is refused: remove or change that view first. A changed partitioning and a removed enum value are the changes partition_change and enum_value_removal, in place of drop_table with isPartitionChange and drop_enum with isValueRemoval: generateMigrationSQL() and generateDownSQL() throw DataMigrationRequiredError, or leave them out with includeDestructive: false. dbsp verify reports partition_mismatch, enum_value_mismatch and undeclared_partition. Removing a table that is a partition or has some needs the right to lock it. A new enum, sequence or extension under the name of a removed one needs two migrations when the plan also changes an existing column.
* **adapter-pgsql:** an extension is declared with its schema: `{ name: 'vector', schema: 'public' }` instead of `'vector'`. Use the schema where it is installed. `ModelIR.extensions` holds these objects. `migratePg` and `dbsp verify` report an extension installed in another schema.
* **adapter-pgsql:** `readPgObservationContextFromLessor` and `readPgObservationContextFromClient` require their `schema` argument. Pass the schema the transition targets, for example `'public'`.

### Features

* **adapter-pgsql:** Plan the removal of an undeclared UNIQUE constraint ([#1928](https://github.com/oorabona/db-semantic-planner/issues/1928)) ([421ea72](https://github.com/oorabona/db-semantic-planner/commit/421ea7230dad20f3de8b788575352248798a9997)), closes [#1784](https://github.com/oorabona/db-semantic-planner/issues/1784)
* **adapter-pgsql:** Use the declared name of a foreign key ([#2007](https://github.com/oorabona/db-semantic-planner/issues/2007)) ([262780a](https://github.com/oorabona/db-semantic-planner/commit/262780abf8faabceab7c61f744526a03ebe62e31))
* **core,types,adapter-pgsql,cli:** Name an introspected schema like its export ([#2051](https://github.com/oorabona/db-semantic-planner/issues/2051)) ([bbe26dc](https://github.com/oorabona/db-semantic-planner/commit/bbe26dc7f701ef583a74e882064f20e48c54243f))
* **core:** Carry the attributes of foreign keys ([#1917](https://github.com/oorabona/db-semantic-planner/issues/1917)) ([5cf8ac2](https://github.com/oorabona/db-semantic-planner/commit/5cf8ac2826aca4582da490f1b124ecc6eda5fed1)), closes [#1255](https://github.com/oorabona/db-semantic-planner/issues/1255) [#1762](https://github.com/oorabona/db-semantic-planner/issues/1762)


### Bug Fixes

* **adapter-pgsql,cli:** Keep the database names that dbCasing does not give back ([#1946](https://github.com/oorabona/db-semantic-planner/issues/1946)) ([948d2e5](https://github.com/oorabona/db-semantic-planner/commit/948d2e59f39a0a78c7000e284c636ac1b8312f66)), closes [#1522](https://github.com/oorabona/db-semantic-planner/issues/1522) [#1520](https://github.com/oorabona/db-semantic-planner/issues/1520)
* **adapter-pgsql,cli:** Keep the declared order of enum labels ([#1996](https://github.com/oorabona/db-semantic-planner/issues/1996)) ([47e2cf1](https://github.com/oorabona/db-semantic-planner/commit/47e2cf10a2b68b9f2d37d2fab4d07697c2ae01cc)), closes [#1831](https://github.com/oorabona/db-semantic-planner/issues/1831) [#1846](https://github.com/oorabona/db-semantic-planner/issues/1846)
* **adapter-pgsql:** Declare and install extensions in a chosen schema ([#1867](https://github.com/oorabona/db-semantic-planner/issues/1867)) ([c41c861](https://github.com/oorabona/db-semantic-planner/commit/c41c861e0028f030662b2cdcf84ea5a6de5b59b3))
* **adapter-pgsql:** Read an included column like a selected one ([#1960](https://github.com/oorabona/db-semantic-planner/issues/1960)) ([bb66803](https://github.com/oorabona/db-semantic-planner/commit/bb668033245dddf64d92dca53bd1ca1d385ac6bd)), closes [#1915](https://github.com/oorabona/db-semantic-planner/issues/1915)
* **adapter-pgsql:** Read and compare the roles of a policy ([#2138](https://github.com/oorabona/db-semantic-planner/issues/2138)) ([ae15981](https://github.com/oorabona/db-semantic-planner/commit/ae15981913cfe5511976cf59d428417abdfc9586)), closes [#2074](https://github.com/oorabona/db-semantic-planner/issues/2074)
* **adapter-pgsql:** Refuse to remove a table without its partitions ([#2118](https://github.com/oorabona/db-semantic-planner/issues/2118)) ([5790fe4](https://github.com/oorabona/db-semantic-planner/commit/5790fe43d1d43459a00a56f744794763e018540a)), closes [#2110](https://github.com/oorabona/db-semantic-planner/issues/2110)
* **adapter-pgsql:** Remove only what the migration plan names ([#1868](https://github.com/oorabona/db-semantic-planner/issues/1868)) ([bd83c18](https://github.com/oorabona/db-semantic-planner/commit/bd83c186f7a584119b94fdc24231abef93e633c6)), closes [#1653](https://github.com/oorabona/db-semantic-planner/issues/1653) [#1655](https://github.com/oorabona/db-semantic-planner/issues/1655) [#1656](https://github.com/oorabona/db-semantic-planner/issues/1656) [#1658](https://github.com/oorabona/db-semantic-planner/issues/1658) [#1665](https://github.com/oorabona/db-semantic-planner/issues/1665) [#1585](https://github.com/oorabona/db-semantic-planner/issues/1585) [#1800](https://github.com/oorabona/db-semantic-planner/issues/1800)
* **adapter-pgsql:** Require the target schema of managed operations ([#1808](https://github.com/oorabona/db-semantic-planner/issues/1808)) ([061a4ae](https://github.com/oorabona/db-semantic-planner/commit/061a4aee9d2a235cf6ffba6ca9ab5f292d7a0d44))
* **cli:** Export and report every row of a result ([#1974](https://github.com/oorabona/db-semantic-planner/issues/1974)) ([db33812](https://github.com/oorabona/db-semantic-planner/commit/db33812b4c8ec000ce660b74499a3766f68338bb)), closes [#1580](https://github.com/oorabona/db-semantic-planner/issues/1580)
* **cli:** Never give an exported relation name to another foreign key ([#1986](https://github.com/oorabona/db-semantic-planner/issues/1986)) ([c1acc5a](https://github.com/oorabona/db-semantic-planner/commit/c1acc5a3e665fec1415b8a05a52b9febb9ae6da5)), closes [#1898](https://github.com/oorabona/db-semantic-planner/issues/1898)
* **cli:** Report the values as PostgreSQL writes them ([#2042](https://github.com/oorabona/db-semantic-planner/issues/2042)) ([21228c8](https://github.com/oorabona/db-semantic-planner/commit/21228c8dcda2ee7c677b81cf89c2c9946180e39b)), closes [#2036](https://github.com/oorabona/db-semantic-planner/issues/2036)
* **cli:** Say that the schema matches only when verify finds no issue ([#2027](https://github.com/oorabona/db-semantic-planner/issues/2027)) ([0f87bdd](https://github.com/oorabona/db-semantic-planner/commit/0f87bddae3b0e80463485f7b4449239f35114034)), closes [#2023](https://github.com/oorabona/db-semantic-planner/issues/2023)
* **cli:** Show only the user, host, port and database of a connection ([#1947](https://github.com/oorabona/db-semantic-planner/issues/1947)) ([6362aed](https://github.com/oorabona/db-semantic-planner/commit/6362aeda3ca5834208bcc1dfc73747ced73df14b))
* **core:** Give a ref() column the type of the column it references ([#1991](https://github.com/oorabona/db-semantic-planner/issues/1991)) ([c5be640](https://github.com/oorabona/db-semantic-planner/commit/c5be640eb39c1b797f2a2bda948d8591d14eb217)), closes [#1743](https://github.com/oorabona/db-semantic-planner/issues/1743) [#1530](https://github.com/oorabona/db-semantic-planner/issues/1530)
* **nql:** Refuse a with clause that takes the name of a bind ([#2098](https://github.com/oorabona/db-semantic-planner/issues/2098)) ([88f0c70](https://github.com/oorabona/db-semantic-planner/commit/88f0c700c534b325b80e8fc96dadda9f71163acc)), closes [#2096](https://github.com/oorabona/db-semantic-planner/issues/2096)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 14.0.0
    * @dbsp/core bumped to 12.0.0
    * @dbsp/nql bumped to 6.0.0
    * @dbsp/types bumped to 11.0.0

## [8.1.1](https://github.com/oorabona/db-semantic-planner/compare/cli-v8.1.0...cli-v8.1.1) (2026-12-24)

Connection addresses are now shown without any password. If you gave the password as a `?password=` parameter to `dbsp introspect`, check the header of the generated file, and change that password if the file was shared.


### Bug Fixes

* **cli:** Show only the user, host, port and database of a connection ([#1947](https://github.com/oorabona/db-semantic-planner/issues/1947)) ([6362aed](https://github.com/oorabona/db-semantic-planner/commit/6362aeda3ca5834208bcc1dfc73747ced73df14b))

## [8.1.0](https://github.com/oorabona/db-semantic-planner/compare/cli-v8.0.2...cli-v8.1.0) (2026-12-24)


### Features

* **core:** Declare UNIQUE constraints over several columns ([#1804](https://github.com/oorabona/db-semantic-planner/issues/1804)) ([cf28501](https://github.com/oorabona/db-semantic-planner/commit/cf285018399d50f48c68df4a3fca1939a32f96ea)), closes [#1763](https://github.com/oorabona/db-semantic-planner/issues/1763)


### Bug Fixes

* **adapter-pgsql:** Address live foreign keys by their catalogue name ([#1791](https://github.com/oorabona/db-semantic-planner/issues/1791)) ([1a097ac](https://github.com/oorabona/db-semantic-planner/commit/1a097acf58e4e653a475830e99b883dafaf66f28)), closes [#1247](https://github.com/oorabona/db-semantic-planner/issues/1247) [#1435](https://github.com/oorabona/db-semantic-planner/issues/1435) [#1528](https://github.com/oorabona/db-semantic-planner/issues/1528) [#1749](https://github.com/oorabona/db-semantic-planner/issues/1749)
* **adapter-pgsql:** Survive the loss of a connection taken from a pool ([#1801](https://github.com/oorabona/db-semantic-planner/issues/1801)) ([a1a29a7](https://github.com/oorabona/db-semantic-planner/commit/a1a29a7bcd30cca82c7b9399c4ac9d4271980983)), closes [#1789](https://github.com/oorabona/db-semantic-planner/issues/1789) [#1573](https://github.com/oorabona/db-semantic-planner/issues/1573)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 13.2.0
    * @dbsp/core bumped to 11.2.0
    * @dbsp/nql bumped to 5.0.2
    * @dbsp/types bumped to 10.2.0

## [8.0.2](https://github.com/oorabona/db-semantic-planner/compare/cli-v8.0.1...cli-v8.0.2) (2026-12-23)


### Performance Improvements

* **adapter-pgsql:** Read the catalogue less often while adopting tables ([#1777](https://github.com/oorabona/db-semantic-planner/issues/1777)) ([ba141a0](https://github.com/oorabona/db-semantic-planner/commit/ba141a05357a48832fa30a62234d929604668c49)), closes [#852](https://github.com/oorabona/db-semantic-planner/issues/852)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 13.1.0
    * @dbsp/core bumped to 11.1.0
    * @dbsp/nql bumped to 5.0.1
    * @dbsp/types bumped to 10.1.0

## [8.0.1](https://github.com/oorabona/db-semantic-planner/compare/cli-v8.0.0...cli-v8.0.1) (2026-12-20)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 13.0.1

## [8.0.0](https://github.com/oorabona/db-semantic-planner/compare/cli-v7.0.1...cli-v8.0.0) (2026-12-19)


### ⚠ BREAKING CHANGES

* **core,cli:** schema() rejects declared relation names that are empty, contain a dot, use a reserved name, or collide with a column, another relation, or a qualified relation key. Give competing names distinct aliases. Use roles alone on a self-referencing column foreign key and omit roles on table-level foreign keys.
* **core:** MutationDump and NQL mutation dumps expose bound values as params instead of parameters. Read or destructure params for both query and mutation dumps, and use the intent field to distinguish the mutation variant of an NQL dump.
* **core:** handle the new `invalid-target` proof and direct application or recovery result. Its assessment reason identifies the rejected target declaration without a schema context fact.
* **adapter-pgsql:** require a persisted run handle for journal intents ([#1675](https://github.com/oorabona/db-semantic-planner/issues/1675))
* **adapter-pgsql,cli:** explicit PostgreSQL 10 through 14 targets are rejected by `derivePgCapabilitiesForVersion()` and `dbsp generate ddl --postgresql-version`. Upgrade to a supported PostgreSQL major before generating DDL. Transition plans retain their own recorded version requirements.
* **cli:** dbsp repl now rejects terminal NQL mutations preceded by any bindings. Use orm.nql to execute the complete program. Execute standalone INSERT FROM and UPSERT FROM through orm.nql.
* **adapter-pgsql:** PostgreSQL `compareSchemata` and `comparePgDatabaseSchema` now preserve installed extensions absent from the model by default. Pass `{ ignoreUnmanagedExtensions: false }` to restore the previous full-list comparison, including destructive drops for installed extensions absent from the model.
* **cli:** In connected assertion runs, db.success requires a recorded database outcome. Use success to check compilation or local command status. Offline database assertions still skip.
* **adapter-pgsql:** PostgreSQL introspection without a schema uses the configured adapter schema when available, then the current PostgreSQL schema. Pass `{ schema: 'public' }` to retain the former selection. Await each introspection before starting another on the same pinned connection. Await ambient introspection before issuing other statements there. When borrowing a client through transaction-mode pooling, call ambient introspection inside the caller's transaction. A failure rejects waiting introspections on the pinned checkout with the first error as their cause. Passing the literal `pg_temp` alias throws a synchronous argument error. If an earlier introspection's transaction is still active when the pinned callback exits, the callback reports the unawaited transaction error. To target a temporary schema, pass its concrete catalog name on the owning connection.
* **cli:** The shared-primary-key inverse accessors `parents.child` and `parents.id_child` return a row or null instead of an array. Replace array handling with a null check. The type-only `parents.childs` accessor is removed. Use `parents.child` instead.
* **adapter-pgsql:** Replace convergePg with migratePg(pool, program, { mode, initialize }). Supply program.physical from createPgPhysicalModel in the same loaded adapter instance and put external indexes, application steps and adoption and index policies in the program. Keep initialization and write approvals in the run options. Use the renamed PgMigrate types and handle invalid calls as promise rejections. Physical model collection views are ordinary read-only objects rather than native Map or Set instances: use their get, has, entries and other exposed reads, or copy a map view with new Map(view.entries()). The previous entry point has no alias.
* **adapter-pgsql:** PostgreSQL schema comparison can report missing automatic foreign-key indexes on existing tables and destructive removal of undeclared surplus lookups. Converge requires actual lookup coverage for fresh foreign keys. CLI apply rejects pending explicit adoption combined with changes whose proof and approval contract the generator cannot preserve.

### Features

* **adapter-pgsql:** Migrate PostgreSQL schemas from a program ([d4a20ae](https://github.com/oorabona/db-semantic-planner/commit/d4a20aee8d6958cd0295490488a1b4c51aafa486))


### Bug Fixes

* **adapter-pgsql,cli:** Require PostgreSQL 15 targets ([79251f6](https://github.com/oorabona/db-semantic-planner/commit/79251f65a5a88022494170e9878cd9736ec0ce90))
* **adapter-pgsql:** Honor PostgreSQL introspection schema selection ([#1574](https://github.com/oorabona/db-semantic-planner/issues/1574)) ([74d7044](https://github.com/oorabona/db-semantic-planner/commit/74d70442f3a46057d43b6a12faf21a53215bf09e))
* **adapter-pgsql:** Keep zero-column tables in introspection ([23aec52](https://github.com/oorabona/db-semantic-planner/commit/23aec5294322c66427c3c8773f59744b1cc2828e))
* **adapter-pgsql:** Materialize automatic foreign-key index allocations ([#1471](https://github.com/oorabona/db-semantic-planner/issues/1471)) ([6726364](https://github.com/oorabona/db-semantic-planner/commit/6726364ad093b810bf0e85e4365e5bde4a5a2c5b))
* **adapter-pgsql:** Preserve undeclared PostgreSQL extensions by default ([b75cf9a](https://github.com/oorabona/db-semantic-planner/commit/b75cf9af4672fb97e7c7d136c4fd622198cf8b2c))
* **adapter-pgsql:** Require a persisted run handle for journal intents ([#1675](https://github.com/oorabona/db-semantic-planner/issues/1675)) ([a5b1679](https://github.com/oorabona/db-semantic-planner/commit/a5b16795cad0dbab6ed928edef895b7b592d376e)), closes [#1433](https://github.com/oorabona/db-semantic-planner/issues/1433)
* **cli:** Preserve foreign keys in PostgreSQL schema exports ([bc11398](https://github.com/oorabona/db-semantic-planner/commit/bc11398a7d354519df0af5aa501e40d2e522424b))
* **cli:** Refuse terminal NQL mutations with preceding bindings ([34e82e2](https://github.com/oorabona/db-semantic-planner/commit/34e82e2b483a18dad0b231db8367fe34ce4f2aac))
* **cli:** Require database execution for connected assertions ([14852df](https://github.com/oorabona/db-semantic-planner/commit/14852dfba78665224f0d235a94037ca89821bd84)), closes [#1405](https://github.com/oorabona/db-semantic-planner/issues/1405) [#1581](https://github.com/oorabona/db-semantic-planner/issues/1581)
* **core,cli:** Require reachable declared relation names ([47e6326](https://github.com/oorabona/db-semantic-planner/commit/47e6326a08dba55ecc0fcf6948e360e959296174)), closes [#1668](https://github.com/oorabona/db-semantic-planner/issues/1668) [#1602](https://github.com/oorabona/db-semantic-planner/issues/1602) [#1695](https://github.com/oorabona/db-semantic-planner/issues/1695)
* **core:** Classify invalid transition targets ([#1683](https://github.com/oorabona/db-semantic-planner/issues/1683)) ([bb9231d](https://github.com/oorabona/db-semantic-planner/commit/bb9231d4d66eebd99db6a7bbc6bb7cedee2db5bb)), closes [#402](https://github.com/oorabona/db-semantic-planner/issues/402)
* **core:** Expose bound dump values as params ([#1689](https://github.com/oorabona/db-semantic-planner/issues/1689)) ([fdf32e8](https://github.com/oorabona/db-semantic-planner/commit/fdf32e8767f2357710529c7c86d49a7a4bfddea2))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 13.0.0
    * @dbsp/core bumped to 11.0.0
    * @dbsp/nql bumped to 5.0.0
    * @dbsp/types bumped to 10.0.0

## [7.0.1](https://github.com/oorabona/db-semantic-planner/compare/cli-v7.0.0...cli-v7.0.1) (2026-12-15)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 12.0.1

## [7.0.0](https://github.com/oorabona/db-semantic-planner/compare/cli-v6.0.2...cli-v7.0.0) (2026-12-15)


### ⚠ BREAKING CHANGES

* **core:** Mixed value positions recognize expressions and builders by their library-issued identity. Plain parameter-shaped documents (`{ kind: 'param', value }`) and outer-reference-shaped documents (`{ kind: 'ref', column, outer: true }`) bind whole where the carrier accepts data. Use `param()` or `outerRef()` for expression behavior.
* **adapter-pgsql:** Direct NQL insert-from through the NQL tag or PostgreSQL NQL bundle compiler now maps source and target columns by their declared logical names. Use a binding with explicit column aliases for intentional positional copies.
* **cli:** A composed NQL program that emits a write requires a trailing ! in the connected REPL, including batch mode and programs whose final statement reads rows.
* **core:** A schema column that combines autoIncrement: true with an authored default now throws a validation error. PostgreSQL SERIAL pseudo-types also reject authored defaults during DDL generation.

### Bug Fixes

* **adapter-pgsql:** Match direct NQL insert-from columns by name ([fdbc11d](https://github.com/oorabona/db-semantic-planner/commit/fdbc11d3e127968dc4f3fd7bd6165ad6c9534acc)), closes [#1345](https://github.com/oorabona/db-semantic-planner/issues/1345)
* **cli:** Require confirmation for composed REPL writes ([d5fcbe1](https://github.com/oorabona/db-semantic-planner/commit/d5fcbe1990ed5ea828555eb9b7df49871410f4d3))
* **core:** Recognize value expressions by issued identity ([ea86927](https://github.com/oorabona/db-semantic-planner/commit/ea869271674f24053167f128786c647bf89c772c))
* **core:** Reject authored defaults on auto-increment columns ([#1372](https://github.com/oorabona/db-semantic-planner/issues/1372)) ([4f528f1](https://github.com/oorabona/db-semantic-planner/commit/4f528f147149a4ae928e45567bcbf2fc57f1fa75)), closes [#610](https://github.com/oorabona/db-semantic-planner/issues/610)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 12.0.0
    * @dbsp/core bumped to 10.0.0
    * @dbsp/nql bumped to 4.0.0
    * @dbsp/types bumped to 9.0.0

## [6.0.2](https://github.com/oorabona/db-semantic-planner/compare/cli-v6.0.1...cli-v6.0.2) (2026-12-14)


### Bug Fixes

* **adapter-pgsql:** Keep nullability changes within verified column bounds ([fe1cd7a](https://github.com/oorabona/db-semantic-planner/commit/fe1cd7a595e1d67d33eae7c55ba908bb1df72697))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 11.1.1
    * @dbsp/core bumped to 9.4.1
    * @dbsp/nql bumped to 3.1.2

## [6.0.1](https://github.com/oorabona/db-semantic-planner/compare/cli-v6.0.0...cli-v6.0.1) (2026-12-13)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 11.1.0
    * @dbsp/core bumped to 9.4.0
    * @dbsp/nql bumped to 3.1.1
    * @dbsp/types bumped to 8.3.1

## [6.0.0](https://github.com/oorabona/db-semantic-planner/compare/cli-v5.1.1...cli-v6.0.0) (2026-12-04)


### ⚠ BREAKING CHANGES

* **adapter-pgsql,cli:** ChangeKind gains two values and these foreign-key states are no longer reported in sync.

### Features

* **adapter-pgsql,cli:** Compare live foreign keys with their catalogue facts ([#1254](https://github.com/oorabona/db-semantic-planner/issues/1254)) ([38b4b82](https://github.com/oorabona/db-semantic-planner/commit/38b4b82b967351bcdaf0f76cc12ec09b3db96bfa)), closes [#1244](https://github.com/oorabona/db-semantic-planner/issues/1244) [#1241](https://github.com/oorabona/db-semantic-planner/issues/1241)
* **adapter-pgsql:** Re-record a declared index after a concurrent reindex ([#1229](https://github.com/oorabona/db-semantic-planner/issues/1229)) ([487551a](https://github.com/oorabona/db-semantic-planner/commit/487551aa21402690a3f06db71f793a0190c69d7c)), closes [#1187](https://github.com/oorabona/db-semantic-planner/issues/1187)


### Bug Fixes

* **cli:** Refuse a table replacement that would lose declared objects ([#1267](https://github.com/oorabona/db-semantic-planner/issues/1267)) ([95daff5](https://github.com/oorabona/db-semantic-planner/commit/95daff53988fad4be148fa9c4bc19b7c5b8ed3b6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 11.0.0
    * @dbsp/core bumped to 9.3.0
    * @dbsp/nql bumped to 3.1.0
    * @dbsp/types bumped to 8.3.0

## [5.1.1](https://github.com/oorabona/db-semantic-planner/compare/cli-v5.1.0...cli-v5.1.1) (2026-11-30)


### Bug Fixes

* **adapter-pgsql,cli:** Refuse a declared index with a hidden definition difference ([8279dde](https://github.com/oorabona/db-semantic-planner/commit/8279dde4cdea78ea95e2d91e25412bec250516b7)), closes [#1148](https://github.com/oorabona/db-semantic-planner/issues/1148)
* **core,adapter-pgsql:** Plan default filters from one source classification ([#1199](https://github.com/oorabona/db-semantic-planner/issues/1199)) ([70ac66f](https://github.com/oorabona/db-semantic-planner/commit/70ac66f46b2c3dad76c906f0e4e1a6d554d6f79f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 10.2.0
    * @dbsp/core bumped to 9.2.0
    * @dbsp/nql bumped to 3.0.3
    * @dbsp/types bumped to 8.2.0

## [5.1.0](https://github.com/oorabona/db-semantic-planner/compare/cli-v5.0.10...cli-v5.1.0) (2026-11-29)


### Features

* **adapter-pgsql,cli,core,types:** Converge records and drops the indexes it manages ([5a27f80](https://github.com/oorabona/db-semantic-planner/commit/5a27f804b438b626d1cdcd578a5fb8fb2f1a7f5d)), closes [#1128](https://github.com/oorabona/db-semantic-planner/issues/1128)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 10.1.0
    * @dbsp/core bumped to 9.1.0
    * @dbsp/nql bumped to 3.0.2
    * @dbsp/types bumped to 8.1.0

## [5.0.10](https://github.com/oorabona/db-semantic-planner/compare/cli-v5.0.9...cli-v5.0.10) (2026-11-28)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 10.0.0
    * @dbsp/core bumped to 9.0.0
    * @dbsp/nql bumped to 3.0.1
    * @dbsp/types bumped to 8.0.0

## [5.0.9](https://github.com/oorabona/db-semantic-planner/compare/cli-v5.0.8...cli-v5.0.9) (2026-11-27)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 9.0.0
    * @dbsp/core bumped to 8.0.0
    * @dbsp/nql bumped to 3.0.0
    * @dbsp/types bumped to 7.0.0

## [5.0.8](https://github.com/oorabona/db-semantic-planner/compare/cli-v5.0.7...cli-v5.0.8) (2026-11-27)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 8.1.0
    * @dbsp/core bumped to 7.1.0

## [5.0.7](https://github.com/oorabona/db-semantic-planner/compare/cli-v5.0.6...cli-v5.0.7) (2026-11-20)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** createLeafCompileFn, LeafCompileFn and the module-level compileSetOperation are removed; use adapter.compileSetOperation(intent, model, options). A multi-statement NQL program dump keeps each statement in sequence, and its top-level sql and params are the last statement's. Composed SQL changes form (parentheses, CTE layout, CAST parameter casts).

### Bug Fixes

* **adapter-pgsql:** Compile each statement into one AST ([#1059](https://github.com/oorabona/db-semantic-planner/issues/1059)) ([704c384](https://github.com/oorabona/db-semantic-planner/commit/704c38430b8727c77b6c0f422351e8aeffcef9ae))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 8.0.0
    * @dbsp/core bumped to 7.0.0
    * @dbsp/nql bumped to 2.0.5
    * @dbsp/types bumped to 6.4.0

## [5.0.6](https://github.com/oorabona/db-semantic-planner/compare/cli-v5.0.5...cli-v5.0.6) (2026-11-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 7.3.0
    * @dbsp/core bumped to 6.3.0
    * @dbsp/nql bumped to 2.0.4
    * @dbsp/types bumped to 6.3.0

## [5.0.5](https://github.com/oorabona/db-semantic-planner/compare/cli-v5.0.4...cli-v5.0.5) (2026-11-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 7.2.0
    * @dbsp/core bumped to 6.2.0
    * @dbsp/nql bumped to 2.0.3
    * @dbsp/types bumped to 6.2.0

## [5.0.4](https://github.com/oorabona/db-semantic-planner/compare/cli-v5.0.3...cli-v5.0.4) (2026-11-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 7.1.3
    * @dbsp/core bumped to 6.1.2
    * @dbsp/nql bumped to 2.0.2
    * @dbsp/types bumped to 6.1.1

## [5.0.3](https://github.com/oorabona/db-semantic-planner/compare/cli-v5.0.2...cli-v5.0.3) (2026-11-16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 7.1.2
    * @dbsp/core bumped to 6.1.1

## [5.0.2](https://github.com/oorabona/db-semantic-planner/compare/cli-v5.0.1...cli-v5.0.2) (2026-11-15)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 7.1.1

## [5.0.1](https://github.com/oorabona/db-semantic-planner/compare/cli-v5.0.0...cli-v5.0.1) (2026-11-13)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 7.1.0
    * @dbsp/core bumped to 6.1.0
    * @dbsp/nql bumped to 2.0.1
    * @dbsp/types bumped to 6.1.0

## [5.0.0](https://github.com/oorabona/db-semantic-planner/compare/cli-v4.0.0...cli-v5.0.0) (2026-10-06)


### ⚠ BREAKING CHANGES

* **core:** relation predicates always compile as exists; the filter join is removed ([#946](https://github.com/oorabona/db-semantic-planner/issues/946))
* **adapter-pgsql:** includes compile from resolved include nodes planned once ([#944](https://github.com/oorabona/db-semantic-planner/issues/944))
* **core:** orm.nql plans with dialect capabilities and returns the requested nested or flat output ([#930](https://github.com/oorabona/db-semantic-planner/issues/930))
* **core:** the subquery include strategy is removed. IncludeStrategy no longer has 'subquery'; SubqueryIncludeInfo, CompileResultWithIncludes, PgAdapter.compileSubqueryInclude and ResultHydrator.hydrateIncludes are removed. 'subquery' as a default, per-include strategy or plan decision is refused, and a recursive include on a dialect without recursive CTEs is refused. SQL subqueries are unchanged.
* **core:** names used only by adapters and the CLI are importable from @dbsp/core/internal and @dbsp/types/internal, no longer from the roots, and root exports no consumer referenced are removed.
* **adapter-pgsql:** createPgsqlAdapter is createPgAdapter, createPgsqlCompileOnlyAdapter is createPgCompileOnlyAdapter, PgsqlAdapter is PgAdapter, comparePgsqlDatabaseSchema is comparePgDatabaseSchema, the Pgsql*Error classes are Pg*Error, RollbackOnlyPgsqlScope is PgRollbackOnlyScope and derivePostgresqlCapabilitiesForVersion is derivePgCapabilitiesForVersion. The full table is in PR #897.
* **adapter-pgsql:** result keys follow the declared logical name, with no camel/snake inference; an undeclared table, column or ON CONFLICT ON CONSTRAINT name refuses compilation; compiling without a model works only under dbCasing 'preserve'; recursive edgeTable takes the logical table name; alias and CTE SQL text changes under non-preserve casing; NamingPlugin no longer serves query compilation.

### Features

* **adapter-pgsql:** Query compilation resolves names through the physical model ([#875](https://github.com/oorabona/db-semantic-planner/issues/875)) ([1b3c383](https://github.com/oorabona/db-semantic-planner/commit/1b3c3838d1d88698ca2759b5c5995e3cddacc86f))
* **core:** Relation predicates always compile as exists; the filter join is removed ([#946](https://github.com/oorabona/db-semantic-planner/issues/946)) ([2a10ef0](https://github.com/oorabona/db-semantic-planner/commit/2a10ef0a535e17eb834556708effc3e37bb65939)), closes [#891](https://github.com/oorabona/db-semantic-planner/issues/891)


### Bug Fixes

* **core:** Nested aliases own their object's keys; the cli plans binding reads like the tag ([#935](https://github.com/oorabona/db-semantic-planner/issues/935)) ([2c9ff92](https://github.com/oorabona/db-semantic-planner/commit/2c9ff924d654515db547a0f71eec14a4c083ed06)), closes [#929](https://github.com/oorabona/db-semantic-planner/issues/929)
* **core:** Orm.nql plans with dialect capabilities and returns the requested nested or flat output ([#930](https://github.com/oorabona/db-semantic-planner/issues/930)) ([6c64d7b](https://github.com/oorabona/db-semantic-planner/commit/6c64d7bbe602dc510582dcee6168fc8ebe9635a8))


### Code Refactoring

* **adapter-pgsql:** Includes compile from resolved include nodes planned once ([#944](https://github.com/oorabona/db-semantic-planner/issues/944)) ([5af444e](https://github.com/oorabona/db-semantic-planner/commit/5af444e8802aea122fea1b32ae4813f58b88adfc)), closes [#891](https://github.com/oorabona/db-semantic-planner/issues/891)
* **adapter-pgsql:** Spell the PostgreSQL marker Pg in every export ([#897](https://github.com/oorabona/db-semantic-planner/issues/897)) ([866014b](https://github.com/oorabona/db-semantic-planner/commit/866014b8f57d4a6c60ce523db0da36ba612f848c))
* **core:** Keep adapter-only exports behind /internal and drop unused ones ([#898](https://github.com/oorabona/db-semantic-planner/issues/898)) ([94a17bd](https://github.com/oorabona/db-semantic-planner/commit/94a17bda7ecef508cbcd4653d15940c9fd67544f)), closes [#860](https://github.com/oorabona/db-semantic-planner/issues/860)
* **core:** Remove the subquery include strategy; nested includes keep one strategy per branch ([#901](https://github.com/oorabona/db-semantic-planner/issues/901)) ([3e423ff](https://github.com/oorabona/db-semantic-planner/commit/3e423ff155f9f9d03fe199bec893b5d8979f46e2))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 7.0.0
    * @dbsp/core bumped to 6.0.0
    * @dbsp/nql bumped to 2.0.0
    * @dbsp/types bumped to 6.0.0

## [4.0.0](https://github.com/oorabona/db-semantic-planner/compare/cli-v3.0.1...cli-v4.0.0) (2026-10-01)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** generateDDL, compareSchemata, generateMigrationSQL, generateDownSQL, comparePgsqlDatabaseSchema, convergePg and planPgTransitionRun take a PgPhysicalModel built with createPgPhysicalModel; the per-call schema, dbCasing, naming and fkAutoIndex options move to it. declarationSetFromModel takes no naming. DeclarationNamingStrategy, DDLGeneratingAdapter, supportsDDLGeneration and SetNotNullRuleOptions are removed. convergePg honours fkAutoIndex, default true.

### Features

* **adapter-pgsql:** Auto-increment transitions are reported and refused by name ([#802](https://github.com/oorabona/db-semantic-planner/issues/802)) ([d02e01d](https://github.com/oorabona/db-semantic-planner/commit/d02e01dce74f868ce6217e49338c2a3956a6f6fe))
* **adapter-pgsql:** ConvergePg adopts an existing declared table marked adopt ([#816](https://github.com/oorabona/db-semantic-planner/issues/816)) ([9688a36](https://github.com/oorabona/db-semantic-planner/commit/9688a3621f25eb5a080d34a6defcfa5091401d4e))
* **adapter-pgsql:** ConvergePg adopts existing standalone sequences ([#834](https://github.com/oorabona/db-semantic-planner/issues/834)) ([72da9f0](https://github.com/oorabona/db-semantic-planner/commit/72da9f099226a62c480c622fd530863c4684e2ca))
* **adapter-pgsql:** ConvergePg initializes an absent ledger on request ([#840](https://github.com/oorabona/db-semantic-planner/issues/840)) ([327caec](https://github.com/oorabona/db-semantic-planner/commit/327caec3ddba8f70874b79dc1aa66fb6544d5b94))
* **adapter-pgsql:** ConvergePg runs once and assert application steps ([#844](https://github.com/oorabona/db-semantic-planner/issues/844)) ([491698e](https://github.com/oorabona/db-semantic-planner/commit/491698e2879d81815280a9b9567c8eed4006be8a))
* **adapter-pgsql:** One PostgreSQL physical name authority for schema generation, comparison and converge ([#865](https://github.com/oorabona/db-semantic-planner/issues/865)) ([662d66f](https://github.com/oorabona/db-semantic-planner/commit/662d66f6242ec9092acfd00345fcc7a2185e551d)), closes [#784](https://github.com/oorabona/db-semantic-planner/issues/784)
* **adapter-pgsql:** ReconcilePgTransitionRun resolves a run's open claims without the CLI ([#812](https://github.com/oorabona/db-semantic-planner/issues/812)) ([4c44f5a](https://github.com/oorabona/db-semantic-planner/commit/4c44f5a5c0649097270f6c1bcfd6518ca57c2c83))
* **cli:** Dbsp migrate converges a schema file through convergePg ([#822](https://github.com/oorabona/db-semantic-planner/issues/822)) ([a1addc1](https://github.com/oorabona/db-semantic-planner/commit/a1addc1f2c95c0f1d55a096907bc90721fd53cdd))


### Bug Fixes

* **adapter-pgsql:** Converge refuses read-only targets; one adoption comparison; index before FK ([#824](https://github.com/oorabona/db-semantic-planner/issues/824)) ([933ac76](https://github.com/oorabona/db-semantic-planner/commit/933ac767195bc930dfcb0e3293a12e7b62969195))
* **adapter-pgsql:** Converge reports every live index and its real failure cause ([#868](https://github.com/oorabona/db-semantic-planner/issues/868)) ([0ee2301](https://github.com/oorabona/db-semantic-planner/commit/0ee2301abded8dac106ea73bd7c3f85447a4a6e1)), closes [#863](https://github.com/oorabona/db-semantic-planner/issues/863) [#864](https://github.com/oorabona/db-semantic-planner/issues/864) [#866](https://github.com/oorabona/db-semantic-planner/issues/866) [#867](https://github.com/oorabona/db-semantic-planner/issues/867)
* **adapter-pgsql:** Refuse to render the removal of a key a live foreign key references ([#828](https://github.com/oorabona/db-semantic-planner/issues/828)) ([abc9be5](https://github.com/oorabona/db-semantic-planner/commit/abc9be539b1b23a130081a0aef8ed9dc3c8f1fed))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 6.0.0
    * @dbsp/core bumped to 5.0.0
    * @dbsp/nql bumped to 1.10.5
    * @dbsp/types bumped to 5.0.0

## [3.0.1](https://github.com/oorabona/db-semantic-planner/compare/cli-v3.0.0...cli-v3.0.1) (2026-09-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 5.0.0

## [3.0.0](https://github.com/oorabona/db-semantic-planner/compare/cli-v2.2.0...cli-v3.0.0) (2026-08-25)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** SequenceIR and schema DSL sequence fields (startWith, incrementBy, minValue, maxValue) accept number | string; strict decimal strings carry exact int64 values.
* **adapter-pgsql:** dbsp push and dbsp migrate removed. Use apply <run-id> to execute recorded plans or apply for unrecorded intents. CLI version 3.0.0.

### Features

* **adapter-pgsql:** Address-free v3 postconditions with explicit target binding ([#665](https://github.com/oorabona/db-semantic-planner/issues/665)) ([aa5daa8](https://github.com/oorabona/db-semantic-planner/commit/aa5daa899cc95640d92a90ebb3b4217b1e34a426))
* **adapter-pgsql:** Canonical payload digests and exact int64 sequence contracts ([#672](https://github.com/oorabona/db-semantic-planner/issues/672)) ([afa6d24](https://github.com/oorabona/db-semantic-planner/commit/afa6d24f6902cd68ced15e02aefe737ad4cc362a))
* **adapter-pgsql:** Managed-state ledger delivery 2 — admission, recovery, destructive authority ([#516](https://github.com/oorabona/db-semantic-planner/issues/516)) ([d5979c0](https://github.com/oorabona/db-semantic-planner/commit/d5979c0d7184ffb8b66ca4f9ddc1b148dd2c22b9))
* **cli:** Let dbsp generate ddl target a PostgreSQL version ([#482](https://github.com/oorabona/db-semantic-planner/issues/482)) ([477544b](https://github.com/oorabona/db-semantic-planner/commit/477544bc9d9daf0fa71385a95e4c41ef9fb82833)), closes [#468](https://github.com/oorabona/db-semantic-planner/issues/468)
* **core:** Execute a reviewed plan against a target it can prove is the one ([#479](https://github.com/oorabona/db-semantic-planner/issues/479)) ([e89f2be](https://github.com/oorabona/db-semantic-planner/commit/e89f2bee7206aeb4f21e8b06adde18aa984beb58)), closes [#394](https://github.com/oorabona/db-semantic-planner/issues/394)


### Bug Fixes

* **adapter-pgsql:** Defaults compare in the server representation and serial defaults are expected ([fcb9fb1](https://github.com/oorabona/db-semantic-planner/commit/fcb9fb16d6ee92617e86d480eef59764c823759f)), closes [#566](https://github.com/oorabona/db-semantic-planner/issues/566)
* **adapter-pgsql:** Emit CREATE INDEX without IF NOT EXISTS ([#483](https://github.com/oorabona/db-semantic-planner/issues/483)) ([b1c1863](https://github.com/oorabona/db-semantic-planner/commit/b1c1863a30b8944b687f63b4213700ad1b9702ec)), closes [#419](https://github.com/oorabona/db-semantic-planner/issues/419)
* **adapter-pgsql:** Ledger recovery outcomes are explicit, attempt-bound, and session-safe ([#548](https://github.com/oorabona/db-semantic-planner/issues/548)) ([0bab857](https://github.com/oorabona/db-semantic-planner/commit/0bab857d2434f88234ce07cb105fdcb7852202e1))
* **adapter-pgsql:** One adapter home for the v2 decoder and a table proof refusing contradictions ([#573](https://github.com/oorabona/db-semantic-planner/issues/573)) ([50eece0](https://github.com/oorabona/db-semantic-planner/commit/50eece0a5ac6930730728fb2af0f5b93b329c113))
* **adapter-pgsql:** Postconditions are structural catalogue proofs, not rendered-text comparison ([#565](https://github.com/oorabona/db-semantic-planner/issues/565)) ([b67dbb2](https://github.com/oorabona/db-semantic-planner/commit/b67dbb2ca9b49416676e1882456aa31e66a8ca51))
* **adapter-pgsql:** Reinitialize, index read-back, and key-list verification hardening ([#560](https://github.com/oorabona/db-semantic-planner/issues/560)) ([31e0e55](https://github.com/oorabona/db-semantic-planner/commit/31e0e55bfcd014ccd7837384308678f6590395c2))
* **adapter-pgsql:** Session revocation is one core-owned latch per physical client ([#555](https://github.com/oorabona/db-semantic-planner/issues/555)) ([f115b95](https://github.com/oorabona/db-semantic-planner/commit/f115b953f2cce283d8b316dc25042fd4aa9b66d0))
* **cli:** Every read-back proves the object kind and decodes its projection strictly ([#598](https://github.com/oorabona/db-semantic-planner/issues/598)) ([a7c1164](https://github.com/oorabona/db-semantic-planner/commit/a7c1164de818e8eb11884fc0b2c60df4882c8915))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 4.0.0
    * @dbsp/core bumped to 4.0.0
    * @dbsp/nql bumped to 1.10.4
    * @dbsp/types bumped to 4.0.0

## [2.2.0](https://github.com/oorabona/db-semantic-planner/compare/cli-v2.1.4...cli-v2.2.0) (2026-07-31)


### Features

* **adapter-pgsql:** Let PostgreSQL canonicalise column defaults so they converge ([#427](https://github.com/oorabona/db-semantic-planner/issues/427)) ([e49104e](https://github.com/oorabona/db-semantic-planner/commit/e49104e81a98952f1c87efa4a67e65290b28581f)), closes [#382](https://github.com/oorabona/db-semantic-planner/issues/382)
* **adapter-pgsql:** Make a recorded plan describe a target it can identify ([#435](https://github.com/oorabona/db-semantic-planner/issues/435)) ([5217c4a](https://github.com/oorabona/db-semantic-planner/commit/5217c4ab3491f0a54aa2878adeca50383e47273e)), closes [#394](https://github.com/oorabona/db-semantic-planner/issues/394)
* **cli:** Compute a transition plan and make it durable before anything runs ([#432](https://github.com/oorabona/db-semantic-planner/issues/432)) ([50beccf](https://github.com/oorabona/db-semantic-planner/commit/50beccfca3393c542f259b7b5ff8c4d82364102d)), closes [#394](https://github.com/oorabona/db-semantic-planner/issues/394)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 3.4.0
    * @dbsp/core bumped to 3.4.0
    * @dbsp/nql bumped to 1.10.3
    * @dbsp/types bumped to 3.4.0

## [2.1.4](https://github.com/oorabona/db-semantic-planner/compare/cli-v2.1.3...cli-v2.1.4) (2026-07-27)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 3.3.0
    * @dbsp/core bumped to 3.3.0
    * @dbsp/nql bumped to 1.10.2
    * @dbsp/types bumped to 3.3.0

## [2.1.3](https://github.com/oorabona/db-semantic-planner/compare/cli-v2.1.2...cli-v2.1.3) (2026-07-26)


### Bug Fixes

* **deps:** One catalog for every dependency range, enforced at source and in the tarball ([#398](https://github.com/oorabona/db-semantic-planner/issues/398)) ([7db9979](https://github.com/oorabona/db-semantic-planner/commit/7db9979b82315f1348024d1a9de71e5022a3c3c7))


### Peer requirements

* **`pg` must now be `>=8.21.0`.** The declared peer range narrows from `^8.16.0`
  to `^8.21.0`. On pg 8.16–8.20 you will see an unmet-peer warning, and an error
  under `strict-peer-dependencies`.
* The floor is not a preference: `@dbsp/adapter-pgsql` reads a field pg only
  started recording in 8.21, and without it `orm.inTransaction` reports `true`
  for an idle borrowed connection. The old range promised support the code could
  not deliver.

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 3.2.2

## [2.1.2](https://github.com/oorabona/db-semantic-planner/compare/cli-v2.1.1...cli-v2.1.2) (2026-07-22)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 3.2.1

## [2.1.1](https://github.com/oorabona/db-semantic-planner/compare/cli-v2.1.0...cli-v2.1.1) (2026-07-22)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 3.2.0
    * @dbsp/core bumped to 3.2.0
    * @dbsp/nql bumped to 1.10.1
    * @dbsp/types bumped to 3.2.0

## [2.1.0](https://github.com/oorabona/db-semantic-planner/compare/cli-v2.0.1...cli-v2.1.0) (2026-07-20)


### Features

* **core:** Opt-in js: read-side JS type for bigint columns ([#354](https://github.com/oorabona/db-semantic-planner/issues/354)) ([70b9405](https://github.com/oorabona/db-semantic-planner/commit/70b9405e0c745788b6001f05c59fcd5af6e3abb1)), closes [#310](https://github.com/oorabona/db-semantic-planner/issues/310)


### Bug Fixes

* **cli:** Make the migration-integrity guards real, by making the code reachable ([#339](https://github.com/oorabona/db-semantic-planner/issues/339)) ([df46c05](https://github.com/oorabona/db-semantic-planner/commit/df46c057c96a00762c0df13207f8b14d8d7df823))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 3.1.0
    * @dbsp/core bumped to 3.1.0
    * @dbsp/nql bumped to 1.10.0
    * @dbsp/types bumped to 3.1.0

## [2.0.1](https://github.com/oorabona/db-semantic-planner/compare/cli-v2.0.0...cli-v2.0.1) (2026-07-14)


### Bug Fixes

* **adapter-pgsql:** Let PostgreSQL canonicalise CHECK expressions so migrations converge ([#335](https://github.com/oorabona/db-semantic-planner/issues/335)) ([5cbed9c](https://github.com/oorabona/db-semantic-planner/commit/5cbed9c663afec724a62f738429f67287ec8e44a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 3.0.0
    * @dbsp/core bumped to 3.0.0
    * @dbsp/nql bumped to 1.9.5
    * @dbsp/types bumped to 3.0.0

## [2.0.0](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.1.11...cli-v2.0.0) (2026-07-12)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** Removed the deprecated exports. From @dbsp/adapter-pgsql: acquireMigrationLock and releaseMigrationLock — use withMigrationLock, which holds and releases the lock on a single connection. From @dbsp/cli: generateSchemaFile and the deprecated warnings option on its codegen interface — use generateSchemaFileWithDiagnostics, which returns the generated code together with every warning, so no diagnostic can be lost silently. From @dbsp/types: the ScalarSubqueryIntent alias — use QueryIntent. The string-based orm.select('table') is NOT deprecated and is not going anywhere.
* **core:** The legacy schema surface is gone. Removed from @dbsp/core: defineSchema, ResolvedSchema and its Schema* definition types, isBelongsTo, isHasMany, isManyToMany, DEFAULT_CONVENTIONS, detectForeignKeys, detectManyToMany, inferRelationsFromSchema, OrmOptionsWithSchema, GeneratedSchema and its Generated* types, ColumnTypeToTS, InferRowType, InferDBFromSchema, buildModelFromSchema, buildModelFromResolvedSchema, isGeneratedSchema, isResolvedSchema, normalizeSchema, ResolvedSchemaValidation, ValidatedResolvedSchema, SchemaConversionResult, resolvedSchemaToGeneratedSchema and assertResolvedSchemaToGeneratedSchema. Removed from @dbsp/cli: generateManifest and its manifest types. The exported name SchemaColumnType now refers to the IR column-type union, which is wider than the legacy DSL union it used to name — it gains number and datetime. Define schemas with schema() and ref() from @dbsp/core.

### Features

* **adapter-pgsql:** Drop the deprecated surface, and prove orm.from() works ([#316](https://github.com/oorabona/db-semantic-planner/issues/316)) ([c3f4871](https://github.com/oorabona/db-semantic-planner/commit/c3f48719bd1ca10877561da6faa2acecbe9ba684))
* **core:** Remove the legacy defineSchema and GeneratedSchema surface ([#312](https://github.com/oorabona/db-semantic-planner/issues/312)) ([f743b28](https://github.com/oorabona/db-semantic-planner/commit/f743b289200444e65e28bb6840df012d59710078))


### Bug Fixes

* **cli:** Keep the database's indexes when regenerating a schema ([#306](https://github.com/oorabona/db-semantic-planner/issues/306)) ([7dcfaad](https://github.com/oorabona/db-semantic-planner/commit/7dcfaadf22b88f2c7f92cd38e973fa489f6ad772))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 2.0.0
    * @dbsp/core bumped to 2.0.0
    * @dbsp/nql bumped to 1.9.4
    * @dbsp/types bumped to 2.0.0

## [1.1.11](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.1.10...cli-v1.1.11) (2026-07-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.11.2

## [1.1.10](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.1.9...cli-v1.1.10) (2026-07-09)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.11.1
    * @dbsp/core bumped to 1.11.1

## [1.1.9](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.1.8...cli-v1.1.9) (2026-07-09)


### Bug Fixes

* **cli:** Emit cross-schema single-column FKs as loadable table-level constraints ([48d22b3](https://github.com/oorabona/db-semantic-planner/commit/48d22b3336159c76405a658160d583774a79595b)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)
* **cli:** Handle alter_column_unique drift and serialize FK referenced schema ([2914115](https://github.com/oorabona/db-semantic-planner/commit/29141159653d812581ec82ea6b421f68f8dbdbe6)), closes [#265](https://github.com/oorabona/db-semantic-planner/issues/265)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.11.0
    * @dbsp/core bumped to 1.11.0
    * @dbsp/nql bumped to 1.9.3
    * @dbsp/types bumped to 1.9.0

## [1.1.8](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.1.7...cli-v1.1.8) (2026-07-07)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.10.2

## [1.1.7](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.1.6...cli-v1.1.7) (2026-07-07)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.10.1
    * @dbsp/core bumped to 1.10.1
    * @dbsp/nql bumped to 1.9.2
    * @dbsp/types bumped to 1.8.1

## [1.1.6](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.1.5...cli-v1.1.6) (2026-07-06)


### Bug Fixes

* **repo:** Scope release-please commits for commitlint, require node &gt;=22 ([#243](https://github.com/oorabona/db-semantic-planner/issues/243)) ([0fe03f7](https://github.com/oorabona/db-semantic-planner/commit/0fe03f7a80c650e2066641d39707a829cb6aa15e)), closes [#242](https://github.com/oorabona/db-semantic-planner/issues/242)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.10.0
    * @dbsp/core bumped to 1.10.0
    * @dbsp/nql bumped to 1.9.1
    * @dbsp/types bumped to 1.8.0

## [1.1.5](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.1.4...cli-v1.1.5) (2026-07-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.9.0
    * @dbsp/core bumped to 1.9.0

## [1.1.4](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.1.3...cli-v1.1.4) (2026-07-03)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.8.2
    * @dbsp/core bumped to 1.8.0
    * @dbsp/nql bumped to 1.9.0

## [1.1.3](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.1.2...cli-v1.1.3) (2026-07-03)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.8.1
    * @dbsp/core bumped to 1.7.1
    * @dbsp/nql bumped to 1.8.1
    * @dbsp/types bumped to 1.7.1

## [1.1.2](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.1.1...cli-v1.1.2) (2026-07-02)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.8.0
    * @dbsp/core bumped to 1.7.0
    * @dbsp/nql bumped to 1.8.0
    * @dbsp/types bumped to 1.7.0

## [1.1.1](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.1.0...cli-v1.1.1) (2026-06-20)


### Bug Fixes

* **cli:** Make destructive-rollback guard fail-safe and metadata-driven ([#210](https://github.com/oorabona/db-semantic-planner/issues/210)) ([0aa6b61](https://github.com/oorabona/db-semantic-planner/commit/0aa6b613422d8a8f302279ca22008a8b8400ac84)), closes [#155](https://github.com/oorabona/db-semantic-planner/issues/155)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.7.0
    * @dbsp/core bumped to 1.6.0
    * @dbsp/nql bumped to 1.7.0
    * @dbsp/types bumped to 1.6.0

## [1.1.0](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.0.10...cli-v1.1.0) (2026-06-20)


### Features

* **adapter-pgsql:** Correlate composite (multi-column) foreign keys end-to-end ([#202](https://github.com/oorabona/db-semantic-planner/issues/202)) ([6b4422d](https://github.com/oorabona/db-semantic-planner/commit/6b4422d79768f8bd4cf70d95eecc484ebb034e92)), closes [#179](https://github.com/oorabona/db-semantic-planner/issues/179)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.6.0
    * @dbsp/core bumped to 1.5.0
    * @dbsp/nql bumped to 1.6.0
    * @dbsp/types bumped to 1.5.0

## [1.0.10](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.0.9...cli-v1.0.10) (2026-06-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.5.0
    * @dbsp/core bumped to 1.4.0
    * @dbsp/nql bumped to 1.5.0
    * @dbsp/types bumped to 1.4.0

## [1.0.9](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.0.8...cli-v1.0.9) (2026-06-18)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.4.0
    * @dbsp/core bumped to 1.3.0
    * @dbsp/nql bumped to 1.4.0
    * @dbsp/types bumped to 1.3.0

## [1.0.8](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.0.7...cli-v1.0.8) (2026-06-16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.3.0
    * @dbsp/core bumped to 1.2.0
    * @dbsp/nql bumped to 1.3.0
    * @dbsp/types bumped to 1.2.0

## [1.0.7](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.0.6...cli-v1.0.7) (2026-06-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.2.1

## [1.0.6](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.0.5...cli-v1.0.6) (2026-06-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.2.0
    * @dbsp/core bumped to 1.1.0
    * @dbsp/nql bumped to 1.2.0
    * @dbsp/types bumped to 1.1.0

## [1.0.5](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.0.4...cli-v1.0.5) (2026-06-10)


### Bug Fixes

* **cli:** Correctness sweep — batch exit code, introspect interop, FK escape ([a2ab2fb](https://github.com/oorabona/db-semantic-planner/commit/a2ab2fb6589d385c71c125e5fff9645b0257ac56))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.1.1
    * @dbsp/core bumped to 1.0.5
    * @dbsp/nql bumped to 1.1.0

## [1.0.4](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.0.3...cli-v1.0.4) (2026-06-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.1.0
    * @dbsp/core bumped to 1.0.4
    * @dbsp/nql bumped to 1.0.4
    * @dbsp/types bumped to 1.0.3

## [1.0.3](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.0.2...cli-v1.0.3) (2026-06-04)


### Bug Fixes

* **types:** Tighten public contract so impossible states are unrepresentable ([#131](https://github.com/oorabona/db-semantic-planner/issues/131)) ([5055c1d](https://github.com/oorabona/db-semantic-planner/commit/5055c1dd6e51c190b9600b6bd9adb72f1b2e6975))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.0.3
    * @dbsp/core bumped to 1.0.3
    * @dbsp/nql bumped to 1.0.3
    * @dbsp/types bumped to 1.0.2

## [1.0.2](https://github.com/oorabona/db-semantic-planner/compare/cli-v1.0.1...cli-v1.0.2) (2026-06-04)


### Bug Fixes

* Launch-gating correctness & injection-hardening for 1.0.2 ([#135](https://github.com/oorabona/db-semantic-planner/issues/135)) ([cbcd22e](https://github.com/oorabona/db-semantic-planner/commit/cbcd22e2e105b9bb86a4496733442d70d05a28cc))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/adapter-pgsql bumped to 1.0.2
    * @dbsp/core bumped to 1.0.2
    * @dbsp/nql bumped to 1.0.2
