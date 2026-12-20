/**
 * Two latent defects in release.yml, read while preparing v0.26.0 (issue #1055):
 *
 * 1. `publish_if_missing()` treated any `npm view` failure as "not published" and
 *    published; a registry hiccup mid-loop would re-publish an existing version, which
 *    npm rejects after earlier packages already went out. The CodeLLDB platform loop
 *    beside it already told a true E404 from a transient error; the helper now does too,
 *    with a bounded retry.
 * 2. Four jobs decided "is this a prerelease?" four ways: docker-publish withheld
 *    `latest` for -alpha/-beta/-rc, npm-publish and create-release only for -alpha/-beta,
 *    the registry job for anything with a '-'. An -rc tag would have moved npm `latest`
 *    and created a full GitHub Release while Docker `latest` stayed put. One predicate now
 *    lives on build-and-test's outputs and every consumer reads it.
 *
 * Text-level, like the release.yml checks in codelldb-platform-packages.test.ts: a
 * workflow change is verified for real by the next beta rehearsal.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const yml = readFileSync(new URL('../../../.github/workflows/release.yml', import.meta.url), 'utf-8');

/** The text of one top-level job, from its `  name:` key to the next job. */
function job(name: string): string {
  const match = new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z-]+:\\n|$(?![\\s\\S]))`, 'm').exec(yml);
  if (!match) throw new Error(`job ${name} not found in release.yml`);
  return match[1];
}

describe('release.yml publish_if_missing (issue #1055)', () => {
  const helper = /publish_if_missing\(\) \{([\s\S]*?)\n\s*\}\n/.exec(yml)?.[1] ?? '';

  it('exists', () => {
    expect(helper).not.toBe('');
  });

  it('publishes only on a true E404, like the CodeLLDB platform loop', () => {
    expect(helper).toMatch(/grep -q "E404"/);
    // The old shape: `if npm view … >/dev/null 2>&1; then skip else publish` — any failure published.
    expect(helper).not.toMatch(/if npm view [^\n]*>\/dev\/null 2>&1; then/);
  });

  it('retries a non-404 failure a bounded number of times, then fails the step', () => {
    expect(helper).toMatch(/for attempt in 1 2 3/);
    expect(helper).toMatch(/return 1/);
  });
});

describe('release.yml prerelease predicate (issue #1055)', () => {
  it('build-and-test exposes one prerelease output, decided from the release ref', () => {
    const build = job('build-and-test');
    expect(build).toMatch(/outputs:\n\s+prerelease: \$\{\{ steps\.release\.outputs\.prerelease \}\}/);
    expect(build).toMatch(/id: release\n/);
    expect(build).toMatch(/echo "prerelease=true" >> "\$GITHUB_OUTPUT"/);
    expect(build).toMatch(/echo "prerelease=false" >> "\$GITHUB_OUTPUT"/);
  });

  it('no job spells the suffix lists out any more', () => {
    for (const literal of ['*"-beta"*', '*"-alpha"*', '*"-rc"*']) {
      expect(yml, `release.yml still tests ${literal}`).not.toContain(literal);
    }
  });

  it.each(['docker-latest', 'npm-publish', 'mcp-registry-publish', 'create-release'])(
    '%s reads needs.build-and-test.outputs.prerelease',
    (name) => {
      expect(job(name)).toContain('needs.build-and-test.outputs.prerelease');
    }
  );

  it.each(['docker-latest', 'mcp-registry-publish', 'create-release'])(
    '%s lists build-and-test in needs, or the output is invisible to it',
    (name) => {
      const needs = /needs: \[([^\]]*)\]/.exec(job(name))?.[1] ?? '';
      expect(needs.split(',').map((s) => s.trim())).toContain('build-and-test');
    }
  );

  // Fail closed: the guarantee is "a prerelease never moves latest", so each consumer
  // acts on the release path only when the token reads exactly 'false'; an empty or odd
  // value lands on the prerelease side.
  it('the registry job publishes only when the predicate reads false', () => {
    expect(job('mcp-registry-publish')).toMatch(/if: \$\{\{ needs\.build-and-test\.outputs\.prerelease == 'false' \}\}/);
  });

  it('promotes the digest only after sources for stable tags', () => {
    expect(job('docker-publish')).toContain('flavor: latest=false');
    expect(job('docker-publish')).not.toContain('value=latest');
    const latest = job('docker-latest');
    expect(latest).toContain("github.ref_type == 'tag' && needs.build-and-test.outputs.prerelease == 'false'");
    expect(latest).toContain('needs.docker-publish.outputs.digest');
    expect(latest).toContain('docker buildx imagetools create');
    for (const name of ['docker-latest', 'mcp-registry-publish', 'create-release']) {
      expect(job(name)).toMatch(/needs: \[.*image-sources/);
    }
  });

  it('pins source extraction to the data image architecture', () => {
    expect(job('create-release')).toMatch(/docker pull --platform linux\/amd64 .*?-sources/);
    for (const path of ['README.md', 'docker/SOURCES.md']) {
      const doc = readFileSync(new URL('../../../' + path, import.meta.url), 'utf8');
      expect(doc).toMatch(/docker create --platform linux\/amd64 .*?-sources" \/unused/);
      expect(doc).toContain('docker cp "$id:/sources/."');
      expect(doc).toContain('GPL-3');
      expect(doc).toContain('backfill');
      expect(doc).toContain('docker rm "$id"');
    }
  });

  it('defaults dispatch to a dry run and gates login and push after collection', () => {
    const source = readFileSync(new URL('../../../.github/workflows/image-sources.yml', import.meta.url), 'utf8');
    expect(source).toMatch(/workflow_dispatch:[^]*?push:\s+[^]*?default: false/);
    expect(source).toMatch(/workflow_call:[^]*?push:\s+[^]*?default: true/);
    expect(source.indexOf('docker/login-action')).toBeGreaterThan(source.indexOf('docker build --platform'));
    expect(source.match(/if: .*inputs\.push.*steps\.publication\.outputs\.decision == 'push'/g)).toHaveLength(2);
    expect(source).toContain('io.debugmcp.runtime.digest');
    expect(source.match(/node scripts\/image-sources.mjs --publication/g)).toHaveLength(2);
    expect(source).toContain("steps.preflight.outputs.decision != 'skip'");
    const release = job('create-release');
    expect(release).toMatch(/needs: \[.*docker-latest/);
    expect(release).toContain("needs.docker-latest.result == 'success'");
    expect(release).toContain("needs.docker-latest.result == 'skipped'");
    expect(release).toContain("needs.build-and-test.outputs.prerelease == 'true'");
    expect(release).toContain("needs.image-sources.result == 'success'");
    expect(source).toMatch(/df -Pk[^]*node scripts\/image-sources/);
  });

  it('npm picks the latest dist-tag only when the predicate reads false', () => {
    expect(job('npm-publish')).toMatch(/if \[\[ "\$\{PRERELEASE\}" == "false" \]\]; then\n\s+echo "NPM_TAG=latest"/);
  });

  it('create-release takes the predicate through env and flags a prerelease unless it reads false', () => {
    const release = job('create-release');
    expect(release).toMatch(/PRERELEASE: \$\{\{ needs\.build-and-test\.outputs\.prerelease \}\}/);
    expect(release).toMatch(/if \[\[ "\$\{PRERELEASE\}" == "false" \]\]; then\n\s+PRERELEASE_FLAG=""/);
    expect(release).not.toMatch(/\[\[ "\$\{\{ needs\.build-and-test\.outputs\.prerelease \}\}"/);
  });

  it('no consumer reads the predicate fail-open', () => {
    expect(yml).not.toMatch(/prerelease != 'true'/);
    expect(yml).not.toMatch(/"\$\{PRERELEASE\}" != "true"/);
    expect(yml).not.toMatch(/"\$\{PRERELEASE\}" == "true"/);
  });
});

/** The text of one top-level job in `source`, from its `  name:` key to the next job. */
function jobIn(source: string, name: string): string {
  const match = new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z-]+:\\n|$(?![\\s\\S]))`, 'm').exec(
    source
  );
  if (!match) throw new Error(`job ${name} not found in release.yml`);
  return match[1];
}

function assertWorkflowDispatchAndGuard(source: string): void {
  const onSection = source.slice(0, source.indexOf('\npermissions:'));
  expect(onSection).toMatch(/^  workflow_dispatch:\s*$/m);
  expect(onSection).not.toMatch(/^\s+['"]?inputs['"]?\s*:/m);
  expect(source).not.toContain('github.event.inputs');

  const build = jobIn(source, 'build-and-test');
  const steps = build.split(/^    - /m).slice(1);
  const guard = steps.findIndex((step) => /^      run: node scripts\/check-release-ref\.mjs /m.test(step));
  expect(guard).toBeGreaterThan(0);
  const beforeGuard = steps.slice(0, guard);
  expect(beforeGuard.some((step) => /^      uses: actions\/checkout@/m.test(step))).toBe(true);
  expect(beforeGuard.at(-1)).toMatch(/^      uses: actions\/setup-node@/m);
  // Only bootstrap actions may precede the guard, including for unnamed steps.
  for (const step of beforeGuard) {
    expect(step).toMatch(/^      uses: (?:actions\/checkout|pnpm\/action-setup|actions\/setup-node)@/m);
    expect(step).not.toMatch(/GITHUB_OUTPUT|^ +run_install:(?! *false *$)/m);
  }

  const guardStepBlock = steps[guard];
  expect(guardStepBlock).toContain('RELEASE_REF: ${{ github.ref }}');
  expect(guardStepBlock).toContain('RELEASE_REF_TYPE: ${{ github.ref_type }}');
  expect(guardStepBlock).toMatch(
    /^ *run: node scripts\/check-release-ref\.mjs "\$RELEASE_REF" "\$RELEASE_REF_TYPE"[ \t]*$/m
  );
  expect(guardStepBlock).not.toMatch(/^\s*['"]?if['"]?\s*:/m);
  expect(guardStepBlock).not.toMatch(/^\s*['"]?continue-on-error['"]?\s*:/m);
}

describe('release.yml no-input workflow_dispatch and tag guard (issue #1273)', () => {
  it('declares workflow_dispatch with no inputs, no github.event.inputs, and an active anchored guard step', () => {
    assertWorkflowDispatchAndGuard(yml);
  });

  it('kills guard and input mutants (commented-out command, if: false, continue-on-error: true, quoted inputs, bracket inputs)', () => {
    const guardRun = '      run: node scripts/check-release-ref.mjs "$RELEASE_REF" "$RELEASE_REF_TYPE"';

    const commentedGuard = yml.replace(
      guardRun,
      '      run: echo ok # node scripts/check-release-ref.mjs "$RELEASE_REF" "$RELEASE_REF_TYPE"'
    );
    expect(commentedGuard).not.toBe(yml);
    expect(() => assertWorkflowDispatchAndGuard(commentedGuard)).toThrow();

    const ifFalseGuard = yml.replace(guardRun, `      if: false\n${guardRun}`);
    expect(() => assertWorkflowDispatchAndGuard(ifFalseGuard)).toThrow();

    const continueOnErrorGuard = yml.replace(guardRun, `      continue-on-error: true\n${guardRun}`);
    expect(() => assertWorkflowDispatchAndGuard(continueOnErrorGuard)).toThrow();

    const doubleQuotedInputs = yml.replace(
      '  workflow_dispatch:\n',
      '  workflow_dispatch:\n    "inputs":\n      ref:\n        required: false\n'
    );
    expect(() => assertWorkflowDispatchAndGuard(doubleQuotedInputs)).toThrow();

    const singleQuotedInputs = yml.replace(
      '  workflow_dispatch:\n',
      "  workflow_dispatch:\n    'inputs':\n      ref:\n        required: false\n"
    );
    expect(() => assertWorkflowDispatchAndGuard(singleQuotedInputs)).toThrow();

    const bracketInputsExpr = yml.replace(
      'RELEASE_REF: ${{ github.ref }}',
      "RELEASE_REF: ${{ github.event.inputs['ref'] || github.ref }}"
    );
    expect(() => assertWorkflowDispatchAndGuard(bracketInputsExpr)).toThrow();
  });

  function assertNoFailureBypass(body: string): void {
    expect(body).not.toMatch(/^    if:.*\b(always|failure|cancelled)\s*\(/im);
  }

  it('rejects a publishing job that can run after a failure via !cancelled()', () => {
    const mutant = "    if: ${{ !cancelled() && github.ref_type == 'tag' }}\n" + job('pypi-publish');
    expect(() => assertNoFailureBypass(mutant)).toThrow();
  });

  it('every publishing and release-creating job requires a successful build-and-test', () => {
    const jobsSection = yml.slice(yml.indexOf('\njobs:\n'));
    const allJobNames = [...jobsSection.matchAll(/^  ([a-z-]+):\n/gm)].map((m) => m[1]);
    expect(allJobNames[0]).toBe('build-and-test');

    const parseNeeds = (jobBody: string): string[] => {
      const list = /^\s{4}needs:\s*\[([^\]]+)\]/m.exec(jobBody);
      if (list) return list[1].split(',').map((s) => s.trim()).filter(Boolean);
      const single = /^\s{4}needs:\s*([a-z-]+)\s*$/m.exec(jobBody);
      return single ? [single[1]] : [];
    };

    const needsByJob = new Map<string, string[]>();
    for (const name of allJobNames) {
      const body = job(name);
      needsByJob.set(name, parseNeeds(body));
      if (name !== 'build-and-test') {
        assertNoFailureBypass(body);
      }
    }

    const dependsOnBuildAndTest = (name: string, seen = new Set<string>()): boolean => {
      if (seen.has(name)) return false;
      seen.add(name);
      const deps = needsByJob.get(name) ?? [];
      return deps.includes('build-and-test') || deps.some((d) => dependsOnBuildAndTest(d, seen));
    };

    for (const name of allJobNames.slice(1)) {
      expect(
        dependsOnBuildAndTest(name),
        `job ${name} must depend directly or transitively on build-and-test`
      ).toBe(true);
    }
  });
});
