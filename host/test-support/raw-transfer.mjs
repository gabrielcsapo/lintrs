import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Sources whose encoding the raw-transfer parser must carry through to rules
// exactly as ESLint's parsers do: a BOM, a hashbang, CRLF and U+2028 line
// ends, non-ASCII and astral characters (UTF-16 offsets), JSX in a .js file,
// regular expression and template tokens, and TypeScript-only syntax. They
// are written by code, so no checkout or editor can change their bytes.
export const sources = {
  "bom.ts":
    "\uFEFF// leading comment\r\n" +
    "const emoji = '😀 ünïcödé';\r\n" +
    "const re = /[😀]+\\d{2}/u;\r\n" +
    "/* block\r\n comment */\r\n" +
    "export function f(a: number): string {\r\n" +
    "  return `${a} ${emoji} ${re.source}`;\r\n" +
    "}\r\n",
  "hashbang.js":
    "#!/usr/bin/env node\n" +
    "// a line comment\n" +
    "const element = <div className=\"x\">{'😀'} text &amp; more</div>;\n" +
    "const flags = /a\\/b[/]c/gimsuy;\n" +
    "const division = 4 / 2 / 1;\n" +
    "const template = `x${division}y${`z${flags}`}`;\n" +
    "let unused = element;\n",
  "crlf.js":
    "'use strict';\r\n" +
    "var a = 1;\r\n" +
    "if (a) {\r\n" +
    "  a++;  // trailing\r\n" +
    "}\r\n" +
    "var s = 'line\u2028sep';\r\n" +
    "var t = `two\u2029lines` + s;\r\n",
  "component.tsx":
    "import type { FC } from 'react';\n" +
    "export const C: FC<{ n: number }> = ({ n }) => (\n" +
    "  <span data-n={n}>{n > 1 ? 'many 😀' : 'one'}</span>\n" +
    ");\n" +
    "export enum E { A = 1, B }\n",
};

// Reports every token, comment and node with its type, value and range, at
// its location, so the comparison covers everything rules can read.
const dumpRule = `{
  meta: { schema: [] },
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      Program(node) {
        context.report({ node, message: 'program ' + JSON.stringify({ hasBOM: sourceCode.hasBOM, lines: sourceCode.lines, length: sourceCode.text.length }) });
        for (const token of sourceCode.ast.tokens)
          context.report({ loc: token.loc, message: 'token ' + JSON.stringify([token.type, token.value, token.range, token.regex ?? null]) });
        for (const comment of sourceCode.getAllComments())
          context.report({ loc: comment.loc, message: 'comment ' + JSON.stringify([comment.type, comment.value, comment.range]) });
      },
      '*'(node) {
        context.report({ node, message: 'node ' + JSON.stringify([node.type, node.range]) });
      },
    };
  },
}`;

/** Writes the sources and an ESLint config linting them into `dir`. */
export function writeRawTransferFixture(dir) {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(sources))
    writeFileSync(join(dir, name), text);
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}\n');
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import ts from 'typescript-eslint';
export default [
  { files: ['**/*.js'], languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } } },
  { files: ['**/*.ts', '**/*.tsx'], languageOptions: { parser: ts.parser } },
  { files: ['**/*.js', '**/*.ts', '**/*.tsx'],
    plugins: { dump: { rules: { ast: ${dumpRule} } } },
    rules: {
      'dump/ast': 'error',
      'no-unused-vars': 'warn',
      'no-useless-escape': 'error',
      'no-irregular-whitespace': 'error',
      'no-multi-spaces': 'warn',
      'spaced-comment': 'warn',
      'quotes': ['warn', 'double'],
    } },
];
`,
  );
  return Object.keys(sources).map(name => join(dir, name));
}
