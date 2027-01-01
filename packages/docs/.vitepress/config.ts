import path from 'node:path';
import { fileURLToPath } from 'node:url';
import robotsTxt from 'vite-plugin-robots-txt';
import { defineConfig } from 'vitepress';
import llmstxt from 'vitepress-plugin-llms';
import { withMermaid } from 'vitepress-plugin-mermaid';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Site URL + base: provided by the deploy workflow via GitHub repo variables
// (vars.SITE_URL, vars.SITE_BASE). Local dev gets sensible defaults so
// `vitepress build` works without env vars. CI builds (CI=true) still fail
// loudly on mis-configuration instead of publishing with broken sitemaps.
const SITE_URL = (process.env.SITE_URL ?? 'http://localhost:4173').replace(
	/\/$/,
	'',
);
const SITE_BASE = process.env.SITE_BASE ?? '/';
if (
	process.env.CI === 'true' &&
	(!process.env.SITE_URL || !process.env.SITE_BASE)
) {
	throw new Error(
		'SITE_URL and SITE_BASE must be set in CI builds. Set vars.SITE_URL and vars.SITE_BASE on the GitHub repository (Settings → Secrets and variables → Actions → Variables).',
	);
}
// Normalize SITE_BASE: must start AND end with '/'
let normalizedBase = SITE_BASE;
if (!normalizedBase.startsWith('/')) normalizedBase = `/${normalizedBase}`;
if (!normalizedBase.endsWith('/')) normalizedBase = `${normalizedBase}/`;
const OG_IMAGE = `${SITE_URL}${normalizedBase}og-image.png`.replace(
	/([^:])\/+/g,
	'$1/',
);

export default withMermaid(
	defineConfig({
		title: 'db-semantic-planner',
		description: 'The intent-first query planner for PostgreSQL',
		lastUpdated: true,
		base: normalizedBase,
		sitemap: {
			hostname: SITE_URL,
		},
		head: [
			[
				'link',
				{
					rel: 'icon',
					type: 'image/svg+xml',
					href: `${normalizedBase}logo.svg`,
				},
			],
			['meta', { name: 'og:type', content: 'website' }],
			[
				'meta',
				{
					name: 'og:title',
					content: 'db-semantic-planner — The intent-first query planner',
				},
			],
			[
				'meta',
				{
					name: 'og:description',
					content:
						'Declare what you want. The planner decides how. Then shows you why. Type-safe, observable, PostgreSQL-native.',
				},
			],
			['meta', { name: 'og:image', content: OG_IMAGE }],
			['meta', { name: 'twitter:card', content: 'summary_large_image' }],
			['meta', { name: 'twitter:title', content: 'db-semantic-planner' }],
			[
				'meta',
				{
					name: 'twitter:description',
					content: 'The intent-first query planner for PostgreSQL',
				},
			],
		],
		themeConfig: {
			logo: '/logo.svg',
			nav: [
				{ text: 'Guide', link: '/guide/getting-started' },
				{ text: 'API', link: '/api/' },
				{ text: 'Patterns', link: '/patterns' },
				{ text: 'NQL', link: '/nql/' },
				{ text: 'Comparison', link: '/comparison' },
				{ text: 'Playground', link: '/playground' },
				{ text: 'Roadmap', link: '/roadmap' },
			],
			sidebar: {
				'/guide/': [
					{
						text: 'Introduction',
						items: [
							{ text: 'Getting Started', link: '/guide/getting-started' },
							{ text: 'Why dbsp?', link: '/guide/why-dbsp' },
						],
					},
					{
						text: 'Core Concepts',
						items: [
							{ text: 'Schema Definition', link: '/guide/schema' },
							{ text: 'Queries', link: '/guide/queries' },
							{ text: 'Column Names', link: '/guide/column-names' },
							{ text: 'Pagination', link: '/guide/pagination' },
							{ text: 'Relations & Includes', link: '/guide/includes' },
							{ text: 'Result Hydration', link: '/guide/result-hydration' },
							{ text: 'Mutations', link: '/guide/mutations' },
							{ text: 'Transactions', link: '/guide/transactions' },
							{ text: 'Raw SQL', link: '/guide/raw-sql' },
							{ text: 'Observability', link: '/guide/observability' },
						],
					},
					{
						text: 'Advanced',
						items: [
							{
								text: 'Expression Primitives',
								link: '/guide/expression-primitives',
							},
							{
								text: 'exists() vs existsSubquery()',
								link: '/guide/exists-vs-exists-subquery',
							},
							{ text: 'Joins', link: '/guide/joins' },
							{ text: 'Set Operations', link: '/guide/set-operations' },
							{ text: 'Subqueries', link: '/guide/subqueries' },
							{ text: 'Recursive CTEs', link: '/guide/recursive-cte' },
							{ text: 'Locking', link: '/guide/locking' },
							{ text: 'Case Expressions', link: '/guide/case-expressions' },
							{ text: 'Window Functions', link: '/guide/window-functions' },
							{ text: 'Batch Values', link: '/guide/batch-values' },
							{ text: 'Full-Text Search', link: '/guide/full-text-search' },
							{ text: 'Range Operators', link: '/guide/range-operators' },
							{
								text: 'Extensions (pgvector, ParadeDB)',
								link: '/guide/extensions',
							},
							{ text: 'JSONB Queries', link: '/guide/jsonb' },
						],
					},
					{
						text: 'Operations',
						items: [
							{ text: 'DDL Helpers', link: '/guide/ddl-helpers' },
							{ text: 'DDL Provisioning', link: '/guide/ddl-provisioning' },
							{ text: 'Schema Versioning', link: '/guide/schema-versioning' },
							{ text: 'Startup Migration', link: '/guide/migrate' },
							{ text: 'RLS Policies', link: '/guide/rls-policies' },
							{ text: 'Multi-tenant', link: '/guide/multi-tenant' },
							{ text: 'Production', link: '/guide/production' },
							{ text: 'CLI Usage', link: '/guide/cli-usage' },
						],
					},
					{
						text: 'Migration',
						items: [
							{
								text: 'Upgrading to core 12 and adapter-pgsql 14',
								link: '/guide/upgrading',
							},
							{ text: 'From Prisma', link: '/guide/migrating-from-prisma' },
							{ text: 'From Drizzle', link: '/guide/migrating-from-drizzle' },
							{ text: 'From Kysely', link: '/guide/migrating-from-kysely' },
						],
					},
				],
				'/api/': [
					{
						text: 'API',
						items: [
							{ text: 'Overview', link: '/api/' },
							{ text: 'ORM API Reference', link: '/api/orm-api' },
						],
					},
				],
				'/nql/': [
					{
						text: 'NQL',
						items: [{ text: 'Reference', link: '/nql/' }],
					},
				],
			},
			socialLinks: [
				{
					icon: 'github',
					link: 'https://github.com/oorabona/db-semantic-planner',
				},
			],
			search: {
				provider: 'local',
			},
			footer: {
				message: 'Released under the MIT License.',
				copyright: 'v1.0.0 — Adapter-agnostic core, PostgreSQL-native today.',
			},
		},
		vite: {
			plugins: [
				...llmstxt({ domain: SITE_URL }),
				robotsTxt({
					policy: [{ userAgent: '*', allow: '/' }],
					sitemap: `${SITE_URL}${normalizedBase}sitemap.xml`.replace(
						/([^:])\/+/g,
						'$1/',
					),
				}),
			],
			resolve: {
				alias: {
					pg: path.resolve(__dirname, 'theme/pg-stub.ts'),
					'pg-copy-streams': path.resolve(
						__dirname,
						'theme/pg-copy-streams-stub.ts',
					),
					// tsup strips the `node:` prefix, so the built adapter imports bare
					// `crypto`. Alias both — the prefixed form is what the source says,
					// and the bare form is what actually reaches the bundler.
					'node:crypto': path.resolve(__dirname, 'theme/node-crypto-stub.ts'),
					crypto: path.resolve(__dirname, 'theme/node-crypto-stub.ts'),
					// The hook re-entrancy guard's AsyncLocalStorage; the playground
					// registers no hooks.
					'node:async_hooks': path.resolve(
						__dirname,
						'theme/node-async-hooks-stub.ts',
					),
					async_hooks: path.resolve(
						__dirname,
						'theme/node-async-hooks-stub.ts',
					),
					'node:util/types': path.resolve(
						__dirname,
						'theme/node-util-types-stub.ts',
					),
					'util/types': path.resolve(
						__dirname,
						'theme/node-util-types-stub.ts',
					),
					'node:util': path.resolve(__dirname, 'theme/node-util-stub.ts'),
					util: path.resolve(__dirname, 'theme/node-util-stub.ts'),
				},
			},
			optimizeDeps: {
				exclude: ['pg', 'pg-copy-streams'],
				include: [
					'mermaid',
					'dayjs',
					'dayjs/plugin/duration',
					'dayjs/plugin/isoWeek',
					'dayjs/plugin/customParseFormat',
					'dayjs/plugin/localizedFormat',
				],
			},
		},
	}),
);
