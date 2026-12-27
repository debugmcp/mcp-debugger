#!/usr/bin/env node
/**
 * Generate the Unicode tables the CodeLLDB 1.12.3 guard reads instead of the
 * host runtime's (issue #1487):
 *
 *   packages/shared/src/utils/codelldb-unicode-16.ts
 *
 * The engine is built with rustc 1.91.0, whose `char` tables are Unicode
 * 16.0.0. The guard needs exactly three of its definitions:
 *   - `char::is_alphabetic` (the `Alphabetic` derived property): the format
 *     letter of `get_expression_format` (`expression_format.rs:46`);
 *   - `char::is_whitespace` (the `White_Space` property): `str::trim` in
 *     `make_bp_info`'s `empty2none` (`breakpoints.rs:472-474`);
 *   - ECMAScript's `String.prototype.trim` set (WhiteSpace: TAB, VT, FF,
 *     ZWNBSP and every `Zs` code point; LineTerminator: LF, CR, LS, PS),
 *     which the COBOL shim (a Node program) applies before the engine does.
 * nom 8.0.0's `alpha1`, `alphanumeric1`, `digit1`, `space0` are ASCII
 * (`is_ascii_alphabetic`, `is_ascii_digit`, `' ' | '\t'`) and need no table.
 *
 * Source data: the Unicode Character Database 16.0.0, pinned by SHA-256.
 *   https://www.unicode.org/Public/16.0.0/ucd/DerivedCoreProperties.txt
 *   https://www.unicode.org/Public/16.0.0/ucd/PropList.txt
 *   https://www.unicode.org/Public/16.0.0/ucd/extracted/DerivedGeneralCategory.txt
 * © 2024 Unicode®, Inc., Unicode License v3 (https://www.unicode.org/license.txt);
 * the notice is reproduced in the generated file.
 *
 * Usage:
 *   node scripts/generate-codelldb-unicode-tables.mjs <ucd-dir>          write the module
 *   node scripts/generate-codelldb-unicode-tables.mjs <ucd-dir> --check  exit 1 if it differs
 * where <ucd-dir> holds the three files above (any layout: looked up by name).
 * The output depends only on the data files: no Node or ICU table is read.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = path.join(ROOT, 'packages', 'shared', 'src', 'utils', 'codelldb-unicode-16.ts');

export const UCD_FILES = {
  'DerivedCoreProperties.txt': '39d35161f2954497f69e08bdb9e701493f476a3d30222de20028feda36c1dabd',
  'PropList.txt': '53d614508e2a0b2305a8aa21cd60d993de9326cdf65993660dfcce4503548583',
  'DerivedGeneralCategory.txt': '7676ab755a41ef82108460238569e60ad65c191ddafe61b36c6765ec1353f293'
};

function findFile(dir, name) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === name) return full;
    if (entry.isDirectory()) {
      const found = findFile(full, name);
      if (found) return found;
    }
  }
  return undefined;
}

function readPinned(dir, name) {
  const file = findFile(dir, name);
  if (!file) throw new Error(`${name} not found under ${dir}`);
  const bytes = fs.readFileSync(file);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== UCD_FILES[name]) {
    throw new Error(`${name}: SHA-256 ${digest} is not the pinned ${UCD_FILES[name]} (not UCD 16.0.0?)`);
  }
  const text = bytes.toString('utf8');
  if (!text.includes('-16.0.0.txt')) throw new Error(`${name}: header does not name version 16.0.0`);
  return text;
}

/** Code point ranges `[start, end]` whose field 1 equals `value` (`XXXX(..YYYY)? ; value # ...`). */
export function rangesWith(text, value) {
  const ranges = [];
  for (const line of text.split('\n')) {
    const body = line.split('#')[0];
    const fields = body.split(';').map((field) => field.trim());
    if (fields.length < 2 || fields[1] !== value) continue;
    const [first, last] = fields[0].split('..');
    const start = Number.parseInt(first, 16);
    const end = last === undefined ? start : Number.parseInt(last, 16);
    ranges.push([start, end]);
  }
  return mergeRanges(ranges);
}

export function mergeRanges(ranges) {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [start, end] of sorted) {
    const last = out[out.length - 1];
    if (last && start <= last[1] + 1) {
      last[1] = Math.max(last[1], end);
    } else {
      out.push([start, end]);
    }
  }
  return out;
}

function hex(cp) {
  return `0x${cp.toString(16).toUpperCase().padStart(4, '0')}`;
}

/**
 * The canonical serialisation a table's digest is taken over: its flat
 * `[start, end, …]` numbers in decimal, joined by commas. The unit test
 * recomputes it from the module's exports, so a table edited without the
 * generator no longer matches the digest the generator wrote beside it.
 */
export function tableDigest(ranges) {
  return createHash('sha256').update(ranges.flat().join(',')).digest('hex');
}

function emitRanges(name, doc, ranges) {
  const rows = [];
  for (let i = 0; i < ranges.length; i += 6) {
    rows.push(`  ${ranges.slice(i, i + 6).map(([s, e]) => `${hex(s)}, ${hex(e)}`).join(', ')},`);
  }
  return `/** ${doc} Flat \`[start, end, start, end, …]\`, inclusive, sorted. */\nexport const ${name}: readonly number[] = [\n${rows.join('\n')}\n];\n`;
}

export function generate(ucdDir) {
  const core = readPinned(ucdDir, 'DerivedCoreProperties.txt');
  const props = readPinned(ucdDir, 'PropList.txt');
  const gc = readPinned(ucdDir, 'DerivedGeneralCategory.txt');
  const alphabetic = rangesWith(core, 'Alphabetic');
  const whiteSpace = rangesWith(props, 'White_Space');
  // ECMA-262 WhiteSpace and LineTerminator (`String.prototype.trim`, 22.1.3.32).
  const ecmaScriptTrim = mergeRanges([
    [0x0009, 0x0009], [0x000b, 0x000b], [0x000c, 0x000c], [0xfeff, 0xfeff],
    [0x000a, 0x000a], [0x000d, 0x000d], [0x2028, 0x2028], [0x2029, 0x2029],
    ...rangesWith(gc, 'Zs')
  ]);
  const digests = Object.entries(UCD_FILES).map(([name, sha]) => ` *   ${name}  sha256 ${sha}`).join('\n');
  return `/*!
 * GENERATED by scripts/generate-codelldb-unicode-tables.mjs: do not edit.
 *
 * Unicode 16.0.0 tables, the version of the rustc 1.91.0 that CodeLLDB 1.12.3
 * is built with, so the guard never reads the host runtime's tables (issue #1487).
 * Derived from the Unicode Character Database 16.0.0:
${digests}
 *
 * UNICODE LICENSE V3
 * COPYRIGHT AND PERMISSION NOTICE
 * Copyright © 1991-2024 Unicode, Inc.
 * NOTICE TO USER: Carefully read the following legal agreement. BY DOWNLOADING,
 * INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR SOFTWARE, YOU
 * UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE TERMS AND
 * CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT DOWNLOAD, INSTALL,
 * COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of data files and any associated documentation (the "Data Files") or software
 * and any associated documentation (the "Software") to deal in the Data Files or
 * Software without restriction, including without limitation the rights to use,
 * copy, modify, merge, publish, distribute, and/or sell copies of the Data Files
 * or Software, and to permit persons to whom the Data Files or Software are
 * furnished to do so, provided that either (a) this copyright and permission
 * notice appear with all copies of the Data Files or Software, or (b) this
 * copyright and permission notice appear in associated Documentation.
 * THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
 * EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
 * MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF THIRD
 * PARTY RIGHTS. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN
 * THIS NOTICE BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL
 * DAMAGES, OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
 * WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING
 * OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA FILES OR
 * SOFTWARE.
 * Except as contained in this notice, the name of a copyright holder shall not
 * be used in advertising or otherwise to promote the sale, use or other dealings
 * in these Data Files or Software without prior written authorization of the
 * copyright holder.
 */

export const CODELLDB_UNICODE_VERSION = '16.0.0';

/** SHA-256 of each table's canonical serialisation (\`ranges.join(',')\`, decimal), written by the generator. */
export const CODELLDB_UNICODE_TABLE_SHA256 = {
  RUST_ALPHABETIC_RANGES: '${tableDigest(alphabetic)}',
  RUST_WHITE_SPACE_RANGES: '${tableDigest(whiteSpace)}',
  ECMASCRIPT_TRIM_RANGES: '${tableDigest(ecmaScriptTrim)}'
} as const;

${emitRanges('RUST_ALPHABETIC_RANGES', 'Rust `char::is_alphabetic`: the `Alphabetic` derived property (DerivedCoreProperties.txt).', alphabetic)}
${emitRanges('RUST_WHITE_SPACE_RANGES', 'Rust `char::is_whitespace`, hence `str::trim`: the `White_Space` property (PropList.txt).', whiteSpace)}
${emitRanges('ECMASCRIPT_TRIM_RANGES', 'ECMAScript `String.prototype.trim`: WhiteSpace (TAB, VT, FF, ZWNBSP, `Zs`) and LineTerminator (LF, CR, LS, PS).', ecmaScriptTrim)}`;
}

function main() {
  const [dir, flag] = process.argv.slice(2);
  if (!dir) {
    console.error('usage: node scripts/generate-codelldb-unicode-tables.mjs <ucd-16.0.0-dir> [--check]');
    process.exit(2);
  }
  const output = generate(dir);
  if (flag === '--check') {
    const current = fs.existsSync(OUTPUT) ? fs.readFileSync(OUTPUT, 'utf8') : '';
    if (current !== output) {
      console.error(`${path.relative(ROOT, OUTPUT)} differs from what the UCD 16.0.0 data generates`);
      process.exit(1);
    }
    console.log(`${path.relative(ROOT, OUTPUT)} is up to date`);
    return;
  }
  fs.writeFileSync(OUTPUT, output);
  console.log(`wrote ${path.relative(ROOT, OUTPUT)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
