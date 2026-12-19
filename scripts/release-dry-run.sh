#!/usr/bin/env bash
# Release dry-run: validates that the release pipeline will succeed
# Run this BEFORE tagging: npm run release:dry-run
set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'
FAIL=0

pass() { echo -e "${GREEN}✓${NC} $1"; }
fail() { echo -e "${RED}✗${NC} $1"; FAIL=1; }
warn() { echo -e "${YELLOW}!${NC} $1"; }

# Parse a GitHub remote URL (HTTPS, SSH, or SCP-like) into [HOST/]OWNER/REPO
# (OWNER/REPO for github.com), matching what `gh --repo` expects (#1268).
parse_gh_repo_url() {
  local url="${1//$'\r'/}"
  url="${url%/}"
  url="${url%.git}"
  local host="" slug=""
  if [[ "$url" =~ ^(https?|ssh)://([^/@]+@)?([^/:]+)(:[0-9]+)?/([^/]+/[^/]+)$ ]]; then
    host="${BASH_REMATCH[3]}"
    slug="${BASH_REMATCH[5]}"
  elif [[ "$url" =~ ^([^@/:]+@)?([^/:]+):([^/]+/[^/]+)$ ]]; then
    host="${BASH_REMATCH[2]}"
    slug="${BASH_REMATCH[3]}"
  else
    return 1
  fi
  if [[ "$host" == "github.com" ]]; then
    printf '%s\n' "$slug"
  else
    printf '%s\n' "$host/$slug"
  fi
}

# Repository to pass to `gh` commands: GH_REPO when set, else `origin`'s URL (#1268).
resolve_gh_repo() {
  if [[ -n "${GH_REPO:-}" ]]; then
    printf '%s\n' "${GH_REPO//$'\r'/}"
    return 0
  fi
  local origin_url
  if origin_url=$(git remote get-url origin 2>/dev/null); then
    parse_gh_repo_url "$origin_url" && return 0
  fi
  return 0
}

echo "═══════════════════════════════════════════"
echo "  mcp-debugger release dry-run"
echo "═══════════════════════════════════════════"
echo ""

# --- 1. Version consistency ---
echo "── Version consistency ──"
ROOT_VER=$(node -e "console.log(require('./package.json').version)")
SHARED_VER=$(node -e "console.log(require('./packages/shared/package.json').version)")
MOCK_VER=$(node -e "console.log(require('./packages/adapter-mock/package.json').version)")
PYTHON_VER=$(node -e "console.log(require('./packages/adapter-python/package.json').version)")
RUBY_VER=$(node -e "console.log(require('./packages/adapter-ruby/package.json').version)")
GO_VER=$(node -e "console.log(require('./packages/adapter-go/package.json').version)")
JAVA_VER=$(node -e "console.log(require('./packages/adapter-java/package.json').version)")
JS_VER=$(node -e "console.log(require('./packages/adapter-javascript/package.json').version)")
RUST_VER=$(node -e "console.log(require('./packages/adapter-rust/package.json').version)")
DOTNET_VER=$(node -e "console.log(require('./packages/adapter-dotnet/package.json').version)")
CPP_VER=$(node -e "console.log(require('./packages/adapter-cpp/package.json').version)")
COBOL_VER=$(node -e "console.log(require('./packages/adapter-cobol/package.json').version)")
DART_VER=$(node -e "console.log(require('./packages/adapter-dart/package.json').version)")
CODELLDB_VER=$(node -e "console.log(require('./packages/codelldb-common/package.json').version)")
CLI_VER=$(node -e "console.log(require('./packages/mcp-debugger/package.json').version)")

echo "  Root:               $ROOT_VER"
echo "  shared:             $SHARED_VER"
echo "  adapter-mock:       $MOCK_VER"
echo "  adapter-python:     $PYTHON_VER"
echo "  adapter-ruby:       $RUBY_VER"
echo "  adapter-go:         $GO_VER"
echo "  adapter-java:       $JAVA_VER"
echo "  adapter-javascript: $JS_VER"
echo "  adapter-rust:       $RUST_VER"
echo "  adapter-dotnet:     $DOTNET_VER"
echo "  adapter-cpp:        $CPP_VER"
echo "  adapter-cobol:      $COBOL_VER"
echo "  adapter-dart:       $DART_VER"
echo "  codelldb-common:    $CODELLDB_VER"
echo "  mcp-debugger:       $CLI_VER"

if [[ "$ROOT_VER" == "$SHARED_VER" && "$ROOT_VER" == "$MOCK_VER" && "$ROOT_VER" == "$PYTHON_VER" && "$ROOT_VER" == "$RUBY_VER" && "$ROOT_VER" == "$GO_VER" && "$ROOT_VER" == "$JAVA_VER" && "$ROOT_VER" == "$JS_VER" && "$ROOT_VER" == "$RUST_VER" && "$ROOT_VER" == "$DOTNET_VER" && "$ROOT_VER" == "$CPP_VER" && "$ROOT_VER" == "$COBOL_VER" && "$ROOT_VER" == "$DART_VER" && "$ROOT_VER" == "$CODELLDB_VER" && "$ROOT_VER" == "$CLI_VER" ]]; then
  pass "All package versions match ($ROOT_VER)"
else
  fail "Package versions are inconsistent"
fi

# CodeLLDB platform packages are versioned by the vendored CodeLLDB release,
# NOT the repo version (issue #383). Command substitutions are guarded so a
# malformed JSON becomes a red ✗ line instead of aborting the whole checklist
# under set -e.
if ! CODELLDB_PIN=$(node -e "console.log(require('./packages/codelldb-common/vendor-manifest.json').codelldb.version)"); then
  fail "vendor-manifest.json unreadable — cannot check CodeLLDB platform package versions"
  CODELLDB_PIN=""
fi
CODELLDB_PLATFORM_PKGS=("codelldb-win32-x64" "codelldb-darwin-x64" "codelldb-darwin-arm64" "codelldb-linux-x64" "codelldb-linux-arm64")
echo "  CodeLLDB pin:       ${CODELLDB_PIN:-<unreadable>}"
for pkg_dir in "${CODELLDB_PLATFORM_PKGS[@]}"; do
  if ! PKG_VER=$(node -e "console.log(require('./packages/$pkg_dir/package.json').version)"); then
    fail "$pkg_dir package.json unreadable"
    continue
  fi
  if [[ "$PKG_VER" == "$CODELLDB_PIN" ]]; then
    pass "$pkg_dir version matches CodeLLDB pin ($PKG_VER)"
  else
    fail "$pkg_dir at $PKG_VER but vendor-manifest pins $CODELLDB_PIN"
  fi
done

# MCP Registry listing (issue #835): server.json, the CLI's mcpName and the Docker
# label must agree, and server.json must name this version (sync-versions moves it).
if REGISTRY_CHECK=$(node scripts/check-mcp-registry-metadata.mjs --version "$ROOT_VER" 2>&1); then
  pass "$REGISTRY_CHECK"
else
  fail "MCP Registry metadata: $REGISTRY_CHECK"
fi

# PyPI launcher (mcp_debugger_launcher/pyproject.toml) stays tidy at the root
# package.json version (#1273; pypi-publish stamps the published wheel from the tag).
if ! PYPROJECT_VER=$(node -e "
  const fs = require('fs');
  const { readPyprojectVersion } = require('./scripts/sync-versions.cjs');
  console.log(readPyprojectVersion(
    fs.readFileSync('mcp_debugger_launcher/pyproject.toml', 'utf8'),
    'mcp_debugger_launcher/pyproject.toml'
  ));
" 2>&1); then
  PYPROJECT_ERR="${PYPROJECT_VER//$'\r'/}"
  PYPROJECT_ERR="${PYPROJECT_ERR//$'\n'/ }"
  fail "mcp_debugger_launcher/pyproject.toml unreadable (${PYPROJECT_ERR}), expected $ROOT_VER"
else
  PYPROJECT_VER="${PYPROJECT_VER//$'\r'/}"
  if [[ "$PYPROJECT_VER" == "$ROOT_VER" ]]; then
    pass "mcp_debugger_launcher/pyproject.toml version matches ($PYPROJECT_VER)"
  else
    fail "mcp_debugger_launcher/pyproject.toml version is $PYPROJECT_VER, expected $ROOT_VER"
  fi
fi

# --- 2. CHANGELOG has this version with a date ---
echo ""
echo "── CHANGELOG ──"
if grep -q "## \[$ROOT_VER\] - [0-9]\{4\}-[0-9]\{2\}-[0-9]\{2\}" CHANGELOG.md; then
  pass "CHANGELOG has [$ROOT_VER] with date"
else
  fail "CHANGELOG missing [$ROOT_VER] entry with date"
fi

if head -20 CHANGELOG.md | grep -q "## \[Unreleased\]"; then
  pass "CHANGELOG has [Unreleased] section"
else
  fail "CHANGELOG missing [Unreleased] section at top"
fi

# The GitHub Release body is cut from this section; GitHub rejects bodies over 125,000
# characters, so a long section must open with a ### Highlights block (release-notes.mjs).
if NOTES_CHECK=$(node scripts/release-notes.mjs "$ROOT_VER" --check 2>&1); then
  pass "$NOTES_CHECK"
else
  fail "Release notes: $NOTES_CHECK"
fi

# Fragments must have been collated into CHANGELOG.md before tagging, or their
# entries silently miss the release notes (issue #546).
PENDING_FRAGMENTS=$(find changelog.d -name '*.md' ! -name 'README.md' 2>/dev/null | wc -l | tr -d ' ')
if [ "$PENDING_FRAGMENTS" = "0" ]; then
  pass "changelog.d/ has no uncollated fragments"
else
  fail "changelog.d/ still holds $PENDING_FRAGMENTS fragment(s) — run 'pnpm changelog:collate'"
fi

# --- 3. Build succeeds ---
echo ""
echo "── Build ──"
if npm run build > /dev/null 2>&1; then
  pass "Build succeeded"
else
  fail "Build failed"
fi

# --- 4. Unit tests pass ---
echo ""
echo "── Unit tests ──"
if npm run test:unit > /dev/null 2>&1; then
  pass "Unit tests passed"
else
  fail "Unit tests failed"
fi

# --- 5. npm pack dry-run and provenance readiness ---
echo ""
echo "── npm pack dry-run ──"
PUBLISHED_PKGS=("shared" "adapter-mock" "adapter-python" "adapter-ruby" "adapter-javascript" "adapter-go" "adapter-java" "adapter-dotnet" "adapter-dart" "mcp-debugger")
for pkg_dir in "${PUBLISHED_PKGS[@]}"; do
  pkg_name=$(node -e "console.log(require('./packages/$pkg_dir/package.json').name)")
  if npm pack --dry-run -w "$pkg_name" > /dev/null 2>&1; then
    pass "npm pack $pkg_name"
  else
    fail "npm pack $pkg_name failed"
  fi

  # --provenance requires repository.url matching the GitHub repo
  REPO_URL=$(node -e "const p=require('./packages/$pkg_dir/package.json'); console.log(p.repository?.url || '')")
  if echo "$REPO_URL" | grep -q "github.com/debugmcp/mcp-debugger"; then
    pass "$pkg_name repository.url set (required for --provenance)"
  else
    fail "$pkg_name missing repository.url — npm --provenance will fail (E422)"
  fi
done

# CodeLLDB platform packages: manifest sanity always; pack dry-run only when
# the payload is staged (stage-codelldb-packages.mjs runs at release time).
for pkg_dir in "${CODELLDB_PLATFORM_PKGS[@]}"; do
  if ! pkg_name=$(node -e "console.log(require('./packages/$pkg_dir/package.json').name)"); then
    fail "$pkg_dir package.json unreadable"
    continue
  fi
  if ! MANIFEST_OK=$(node -e "
    const p = require('./packages/$pkg_dir/package.json');
    const ok = Array.isArray(p.os) && p.os.length > 0 &&
      Array.isArray(p.cpu) && p.cpu.length > 0 &&
      p.publishConfig?.access === 'public' &&
      (p.repository?.url || '').includes('github.com/debugmcp/mcp-debugger') &&
      p.repository?.directory === 'packages/$pkg_dir';
    console.log(ok ? 'ok' : 'bad');
  "); then
    MANIFEST_OK="bad"
  fi
  if [[ "$MANIFEST_OK" == "ok" ]]; then
    pass "$pkg_name manifest (os/cpu/publishConfig/repository)"
  else
    fail "$pkg_name manifest incomplete (os/cpu/publishConfig/repository)"
  fi

  if [[ -f "packages/$pkg_dir/version.json" ]]; then
    if npm pack --dry-run -w "$pkg_name" > /dev/null 2>&1; then
      pass "npm pack $pkg_name (payload staged)"
    else
      fail "npm pack $pkg_name failed"
    fi
  else
    warn "$pkg_name payload not staged locally — release runs scripts/stage-codelldb-packages.mjs --verify-only"
  fi

  if npm view "${pkg_name}@${CODELLDB_PIN}" version > /dev/null 2>&1; then
    warn "${pkg_name}@${CODELLDB_PIN} already published — will be skipped"
  else
    # A pin bump (#1049): the tag publishes this package through OIDC, and an
    # unvalidated trusted-publisher configuration expires 48 h after creation.
    warn "${pkg_name}@${CODELLDB_PIN} not published (or npm unreachable) — the tag publishes it through OIDC: recreate its trusted publisher on npmjs.com within 48 h before tagging (docs/release-checklist.md, CodeLLDB bump procedure)"
  fi
done

# --- 6. Check GitHub secrets ---
echo ""
echo "── Publishing credentials ──"

if command -v gh > /dev/null 2>&1; then
  # Check secrets exist. npm and PyPI need none: both publish through trusted
  # publishing (OIDC). Docker Hub has no OIDC publishing, so its login stays a secret.
  # Name the repository explicitly (GH_REPO when set, else origin) so a checkout
  # with multiple remotes does not fail `gh secret list`, and report listing
  # failures directly instead of reporting each secret as missing (#1268).
  GH_TARGET_REPO=$(resolve_gh_repo)
  if [[ -n "$GH_TARGET_REPO" ]]; then
    GH_SECRET_CMD=(gh secret list --repo "$GH_TARGET_REPO")
    export GH_REPO="$GH_TARGET_REPO"
  else
    GH_SECRET_CMD=(gh secret list)
  fi
  if SECRETS_LIST=$("${GH_SECRET_CMD[@]}" 2>&1); then
    SECRETS_LIST="${SECRETS_LIST//$'\r'/}"
    for secret in DOCKER_USERNAME DOCKER_PASSWORD; do
      if grep -Eq "^${secret}([[:space:]]|$)" <<< "$SECRETS_LIST"; then
        pass "GitHub secret $secret exists"
      else
        fail "GitHub secret $secret not found"
      fi
    done
  else
    SECRETS_ERR="${SECRETS_LIST//$'\r'/}"
    SECRETS_ERR="${SECRETS_ERR//$'\n'/ }"
    fail "GitHub secret listing failed${GH_TARGET_REPO:+ for $GH_TARGET_REPO}: ${SECRETS_ERR}"
  fi

  # Trigger the validate-secrets workflow to actually test tokens against live APIs
  echo ""
  echo "  Triggering validate-secrets workflow on GitHub Actions..."
  if [[ -n "$GH_TARGET_REPO" ]]; then
    GH_WORKFLOW_RUN_CMD=(gh workflow run validate-secrets.yml --repo "$GH_TARGET_REPO")
    GH_RUN_LIST_CMD=(gh run list --repo "$GH_TARGET_REPO" --workflow=validate-secrets.yml --limit 1 --json databaseId --jq '.[0].databaseId')
  else
    GH_WORKFLOW_RUN_CMD=(gh workflow run validate-secrets.yml)
    GH_RUN_LIST_CMD=(gh run list --workflow=validate-secrets.yml --limit 1 --json databaseId --jq '.[0].databaseId')
  fi
  if "${GH_WORKFLOW_RUN_CMD[@]}" 2>/dev/null; then
    sleep "${DRY_RUN_WORKFLOW_SLEEP_SECONDS:-3}"
    if ! RUN_ID=$("${GH_RUN_LIST_CMD[@]}" 2>&1); then
      RUN_LIST_ERR="${RUN_ID//$'\r'/}"
      RUN_LIST_ERR="${RUN_LIST_ERR//$'\n'/ }"
      fail "Failed to list validate-secrets workflow runs${GH_TARGET_REPO:+ for $GH_TARGET_REPO}: ${RUN_LIST_ERR}"
    else
      RUN_ID="${RUN_ID//$'\r'/}"
      if [[ -n "$RUN_ID" && "$RUN_ID" != "null" ]]; then
        echo "  Waiting for token validation (run $RUN_ID)..."
        if [[ -n "$GH_TARGET_REPO" ]]; then
          GH_RUN_WATCH_CMD=(gh run watch "$RUN_ID" --repo "$GH_TARGET_REPO")
          GH_RUN_VIEW_CMD=(gh run view "$RUN_ID" --repo "$GH_TARGET_REPO" --json jobs --jq '.jobs[] | .name + "|" + .conclusion')
        else
          GH_RUN_WATCH_CMD=(gh run watch "$RUN_ID")
          GH_RUN_VIEW_CMD=(gh run view "$RUN_ID" --json jobs --jq '.jobs[] | .name + "|" + .conclusion')
        fi
        # Wait for the run to complete
        "${GH_RUN_WATCH_CMD[@]}" > /dev/null 2>&1 || true

        # Report per-job results
        if ! JOBS_JSON=$("${GH_RUN_VIEW_CMD[@]}" 2>&1); then
          RUN_VIEW_ERR="${JOBS_JSON//$'\r'/}"
          RUN_VIEW_ERR="${RUN_VIEW_ERR//$'\n'/ }"
          fail "Failed to view validate-secrets workflow run $RUN_ID: ${RUN_VIEW_ERR}"
        else
          JOBS_JSON="${JOBS_JSON//$'\r'/}"
          ALL_OK=true
          if [[ -n "$JOBS_JSON" ]]; then
            while IFS='|' read -r job_name job_result; do
              if [[ "$job_result" == "success" ]]; then
                pass "$job_name"
              elif [[ "$job_result" == "failure" ]]; then
                fail "$job_name"
                ALL_OK=false
              else
                warn "$job_name ($job_result)"
              fi
            done <<< "$JOBS_JSON"
          fi

          if [[ "$ALL_OK" != "true" ]]; then
            echo "       Details: gh run view $RUN_ID --log"
          fi
        fi
      else
        warn "Could not find workflow run — check manually: gh run list --workflow=validate-secrets.yml"
      fi
    fi
  else
    warn "Could not trigger validate-secrets workflow (push .github/workflows/validate-secrets.yml first)"
  fi
else
  warn "gh CLI not available — skipping GitHub secrets check"
fi

# Every package must already exist on npm: release.yml publishes through OIDC trusted
# publishing only, and npm attaches a trusted publisher only to a package that has been
# published at least once (npm/cli#8544). A never-published package fails its first
# `npm publish` in the release run, after the earlier packages went out (issue #886).
# Then: a version that already exists is skipped by publish_if_missing, so say so.
for pkg in @debugmcp/shared @debugmcp/adapter-mock @debugmcp/adapter-python @debugmcp/adapter-ruby @debugmcp/adapter-javascript @debugmcp/adapter-go @debugmcp/adapter-java @debugmcp/adapter-dotnet @debugmcp/adapter-dart @debugmcp/mcp-debugger; do
  if ! view_out=$(npm view "${pkg}" name 2>&1); then
    if echo "${view_out}" | grep -q "E404"; then
      fail "${pkg} has never been published: publish it once by hand and configure its trusted publisher before tagging (docs/release-checklist.md, First-time packages)"
    else
      warn "${pkg}: registry lookup failed (not a 404) — check npm by hand: ${view_out//$'\n'/ }"
    fi
  elif npm view "${pkg}@${ROOT_VER}" version > /dev/null 2>&1; then
    warn "${pkg}@${ROOT_VER} already published — will be skipped"
  fi
done

# --- 7. release.yml sanity checks ---
echo ""
echo "── release.yml checks ──"
if grep -q "setup-java" .github/workflows/release.yml; then
  pass "release.yml has Java setup"
else
  fail "release.yml missing Java setup (JDI bridge needs JDK 21)"
fi

if grep -q "setup-go" .github/workflows/release.yml; then
  pass "release.yml has Go setup"
else
  fail "release.yml missing Go setup"
fi

CHANGELOG_EXTRACT=$(grep 'RELEASE_REF#refs/tags/' .github/workflows/release.yml | head -1)
if echo "$CHANGELOG_EXTRACT" | grep -q 'tags/v}'; then
  pass "release.yml strips v-prefix for changelog extraction"
else
  fail "release.yml changelog extraction may not strip v-prefix"
fi

if grep -q 'resolve-workspace-deps' .github/workflows/release.yml && [[ -f scripts/resolve-workspace-deps.cjs ]]; then
  pass "release.yml resolves workspace: deps before publish"
else
  fail "release.yml missing workspace-dep resolution — published packages would carry uninstallable workspace:* deps"
fi

# workflow_dispatch must declare no `inputs:` (quoted or unquoted) and release.yml
# must never reference `github.event.inputs` (an input lets `--ref main -f ref=...`
# run with `github.ref_type == branch` and `github.ref_name == main`, #1055/#1273).
if grep -q 'github\.event\.inputs' .github/workflows/release.yml; then
  fail "release.yml must not reference github.event.inputs"
else
  pass "release.yml does not reference github.event.inputs"
fi

WD_INPUTS_CHECK=$(awk '
  /^  ["\047]?workflow_dispatch["\047]?[[:space:]]*:/ {
    found_wd=1
    if ($0 ~ /["\047]?inputs["\047]?[[:space:]]*:/) { has_inputs=1 }
    in_wd=1
    next
  }
  in_wd {
    if ($0 ~ /^[[:space:]]*(#.*)?$/) next
    if ($0 ~ /^    /) {
      if ($0 ~ /^[[:space:]]*["\047]?inputs["\047]?[[:space:]]*:([[:space:]]|$)/) { has_inputs=1 }
      next
    }
    in_wd=0
  }
  END {
    if (!found_wd) {
      print "missing-workflow_dispatch"
    } else if (has_inputs) {
      print "has-inputs"
    } else {
      print "ok"
    }
  }
' .github/workflows/release.yml 2>/dev/null || echo "unreadable")
if [[ "$WD_INPUTS_CHECK" == "ok" ]]; then
  pass "release.yml workflow_dispatch declares no inputs:"
elif [[ "$WD_INPUTS_CHECK" == "has-inputs" ]]; then
  fail "release.yml workflow_dispatch must not declare inputs:"
else
  fail "release.yml workflow_dispatch block missing or unreadable ($WD_INPUTS_CHECK)"
fi

if grep -Eq '^ *run: node scripts/check-release-ref\.mjs "\$RELEASE_REF" "\$RELEASE_REF_TYPE"[[:space:]]*$' .github/workflows/release.yml && [[ -f scripts/check-release-ref.mjs ]]; then
  pass "release.yml guards release ref with scripts/check-release-ref.mjs"
else
  fail "release.yml missing scripts/check-release-ref.mjs tag guard"
fi

# --- 8. Git state ---
echo ""
echo "── Git state ──"
if git diff --quiet HEAD; then
  pass "Working tree clean"
else
  warn "Working tree has uncommitted changes"
fi

BRANCH=$(git rev-parse --abbrev-ref HEAD)
if [[ "$BRANCH" == "main" ]]; then
  pass "On main branch"
else
  warn "On branch '$BRANCH' (not main)"
fi

# --- Summary ---
echo ""
echo "═══════════════════════════════════════════"
if [[ $FAIL -eq 0 ]]; then
  echo -e "${GREEN}All checks passed.${NC} Safe to tag and push."
  echo ""
  echo "  git tag v${ROOT_VER}"
  echo "  git push origin main --tags"
else
  echo -e "${RED}Some checks failed.${NC} Fix issues before releasing."
fi
echo "═══════════════════════════════════════════"
exit $FAIL
