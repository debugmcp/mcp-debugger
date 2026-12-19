#!/usr/bin/env node
/**
 * The step after GitHub's dependency review action in .github/workflows/license-scan.yml.
 *
 * The action fails for a license outside the allow list and for one it cannot parse. A
 * dependency with no license at all it only lists, under `unlicensed` in its
 * `invalid-license-changes` output (after trying the license of the package's source
 * repository). No license is not a permission, so this step fails for those.
 *
 * Two kinds of entry are passed over:
 *   - scope `development`: it does not ship (the action is configured the same way);
 *   - a version that starts with `workspace:`: one of this repository's own packages, named
 *     with the workspace protocol. GitHub has no license data for some of them; they are this
 *     project's code, not a third party's.
 *
 * Input: the action's output, as JSON, in the environment variable INVALID.
 * Exit code: 0 nothing to stop for, 1 an unlicensed dependency, 2 the output is not what this
 * step expects (so that a change in the action's output format is noticed, not passed).
 */
const text = (process.env.INVALID ?? '').trim();
if (text === '') process.exit(0);

const stop = (message) => {
  console.log(`::error::${message}`);
  process.exit(2);
};
let changes;
try {
  changes = JSON.parse(text);
} catch {
  stop("The dependency review action's invalid-license-changes output is not JSON.");
}
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
if (!isObject(changes)) stop("The dependency review action's invalid-license-changes output is not an object.");
// The action always writes the three lists; one that is missing means its format changed.
const unlicensed = changes.unlicensed;
if (!Array.isArray(unlicensed) || !unlicensed.every(isObject)) stop("The dependency review action's output has no unlicensed list of changes.");

const ownPackage = (change) => String(change.version).startsWith('workspace:');
const bad = unlicensed.filter((change) => change.scope !== 'development' && !ownPackage(change));
// Nothing a package can put in its name may start a second workflow command.
const plain = (value) => String(value).replace(/[%\r\n]/g, ' ');
for (const change of bad) console.log(`::error::${plain(change.name)}@${plain(change.version)} (${plain(change.manifest)}) declares no license that could be detected`);
process.exit(bad.length > 0 ? 1 : 0);
