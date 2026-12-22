/**
 * Text definitions of the engines the CodeLLDB 1.12.3 guard models, explicit
 * so that no decision depends on the host runtime's Unicode tables (issue
 * #1487 follow-up). Node's `\p{…}`, `\s` and `trim()` follow the ICU and
 * Unicode version Node ships (15.1 on Node 22.0, 17 on Node 24); CodeLLDB
 * 1.12.3 is built with rustc 1.91.0 (Unicode 16.0.0). Every character class
 * the guard needs beyond ASCII is read from `codelldb-unicode-16.ts`, which
 * `scripts/generate-codelldb-unicode-tables.mjs` generates from the pinned
 * Unicode Character Database 16.0.0.
 *
 * This module is the only place in the guard that classifies a non-ASCII
 * character or trims; `tests/unit/shared/codelldb-guard-host-independence.test.ts`
 * fails when a host-dependent construct appears elsewhere in the guard.
 */
import { ECMASCRIPT_TRIM_RANGES, RUST_ALPHABETIC_RANGES, RUST_WHITE_SPACE_RANGES } from './codelldb-unicode-16.js';

function inRanges(ranges: readonly number[], cp: number): boolean {
  let low = 0;
  let high = ranges.length / 2 - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (cp < ranges[mid * 2]) {
      high = mid - 1;
    } else if (cp > ranges[mid * 2 + 1]) {
      low = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

/** Rust 1.91 `char::is_alphabetic` (Unicode 16 `Alphabetic`) of a code point. */
export function isRustAlphabetic(cp: number): boolean {
  return inRanges(RUST_ALPHABETIC_RANGES, cp);
}

/** Rust 1.91 `char::is_whitespace` (Unicode 16 `White_Space`) of a code point. */
export function isRustWhitespace(cp: number): boolean {
  return inRanges(RUST_WHITE_SPACE_RANGES, cp);
}

/** Whether ECMAScript's `String.prototype.trim` removes this UTF-16 code unit (WhiteSpace and LineTerminator). */
export function isEcmaScriptTrimmed(unit: number): boolean {
  return inRanges(ECMASCRIPT_TRIM_RANGES, unit);
}

/** The code point at `index`, and how many UTF-16 units it takes (a lone surrogate is itself, one unit). */
function codePointAt(text: string, index: number): { cp: number; units: number } {
  const high = text.charCodeAt(index);
  if (high >= 0xd800 && high <= 0xdbff && index + 1 < text.length) {
    const low = text.charCodeAt(index + 1);
    if (low >= 0xdc00 && low <= 0xdfff) {
      return { cp: (high - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000, units: 2 };
    }
  }
  return { cp: high, units: 1 };
}

/** Rust `str::trim`: strips leading and trailing `char::is_whitespace` characters. */
export function trimRust(text: string): string {
  let start = 0;
  while (start < text.length) {
    const { cp, units } = codePointAt(text, start);
    if (!isRustWhitespace(cp)) break;
    start += units;
  }
  let end = text.length;
  while (end > start) {
    // Every White_Space character is in the BMP: one unit from the end is the whole character.
    if (!isRustWhitespace(text.charCodeAt(end - 1))) break;
    end -= 1;
  }
  return text.slice(start, end);
}

/**
 * ECMAScript `String.prototype.trim`, with the set spelled out: what the COBOL
 * shim applies to a condition and to a logpoint field. The shim calls this
 * function, so its trim and the policy's model of it are one definition.
 */
export function trimEcmaScript(text: string): string {
  let start = 0;
  while (start < text.length && isEcmaScriptTrimmed(text.charCodeAt(start))) start += 1;
  let end = text.length;
  while (end > start && isEcmaScriptTrimmed(text.charCodeAt(end - 1))) end -= 1;
  return text.slice(start, end);
}

/**
 * The first `limit` UTF-16 units of `text`, one fewer when the cut would split
 * a surrogate pair: a clipped quotation is always well-formed UTF-16.
 */
export function clipUtf16(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  const last = text.charCodeAt(limit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

/** The code point at the start of `text` (`nom`'s `anychar`), or undefined for an empty text. */
export function firstCodePoint(text: string): { cp: number; units: number } | undefined {
  return text.length === 0 ? undefined : codePointAt(text, 0);
}
