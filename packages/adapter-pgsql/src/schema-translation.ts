import type { SchemaTranslationAnswers } from '@dbsp/types';
import { generateCreateIndex } from './ddl/ddl-generator.js';
import { getNamingPluginForDbCasing } from './naming-plugin.js';
import { truncatePgIdentifier } from './physical-model/automatic-indexes.js';
import {
	pgPrimaryKeyName,
	pgUniqueConstraintName,
} from './physical-model/index.js';

/** What core asks PostgreSQL's adapter to translate an introspected model. */
export const pgSchemaTranslationAnswers: SchemaTranslationAnswers = {
	databaseName: (name, casing) =>
		truncatePgIdentifier(getNamingPluginForDbCasing(casing).toDatabase(name)),
	primaryKeyName: pgPrimaryKeyName,
	uniqueConstraintName: pgUniqueConstraintName,
	indexRefusal(table, index) {
		try {
			generateCreateIndex(table, index, undefined);
			return undefined;
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	},
};
