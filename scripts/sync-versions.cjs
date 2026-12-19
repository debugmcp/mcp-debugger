#!/usr/bin/env node
/**
 * Version synchronization script for monorepo packages
 * Dynamically discovers and syncs all workspace packages, server.json,
 * mcp_debugger_launcher/pyproject.toml, and .github/workflows/release.yml.
 */

const fs = require('fs');
const path = require('path');
const { glob } = require('glob');

const DEFAULT_ROOT = path.join(__dirname, '..');
const DEFAULT_PYPROJECT_FILE = 'mcp_debugger_launcher/pyproject.toml';
const DEFAULT_RELEASE_WORKFLOW_FILE = '.github/workflows/release.yml';

/**
 * Split text into lines while recording exact character offsets and line endings.
 *
 * @param {string} content
 * @returns {Array<{ text: string, eol: string, start: number, end: number }>}
 */
function splitLinesWithOffsets(content) {
  const lines = [];
  let offset = 0;
  const re = /[^\r\n]*(\r?\n|$)/g;
  while (offset < content.length) {
    re.lastIndex = offset;
    const match = re.exec(content);
    const full = match[0];
    const eol = match[1];
    const text = full.slice(0, full.length - eol.length);
    lines.push({ text, eol, start: offset, end: offset + full.length });
    offset += full.length;
    if (full.length === 0) break;
  }
  return lines;
}

// ---------------------------------------------------------------------------
// pyproject.toml ([project].version) — line-by-line TOML walk
// ---------------------------------------------------------------------------

/**
 * Advance TOML lexical state across one line (tracking `"""`, `'''`, `"`, `'`, `#`, `[]`, `{}`).
 */
function advanceTomlLineState(lineText, state, filePath, lineNumber) {
  let i = 0;
  while (i < lineText.length) {
    if (state.multiline === '"""') {
      if (lineText[i] === '\\') {
        i += 2;
        continue;
      }
      if (lineText[i] === '"') {
        let run = 0;
        while (lineText[i + run] === '"') run++;
        if (run >= 3) {
          if (run > 5) {
            throw new Error(`Malformed multiline basic string in ${filePath} at line ${lineNumber}`);
          }
          state.multiline = null;
          i += run;
          if (state.bracketDepth === 0 && state.braceDepth === 0) {
            if (!/^[ \t]*(?:#.*)?$/.test(lineText.slice(i))) {
              throw new Error(`Unexpected tokens after multiline string in ${filePath} at line ${lineNumber}`);
            }
          }
          continue;
        }
        i += run;
        continue;
      }
      i++;
      continue;
    }

    if (state.multiline === "'''") {
      if (lineText[i] === "'") {
        let run = 0;
        while (lineText[i + run] === "'") run++;
        if (run >= 3) {
          if (run > 5) {
            throw new Error(`Malformed multiline literal string in ${filePath} at line ${lineNumber}`);
          }
          state.multiline = null;
          i += run;
          if (state.bracketDepth === 0 && state.braceDepth === 0) {
            if (!/^[ \t]*(?:#.*)?$/.test(lineText.slice(i))) {
              throw new Error(`Unexpected tokens after multiline string in ${filePath} at line ${lineNumber}`);
            }
          }
          continue;
        }
        i += run;
        continue;
      }
      i++;
      continue;
    }

    const ch = lineText[i];
    if (ch === '#') {
      break;
    }
    if (ch === '"') {
      if (lineText.startsWith('"""', i)) {
        state.multiline = '"""';
        i += 3;
        continue;
      }
      i++;
      let closed = false;
      while (i < lineText.length) {
        if (lineText[i] === '\\') {
          i += 2;
          continue;
        }
        if (lineText[i] === '"') {
          closed = true;
          i++;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new Error(`Unclosed basic string in ${filePath} at line ${lineNumber}`);
      }
      continue;
    }
    if (ch === "'") {
      if (lineText.startsWith("'''", i)) {
        state.multiline = "'''";
        i += 3;
        continue;
      }
      i++;
      const closeIdx = lineText.indexOf("'", i);
      if (closeIdx === -1) {
        throw new Error(`Unclosed literal string in ${filePath} at line ${lineNumber}`);
      }
      i = closeIdx + 1;
      continue;
    }
    if (ch === '[') {
      state.bracketDepth++;
      i++;
      continue;
    }
    if (ch === ']') {
      if (state.bracketDepth === 0) {
        throw new Error(`Unmatched ']' in ${filePath} at line ${lineNumber}`);
      }
      state.bracketDepth--;
      i++;
      continue;
    }
    if (ch === '{') {
      state.braceDepth++;
      i++;
      continue;
    }
    if (ch === '}') {
      if (state.braceDepth === 0) {
        throw new Error(`Unmatched '}' in ${filePath} at line ${lineNumber}`);
      }
      state.braceDepth--;
      i++;
      continue;
    }
    i++;
  }
}

/**
 * Locate the single top-level `version = "..."` / `version = '...'` entry inside `[project]`.
 *
 * @param {string} content
 * @param {string} [filePath]
 * @returns {{ value: string, quote: '"' | "'", valueStart: number, valueEnd: number }}
 */
function locatePyprojectVersion(content, filePath = DEFAULT_PYPROJECT_FILE) {
  const lines = splitLinesWithOffsets(content);
  const state = { multiline: null, bracketDepth: 0, braceDepth: 0 };
  let inProjectTable = false;
  let projectTableCount = 0;
  let versionMatch = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const lineNumber = idx + 1;

    if (state.multiline === null && state.bracketDepth === 0 && state.braceDepth === 0) {
      if (/^[ \t]*(?:#.*)?$/.test(line.text)) {
        continue;
      }

      if (/^[ \t]*\[/.test(line.text)) {
        if (/^[ \t]*\[[ \t]*(?:project|"project"|'project')[ \t]*\][ \t]*(?:#.*)?$/.test(line.text)) {
          projectTableCount++;
          if (projectTableCount > 1) {
            throw new Error(`Duplicate [project] table in ${filePath}`);
          }
          inProjectTable = true;
          continue;
        }
        inProjectTable = false;
        advanceTomlLineState(line.text, state, filePath, lineNumber);
        if (state.multiline !== null || state.bracketDepth !== 0 || state.braceDepth !== 0) {
          throw new Error(`Malformed table header in ${filePath} at line ${lineNumber}`);
        }
        continue;
      }

      if (inProjectTable) {
        if (/^[ \t]*(?:version|"version"|'version')[ \t]*\./.test(line.text)) {
          throw new Error(`Malformed [project] version key in ${filePath} at line ${lineNumber}`);
        }
        const keyMatch =
          /^([ \t]*(?:([A-Za-z0-9_-]+)|"([^"\\\r\n]+)"|'([^'\r\n]+)')[ \t]*=[ \t]*)/.exec(line.text);
        const keyName = keyMatch ? (keyMatch[2] ?? keyMatch[3] ?? keyMatch[4]) : null;
        if (keyName === 'version') {
          if (versionMatch !== null) {
            throw new Error(`Duplicate [project] version key in ${filePath}`);
          }
          const valOffset = keyMatch[1].length;
          const valRest = line.text.slice(valOffset);
          if (valRest.startsWith('"""') || valRest.startsWith("'''")) {
            throw new Error(`Multiline [project] version is not supported in ${filePath}`);
          }
          const dq = /^"([^"\\\r\n]+)"[ \t]*(?:#.*)?$/.exec(valRest);
          const sq = !dq ? /^'([^'\r\n]+)'[ \t]*(?:#.*)?$/.exec(valRest) : null;
          if (!dq && !sq) {
            throw new Error(`Malformed [project] version value in ${filePath} at line ${lineNumber}`);
          }
          const quote = dq ? '"' : "'";
          const value = (dq ? dq[1] : sq[1]).trim();
          if (!value) {
            throw new Error(`Empty [project] version value in ${filePath} at line ${lineNumber}`);
          }
          const rawInner = dq ? dq[1] : sq[1];
          const valueStart = line.start + valOffset;
          const valueEnd = valueStart + 1 + rawInner.length + 1;
          versionMatch = { value, quote, valueStart, valueEnd };
        }
      }
    }

    advanceTomlLineState(line.text, state, filePath, lineNumber);
  }

  if (state.multiline !== null) {
    throw new Error(`Unclosed multiline string in ${filePath}`);
  }
  if (state.bracketDepth !== 0 || state.braceDepth !== 0) {
    throw new Error(`Unclosed bracket or brace in ${filePath}`);
  }
  if (projectTableCount === 0) {
    throw new Error(`Could not find [project] version in ${filePath} (missing [project] table)`);
  }
  if (!versionMatch) {
    throw new Error(`Could not find [project] version in ${filePath}`);
  }

  return versionMatch;
}

/**
 * Read `[project].version` from `pyproject.toml` text.
 * Throws naming `filePath` when missing, duplicated, or malformed.
 *
 * @param {string} content
 * @param {string} [filePath]
 * @returns {string}
 */
function readPyprojectVersion(content, filePath = DEFAULT_PYPROJECT_FILE) {
  return locatePyprojectVersion(content, filePath).value;
}

/**
 * Update `[project].version` in `pyproject.toml` text to `targetVersion`,
 * preserving line endings and existing single/double quote style.
 *
 * @param {string} content
 * @param {string} targetVersion
 * @param {string} [filePath]
 * @returns {{ content: string, oldVersion: string, changed: boolean }}
 */
function updatePyprojectVersion(content, targetVersion, filePath = DEFAULT_PYPROJECT_FILE) {
  const located = locatePyprojectVersion(content, filePath);
  const replacement = `${located.quote}${targetVersion}${located.quote}`;
  const next =
    content.slice(0, located.valueStart) + replacement + content.slice(located.valueEnd);
  return {
    content: next,
    oldVersion: located.value,
    changed: next !== content
  };
}

// ---------------------------------------------------------------------------
// release.yml (workflow_dispatch.inputs.ref.default) — indentation-scoped walk
// ---------------------------------------------------------------------------

function isBlankOrCommentYaml(lineText) {
  return /^[ \t]*(?:#.*)?$/.test(lineText);
}

function yamlIndent(lineText, filePath, lineNumber) {
  const ws = /^[ \t]*/.exec(lineText)[0];
  if (ws.includes('\t')) {
    throw new Error(`Tab indentation is not allowed in ${filePath} at line ${lineNumber}`);
  }
  return ws.length;
}

function parseYamlMappingKey(trimmedLine) {
  const bare = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*)|[ \t]*)$/.exec(trimmedLine);
  if (bare) return { key: bare[1], rest: bare[2] ?? '' };
  const sq = /^'([^'\r\n]+)':(?:[ \t]+(.*)|[ \t]*)$/.exec(trimmedLine);
  if (sq) return { key: sq[1], rest: sq[2] ?? '' };
  const dq = /^"([^"\\\r\n]+)":(?:[ \t]+(.*)|[ \t]*)$/.exec(trimmedLine);
  if (dq) return { key: dq[1], rest: dq[2] ?? '' };
  return null;
}

function stripYamlComment(rest) {
  return rest.replace(/^[ \t]*#.*$/, '').trim();
}

/**
 * Check whether an inline YAML quoted scalar (`'...'` or `"..."`) starting at `text[0]`
 * closes on the same line or continues onto subsequent lines.
 *
 * @param {string} text
 * @param {"'" | '"' | null} openQuote current open quote (`null` on the opening line)
 * @returns {"'" | '"' | null} remaining open quote at end of line, or `null` if closed
 */
function scanYamlQuotedContinuation(text, openQuote) {
  let i = 0;
  let quote = openQuote;
  if (quote === null) {
    const trimmed = text.trimStart();
    if (trimmed.startsWith("'")) {
      quote = "'";
      i = text.indexOf("'") + 1;
    } else if (trimmed.startsWith('"')) {
      quote = '"';
      i = text.indexOf('"') + 1;
    } else {
      return null;
    }
  }
  while (i < text.length) {
    if (quote === "'") {
      if (text[i] === "'") {
        if (text[i + 1] === "'") {
          i += 2;
          continue;
        }
        return null;
      }
      i++;
    } else {
      if (text[i] === '\\') {
        i += 2;
        continue;
      }
      if (text[i] === '"') {
        return null;
      }
      i++;
    }
  }
  return quote;
}

/**
 * Collect direct entries of an indented YAML block mapping over `lines[startIdx..endIdx)`,
 * where the mapping's parent key sits at `parentIndent` (`-1` for the document root).
 */
function collectDirectMappingEntries(lines, startIdx, endIdx, parentIndent, filePath) {
  let firstIdx = -1;
  for (let i = startIdx; i < endIdx; i++) {
    if (!isBlankOrCommentYaml(lines[i].text)) {
      firstIdx = i;
      break;
    }
  }
  if (firstIdx === -1) return [];

  const childIndent = yamlIndent(lines[firstIdx].text, filePath, firstIdx + 1);
  if (childIndent <= parentIndent) return [];

  const entries = [];
  let i = firstIdx;
  while (i < endIdx) {
    if (isBlankOrCommentYaml(lines[i].text)) {
      i++;
      continue;
    }
    const indent = yamlIndent(lines[i].text, filePath, i + 1);
    if (indent < childIndent) {
      throw new Error(`Inconsistent indentation in ${filePath} at line ${i + 1}`);
    }

    const parsed = parseYamlMappingKey(lines[i].text.slice(childIndent));
    let openQuote = parsed ? scanYamlQuotedContinuation(parsed.rest, null) : null;

    let j = i + 1;
    const deeperPrefix = ' '.repeat(childIndent + 1);
    while (j < endIdx) {
      if (openQuote !== null) {
        if (lines[j].text.trim() !== '') {
          const contIndent = yamlIndent(lines[j].text, filePath, j + 1);
          if (contIndent <= parentIndent) {
            throw new Error(`Unclosed quoted scalar in ${filePath} at line ${i + 1}`);
          }
        }
        openQuote = scanYamlQuotedContinuation(lines[j].text, openQuote);
        j++;
        continue;
      }
      if (isBlankOrCommentYaml(lines[j].text)) {
        j++;
        continue;
      }
      if (lines[j].text.startsWith(deeperPrefix)) {
        j++;
        continue;
      }
      const nextIndent = yamlIndent(lines[j].text, filePath, j + 1);
      if (nextIndent <= childIndent) {
        break;
      }
      j++;
    }
    if (openQuote !== null) {
      throw new Error(`Unclosed quoted scalar in ${filePath} at line ${i + 1}`);
    }

    entries.push({
      key: parsed ? parsed.key : null,
      rest: parsed ? parsed.rest : '',
      indent: childIndent,
      lineIdx: i,
      childEnd: j
    });
    i = j;
  }

  return entries;
}

function requireUniqueMappingEntry(entries, keyName, label, filePath) {
  const matches = entries.filter(e => e.key === keyName);
  if (matches.length === 0) {
    throw new Error(
      `Could not find workflow_dispatch.inputs.ref.default in ${filePath} (missing ${label})`
    );
  }
  if (matches.length > 1) {
    throw new Error(`Duplicate ${label} in ${filePath}`);
  }
  return matches[0];
}

/**
 * Locate `workflow_dispatch.inputs.ref.default` by scoping strictly to each mapping's
 * own indentation level.
 *
 * @param {string} content
 * @param {string} [filePath]
 * @returns {{ value: string, quote: "'" | '"' | '', valueStart: number, valueEnd: number }}
 */
function locateWorkflowDispatchRefDefault(content, filePath = DEFAULT_RELEASE_WORKFLOW_FILE) {
  const lines = splitLinesWithOffsets(content);
  const rootEntries = collectDirectMappingEntries(lines, 0, lines.length, -1, filePath);

  const onMatches = rootEntries.filter(e => e.key === 'on');
  const rootWdMatches = rootEntries.filter(e => e.key === 'workflow_dispatch');

  if (onMatches.length > 1) {
    throw new Error(`Duplicate 'on' block in ${filePath}`);
  }
  if (onMatches.length === 1 && rootWdMatches.length > 0) {
    throw new Error(`Ambiguous workflow_dispatch at root and under 'on' in ${filePath}`);
  }

  let wdParentEntries;
  if (onMatches.length === 1) {
    const onEntry = onMatches[0];
    if (stripYamlComment(onEntry.rest) !== '') {
      throw new Error(
        `Could not find workflow_dispatch.inputs.ref.default in ${filePath} ('on' is not a block mapping)`
      );
    }
    wdParentEntries = collectDirectMappingEntries(
      lines,
      onEntry.lineIdx + 1,
      onEntry.childEnd,
      onEntry.indent,
      filePath
    );
  } else {
    wdParentEntries = rootEntries;
  }

  const wdEntry = requireUniqueMappingEntry(
    wdParentEntries,
    'workflow_dispatch',
    'workflow_dispatch',
    filePath
  );
  if (stripYamlComment(wdEntry.rest) !== '') {
    throw new Error(`Expected workflow_dispatch to be a block mapping in ${filePath}`);
  }

  const wdChildren = collectDirectMappingEntries(
    lines,
    wdEntry.lineIdx + 1,
    wdEntry.childEnd,
    wdEntry.indent,
    filePath
  );
  const inputsEntry = requireUniqueMappingEntry(
    wdChildren,
    'inputs',
    'workflow_dispatch.inputs',
    filePath
  );
  if (stripYamlComment(inputsEntry.rest) !== '') {
    throw new Error(`Expected workflow_dispatch.inputs to be a block mapping in ${filePath}`);
  }

  const inputsChildren = collectDirectMappingEntries(
    lines,
    inputsEntry.lineIdx + 1,
    inputsEntry.childEnd,
    inputsEntry.indent,
    filePath
  );
  const refEntry = requireUniqueMappingEntry(
    inputsChildren,
    'ref',
    'workflow_dispatch.inputs.ref',
    filePath
  );
  if (stripYamlComment(refEntry.rest) !== '') {
    throw new Error(`Expected workflow_dispatch.inputs.ref to be a block mapping in ${filePath}`);
  }

  // Scope strictly to lines indented deeper than `ref:` up to the first line at
  // `ref:`'s indentation or less (`refEntry.childEnd`).
  const refChildren = collectDirectMappingEntries(
    lines,
    refEntry.lineIdx + 1,
    refEntry.childEnd,
    refEntry.indent,
    filePath
  );
  const defaultEntry = requireUniqueMappingEntry(
    refChildren,
    'default',
    'workflow_dispatch.inputs.ref.default',
    filePath
  );

  for (let k = defaultEntry.lineIdx + 1; k < defaultEntry.childEnd; k++) {
    if (!isBlankOrCommentYaml(lines[k].text)) {
      throw new Error(
        `Multiline value for workflow_dispatch.inputs.ref.default is not supported in ${filePath}`
      );
    }
  }

  const defLine = lines[defaultEntry.lineIdx];
  const prefixMatch = /^([ \t]*(?:default|'default'|"default"):[ \t]*)/.exec(defLine.text);
  if (!prefixMatch) {
    throw new Error(`Malformed workflow_dispatch.inputs.ref.default key in ${filePath}`);
  }
  const valOffset = prefixMatch[1].length;
  const rawRest = defLine.text.slice(valOffset);

  if (rawRest.startsWith("'")) {
    const sq = /^'([^'\r\n]+)'(?:[ \t]+#.*|[ \t]*)$/.exec(rawRest);
    if (!sq || !sq[1].trim()) {
      throw new Error(`Malformed workflow_dispatch.inputs.ref.default value in ${filePath}`);
    }
    const valueStart = defLine.start + valOffset;
    const valueEnd = valueStart + 1 + sq[1].length + 1;
    return { value: sq[1].trim(), quote: "'", valueStart, valueEnd };
  }

  if (rawRest.startsWith('"')) {
    const dq = /^"([^"\\\r\n]+)"(?:[ \t]+#.*|[ \t]*)$/.exec(rawRest);
    if (!dq || !dq[1].trim()) {
      throw new Error(`Malformed workflow_dispatch.inputs.ref.default value in ${filePath}`);
    }
    const valueStart = defLine.start + valOffset;
    const valueEnd = valueStart + 1 + dq[1].length + 1;
    return { value: dq[1].trim(), quote: '"', valueStart, valueEnd };
  }

  const plain = /^(?![|>\[\]{}'"#!&*?%@`])([^\s]+)(?:[ \t]+#.*|[ \t]*)$/.exec(rawRest);
  if (!plain || !plain[1].trim()) {
    throw new Error(`Malformed workflow_dispatch.inputs.ref.default value in ${filePath}`);
  }
  const valueStart = defLine.start + valOffset;
  const valueEnd = valueStart + plain[1].length;
  return { value: plain[1].trim(), quote: '', valueStart, valueEnd };
}

/**
 * Read `workflow_dispatch.inputs.ref.default` from `release.yml` text.
 * Throws naming `filePath` when missing, duplicated, or malformed.
 *
 * @param {string} content
 * @param {string} [filePath]
 * @returns {string}
 */
function readWorkflowDispatchRef(content, filePath = DEFAULT_RELEASE_WORKFLOW_FILE) {
  return locateWorkflowDispatchRefDefault(content, filePath).value;
}

/**
 * Update `workflow_dispatch.inputs.ref.default` in `release.yml` text to `refs/tags/v<targetVersion>`,
 * preserving line endings and existing quoting style.
 *
 * @param {string} content
 * @param {string} targetVersion
 * @param {string} [filePath]
 * @returns {{ content: string, oldRef: string, expectedRef: string, changed: boolean }}
 */
function updateWorkflowDispatchRef(
  content,
  targetVersion,
  filePath = DEFAULT_RELEASE_WORKFLOW_FILE
) {
  const located = locateWorkflowDispatchRefDefault(content, filePath);
  const expectedRef = `refs/tags/v${targetVersion}`;
  const replacement = `${located.quote}${expectedRef}${located.quote}`;
  const next =
    content.slice(0, located.valueStart) + replacement + content.slice(located.valueEnd);
  return {
    content: next,
    oldRef: located.value,
    expectedRef,
    changed: next !== content
  };
}

// ---------------------------------------------------------------------------
// Workspace discovery and full sync
// ---------------------------------------------------------------------------

async function discoverWorkspacePackages(rootDir = DEFAULT_ROOT) {
  const workspacePath = path.join(rootDir, 'pnpm-workspace.yaml');

  // Read pnpm workspace configuration
  const workspaceContent = fs.readFileSync(workspacePath, 'utf8');

  // Simple YAML parsing for pnpm-workspace.yaml
  // Extract patterns from lines like "  - 'packages/*'"
  const patterns = [];
  const lines = workspaceContent.split('\n');
  let inPackages = false;

  for (const line of lines) {
    if (line.trim() === 'packages:') {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      // Check for list item
      const match = line.match(/^\s*-\s*['"]?([^'"]+)['"]?/);
      if (match) {
        patterns.push(match[1]);
      } else if (line.trim() && !line.startsWith(' ')) {
        // End of packages section
        break;
      }
    }
  }

  // Collect all package paths from workspace patterns
  const allPackages = [];

  for (const pattern of patterns) {
    // Convert workspace pattern to glob pattern
    const globPattern = path.join(rootDir, pattern, 'package.json').replace(/\\/g, '/');
    const matches = await glob(globPattern);

    // Extract directory paths from matched package.json files
    matches.forEach(match => {
      const pkgDir = path.dirname(match);
      const relativePath = path.relative(rootDir, pkgDir);
      allPackages.push(relativePath);
    });
  }

  return allPackages;
}

async function syncVersions({ rootDir = DEFAULT_ROOT, targetVersion } = {}) {
  const resolvedTarget =
    targetVersion ||
    JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version;

  console.log(`📦 Syncing all packages to version: ${resolvedTarget}`);
  console.log();

  const errors = [];

  let packages;
  try {
    packages = await discoverWorkspacePackages(rootDir);
  } catch (err) {
    const msg = `Error reading workspace configuration: ${err.message}`;
    console.error(`❌ ${msg}`);
    errors.push(msg);
    return { updatedCount: 0, versionChanges: [], errors };
  }

  console.log(`🔍 Discovered ${packages.length} workspace package(s):`);
  packages.forEach(pkg => console.log(`   - ${pkg}`));
  console.log();

  // Also include root package.json
  packages.unshift('.');

  let updatedCount = 0;
  const versionChanges = [];
  const ourPackages = new Set();

  // First pass: collect all our package names
  for (const pkgPath of packages) {
    const packageJsonPath = path.join(rootDir, pkgPath, 'package.json');
    try {
      const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
      if (pkg.name) {
        ourPackages.add(pkg.name);
      }
    } catch (_err) {
      // Ignore errors in first pass
    }
  }

  // Second pass: update versions
  for (const pkgPath of packages) {
    const packageJsonPath = path.join(rootDir, pkgPath, 'package.json');

    try {
      const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
      const oldVersion = pkg.version;
      const packageName = path.basename(pkgPath) || 'root';

      // CodeLLDB platform payload packages (the only workspace packages with
      // os/cpu fields) are versioned by the vendored CodeLLDB release, not the
      // repo version (issue #383) — sync them to the vendor-manifest pin so a
      // pin bump is just "edit vendor-manifest.json, run sync".
      if (pkg.os && pkg.cpu) {
        const vendorManifestPath = path.join(
          rootDir,
          'packages',
          'codelldb-common',
          'vendor-manifest.json'
        );
        const pin = JSON.parse(fs.readFileSync(vendorManifestPath, 'utf8')).codelldb.version;
        if (oldVersion !== pin) {
          pkg.version = pin;
          fs.writeFileSync(packageJsonPath, JSON.stringify(pkg, null, 2) + '\n');
          versionChanges.push(`  ✅ ${packageName}: ${oldVersion} → CodeLLDB pin ${pin}`);
          updatedCount++;
        } else {
          versionChanges.push(`  ⏩ ${packageName}: at CodeLLDB pin ${pin}`);
        }
        continue;
      }

      let changed = false;

      if (oldVersion !== resolvedTarget) {
        pkg.version = resolvedTarget;
        changed = true;
      }

      // Update dependencies to workspace packages
      ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].forEach(depType => {
        if (pkg[depType]) {
          Object.keys(pkg[depType]).forEach(dep => {
            if (!ourPackages.has(dep)) {
              return;
            }

            const currentSpec = pkg[depType][dep];

            if (typeof currentSpec === 'string' && currentSpec.startsWith('workspace:')) {
              const normalized = currentSpec === 'workspace:*' ? currentSpec : 'workspace:*';
              if (pkg[depType][dep] !== normalized) {
                pkg[depType][dep] = normalized;
                changed = true;
              }
              return;
            }

            if (pkg[depType][dep] !== resolvedTarget) {
              pkg[depType][dep] = resolvedTarget;
              changed = true;
            }
          });
        }
      });

      if (changed) {
        fs.writeFileSync(packageJsonPath, JSON.stringify(pkg, null, 2) + '\n');
        versionChanges.push(`  ✅ ${packageName}: ${oldVersion} → ${resolvedTarget}`);
        updatedCount++;
      } else {
        versionChanges.push(`  ⏩ ${packageName}: already at ${resolvedTarget}`);
      }
    } catch (err) {
      const msg = `Error updating ${pkgPath}: ${err.message}`;
      console.error(`  ❌ ${msg}`);
      errors.push(msg);
    }
  }

  // The MCP Registry listing (issue #835) names the published npm version and
  // the Docker tag, so server.json moves with every release cut.
  const serverJsonPath = path.join(rootDir, 'server.json');
  if (fs.existsSync(serverJsonPath)) {
    try {
      const server = JSON.parse(fs.readFileSync(serverJsonPath, 'utf8'));
      const before = JSON.stringify(server);
      server.version = resolvedTarget;
      for (const entry of server.packages || []) {
        if (entry.registryType === 'oci') {
          entry.identifier = entry.identifier.replace(/:[^:/]+$/, `:${resolvedTarget}`);
        } else {
          entry.version = resolvedTarget;
        }
      }
      if (JSON.stringify(server) !== before) {
        fs.writeFileSync(serverJsonPath, JSON.stringify(server, null, 2) + '\n');
        versionChanges.push(`  ✅ server.json (MCP Registry): → ${resolvedTarget}`);
        updatedCount++;
      } else {
        versionChanges.push(`  ⏩ server.json (MCP Registry): already at ${resolvedTarget}`);
      }
    } catch (err) {
      const msg = `Error updating server.json: ${err.message}`;
      console.error(`  ❌ ${msg}`);
      errors.push(msg);
    }
  }

  // PyPI launcher version (issue #1273): required on every cut.
  const pyprojectPath = path.join(rootDir, 'mcp_debugger_launcher', 'pyproject.toml');
  if (!fs.existsSync(pyprojectPath)) {
    const msg = `Missing required release file ${DEFAULT_PYPROJECT_FILE}`;
    console.error(`  ❌ ${msg}`);
    errors.push(msg);
  } else {
    try {
      const raw = fs.readFileSync(pyprojectPath, 'utf8');
      const updated = updatePyprojectVersion(raw, resolvedTarget, DEFAULT_PYPROJECT_FILE);
      if (updated.changed) {
        fs.writeFileSync(pyprojectPath, updated.content);
        versionChanges.push(
          `  ✅ ${DEFAULT_PYPROJECT_FILE}: ${updated.oldVersion} → ${resolvedTarget}`
        );
        updatedCount++;
      } else {
        versionChanges.push(`  ⏩ ${DEFAULT_PYPROJECT_FILE}: already at ${resolvedTarget}`);
      }
    } catch (err) {
      const msg = `Error updating ${DEFAULT_PYPROJECT_FILE}: ${err.message}`;
      console.error(`  ❌ ${msg}`);
      errors.push(msg);
    }
  }

  // Release workflow dispatch default ref (issue #1273): required on every cut.
  const releaseYmlPath = path.join(rootDir, '.github', 'workflows', 'release.yml');
  if (!fs.existsSync(releaseYmlPath)) {
    const msg = `Missing required release file ${DEFAULT_RELEASE_WORKFLOW_FILE}`;
    console.error(`  ❌ ${msg}`);
    errors.push(msg);
  } else {
    try {
      const raw = fs.readFileSync(releaseYmlPath, 'utf8');
      const updated = updateWorkflowDispatchRef(raw, resolvedTarget, DEFAULT_RELEASE_WORKFLOW_FILE);
      if (updated.changed) {
        fs.writeFileSync(releaseYmlPath, updated.content);
        versionChanges.push(
          `  ✅ ${DEFAULT_RELEASE_WORKFLOW_FILE} (workflow_dispatch ref): ${updated.oldRef} → ${updated.expectedRef}`
        );
        updatedCount++;
      } else {
        versionChanges.push(
          `  ⏩ ${DEFAULT_RELEASE_WORKFLOW_FILE} (workflow_dispatch ref): already at ${updated.expectedRef}`
        );
      }
    } catch (err) {
      const msg = `Error updating ${DEFAULT_RELEASE_WORKFLOW_FILE}: ${err.message}`;
      console.error(`  ❌ ${msg}`);
      errors.push(msg);
    }
  }

  console.log('📋 Version changes:');
  versionChanges.forEach(change => console.log(change));

  if (errors.length > 0) {
    console.error(`\n❌ Version sync failed with ${errors.length} error(s).`);
  } else if (updatedCount > 0) {
    console.log(`\n✨ Updated ${updatedCount} file(s)/package(s) to version ${resolvedTarget}`);
    console.log('\n⚠️  Remember to:');
    console.log('  1. Run "pnpm install" to update lockfile');
    console.log('  2. Run tests to ensure everything works');
    console.log('  3. Update CHANGELOG.md with version notes');
    console.log('  4. Commit changes with message like: "chore: sync package versions to ' + resolvedTarget + '"');
  } else {
    console.log('\n✅ All packages already at version ' + resolvedTarget);
  }

  return { updatedCount, versionChanges, errors };
}

module.exports = {
  discoverWorkspacePackages,
  readPyprojectVersion,
  updatePyprojectVersion,
  readWorkflowDispatchRef,
  updateWorkflowDispatchRef,
  syncVersions
};

if (require.main === module) {
  syncVersions({ targetVersion: process.argv[2] })
    .then(result => {
      if (result.errors.length > 0) {
        process.exitCode = 1;
      }
    })
    .catch(err => {
      console.error(`❌ Fatal error: ${err.message}`);
      process.exit(1);
    });
}
