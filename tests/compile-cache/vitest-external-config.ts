import { mergeConfig } from 'vitest/config';
import cliConfig from '../../packages/cli/vitest.config.js';
import guiConfig from '../../packages/gui/vitest.config.js';
import { verifyCompileCache } from './vitest-config.js';

const name = process.env.DBSP_COMPILE_CACHE_INVOCATION;
const config =
	name === 'cli' ? cliConfig : name === 'gui' ? guiConfig : undefined;
if (!config)
	throw new Error('Choose a workspace for compile cache verification');

export default mergeConfig(config, {
	test: { setupFiles: verifyCompileCache },
});
