// Benchmark-only: the rules of n8n's config that oxlint runs as JS plugins
// (lodash, @stylistic, unused-imports and n8n's own rules), so ESLint, lintrs
// and oxlint run the same rule code. bench/setup.mjs derives the rules from
// n8n's config as @oxlint/migrate converted it, into .oxlintrc.js-plugins.json,
// which oxlint reads directly; this file builds the same configuration for
// ESLint and lintrs.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../@n8n/eslint-config/package.json', import.meta.url));
const parser = require('@typescript-eslint/parser');
const oxlint = JSON.parse(readFileSync(new URL('./.oxlintrc.js-plugins.json', import.meta.url), 'utf8'));
// The namespace each plugin package gets by ESLint's naming conventions.
const namespace = (path) =>
	path.endsWith('n8n-local-rules.mjs')
		? 'n8n-local-rules'
		: (/node_modules\/(@[^/]+)\/eslint-plugin\//.exec(path)?.[1] ??
			/node_modules\/eslint-plugin-([^/]+)\//.exec(path)[1]);
const plugins = {};
for (const path of oxlint.jsPlugins) plugins[namespace(path)] = (await import(path)).default;

export default [
	{ ignores: oxlint.ignorePatterns },
	{ files: ['src/**/*.ts'], languageOptions: { parser }, plugins, rules: oxlint.rules },
];
