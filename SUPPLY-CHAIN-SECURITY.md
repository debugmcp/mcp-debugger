# Supply Chain Security

This document describes the supply chain security controls for mcp-debugger. It covers how code changes are vetted, how packages are published, how consumers can verify what they install, and how access is governed.

A companion [assurance case](docs/assurance-case.md) explains *why* these controls are considered sufficient for this project's threat model.

## Governance Model

mcp-debugger uses an **agent-first development model** where AI coding agents handle implementation while CI serves as the primary quality gate. Merging is delegated to a managing agent under a bar the maintainers set; release decisions remain with the project maintainers (see [GOVERNANCE.md](GOVERNANCE.md)).

Enforced server-side on `main`:

- Changes reach `main` only through pull requests; force pushes to `main` and its deletion are blocked. Configured to apply to administrators as well
- The required CI status checks (the Linux build-and-test job and lint) must pass, on a branch that is up to date with `main`, before a pull request can merge. Configured to apply to administrators as well
- A pull request needs one approving review that covers its last push. The administrator role can bypass this one rule

Policy, not enforced server-side:

- The managing agent merges a pull request only when it meets the maintainers' merge bar, which includes every CI job that runs on the pull request passing (not only the two required ones) and a review by an agent other than the one that wrote the change
- Dependabot's minor and patch updates are the exception to the bar: once approved, GitHub merges them automatically when the required checks pass (`.github/workflows/dependabot-auto-merge.yml`)
- A release is tagged only on a maintainer's explicit word for that release

## Supply Chain Controls

### GitHub Actions Pinning

All GitHub Actions in CI and release workflows are pinned to immutable commit SHAs rather than mutable version tags. This prevents tag mutation attacks where a compromised action could be injected via a tag update.

Format: `actions/checkout@<full-sha>  # v4`

Dependabot automatically proposes SHA updates for GitHub Actions on a weekly schedule.

### Dependency Management

- **Lock file integrity**: `pnpm-lock.yaml` records SHA-512 hashes for every dependency. The lock file is committed and verified on every CI run.
- **Dependabot**: Configured for the npm, pip (both the PyPI launcher and the hash-pinned CI requirements in `requirements/`), GitHub Actions, and Docker (digest-pinned base images) ecosystems, all on weekly schedules.
- **Cooldown windows**: Every Dependabot ecosystem uses an n-day cooldown (3 days by default, 7 for npm majors) so a compromised or broken upstream release has a public-exposure window before a PR is even opened here.
- **Dependency audit**: `pnpm audit --prod --audit-level=high` is a hard gate in CI **and** in the release workflow's build job — a tag cannot publish past a known high-severity advisory.
- **Hash-pinned CI installs**: Python tooling used by CI and the release workflow is installed with `pip --require-hashes` from committed hash manifests (`requirements/pip.txt`, `requirements/debugpy.txt`, and `requirements/release-tools.txt` for the release workflow's Python build tools). Global npm tools are installed with `npm ci` from committed lockfiles under `ci/pinned/` (npm for trusted publishing, corepack for the Dockerfile), and the canary's rustup installer is checked against its published SHA-256 before it runs. `.syft.yaml` keeps these CI-only manifests and the examples out of the release SBOM.

### Embedded Third-Party Components

Two upstream debug engines are vendored (as prebuilt artifacts) into distributed packages rather than expressed as npm dependencies, alongside a source-level TypeScript port of CodeLLDB 1.12.3's logpoint and expression preprocessors. Because GitHub release assets are *mutable* — the same tag can serve different bytes over time — pinning a version alone is not an integrity guarantee. Both binary vendor pipelines therefore verify every download against **committed SHA-256 digest manifests** and fail the build on any mismatch:

| Component | Upstream | License | Pin manifest | Embedded in |
|-----------|----------|---------|--------------|-------------|
| js-debug (VS Code JavaScript debugger, DAP server build) | [microsoft/vscode-js-debug](https://github.com/microsoft/vscode-js-debug) | MIT | [`packages/adapter-javascript/vendor-manifest.json`](packages/adapter-javascript/vendor-manifest.json) | `@debugmcp/adapter-javascript`, `@debugmcp/mcp-debugger` CLI bundle, Docker image |
| CodeLLDB (LLDB-based DAP adapter) | [vadimcn/codelldb](https://github.com/vadimcn/codelldb) | MIT | [`packages/codelldb-common/vendor-manifest.json`](packages/codelldb-common/vendor-manifest.json) | `@debugmcp/codelldb-{win32-x64,darwin-x64,darwin-arm64,linux-x64,linux-arm64}` platform packages (optionalDependencies of `@debugmcp/mcp-debugger`, versioned by the CodeLLDB release, payload staged from the digest-pinned VSIXs by `scripts/stage-codelldb-packages.mjs`), Docker image |
| CodeLLDB 1.12.3 logpoint/expression parser port ([`packages/shared/src/utils/codelldb-logpoint.ts`](packages/shared/src/utils/codelldb-logpoint.ts)) | [vadimcn/codelldb](https://github.com/vadimcn/codelldb) (`v1.12.3`, `62def434dc22c1d77d4837c4d99cddef7ac3338f`) | MIT (Vadim Chugunov) | Drift-checked against [`packages/codelldb-common/vendor-manifest.json`](packages/codelldb-common/vendor-manifest.json) | `@debugmcp/shared`, `@debugmcp/mcp-debugger` CLI bundle (`/*!` legal notice preserved), Docker image (issue #1358) |
| Unicode Character Database 16.0.0 tables ([`packages/shared/src/utils/codelldb-unicode-16.ts`](packages/shared/src/utils/codelldb-unicode-16.ts)) | [unicode.org UCD 16.0.0](https://www.unicode.org/Public/16.0.0/ucd/) (`DerivedCoreProperties.txt`, `PropList.txt`, `DerivedGeneralCategory.txt`) | Unicode-3.0 | Generated by [`scripts/generate-codelldb-unicode-tables.mjs`](scripts/generate-codelldb-unicode-tables.mjs) from the files pinned by SHA-256 (`--check` reproduces it) | `@debugmcp/shared`, `@debugmcp/mcp-debugger` CLI bundle (`/*!` notice preserved), Docker image (issue #1487) |
| Rust LLDB formatter scripts (`lib/rustlib/etc` — pure-Python pretty-printers) | [rust-lang/rust](https://github.com/rust-lang/rust) | MIT/Apache-2.0 | Digest-pinned `rust:<ver>-slim` image reference in the `Dockerfile` (`rust-formatters` stage) | Docker image only (`/opt/rust-sysroot`, surfaced via `CODELLDB_RUST_SYSROOT`; issue #441) |

The manifests pin the upstream version, the SHA-256 of each release asset, and (for js-debug) the digest of the derived server file. Overriding the pinned version requires an explicit `*_ALLOW_UNPINNED=true` escape hatch intended for local experiments only; release builds always verify against the committed digests. Version bumps are deliberate PRs that update the manifest (the bump procedure is documented inside each manifest file).

Note: the SBOMs attached to releases are generated from the source tree and enumerate package-manager dependencies; the table above (plus the pin manifests) is the authoritative disclosure for these embedded binary components.

The Docker image additionally apt-installs **GnuCOBOL** (`gnucobol3`: the `cobc` compiler is GPL-3.0, its runtime library `libcob` LGPL-3.0) as a distribution package, alongside `g++`, OpenJDK and `lldb`, so the COBOL adapter can compile in-container. It is a distro package resolved at image build time like those three — nothing GnuCOBOL-related is vendored into the npm artifacts; `@debugmcp/adapter-cobol` ships only its own TypeScript output and Node DAP shim.

The Docker image also copies the **Dart SDK** (BSD-3-Clause) from the official `dart` image, so the Dart adapter — which runs the SDK's own `dart debug_adapter` — works in-container; Flutter is not in the image. As with GnuCOBOL this is resolved at image build time, and nothing Dart-related is vendored into the npm artifacts: `@debugmcp/adapter-dart` ships only its own TypeScript output and its TCP-to-stdio bridge, and uses whatever Dart or Flutter SDK is installed on the host.

### Static Analysis

- **CodeQL**: GitHub's CodeQL runs SAST on every push to main and on pull requests, analyzing TypeScript/JavaScript for security vulnerabilities.
- **OpenSSF Scorecard**: Automated security health assessment runs weekly and on every push to main, with results published to the OpenSSF dashboard and GitHub Security tab.

### Publishing Security

#### npm (`@debugmcp/*` packages)

- **OIDC trusted publishing**: every `@debugmcp/*` package is released via npm trusted publishing — CI exchanges its GitHub OIDC identity for a short-lived credential at publish time. CI holds no npm token.
- **First-publish exception**: npm can attach a trusted publisher only to a package that already exists on the registry, so a brand-new package's *first* version is published once outside the release workflow (by a maintainer with 2FA, or a short-lived scoped token), then gets a trusted publisher. The five `@debugmcp/codelldb-<platform>` packages went through this at v0.25.0, and `@debugmcp/adapter-dart` on 2026-10-09, ahead of v0.26.0.
- **Sigstore provenance**: All npm packages are published with provenance, generating sigstore attestations that link each package version to its source commit and build workflow.
- **Workspace-dependency resolution**: `scripts/resolve-workspace-deps.cjs` rewrites pnpm `workspace:*` ranges to concrete pinned versions in the CI checkout before publishing, so published manifests contain only registry-resolvable, exact intra-project dependencies.

#### PyPI (`debug-mcp-server-launcher`)

- **OIDC trusted publishing** via `pypa/gh-action-pypi-publish`: CI exchanges its GitHub OIDC identity for a short-lived credential at publish time; no long-lived PyPI token is involved.
- **PEP 740 attestations**: the publish action generates and uploads digital attestations for every distribution, shown under "Verified details" on the PyPI project page.

#### Docker Hub (`debugmcp/mcp-debugger`)

- Multi-platform images (linux/amd64, linux/arm64) built in CI from digest-pinned base images.
- Published only after all tests pass.
- Credential-based authentication via repository secrets (Docker Hub does not support OIDC publishing).
- **Build-provenance attestation**: the pushed image digest is attested with `actions/attest-build-provenance` and the attestation is pushed to the registry, so the image is verifiable back to the tagged commit and workflow (see [Verifying a Release](#verifying-a-release)).

### SBOMs

Every GitHub release attaches two Software Bills of Materials generated from the exact release ref:

- `sbom.spdx.json` (SPDX 2.x)
- `sbom.cyclonedx.json` (CycloneDX)

These enumerate the package-manager dependency graph and support procurement processes (e.g. EO 14028) and downstream vulnerability scanners. Embedded binary components are disclosed separately (see [Embedded Third-Party Components](#embedded-third-party-components)).

### CI Tool Pinning

All tools installed during CI are pinned to specific versions to ensure reproducible builds:
- Python packages (debugpy, build tools) pinned with `==` version specifiers and, for CI/release installs, `--require-hashes` manifests
- Go tools (Delve) pinned to specific release tags
- Node.js, Python, Go, and Java runtime versions are fixed in workflow matrices

## Verifying a Release

What is attested: **every distributed artifact** — the npm package tarballs (the `.tgz` files published to npm and attached to the GitHub release), the Docker image, and the PyPI launcher. All are built by the same tag-triggered workflow. (Applies to releases after v0.24.2; earlier releases attest only the npm tarballs.)

**Verify a release asset's build provenance** (proves the tarball was built by this repository's release workflow from the tagged commit):

```bash
gh attestation verify debugmcp-mcp-debugger-<version>.tgz --repo debugmcp/mcp-debugger
```

**Verify the Docker image** (proves the pushed image digest was built and attested by the same release workflow):

```bash
gh attestation verify oci://index.docker.io/debugmcp/mcp-debugger:<version> --repo debugmcp/mcp-debugger
```

**Verify the PyPI launcher**: distributions carry [PEP 740](https://peps.python.org/pep-0740/) attestations, generated at upload by trusted publishing — see "Verified details" on the [PyPI project page](https://pypi.org/project/debug-mcp-server-launcher/), or verify locally with `pypi-attestations verify pypi ...`.

**Verify installed npm packages** (checks registry signatures and provenance attestations for everything in your lockfile):

```bash
npm audit signatures
```

**Inspect the release SBOMs**: download `sbom.spdx.json` / `sbom.cyclonedx.json` from the GitHub release and feed them to your scanner of choice (e.g. `grype sbom:./sbom.spdx.json`).

Each release also attaches the raw sigstore bundle as `multiple.sigstore.json` / `multiple.intoto.jsonl` (the same bundle under both names, covering all release tarballs) for tooling that consumes sigstore bundles directly.

## Dependency licenses

No lawyer reviews the dependencies. A scan does, in `.github/workflows/license-scan.yml`:

- **On every pull request to `main`, dependency review.** GitHub's dependency review action reads the licenses of the dependencies the pull request adds or changes, transitive ones included, and compares them with the allow list in `.github/dependency-review-config.yml` (permissive licenses: MIT, ISC, BSD, Apache-2.0 and a few equivalents). A runtime dependency under a license outside the list, with a license that cannot be read, or with no detectable license fails the check. GitHub counts nearly every manifest in this repository as runtime, build and release tooling and the example projects included, so the check judges almost every dependency a pull request changes; only what GitHub marks as development-only, this repository's own workspace packages for which GitHub has no license, and a dependency accepted by name in the config file (whatever its version: the action matches the name only) are passed over. The exception for `npm` covers any copy in any manifest, including the version pinned for the release workflow.
- **On every pull request to `main` and every Monday, a baseline.** It reads everything in the tree, not only what changed: the installed pnpm tree, package by package, and GitHub's dependency graph (every lockfile and manifest, every platform). For an npm dependency that ships at runtime (optional ones included) the rule is strict and reads no expressions: the package needs at least one license observation (the license string in its own `package.json`; the license GitHub concluded for it), and every observation there is must be, as a whole string, an entry of the allow list. One source alone is enough when the other has nothing to say. Anything else turns the job red: another license, an expression such as `MIT OR ISC`, a license field that is not a license string, a package that cannot be read or that carries other packages inside it, any source naming a license off the list, no license known. A scan that cannot be done (GitHub's data or the list of what ships is missing or malformed) fails too. Everything else is reported in the job's summary and an artifact, not judged by that rule: what does not ship, such as a development-only tool under another license, and the Python packages (the PyPI launcher's two dependencies, debugpy and click, and the debugpy installed in the container image), which dependency review checks when a pull request changes them.
- Dependency review is a required status check on `main`: a pull request cannot merge while it fails, and neither can one of Dependabot's automatic merges. The baseline is not required: it goes red on a finding, for a person to read, and does not block a merge (it compares a pull request's tree with GitHub's data for `main`, which learns a new version only after the merge). Accepting a dependency deliberately means naming it in the config file, with its version and the reason, in a reviewed pull request.
- The baseline finds an ordinary change that brings in a runtime dependency nobody looked at. It is not a defence against a pull request that changes the scan or its policy; that is what review is for.
- **Every Monday and on demand**, a third job lists the packages inside the published container image, operating system packages included. It reports; it does not judge.

What the scan cannot see is listed by hand in `scripts/license-scan/bundled-components.json` and printed with each report: the debug engines vendored into the packages (see [Embedded Third-Party Components](#embedded-third-party-components)). The scan reads what packages declare and what GitHub detects; it is not a legal review of this project's own source.

## Branch Protection

The `main` branch is protected with the following rules:

- Required status checks must pass before merging, on a branch that is up to date with `main`: `Build and Test (ubuntu-latest, 22.x, 3.11)`, `Lint Code` and `Dependency review (licenses of changed dependencies)` (see [Dependency licenses](#dependency-licenses)). The other CI jobs (the Windows build, Container Tests, the per-language host lanes, MCP conformance) are asked for by the merge bar in [GOVERNANCE.md](GOVERNANCE.md), not by branch protection
- Force pushes are blocked
- Branch deletion is blocked
- All changes must go through pull requests
- These rules are configured to apply to administrators as well; a further rule, one approving review that covers the last push, can be bypassed by the administrator role

## Process Isolation

Each debug session runs in a separate child process. The MCP server itself never executes user code directly -- it delegates to language-specific debug adapters (debugpy, js-debug, CodeLLDB, Delve, JDI, netcoredbg) which spawn and control the target process.

## Input Validation

- File paths are validated at the MCP server boundary via `SimpleFileChecker` before being passed to session management
- DAP messages are validated at the proxy layer
- The server does not store or manage user credentials
- Variable and evaluation output passes through secret redaction by default (see the [tool reference](docs/tool-reference.md))

## Access Continuity

The project currently has a single lead maintainer (see [MAINTAINERS.md](MAINTAINERS.md)); continuity is provided by organization-level controls rather than headcount:

| System | Access Holders |
|--------|---------------|
| npm (`@debugmcp` scope) | Trusted publishing bound to this GitHub repository's release workflow (not to individual accounts); scoped token only for first-publishes |
| Docker Hub (`debugmcp/mcp-debugger`) | Project maintainers via repository secrets |
| GitHub (admin) | Organization owners of `debugmcp` |
| PyPI (`debug-mcp-server-launcher`) | Trusted publishing bound to this GitHub repository's release workflow (not to individual accounts) |

If the primary maintainer becomes unavailable, organization-level access on GitHub ensures continuity. npm trusted publishing is tied to the GitHub repository, not individual accounts.

## Incident Response

See [SECURITY.md](SECURITY.md) for vulnerability reporting process and response timelines.

## References

- [Assurance case](docs/assurance-case.md)
- [OpenSSF Scorecard](https://scorecard.dev/viewer/?uri=github.com/debugmcp/mcp-debugger)
- [npm provenance documentation](https://docs.npmjs.com/generating-provenance-statements)
- [npm trusted publishing](https://docs.npmjs.com/trusted-publishers)
- [Sigstore](https://www.sigstore.dev/)
