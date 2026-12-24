import type { SchemaTranslationAnswers } from '@dbsp/core/internal';
import {
	canGenerateCreateIndex,
	generateCreateIndex,
} from './ddl/ddl-generator.js';
import { pgUniqueConstraintName } from './physical-model/index.js';

/** What core asks PostgreSQL's adapter to translate an introspected model. */
export const pgSchemaTranslationAnswers: SchemaTranslationAnswers = {
	uniqueConstraintName: pgUniqueConstraintName,
	indexRefusal(table, index) {
		if (canGenerateCreateIndex(table, index, undefined)) return undefined;
		try {
			generateCreateIndex(table, index, undefined);
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
		return undefined;
	},
};
