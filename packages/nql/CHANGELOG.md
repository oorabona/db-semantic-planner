# Changelog

## [7.0.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v6.1.1...nql-v7.0.0) (2027-01-02)


### ⚠ BREAKING CHANGES

* **core,types,adapter-pgsql:** a hook that reads these intents sees the kind `operation`, with the name `textSearch`, `textScore` or `range`, and `ExpressionIntent` has one more member. An adapter compiles the three operations or refuses them. The upgrade guide gives their data.
* **nql,core,adapter-pgsql,types:** a bind, a with, withCte() and recursive() refuse the name of a table, declared or as stored in the database. Give the query another name. To keep some rows of a related table, write the condition in the relation. A schema that declares a table only to give types to a query of that name must drop the table or rename the query.
* **nql:** `name like abc`, `name like "abc"`, `data ? email` and `json_extract(data, email)` are refused. Write the text in single
* **nql:** after a bind, ascendant and descendant are refused on a table with several hierarchies. Write the name of the role in their place.
* Node.js 22 is no longer supported. Run Node.js 24 or later.

### Features

* **core,types,adapter-pgsql:** Let the adapter write a text search and a range ([#2387](https://github.com/oorabona/db-semantic-planner/issues/2387)) ([ff747e7](https://github.com/oorabona/db-semantic-planner/commit/ff747e7edd78ebf6407ca0edbb8acab0d71b5564)), closes [#1692](https://github.com/oorabona/db-semantic-planner/issues/1692)
* **nql,core,adapter-pgsql,types:** Refuse a query that has the name of a table ([#2371](https://github.com/oorabona/db-semantic-planner/issues/2371)) ([dedd355](https://github.com/oorabona/db-semantic-planner/commit/dedd35505b0ec26a6cd4ec858ef9641a41e8be40)), closes [#2012](https://github.com/oorabona/db-semantic-planner/issues/2012) [#2068](https://github.com/oorabona/db-semantic-planner/issues/2068) [#2201](https://github.com/oorabona/db-semantic-planner/issues/2201) [#2301](https://github.com/oorabona/db-semantic-planner/issues/2301) [#2316](https://github.com/oorabona/db-semantic-planner/issues/2316) [#1013](https://github.com/oorabona/db-semantic-planner/issues/1013) [#1469](https://github.com/oorabona/db-semantic-planner/issues/1469) [#1439](https://github.com/oorabona/db-semantic-planner/issues/1439) [#1209](https://github.com/oorabona/db-semantic-planner/issues/1209) [#1350](https://github.com/oorabona/db-semantic-planner/issues/1350) [#1618](https://github.com/oorabona/db-semantic-planner/issues/1618) [#1871](https://github.com/oorabona/db-semantic-planner/issues/1871) [#1860](https://github.com/oorabona/db-semantic-planner/issues/1860) [#2175](https://github.com/oorabona/db-semantic-planner/issues/2175) [#2179](https://github.com/oorabona/db-semantic-planner/issues/2179) [#2208](https://github.com/oorabona/db-semantic-planner/issues/2208)


### Bug Fixes

* **nql:** Refuse a generic word that may mean several hierarchies ([#2124](https://github.com/oorabona/db-semantic-planner/issues/2124)) ([ab88a65](https://github.com/oorabona/db-semantic-planner/commit/ab88a6547033e2c5688f983019b1a5fe995a7f1b)), closes [#2037](https://github.com/oorabona/db-semantic-planner/issues/2037)
* **nql:** Refuse a word without quotes where a text goes ([#2375](https://github.com/oorabona/db-semantic-planner/issues/2375)) ([bb3a9cf](https://github.com/oorabona/db-semantic-planner/commit/bb3a9cf7aabb51bd53283b86bcf4cdd8fe3bddd3)), closes [#1844](https://github.com/oorabona/db-semantic-planner/issues/1844)


### Build System

* Require Node.js 24 or later ([#2350](https://github.com/oorabona/db-semantic-planner/issues/2350)) ([a7811e0](https://github.com/oorabona/db-semantic-planner/commit/a7811e0b01f2f7a3d5bacb0e165debd2b4ae3f6f)), closes [#2230](https://github.com/oorabona/db-semantic-planner/issues/2230)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 12.0.0

## [6.1.1](https://github.com/oorabona/db-semantic-planner/compare/nql-v6.1.0...nql-v6.1.1) (2027-01-01)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 11.2.1

## [6.1.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v6.0.2...nql-v6.1.0) (2026-12-31)


### Features

* **adapter-sqlite:** Write from NQL bindings and compose final reads ([#2311](https://github.com/oorabona/db-semantic-planner/issues/2311)) ([4163887](https://github.com/oorabona/db-semantic-planner/commit/416388709a188e5b3ba93b431b4a32e952688f4c)), closes [#2223](https://github.com/oorabona/db-semantic-planner/issues/2223)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 11.2.0

## [6.0.2](https://github.com/oorabona/db-semantic-planner/compare/nql-v6.0.1...nql-v6.0.2) (2026-12-26)


### Bug Fixes

* **nql:** Compile or refuse by name the expressions and columns NQL misread ([#2210](https://github.com/oorabona/db-semantic-planner/issues/2210)) ([22e3f31](https://github.com/oorabona/db-semantic-planner/commit/22e3f31891bc17fc313fa25db4c95cc50c028117)), closes [#2009](https://github.com/oorabona/db-semantic-planner/issues/2009) [#1109](https://github.com/oorabona/db-semantic-planner/issues/1109) [#2045](https://github.com/oorabona/db-semantic-planner/issues/2045) [#1858](https://github.com/oorabona/db-semantic-planner/issues/1858) [#2000](https://github.com/oorabona/db-semantic-planner/issues/2000) [#1876](https://github.com/oorabona/db-semantic-planner/issues/1876) [#1845](https://github.com/oorabona/db-semantic-planner/issues/1845)
* **types,nql,core,docs:** Run a final with or set operation after a write ([#2215](https://github.com/oorabona/db-semantic-planner/issues/2215)) ([158b000](https://github.com/oorabona/db-semantic-planner/commit/158b000c01b40cfccb8f434e46ee85bd364353a8))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 11.1.1

## [6.0.1](https://github.com/oorabona/db-semantic-planner/compare/nql-v6.0.0...nql-v6.0.1) (2026-12-25)


### Bug Fixes

* **core:** Join a binding's relation by the key that the binding renames ([#2156](https://github.com/oorabona/db-semantic-planner/issues/2156)) ([03b8785](https://github.com/oorabona/db-semantic-planner/commit/03b8785400c0560dc6aa9ba30e0e784b25602646)), closes [#2136](https://github.com/oorabona/db-semantic-planner/issues/2136) [#2114](https://github.com/oorabona/db-semantic-planner/issues/2114)
* **nql,core:** Follow the hierarchy that a role names after a bind ([#2108](https://github.com/oorabona/db-semantic-planner/issues/2108)) ([0f22354](https://github.com/oorabona/db-semantic-planner/commit/0f22354f9ed5a6f9ac6d7c1a39174e6ff7321db9))
* **nql,core:** Read a name on the right of a condition as a column ([#2084](https://github.com/oorabona/db-semantic-planner/issues/2084)) ([c38c4f7](https://github.com/oorabona/db-semantic-planner/commit/c38c4f7d19d98919b58bd5c798ef53b62e714a34)), closes [#2082](https://github.com/oorabona/db-semantic-planner/issues/2082)
* **nql:** Read the depth written after the name of a hierarchy ([#2116](https://github.com/oorabona/db-semantic-planner/issues/2116)) ([df3c0c6](https://github.com/oorabona/db-semantic-planner/commit/df3c0c6aa7c76b5feb0d56463d013e861aeb32f1)), closes [#2106](https://github.com/oorabona/db-semantic-planner/issues/2106)
* **types,nql,core:** Test both bounds of a period on one related row ([#2078](https://github.com/oorabona/db-semantic-planner/issues/2078)) ([b6813c0](https://github.com/oorabona/db-semantic-planner/commit/b6813c03608bed6bd7027fdb4530f2baabce00eb)), closes [#2011](https://github.com/oorabona/db-semantic-planner/issues/2011)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 11.1.0

## [6.0.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v5.0.2...nql-v6.0.0) (2026-12-25)


### ⚠ BREAKING CHANGES

* **nql:** a program where a with clause and a bind share a name is refused, also when it was right. Rename one of the two queries, and every use of it.
* **nql,core,adapter-pgsql,types:** in an NQL quantifier with an alias, a name written without the alias no longer reads the related row, without an error: `departments | where some(staff as s, name = 'x')` compares the name of the department. Write `s.name` for the employee. The name of a table that several aliased rows could mean, `count(*)` in the condition of a quantifier, a JSON condition on an unknown column and a column as the value of `@>` or `<@` are refused.
* **nql,adapter-pgsql:** round(2.5) is 3 and no longer 2, and salary / 7.0 is no longer an integer division; write salary / 7 to keep it. PostgreSQL now refuses a number where text goes: write lower('42'), coalesce(name, '0').
* **nql:** a nested NQL quantifier named by the target table of the enclosing level's relation, rather than by a relation that table declares, is now refused in reads, UPDATE and DELETE. Write the relation's name, for example some(teams, some(roster, ...)), or name the inverse relation after the table in the schema.
* **adapter-pgsql:** relations read from a database where two foreign keys derive one name have other names: with posts.author_id and posts.editor_id to users, posts on users becomes author_posts and editor_posts. A query with a former name is refused, and the refusal lists the relations. Write the new name, or declare the schema with ref() and its as and inverse options.
* **nql,types,adapter-pgsql:** NqlNumberLiteral.value is the text written, and LiteralExpressionIntent.value may be an ExactNumber. limit, offset, a depth and the offset of lag and lead refuse a number that is not whole or is above 9007199254740991: limit 1.9 was read as 1; limit 1.0 stays limit 1. A text function needs such a whole number or decimal quoted: write lower('9007199254740993') for text, 9007199254740993 for a number. A JSON key written as a large number is no longer rounded.
* **core:** write the name of the relation where a table name or a camelCase form was accepted; rows are then under that name. strictMode, withStrictMode, disambiguate and the ambiguous relation errors are removed; use via or the name of the relation. In the where of an include, a typed path reads a join of its relation, an include first, and is refused when there is none, so it can filter on another row than before. An existsSubquery body built by an ORM with another schema follows that schema in its includes, so an UPDATE or DELETE can reach other rows.
* **core:** `exists`, `some`, `every`, `none` and dotted columns on an `ancestors` or `descendants` role match rows at every level, so an update or a delete can reach more rows; name the direct role (`parent` or `children`) for one level. Grouped queries must group by the columns the condition reads from the starting row. A depth written in an NQL condition is refused; remove it.

### Bug Fixes

* **adapter-pgsql:** Never give a relation name to another foreign key ([#1755](https://github.com/oorabona/db-semantic-planner/issues/1755)) ([6b00398](https://github.com/oorabona/db-semantic-planner/commit/6b00398b5a178439e892b74824e6143db8ebc8d1)), closes [#1523](https://github.com/oorabona/db-semantic-planner/issues/1523) [#1814](https://github.com/oorabona/db-semantic-planner/issues/1814) [#1750](https://github.com/oorabona/db-semantic-planner/issues/1750)
* **core:** Read every level in a condition on a recursive role ([#1861](https://github.com/oorabona/db-semantic-planner/issues/1861)) ([c935d23](https://github.com/oorabona/db-semantic-planner/commit/c935d23ca57964f0380d6178e5ee995313d6fe2a)), closes [#1706](https://github.com/oorabona/db-semantic-planner/issues/1706)
* **core:** Refuse a name that no declared relation bears ([#1866](https://github.com/oorabona/db-semantic-planner/issues/1866)) ([fbe3573](https://github.com/oorabona/db-semantic-planner/commit/fbe357377153997247634a0d54e218c41b1b66c3)), closes [#1688](https://github.com/oorabona/db-semantic-planner/issues/1688) [#1679](https://github.com/oorabona/db-semantic-planner/issues/1679) [#1811](https://github.com/oorabona/db-semantic-planner/issues/1811) [#1820](https://github.com/oorabona/db-semantic-planner/issues/1820) [#1575](https://github.com/oorabona/db-semantic-planner/issues/1575)
* **nql,adapter-pgsql:** Write numbers in expressions as constants ([#1981](https://github.com/oorabona/db-semantic-planner/issues/1981)) ([f7e513d](https://github.com/oorabona/db-semantic-planner/commit/f7e513dc6325160569105352e803d0ab421b2e76)), closes [#1837](https://github.com/oorabona/db-semantic-planner/issues/1837)
* **nql,core,adapter-pgsql,types:** Read a name in a quantifier on one row ([#1992](https://github.com/oorabona/db-semantic-planner/issues/1992)) ([8de53c9](https://github.com/oorabona/db-semantic-planner/commit/8de53c924c5007ba31002dcb5864b0b99b4652bc)), closes [#1874](https://github.com/oorabona/db-semantic-planner/issues/1874) [#1878](https://github.com/oorabona/db-semantic-planner/issues/1878) [#1886](https://github.com/oorabona/db-semantic-planner/issues/1886) [#1887](https://github.com/oorabona/db-semantic-planner/issues/1887)
* **nql,types,adapter-pgsql:** Keep the number written in an NQL literal ([#1910](https://github.com/oorabona/db-semantic-planner/issues/1910)) ([7020c3e](https://github.com/oorabona/db-semantic-planner/commit/7020c3e52b10c775010bd26bbf784e1503abf910)), closes [#1628](https://github.com/oorabona/db-semantic-planner/issues/1628)
* **nql:** Refuse a with clause that takes the name of a bind ([#2098](https://github.com/oorabona/db-semantic-planner/issues/2098)) ([88f0c70](https://github.com/oorabona/db-semantic-planner/commit/88f0c700c534b325b80e8fc96dadda9f71163acc)), closes [#2096](https://github.com/oorabona/db-semantic-planner/issues/2096)
* **nql:** Start a nested quantifier from the table its enclosing one reached ([#1870](https://github.com/oorabona/db-semantic-planner/issues/1870)) ([fb27f94](https://github.com/oorabona/db-semantic-planner/commit/fb27f94306cd27ffd9aef0d8178f4a5ea086991a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 11.0.0

## [5.0.2](https://github.com/oorabona/db-semantic-planner/compare/nql-v5.0.1...nql-v5.0.2) (2026-12-24)


### Bug Fixes

* **nql:** Compile expressions written as values instead of binding them ([#1838](https://github.com/oorabona/db-semantic-planner/issues/1838)) ([c66f5a8](https://github.com/oorabona/db-semantic-planner/commit/c66f5a8b7fc44779e0cffa974ceaac227940ed5b)), closes [#1815](https://github.com/oorabona/db-semantic-planner/issues/1815)
* **nql:** Refuse what the select after a mutation cannot return ([#1853](https://github.com/oorabona/db-semantic-planner/issues/1853)) ([8b1556d](https://github.com/oorabona/db-semantic-planner/commit/8b1556da4f57e198f962e9b2c7c31ad26f32f768)), closes [#1823](https://github.com/oorabona/db-semantic-planner/issues/1823)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 10.2.0

## [5.0.1](https://github.com/oorabona/db-semantic-planner/compare/nql-v5.0.0...nql-v5.0.1) (2026-12-23)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 10.1.0

## [5.0.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v4.0.0...nql-v5.0.0) (2026-12-19)


### ⚠ BREAKING CHANGES

* **core:** MutationDump and NQL mutation dumps expose bound values as params instead of parameters. Read or destructure params for both query and mutation dumps, and use the intent field to distinguish the mutation variant of an NQL dump.
* **adapter-pgsql:** NQL insert-from and upsert-from read the declared table and apply its configured source filter when a distinct binding or CTE uses the table's emitted name. To copy from the binding, name it explicitly and project its output columns. Compile the complete NQL bundle or provide captured bindings when calling the adapter with an extracted mutation that depends on a lexical producer or WHERE peer. A write predicate cannot use a model relation supplied only by a physical table that shares the local source's name. Give a CTE a distinct name if compilation reports an unresolved collision, and alias every output or pass explicit columns if a later producer's projection is incomplete.
* **adapter-pgsql:** Local relation reads retain PostgreSQL output positions and server keys; ambiguous or unnamed downstream references and inferred writes from open or unnamed sources are refused before submission. Local physical-star inclusions expose undeclared keys with PostgreSQL JSON values, and flat reads expose them under relation-qualified keys.

### Bug Fixes

* **adapter-pgsql:** Preserve local projection targets and producer types ([23b7a0a](https://github.com/oorabona/db-semantic-planner/commit/23b7a0acc68077db7ec0aef1adcc4268c54ded24)), closes [#1223](https://github.com/oorabona/db-semantic-planner/issues/1223) [#1237](https://github.com/oorabona/db-semantic-planner/issues/1237) [#1265](https://github.com/oorabona/db-semantic-planner/issues/1265) [#1412](https://github.com/oorabona/db-semantic-planner/issues/1412) [#1441](https://github.com/oorabona/db-semantic-planner/issues/1441) [#1458](https://github.com/oorabona/db-semantic-planner/issues/1458) [#1460](https://github.com/oorabona/db-semantic-planner/issues/1460) [#1462](https://github.com/oorabona/db-semantic-planner/issues/1462) [#1463](https://github.com/oorabona/db-semantic-planner/issues/1463) [#1494](https://github.com/oorabona/db-semantic-planner/issues/1494) [#1499](https://github.com/oorabona/db-semantic-planner/issues/1499) [#1500](https://github.com/oorabona/db-semantic-planner/issues/1500) [#1501](https://github.com/oorabona/db-semantic-planner/issues/1501) [#1502](https://github.com/oorabona/db-semantic-planner/issues/1502) [#1505](https://github.com/oorabona/db-semantic-planner/issues/1505) [#1506](https://github.com/oorabona/db-semantic-planner/issues/1506) [#1507](https://github.com/oorabona/db-semantic-planner/issues/1507) [#1508](https://github.com/oorabona/db-semantic-planner/issues/1508) [#1509](https://github.com/oorabona/db-semantic-planner/issues/1509) [#1510](https://github.com/oorabona/db-semantic-planner/issues/1510) [#1511](https://github.com/oorabona/db-semantic-planner/issues/1511) [#1513](https://github.com/oorabona/db-semantic-planner/issues/1513) [#1517](https://github.com/oorabona/db-semantic-planner/issues/1517) [#1525](https://github.com/oorabona/db-semantic-planner/issues/1525) [#1526](https://github.com/oorabona/db-semantic-planner/issues/1526) [#1534](https://github.com/oorabona/db-semantic-planner/issues/1534) [#1535](https://github.com/oorabona/db-semantic-planner/issues/1535) [#1536](https://github.com/oorabona/db-semantic-planner/issues/1536) [#1537](https://github.com/oorabona/db-semantic-planner/issues/1537) [#1538](https://github.com/oorabona/db-semantic-planner/issues/1538) [#1539](https://github.com/oorabona/db-semantic-planner/issues/1539) [#1541](https://github.com/oorabona/db-semantic-planner/issues/1541) [#1543](https://github.com/oorabona/db-semantic-planner/issues/1543) [#1544](https://github.com/oorabona/db-semantic-planner/issues/1544) [#1546](https://github.com/oorabona/db-semantic-planner/issues/1546) [#1547](https://github.com/oorabona/db-semantic-planner/issues/1547) [#1551](https://github.com/oorabona/db-semantic-planner/issues/1551) [#1552](https://github.com/oorabona/db-semantic-planner/issues/1552) [#1553](https://github.com/oorabona/db-semantic-planner/issues/1553) [#1555](https://github.com/oorabona/db-semantic-planner/issues/1555) [#1556](https://github.com/oorabona/db-semantic-planner/issues/1556) [#1557](https://github.com/oorabona/db-semantic-planner/issues/1557) [#1558](https://github.com/oorabona/db-semantic-planner/issues/1558)
* **adapter-pgsql:** Preserve selected NQL write sources ([a2b4d0a](https://github.com/oorabona/db-semantic-planner/commit/a2b4d0adf59e19aa4a65d763c18eb4d47b150c4c))
* **core:** Expose bound dump values as params ([#1689](https://github.com/oorabona/db-semantic-planner/issues/1689)) ([fdf32e8](https://github.com/oorabona/db-semantic-planner/commit/fdf32e8767f2357710529c7c86d49a7a4bfddea2))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 10.0.0

## [4.0.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v3.1.2...nql-v4.0.0) (2026-12-15)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** comparisons of numeric columns with JavaScript numbers are exact. Matches that relied on float8 rounding disappear. Round explicitly or declare a double-precision comparison when needed. For a real column, PostgreSQL binds the array as real. A JavaScript 0.1 matches a row stored as 0.1::real. Cast both operands to double precision to compare at that precision. Narrow inferred arrays reject out-of-range values. Filter such values or use an explicitly wider comparison type.
* **core:** Mixed value positions recognize expressions and builders by their library-issued identity. Plain parameter-shaped documents (`{ kind: 'param', value }`) and outer-reference-shaped documents (`{ kind: 'ref', column, outer: true }`) bind whole where the carrier accepts data. Use `param()` or `outerRef()` for expression behavior.
* **adapter-pgsql:** Direct NQL insert-from through the NQL tag or PostgreSQL NQL bundle compiler now maps source and target columns by their declared logical names. Use a binding with explicit column aliases for intentional positional copies.

### Bug Fixes

* **adapter-pgsql:** Let PostgreSQL infer contextual parameter types ([5ed22b0](https://github.com/oorabona/db-semantic-planner/commit/5ed22b0b0fa6d9264bbe04e825d505f642404647))
* **adapter-pgsql:** Match direct NQL insert-from columns by name ([fdbc11d](https://github.com/oorabona/db-semantic-planner/commit/fdbc11d3e127968dc4f3fd7bd6165ad6c9534acc)), closes [#1345](https://github.com/oorabona/db-semantic-planner/issues/1345)
* **core:** Recognize value expressions by issued identity ([ea86927](https://github.com/oorabona/db-semantic-planner/commit/ea869271674f24053167f128786c647bf89c772c))
* **core:** Reuse fluent read statements from owned snapshots ([#1376](https://github.com/oorabona/db-semantic-planner/issues/1376)) ([4502b2f](https://github.com/oorabona/db-semantic-planner/commit/4502b2fd2fa15d311f1a297914a40ddae3fe7c87))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 9.0.0

## [3.1.2](https://github.com/oorabona/db-semantic-planner/compare/nql-v3.1.1...nql-v3.1.2) (2026-12-14)


### Bug Fixes

* **nql:** Restore npm installability ([74728f0](https://github.com/oorabona/db-semantic-planner/commit/74728f07e5f668e73f615b2693d975fae595e31c))

## [3.1.1](https://github.com/oorabona/db-semantic-planner/compare/nql-v3.1.0...nql-v3.1.1) (2026-12-13)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 8.3.1

## [3.1.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v3.0.3...nql-v3.1.0) (2026-12-04)


### Features

* **core:** Order, limit and offset a set operation ([#1287](https://github.com/oorabona/db-semantic-planner/issues/1287)) ([02aec3d](https://github.com/oorabona/db-semantic-planner/commit/02aec3d3e63bb2635e4bc105faac3a6945a30179))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 8.3.0

## [3.0.3](https://github.com/oorabona/db-semantic-planner/compare/nql-v3.0.2...nql-v3.0.3) (2026-11-30)


### Bug Fixes

* **nql:** Refuse a self-containing array parameter by name ([#1193](https://github.com/oorabona/db-semantic-planner/issues/1193)) ([b0da6a2](https://github.com/oorabona/db-semantic-planner/commit/b0da6a2f5d28ff6faddb5d80439f7a5e5240257f)), closes [#1170](https://github.com/oorabona/db-semantic-planner/issues/1170)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 8.2.0

## [3.0.2](https://github.com/oorabona/db-semantic-planner/compare/nql-v3.0.1...nql-v3.0.2) (2026-11-29)


### Bug Fixes

* **adapter-pgsql,core,nql:** Batch cells store what set() stores; no empty DO UPDATE SET ([#1155](https://github.com/oorabona/db-semantic-planner/issues/1155)) ([a24afdc](https://github.com/oorabona/db-semantic-planner/commit/a24afdcad5e6a7db7d0720bfb620f0169933ba9a)), closes [#1089](https://github.com/oorabona/db-semantic-planner/issues/1089) [#1096](https://github.com/oorabona/db-semantic-planner/issues/1096) [#1101](https://github.com/oorabona/db-semantic-planner/issues/1101) [#1042](https://github.com/oorabona/db-semantic-planner/issues/1042) [#1025](https://github.com/oorabona/db-semantic-planner/issues/1025)
* **nql:** Resolve where x in (binding) for an aliased single-column binding ([#1168](https://github.com/oorabona/db-semantic-planner/issues/1168)) ([4e64ce5](https://github.com/oorabona/db-semantic-planner/commit/4e64ce52881350eb3cde0aa3fe01b09d919af31d)), closes [#1138](https://github.com/oorabona/db-semantic-planner/issues/1138)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 8.1.0

## [3.0.1](https://github.com/oorabona/db-semantic-planner/compare/nql-v3.0.0...nql-v3.0.1) (2026-11-28)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 8.0.0

## [3.0.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v2.0.5...nql-v3.0.0) (2026-11-27)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** compile, compileSelectExpression, compileInsert, compileInsertFrom, compileUpdate, compileBatchUpdate, compileDelete, compileUpsert, compileUpsertFrom, compileCteQuery and compile() on an NQL bundle throw "PgAdapter compilation requires a ModelIR; pass { model } to the adapter or to the compile options." when neither the adapter nor the compile options carry a ModelIR.

### Features

* **adapter-pgsql:** Refuse compilation without a model ([#1108](https://github.com/oorabona/db-semantic-planner/issues/1108)) ([c532395](https://github.com/oorabona/db-semantic-planner/commit/c5323951d5206daeefe5d7fd3018e498d3adf4fc))
* **core:** Raise not-yet refusals as NotYetSupportedError ([#1102](https://github.com/oorabona/db-semantic-planner/issues/1102)) ([92d0a39](https://github.com/oorabona/db-semantic-planner/commit/92d0a39259d28cb6d117ef6d6bf18d124beec742)), closes [#1027](https://github.com/oorabona/db-semantic-planner/issues/1027)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 7.0.0

## [2.0.5](https://github.com/oorabona/db-semantic-planner/compare/nql-v2.0.4...nql-v2.0.5) (2026-11-20)


### ⚠ BREAKING CHANGES

* **adapter-pgsql:** createLeafCompileFn, LeafCompileFn and the module-level compileSetOperation are removed; use adapter.compileSetOperation(intent, model, options). A multi-statement NQL program dump keeps each statement in sequence, and its top-level sql and params are the last statement's. Composed SQL changes form (parentheses, CTE layout, CAST parameter casts).

### Bug Fixes

* **adapter-pgsql:** Compile each statement into one AST ([#1059](https://github.com/oorabona/db-semantic-planner/issues/1059)) ([704c384](https://github.com/oorabona/db-semantic-planner/commit/704c38430b8727c77b6c0f422351e8aeffcef9ae))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 6.4.0

## [2.0.4](https://github.com/oorabona/db-semantic-planner/compare/nql-v2.0.3...nql-v2.0.4) (2026-11-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 6.3.0

## [2.0.3](https://github.com/oorabona/db-semantic-planner/compare/nql-v2.0.2...nql-v2.0.3) (2026-11-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 6.2.0

## [2.0.2](https://github.com/oorabona/db-semantic-planner/compare/nql-v2.0.1...nql-v2.0.2) (2026-11-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 6.1.1

## [2.0.1](https://github.com/oorabona/db-semantic-planner/compare/nql-v2.0.0...nql-v2.0.1) (2026-11-13)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 6.1.0

## [2.0.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.10.5...nql-v2.0.0) (2026-10-06)


### ⚠ BREAKING CHANGES

* **core:** schema() declares many-to-many relations; relation paths resolve from declared keys ([#940](https://github.com/oorabona/db-semantic-planner/issues/940))
* **adapter-pgsql:** recursive includes walk the tree per root row ([#937](https://github.com/oorabona/db-semantic-planner/issues/937))
* **adapter-pgsql:** requested relation names at every depth, enumerated jsonb_build_object payloads, relation.column flat labels, and model-free compilation refused when the report cannot establish keys or read types.
* **core:** names used only by adapters and the CLI are importable from @dbsp/core/internal and @dbsp/types/internal, no longer from the roots, and root exports no consumer referenced are removed.
* **adapter-pgsql:** createPgsqlAdapter is createPgAdapter, createPgsqlCompileOnlyAdapter is createPgCompileOnlyAdapter, PgsqlAdapter is PgAdapter, comparePgsqlDatabaseSchema is comparePgDatabaseSchema, the Pgsql*Error classes are Pg*Error, RollbackOnlyPgsqlScope is PgRollbackOnlyScope and derivePostgresqlCapabilitiesForVersion is derivePgCapabilitiesForVersion. The full table is in PR #897.

### Features

* **adapter-pgsql:** Include payload keys resolve once, before SQL and hydration ([#922](https://github.com/oorabona/db-semantic-planner/issues/922)) ([59a85e9](https://github.com/oorabona/db-semantic-planner/commit/59a85e9265737ead76b4dd45973bc3c0616a7d87)), closes [#907](https://github.com/oorabona/db-semantic-planner/issues/907)
* **core:** Schema() declares many-to-many relations; relation paths resolve from declared keys ([#940](https://github.com/oorabona/db-semantic-planner/issues/940)) ([55f76aa](https://github.com/oorabona/db-semantic-planner/commit/55f76aa4fbad117ba63a1140f9eec1c0830b15fa)), closes [#936](https://github.com/oorabona/db-semantic-planner/issues/936) [#787](https://github.com/oorabona/db-semantic-planner/issues/787)


### Bug Fixes

* **adapter-pgsql:** Batch mutations write what each row carries ([#890](https://github.com/oorabona/db-semantic-planner/issues/890)) ([1ff4fb1](https://github.com/oorabona/db-semantic-planner/commit/1ff4fb15e0cfcc5ce7448a2d792d80d02289d16a)), closes [#646](https://github.com/oorabona/db-semantic-planner/issues/646) [#649](https://github.com/oorabona/db-semantic-planner/issues/649) [#650](https://github.com/oorabona/db-semantic-planner/issues/650) [#878](https://github.com/oorabona/db-semantic-planner/issues/878) [#889](https://github.com/oorabona/db-semantic-planner/issues/889)
* **adapter-pgsql:** Recursive includes walk the tree per root row ([#937](https://github.com/oorabona/db-semantic-planner/issues/937)) ([ec596b0](https://github.com/oorabona/db-semantic-planner/commit/ec596b033459b931d3426e8c1f16c3cb65417dc0)), closes [#877](https://github.com/oorabona/db-semantic-planner/issues/877) [#933](https://github.com/oorabona/db-semantic-planner/issues/933)
* **nql:** Relation columns are validated against the final target of their path ([#913](https://github.com/oorabona/db-semantic-planner/issues/913)) ([8b8e84f](https://github.com/oorabona/db-semantic-planner/commit/8b8e84ff1f64563117fb01cfe8e39a7f167a8e17))


### Code Refactoring

* **adapter-pgsql:** Spell the PostgreSQL marker Pg in every export ([#897](https://github.com/oorabona/db-semantic-planner/issues/897)) ([866014b](https://github.com/oorabona/db-semantic-planner/commit/866014b8f57d4a6c60ce523db0da36ba612f848c))
* **core:** Keep adapter-only exports behind /internal and drop unused ones ([#898](https://github.com/oorabona/db-semantic-planner/issues/898)) ([94a17bd](https://github.com/oorabona/db-semantic-planner/commit/94a17bda7ecef508cbcd4653d15940c9fd67544f)), closes [#860](https://github.com/oorabona/db-semantic-planner/issues/860)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 6.0.0

## [1.10.5](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.10.4...nql-v1.10.5) (2026-10-01)


### Bug Fixes

* **repo:** A documentation block runs with the imports it declares ([#750](https://github.com/oorabona/db-semantic-planner/issues/750)) ([6bf70c1](https://github.com/oorabona/db-semantic-planner/commit/6bf70c1dd62c23c989901ad780f51b5312167057))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 5.0.0

## [1.10.4](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.10.3...nql-v1.10.4) (2026-08-25)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 4.0.0

## [1.10.3](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.10.2...nql-v1.10.3) (2026-07-31)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 3.4.0

## [1.10.2](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.10.1...nql-v1.10.2) (2026-07-27)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 3.3.0

## [1.10.1](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.10.0...nql-v1.10.1) (2026-07-22)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 3.2.0

## [1.10.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.9.5...nql-v1.10.0) (2026-07-20)


### Features

* **core:** Opt-in js: read-side JS type for bigint columns ([#354](https://github.com/oorabona/db-semantic-planner/issues/354)) ([70b9405](https://github.com/oorabona/db-semantic-planner/commit/70b9405e0c745788b6001f05c59fcd5af6e3abb1)), closes [#310](https://github.com/oorabona/db-semantic-planner/issues/310)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 3.1.0

## [1.9.5](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.9.4...nql-v1.9.5) (2026-07-14)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 3.0.0

## [1.9.4](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.9.3...nql-v1.9.4) (2026-07-12)


### Bug Fixes

* **adapter-pgsql:** Schema-aware custom type identity for multi-tenant DDL ([#304](https://github.com/oorabona/db-semantic-planner/issues/304)) ([5e16d79](https://github.com/oorabona/db-semantic-planner/commit/5e16d7948d47ff4f2311043f56bf46f3a1e4c6df)), closes [#285](https://github.com/oorabona/db-semantic-planner/issues/285)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 2.0.0

## [1.9.3](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.9.2...nql-v1.9.3) (2026-07-09)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 1.9.0

## [1.9.2](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.9.1...nql-v1.9.2) (2026-07-07)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 1.8.1

## [1.9.1](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.9.0...nql-v1.9.1) (2026-07-06)


### Bug Fixes

* **repo:** Scope release-please commits for commitlint, require node &gt;=22 ([#243](https://github.com/oorabona/db-semantic-planner/issues/243)) ([0fe03f7](https://github.com/oorabona/db-semantic-planner/commit/0fe03f7a80c650e2066641d39707a829cb6aa15e)), closes [#242](https://github.com/oorabona/db-semantic-planner/issues/242)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 1.8.0

## [1.9.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.8.1...nql-v1.9.0) (2026-07-03)


### Features

* **nql:** Accept aliased mutation-RETURNING columns as typed read-bind snapshot sources ([#222](https://github.com/oorabona/db-semantic-planner/issues/222)) ([267936b](https://github.com/oorabona/db-semantic-planner/commit/267936bd04a26a80672ae19ad20a6bfbfffd9188))

## [1.8.1](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.8.0...nql-v1.8.1) (2026-07-03)


### Bug Fixes

* **nql:** Emit aliased mutation RETURNING through the source column ([#220](https://github.com/oorabona/db-semantic-planner/issues/220)) ([f4213a0](https://github.com/oorabona/db-semantic-planner/commit/f4213a0f3e23463b5a8f48e379d4ade9ce516232))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 1.7.1

## [1.8.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.7.0...nql-v1.8.0) (2026-07-02)


### Features

* **nql:** Generalize read-bind snapshots to aliased, transitive, and count columns ([#218](https://github.com/oorabona/db-semantic-planner/issues/218)) ([0b4b315](https://github.com/oorabona/db-semantic-planner/commit/0b4b315a17427f358aa0f7dd076d0e1b152fdf07))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 1.7.0

## [1.7.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.6.0...nql-v1.7.0) (2026-06-20)


### Features

* **nql:** Recursive self-referential relation columns from a binding-final read ([#209](https://github.com/oorabona/db-semantic-planner/issues/209)) ([047ff3c](https://github.com/oorabona/db-semantic-planner/commit/047ff3c29dd786864061d884ef2054db25e90053)), closes [#193](https://github.com/oorabona/db-semantic-planner/issues/193)
* **nql:** Snapshot read-only bindings referenced across an intervening mutation ([#212](https://github.com/oorabona/db-semantic-planner/issues/212)) ([00055eb](https://github.com/oorabona/db-semantic-planner/commit/00055eb6a15de86e1cd21ad01ec09b4eba76d9df)), closes [#186](https://github.com/oorabona/db-semantic-planner/issues/186)
* **nql:** Support manyToMany relation columns from a binding-final read ([#207](https://github.com/oorabona/db-semantic-planner/issues/207)) ([bf3a830](https://github.com/oorabona/db-semantic-planner/commit/bf3a830e73dcb229f6d13f5c7184d765f30a0044)), closes [#192](https://github.com/oorabona/db-semantic-planner/issues/192)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 1.6.0

## [1.6.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.5.0...nql-v1.6.0) (2026-06-20)


### Features

* **adapter-pgsql:** Correlate composite (multi-column) foreign keys end-to-end ([#202](https://github.com/oorabona/db-semantic-planner/issues/202)) ([6b4422d](https://github.com/oorabona/db-semantic-planner/commit/6b4422d79768f8bd4cf70d95eecc484ebb034e92)), closes [#179](https://github.com/oorabona/db-semantic-planner/issues/179)
* **nql:** Support hasMany relation columns from a binding-final read ([#194](https://github.com/oorabona/db-semantic-planner/issues/194)) ([da0d49b](https://github.com/oorabona/db-semantic-planner/commit/da0d49b12e517e2f15676e17ef8809405cedbde2)), closes [#192](https://github.com/oorabona/db-semantic-planner/issues/192)
* **nql:** Support include() hydration from a binding-final read ([#197](https://github.com/oorabona/db-semantic-planner/issues/197)) ([9e1a07d](https://github.com/oorabona/db-semantic-planner/commit/9e1a07da0f448474966542854cd56a2ec8da9d3a)), closes [#192](https://github.com/oorabona/db-semantic-planner/issues/192)
* **nql:** Support multi-level include() from a binding-final read ([#198](https://github.com/oorabona/db-semantic-planner/issues/198)) ([831ddc7](https://github.com/oorabona/db-semantic-planner/commit/831ddc7360d4af30eab3ea2132b0cfea47ba279d)), closes [#192](https://github.com/oorabona/db-semantic-planner/issues/192)
* **nql:** Support scalar multi-hop relation columns from a binding-final read ([#200](https://github.com/oorabona/db-semantic-planner/issues/200)) ([66062e3](https://github.com/oorabona/db-semantic-planner/commit/66062e3320d59540cbba4e8aeb329c2f0029ee44)), closes [#192](https://github.com/oorabona/db-semantic-planner/issues/192)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 1.5.0

## [1.5.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.4.0...nql-v1.5.0) (2026-06-19)


### Features

* **nql:** Support relation filters from single-source binding reads ([#189](https://github.com/oorabona/db-semantic-planner/issues/189)) ([fb76c10](https://github.com/oorabona/db-semantic-planner/commit/fb76c10dc6540971524e87cae37d4f6e35df85d2)), closes [#182](https://github.com/oorabona/db-semantic-planner/issues/182)
* **nql:** Support scalar relation columns from single-source binding reads ([#191](https://github.com/oorabona/db-semantic-planner/issues/191)) ([f6d0ad4](https://github.com/oorabona/db-semantic-planner/commit/f6d0ad4eb50101f8270ad8b78320e63fa69f8c5f)), closes [#182](https://github.com/oorabona/db-semantic-planner/issues/182)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 1.4.0

## [1.4.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.3.0...nql-v1.4.0) (2026-06-18)


### Features

* **nql:** Support binding-final tag queries ([#184](https://github.com/oorabona/db-semantic-planner/issues/184)) ([f4ccf6d](https://github.com/oorabona/db-semantic-planner/commit/f4ccf6d32a7c65afc9a1ada9506877a827f92c2a)), closes [#176](https://github.com/oorabona/db-semantic-planner/issues/176)
* **nql:** Support ordered multi-mutation tag programs ([#185](https://github.com/oorabona/db-semantic-planner/issues/185)) ([7ddebfa](https://github.com/oorabona/db-semantic-planner/commit/7ddebfa4b2c6c5f7a234c0f94e9dd98753c8074f)), closes [#173](https://github.com/oorabona/db-semantic-planner/issues/173)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 1.3.0

## [1.3.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.2.0...nql-v1.3.0) (2026-06-16)


### Features

* **adapter-pgsql:** Support conditional upsert ON CONFLICT DO UPDATE SET ... WHERE ([#172](https://github.com/oorabona/db-semantic-planner/issues/172)) ([ddf5d2c](https://github.com/oorabona/db-semantic-planner/commit/ddf5d2c69178dbd6e231955a922bf99853763b3a)), closes [#160](https://github.com/oorabona/db-semantic-planner/issues/160)
* **nql:** Support tagged template mutations ([#175](https://github.com/oorabona/db-semantic-planner/issues/175)) ([c78e89e](https://github.com/oorabona/db-semantic-planner/commit/c78e89e00479359f67f50a3c00edf7fdc63aec18))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 1.2.0

## [1.2.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.1.0...nql-v1.2.0) (2026-06-12)


### Features

* **nql:** General named parameters, tag binding, and nqlRaw() ([#165](https://github.com/oorabona/db-semantic-planner/issues/165)) ([905c323](https://github.com/oorabona/db-semantic-planner/commit/905c323f6a9a907dd39a86950e746d8dd5822a61)), closes [#134](https://github.com/oorabona/db-semantic-planner/issues/134)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 1.1.0

## [1.1.0](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.0.4...nql-v1.1.0) (2026-06-10)


### ⚠ Behavior Changes

* **A where-less `update`/`delete` now throws by default.** It previously compiled silently to an unfiltered, all-rows mutation. Pass `{ allowUnfilteredMutations: true }` to the compiler to emit an unfiltered mutation deliberately.
* **Multiple top-level statements now require an explicit `| bind <name>` that materializes a result.** Previously, extra statements were silently dropped and only the last one's result was returned. A non-last mutation used as a binding must include a `returning` clause.
* **Clauses after a set operation (`union`/`intersect`/`except`) now throw** instead of being silently discarded — including a trailing `| bind` directly on a set-operation result (previously an inert no-op).
* **`upsert ... where` now throws a clear "not yet supported" error** instead of silently ignoring the predicate (the SQL generator has no `ON CONFLICT DO UPDATE ... WHERE` yet — tracked in [#160](https://github.com/oorabona/db-semantic-planner/issues/160)).


### Bug Fixes

* **nql:** Correctness sweep — bounded ANY, context isolation, mutation safety guards ([e9d4325](https://github.com/oorabona/db-semantic-planner/commit/e9d4325bc768a3b1e1c7c20271b01a221f340b04))

## [1.0.4](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.0.3...nql-v1.0.4) (2026-06-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 1.0.3

## [1.0.3](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.0.2...nql-v1.0.3) (2026-06-04)


### Bug Fixes

* **types:** Tighten public contract so impossible states are unrepresentable ([#131](https://github.com/oorabona/db-semantic-planner/issues/131)) ([5055c1d](https://github.com/oorabona/db-semantic-planner/commit/5055c1dd6e51c190b9600b6bd9adb72f1b2e6975))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @dbsp/types bumped to 1.0.2

## [1.0.2](https://github.com/oorabona/db-semantic-planner/compare/nql-v1.0.1...nql-v1.0.2) (2026-06-04)


### Bug Fixes

* Launch-gating correctness & injection-hardening for 1.0.2 ([#135](https://github.com/oorabona/db-semantic-planner/issues/135)) ([cbcd22e](https://github.com/oorabona/db-semantic-planner/commit/cbcd22e2e105b9bb86a4496733442d70d05a28cc))
