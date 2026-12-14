import { defineConfig } from 'vitest/config';
import { verifyCompileCache } from '../../tests/compile-cache/vitest-config.js';

export default defineConfig({ test: { setupFiles: verifyCompileCache } });
