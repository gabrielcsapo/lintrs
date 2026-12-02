// Benchmark-only: n8n's own config, with import-x's no-cycle replaced by the
// native port in bench/rules/import-cycle. The rule keeps its ID, options and
// n8n's suppression comments: only its implementation changes.
import config from './eslint.config.mjs';
import { nativePlugin } from '__LINTRS_NATIVE__';

const native = nativePlugin({
	name: 'import-x',
	rules: ['no-cycle'],
	crate: new URL('./.lintrs-bench/import-cycle/', import.meta.url),
});
const flat = [config].flat();
const original = flat.find(entry => entry.plugins?.['import-x'])?.plugins['import-x'];
if (original === undefined) throw new Error('n8n config no longer uses import-x');
const importX = { ...original, rules: { ...original.rules, 'no-cycle': native.rules['no-cycle'] } };

export default flat.map(entry =>
	entry.plugins?.['import-x'] ? { ...entry, plugins: { ...entry.plugins, 'import-x': importX } } : entry,
);
