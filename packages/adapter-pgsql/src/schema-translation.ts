import type { SchemaTranslationAnswers } from '@dbsp/types/internal';
import { generateCreateIndex } from './ddl/ddl-generator.js';
import {
	pgDatabaseName,
	pgPrimaryKeyName,
	pgUniqueConstraintName,
} from './physical-model/index.js';

/** What core asks PostgreSQL's adapter to translate an introspected model. */
export const pgSchemaTranslationAnswers: SchemaTranslationAnswers = {
	databaseName: pgDatabaseName,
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
