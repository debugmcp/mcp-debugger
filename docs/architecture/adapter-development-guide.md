# Debug Adapter Development Guide

How to build, test, and wire a new language adapter for mcp-debugger.
Reference implementation: `packages/adapter-go/` (Go/Delve adapter).

## What is an Adapter?

An adapter is a language-specific package that implements the Debug Adapter Protocol (DAP) behind a common TypeScript interface (`IDebugAdapter`). The mcp-debugger core discovers adapters dynamically at runtime using the package naming convention `@debugmcp/adapter-<language>` and a **named export** of a factory class named `<Language>AdapterFactory`.

Benefits:
- Pluggable language support — install only what you need
- Small core with lazy loading — faster startup
- Clean separation of concerns — core vs language details

---

## Prerequisites

- Node.js 22.18+ to build (tsup 9's floor; the shipped server runs on 22+)
- pnpm (not npm) — the monorepo uses `workspace:*` protocol
- TypeScript 6.x (the root devDependency is `typescript` `^6.0.2`)
- Familiarity with the [Debug Adapter Protocol (DAP)](https://microsoft.github.io/debug-adapter-protocol/)
- A working debugger for the target language (e.g., Delve for Go, debugpy for Python)

---

## Package Structure

```
packages/adapter-<language>/
  package.json
  tsconfig.json
  src/
    <language>-adapter-factory.ts    # IAdapterFactory implementation
    <language>-debug-adapter.ts      # IDebugAdapter implementation
    index.ts                         # Package entry point (exports)
    utils/                           # Optional: language-specific helpers
      <language>-utils.ts
  dist/                              # Build output (gitignored)
```

Naming conventions:
- Package name: `@debugmcp/adapter-<language>`
- Factory class: `<Language>AdapterFactory` (e.g., `GoAdapterFactory`)
- File names: kebab-case is the recommended convention for new adapters (used by 10 of the 11 shipped adapters), e.g. `go-debug-adapter.ts`. The .NET adapter uses PascalCase (`DotnetAdapterFactory.ts`, `DotnetDebugAdapter.ts`) for historical reasons.

---

## Step-by-Step Implementation

### 1. Create the package directory

```bash
mkdir -p packages/adapter-<language>/src
```

### 2. package.json

Based on `packages/adapter-go/package.json`:

```json
{
  "name": "@debugmcp/adapter-<language>",
  "version": "0.1.0",
  "description": "<Language> debugging adapter for mcp-debugger using <debugger>",
  "type": "module",
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": {
      "import": "./dist/index.js",
      "types": "./dist/index.d.ts"
    }
  },
  "files": ["dist"],
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "build:ci": "tsc -p tsconfig.json --noEmitOnError",
    "clean": "rimraf dist",
    "lint": "eslint src/**/*.ts",
    "test": "vitest run"
  },
  "dependencies": {
    "@debugmcp/shared": "workspace:*",
    "@vscode/debugprotocol": "^1.68.0"
  },
  "devDependencies": {
    "@types/node": "^26.2.0",
    "rimraf": "^6.1.3",
    "typescript": "^5.9.3",
    "vitest": "^4.1.10"
  },
  "keywords": ["mcp", "debugger", "<language>", "dap"],
  "author": "mcp-debugger team",
  "license": "MIT",
  "repository": {
    "type": "git",
    "url": "https://github.com/debugmcp/mcp-debugger.git",
    "directory": "packages/adapter-<language>"
  }
}
```

Notes:
- No `peerDependencies` — real adapters don't use them.
- Build uses `tsc -p` (project mode), not `tsc -b` (build mode).

### 3. tsconfig.json

Based on `packages/adapter-go/tsconfig.json`:

```json
{
  "extends": "../../tsconfig.json",
  "compilerOptions": {
    "outDir": "dist",
    "rootDir": "src",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "target": "ES2022",
    "declaration": true,
    "declarationMap": true,
    "sourceMap": true,
    "composite": true
  },
  "include": ["src/**/*"],
  "exclude": ["node_modules", "dist", "**/*.test.ts", "**/*.spec.ts"],
  "references": [
    { "path": "../shared" }
  ]
}
```

No per-package `vitest.config.ts` is needed. `pnpm --filter @debugmcp/adapter-<language> test`
walks up to the root `vitest.config.ts`, whose aliases and setup file are absolute, so the
package's tests run under the same setup (leak guard, per-test mock and env reset) as the root
`pnpm test` (issue #696). A package-local config replaces all of that, which is how two packages
came to pass at the root and fail standalone.

### 4. Implement `IAdapterFactory`

The factory creates adapter instances, provides metadata, and validates the environment. Either implement `IAdapterFactory` directly (as the Go reference and most adapters do) or extend the abstract `BaseAdapterFactory` (exported from `@debugmcp/shared`), which provides default `getMetadata()` and a default `validate()` (as `JavascriptAdapterFactory` does).

**Interface** (3 required methods):
```typescript
interface IAdapterFactory {
  createAdapter(dependencies: AdapterDependencies): IDebugAdapter;
  getMetadata(): AdapterMetadata;
  validate(): Promise<FactoryValidationResult>;
}
```

**Real example** — `packages/adapter-go/src/go-adapter-factory.ts`:

```typescript
import { IDebugAdapter } from '@debugmcp/shared';
import { IAdapterFactory, AdapterDependencies, AdapterMetadata, FactoryValidationResult } from '@debugmcp/shared';
import { GoDebugAdapter } from './go-debug-adapter.js';
import { DebugLanguage } from '@debugmcp/shared';
import { findGoExecutable, findDelveExecutable, getGoVersion, getDelveVersion, checkDelveDapSupport } from './utils/go-utils.js';

export class GoAdapterFactory implements IAdapterFactory {
  createAdapter(dependencies: AdapterDependencies): IDebugAdapter {
    return new GoDebugAdapter(dependencies);
  }

  getMetadata(): AdapterMetadata {
    return {
      language: DebugLanguage.GO,
      displayName: 'Go',
      version: '0.1.0',
      author: 'mcp-debugger team',
      description: 'Debug Go applications using Delve (dlv)',
      documentationUrl: 'https://github.com/debugmcp/mcp-debugger/docs/go',
      minimumDebuggerVersion: '0.17.0',
      fileExtensions: ['.go'],
    };
  }

  async validate(): Promise<FactoryValidationResult> {
    const errors: string[] = [];
    const warnings: string[] = [];

    try {
      const goPath = await findGoExecutable();
      const goVersion = await getGoVersion(goPath) || undefined;
      if (goVersion) {
        const [major, minor] = goVersion.split('.').map(Number);
        if (major < 1 || (major === 1 && minor < 18)) {
          errors.push(`Go 1.18 or higher required. Current version: ${goVersion}`);
        }
      }

      try {
        const dlvPath = await findDelveExecutable();
        const dapCheck = await checkDelveDapSupport(dlvPath);
        if (!dapCheck.supported) {
          errors.push('Delve does not support DAP mode.');
        }
      } catch {
        errors.push('Delve (dlv) not found. Install with: go install github.com/go-delve/delve/cmd/dlv@latest');
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : 'Go executable not found');
    }

    return { valid: errors.length === 0, errors, warnings };
  }
}
```

### 5. Implement `IDebugAdapter`

The adapter is the core component that manages the debugger lifecycle. It extends `EventEmitter` and implements `IDebugAdapter` from `@debugmcp/shared`.

**Key method groups** (see `packages/shared/src/interfaces/debug-adapter.ts` for full interface):

| Category | Methods |
|----------|---------|
| Lifecycle | `initialize()`, `dispose()` |
| State | `getState()`, `isReady()`, `getCurrentThreadId()` |
| Validation | `validateEnvironment()`, `getRequiredDependencies()` |
| Executable | `resolveExecutablePath()`, `getDefaultExecutableName()`, `getExecutableSearchPaths()` |
| Configuration | `buildAdapterCommand()`, `getAdapterModuleName()`, `getAdapterInstallCommand()`, `transformLaunchConfig()` |
| DAP | `sendDapRequest()`, `handleDapEvent()`, `handleDapResponse()` |
| Connection | `connect()`, `disconnect()`, `isConnected()` |
| Error handling | `getInstallationInstructions()`, `getMissingExecutableError()` |
| Features | `supportsFeature()`, `getFeatureRequirements()`, `getCapabilities()` |

**Key patterns** from `packages/adapter-go/src/go-debug-adapter.ts`:

```typescript
import { EventEmitter } from 'events';
import { IDebugAdapter, AdapterState, DebugLanguage, AdapterDependencies } from '@debugmcp/shared';

export class GoDebugAdapter extends EventEmitter implements IDebugAdapter {
  readonly language = DebugLanguage.GO;
  readonly name = 'Go Debug Adapter (Delve)';

  private state: AdapterState = AdapterState.UNINITIALIZED;
  private dependencies: AdapterDependencies;

  constructor(dependencies: AdapterDependencies) {
    super();
    this.dependencies = dependencies;
  }

  async initialize(): Promise<void> {
    this.transitionTo(AdapterState.INITIALIZING);
    const validation = await this.validateEnvironment();
    if (!validation.valid) {
      this.transitionTo(AdapterState.ERROR);
      throw new AdapterError(validation.errors[0]?.message, AdapterErrorCode.ENVIRONMENT_INVALID);
    }
    this.transitionTo(AdapterState.READY);
    this.emit('initialized');
  }

  private transitionTo(newState: AdapterState): void {
    const oldState = this.state;
    this.state = newState;
    this.emit('stateChanged', oldState, newState);
  }

  // ... implement all IDebugAdapter methods
}
```

**State machine**: `UNINITIALIZED` → `INITIALIZING` → `READY` → `CONNECTED` ⇄ `DEBUGGING` → `DISCONNECTED` | `ERROR`

See `packages/adapter-go/src/go-debug-adapter.ts` for the complete implementation.

### 6. Package entry point (`index.ts`)

Based on `packages/adapter-go/src/index.ts`:

```typescript
export { GoDebugAdapter } from './go-debug-adapter.js';
export { GoAdapterFactory } from './go-adapter-factory.js';
export * from './utils/go-utils.js';

import { GoAdapterFactory as _GoAdapterFactory } from './go-adapter-factory.js';

// Convenience default export — NOT used by the mcp-debugger dynamic loader,
// which imports the named {Language}AdapterFactory export only
export default {
  name: 'go',
  factory: _GoAdapterFactory
};
```

The dynamic loader resolves adapters by **named export** — it looks for `<Language>AdapterFactory` in the module's named exports. The default export is not required.

---

## Monorepo Wiring

After creating the package, wire it into the monorepo. A language touches far more than the loader; the Dart/Flutter adapter (issue #790) is the most recent complete example, with the COBOL adapter (issue #759) before it, so the diffs of their PRs are the authoritative list. Every place, in build order:

### 1. Shared model and policy

- `DebugLanguage` enum in `packages/shared/src/models/index.ts`
- The adapter policy (`packages/shared/src/interfaces/adapter-policy-<language>.ts`), exported from `packages/shared/src/index.ts` and wired into `getPolicyForLanguage()` in `adapter-policy-map.ts` — see [Adapter Policy](#adapter-policy)
- The policy file's path added to `languageBranchExempt` in the root `eslint.config.js`. That list names, one by one, the files the `structure/language-branch` rule does not cover, because engine differences belong in a policy. A file is exempt only by being listed, never by its name: until it is, `npm run lint` reports each of its language branches and `npm run structure:check` fails on them

### 2. Server wiring

- **Loader known list** — the `known` array in `src/adapters/adapter-loader.ts` → `listAvailableAdapters()`: `{ name, packageName, description, attach, attachBy }`. `attach` and `attachBy` must mirror `getMetadata().modes` — `tests/unit/adapters/adapter-attach-contract.test.ts` fails when they drift (issue #903)
- **Container preload** — a `tryRegister('<language>', '<Language>AdapterFactory')` call in `src/container/dependencies.ts` (skipped when the language is in `DEBUG_MCP_DISABLE_LANGUAGES`)
- **Language-discovery metadata** — a `case DebugLanguage.<LANGUAGE>` in `buildLanguageMetadata()` in `src/server/language-discovery.ts` (display name, `requiresExecutable`, `defaultExecutable`)
- **Skill content** — the language list and the per-language launch/attach lines in `src/skill-content.ts` (the in-band `instructions` string and the `debugging-workflow` prompt)

### 3. Packaging

- **Root `package.json`** — `"@debugmcp/adapter-<language>": "workspace:*"` under `optionalDependencies`. `optionalDependencies` is a shipping-surface key (`SHIPPING_SURFACE_KEYS` in `scripts/changelog-fragments.mjs`), so the same PR needs a `changelog.d/<issue>.added.md` fragment or the changelog gate fails
- **CLI bundle** — `packages/mcp-debugger/package.json` `devDependencies`, and an entry in `packages/mcp-debugger/src/batteries-included.ts`. An adapter that spawns its own helper process (the .NET bridge, the COBOL shim) also needs a copy step in `packages/mcp-debugger/scripts/bundle-cli.js`
- **Build order** — `scripts/build-packages.cjs` (honours `DEBUG_MCP_DISABLE_LANGUAGES`) and the workspace list in `scripts/prepare-pack.js`
- **Vitest alias** — `resolve.alias` in `vitest.config.ts`, so tests import the package's `src/index.ts`:

  ```typescript
  { find: '@debugmcp/adapter-<language>', replacement: path.resolve(__dirname, './packages/adapter-<language>/src/index.ts') }
  ```

- **Dockerfile** — the `COPY packages/adapter-<language>/package.json` and `tsconfig*.json` lines in the builder stage, the package's directory name in the `scripts/materialize-docker-packages.mjs` list (it copies `package.json` plus whatever the package's own `files` field names, issue #811, so list every runtime asset there), and any toolchain the image should ship (`apt-get install …`)
- `pnpm install` to link the workspace package

### 4. Count assertions and contract tests

Five tests pin the number of languages or enumerate them; each fails until updated:

- `tests/unit/adapters/adapter-loader.test.ts` — the `listAvailableAdapters()` length and the per-adapter `toEqual` block
- `tests/core/unit/session/models.test.ts` — the `Object.values(DebugLanguage)` length
- `tests/e2e/doctor-smoke.test.ts` — the `report.languages` length (runs against the built `dist/`)
- `tests/unit/shared/adapter-policy-contract.test.ts` — the `PINNED` capability table is a deliberate duplicate of what every policy declares; add your language's row on purpose
- `tests/core/unit/session/session-manager-executable-path.test.ts` — the per-language default `executablePath` row (or the "left undefined for the adapter to resolve" list)

### 5. Docs and CI gates

- **Docs count gate** — `node scripts/check-docs.mjs` counts `packages/adapter-*` and fails every tracked Markdown sentence that still states the previous count of languages or language adapters (both the mock-excluded and mock-included readings are accepted); the same script validates relative links. Add `docs/<language>/README.md`, `examples/<language>/` (with its README and `.gitignore`), `skills/debugging/references/<language>.md` plus the row in `skills/debugging/SKILL.md`, and the language rows in the root `README.md`, `docs/README.md`, `docs/diagnostics.md`, `CLAUDE.md`, and the package counts in `AGENTS.md`/`ARCHITECTURE.md`/`CONTRIBUTING.md`
- **Canary leg** — `.github/workflows/canary.yml` runs `scripts/canary-smoke.mjs --lang <language>` per language against the published npm/npx/Docker artifacts; a language whose toolchain is not preinstalled on the runners gets an install step first (`continue-on-error`, so a failed install is reported by the smoke step rather than hidden) — the COBOL leg installs `gnucobol3`/`gnucobol`/`mingw-w64-ucrt-x86_64-gnucobol` that way and then source-launches `examples/cobol/hello.cob` on the npm and Docker channels

---

## Adapter Policy

Every adapter that runs real debug sessions needs an adapter policy. The policy encodes debugger-specific behaviors for the DAP proxy and session manager.

### Creating the policy

File: `packages/shared/src/interfaces/adapter-policy-<language>.ts`

The policy implements the `AdapterPolicy` interface (from `adapter-policy.ts`). Key decisions:

| Setting | What it controls | Example |
|---------|-----------------|---------|
| `childSessionStrategy` | Whether the debugger spawns child DAP sessions | `'none'` for most adapters |
| `defaultStopOnEntry` | Whether to pause at program entry | `false` for Go (Delve quirk) |
| `requiresCommandQueueing` | Whether commands need sequential queueing | `false` for most adapters |
| `exceptionFilters` | Per-mode DAP exception filter IDs (#220) | `{ uncaught: ['uncaught'], all: ['raised','uncaught'] }` for Python |
| `defaultExceptionBreakMode` | Launch-session default when the user didn't pass `breakOnExceptions` (#244) | `'uncaught'` for every adapter with a usable uncaught filter; omit for Ruby |
| `launchTargetKeys` | The launch-config keys that name what the adapter runs; `program` is filled from `scriptPath` only when none is present (#985) | `['program', 'module', 'code']` for Python (debugpy takes exactly one); omit for `program`-only adapters |
| `exceptionFiltersForLaunch(mode, launchConfig)` | A launch-aware answer to a mode's filter ids, read off the transformed launch config, when it differs from the table (#985) | Python: `uncaught` + `module: 'pytest'` → `['uncaught', 'userUnhandled']` (pytest catches test failures); undefined otherwise |

A test-runner preset (`start_debugging { testRunner, testTarget }`, #985) is declared on the factory metadata — `modes.testRunners: ['pytest']` for Python, mirrored in the loader's known list and pinned by `tests/unit/adapters/adapter-attach-contract.test.ts` — and gated by the core (`src/session/launch/test-runner-gate.ts`) before the session changes state. The adapter's `transformLaunchConfig` expands a declared runner into its launch config (`packages/adapter-python/src/test-runners.ts` is the shape: node id, `-x`, plugin opt-outs, the rootdir walk) and lists the two keys in `consumedLaunchKeys`.

See `packages/shared/src/interfaces/adapter-policy-go.ts` for a minimal, clean policy example.

### Wiring the policy (2 locations)

1. **Policy map (required)** — add a `case` for your `DebugLanguage` in `getPolicyForLanguage()` in `packages/shared/src/interfaces/adapter-policy-map.ts`. This is consumed by both the DAP proxy and session manager. (The `else if` command-shape chain in `dap-proxy-worker.ts` `selectAdapterPolicy()` is a legacy fallback; add a branch there only if you must support sessions that arrive without a language field.)

2. **Export** — Add the policy to `packages/shared/src/index.ts` so `adapter-policy-map.ts` can import it.

---

## Testing

### Test location

Tests live at the **project root**, not inside the package:

```
tests/adapters/<language>/
  unit/
    <language>-adapter-factory.test.ts
    <language>-debug-adapter.test.ts
    <language>-utils.test.ts           # if you have utils
  integration/
    <language>-session-smoke.test.ts
```

Adapter policy tests go in: `tests/unit/shared/adapter-policy-<language>.test.ts`

### Unit test pattern

From `tests/adapters/go/unit/go-adapter-factory.test.ts`:

```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import { GoAdapterFactory } from '@debugmcp/adapter-go';

describe('GoAdapterFactory', () => {
  let factory: GoAdapterFactory;

  beforeEach(() => {
    factory = new GoAdapterFactory();
  });

  it('creates an adapter', () => {
    const adapter = factory.createAdapter({
      fileSystem: {} as any,
      logger: {} as any,
      environment: {} as any,
    });
    expect(adapter).toBeDefined();
    expect(adapter.language).toBe('go');
  });

  it('returns correct metadata', () => {
    const meta = factory.getMetadata();
    expect(meta.language).toBe('go');
    expect(meta.displayName).toBe('Go');
    expect(meta.fileExtensions).toContain('.go');
  });
});
```

### Integration smoke test

Verify end-to-end adapter discovery:
1. Build: `npm run build`
2. Call `list_supported_languages` — your language should appear with `installed: true`
3. Call `create_debug_session` with `"language": "<language>"` — should succeed

---

## Dynamic Loading

The `AdapterLoader` (`src/adapters/adapter-loader.ts`) resolves adapters in this order:

1. **Package import**: `import('@debugmcp/adapter-<language>')`
2. **Fallback 1**: `node_modules/@debugmcp/adapter-<language>/dist/index.js`
3. **Fallback 2**: `packages/adapter-<language>/dist/index.js` (monorepo dev)

The loader:
- Converts the language name to a factory class name: capitalize first letter + `AdapterFactory` (e.g., `go` → `GoAdapterFactory`)
- Looks for that class as a **named export** in the loaded module
- Instantiates it with `new FactoryClass()`
- Caches the factory by language name for subsequent requests

---

## Troubleshooting

| Error | Cause | Fix |
|-------|-------|-----|
| `MODULE_NOT_FOUND` / `ERR_MODULE_NOT_FOUND` | Package not installed | `pnpm install` or `npm install @debugmcp/adapter-<language>` |
| `Factory class <Language>AdapterFactory not found` | Export mismatch | Ensure your factory is a **named export**, not just a default export |
| Adapter not in `list_supported_languages` | Not wired | Check: package installed, `exports` correct, `type: "module"` set, dist exists |
| Immediate disconnect on stdio | stdout pollution | Ensure no `console.log` on import/initialize — use the logger instead |

**Debugging dynamic loading**: Set `--log-file <path>` to capture verbose loader logs (don't use `DEBUG=mcp:*` in STDIO mode — console output is silenced to protect JSON-RPC framing).

---

## Performance Tips

- Do minimal work in constructors — defer to `initialize()`
- Cache executable discovery results (see `GoDebugAdapter`'s 1-minute path cache)
- The loader caches factories in-memory — repeated session creation is fast

---

## Checklist

- [ ] Package created under `packages/adapter-<language>/`
- [ ] `IAdapterFactory` implemented with `createAdapter()`, `getMetadata()`, `validate()`
- [ ] `getMetadata().modes` declared (`{ launch, attach: 'none' | 'direct-connect' | 'spawn' }`) and mirrored in the known-adapters list in `src/adapters/adapter-loader.ts` — this drives per-mode availability in `list_supported_languages` and the attach gate (issue #331)
- [ ] For an attach-capable adapter, `modes.attachBy` names the addressing forms `attach_to_process` may use (`'processId'`, `'port'`, `'adapterConfig'` for a debugger URI under `adapterConfig`) and `modes.attachHints` carries a plain-text remedy for each of `processId`/`port` it does not accept — the core refuses the other forms by name before the session changes state (the attach-addressing contract, issue #903); pin the row in `tests/unit/adapters/adapter-attach-contract.test.ts`. Keys the transform consumes without echoing (a `processId` renamed to `pid`, say) go in `consumedAttachKeys`, or the attach warning reports them as ignored
- [ ] `IDebugAdapter` fully implemented
- [ ] `index.ts` exports the named factory class
- [ ] `DebugLanguage` enum updated in `packages/shared/src/models/index.ts`
- [ ] Adapter policy created in `packages/shared/src/interfaces/adapter-policy-<language>.ts`
- [ ] Policy exported from `packages/shared/src/index.ts`
- [ ] Policy `case` added to `getPolicyForLanguage()` in `packages/shared/src/interfaces/adapter-policy-map.ts`
- [ ] Policy file's path added to `languageBranchExempt` in the root `eslint.config.js` (`npm run structure:check` passes)
- [ ] Registered in root `package.json` optionalDependencies, with a `changelog.d/<issue>.added.md` fragment (`optionalDependencies` is a shipping-surface key for the changelog gate)
- [ ] Added to known adapters list in `src/adapters/adapter-loader.ts`; container preload in `src/container/dependencies.ts`; language-discovery metadata in `src/server/language-discovery.ts`; skill content in `src/skill-content.ts`
- [ ] Bundled: `packages/mcp-debugger/package.json` devDependencies and `batteries-included.ts` (plus a `bundle-cli.js` copy step if the adapter spawns a helper process); `scripts/build-packages.cjs`; `scripts/prepare-pack.js`; the Dockerfile COPY/runtime blocks
- [ ] Vitest alias added in `vitest.config.ts`
- [ ] If the package has its own tests under `packages/adapter-<language>/tests/`, `pnpm --filter @debugmcp/adapter-<language> test` passes from the package directory (no package-local vitest config; a package whose tests all live under `tests/adapters/<language>/` has nothing to run there)
- [ ] Adapter count assertions updated in the five tests listed under [Count assertions and contract tests](#4-count-assertions-and-contract-tests)
- [ ] Unit and integration tests written under `tests/adapters/<language>/`
- [ ] The new policy passes `tests/unit/shared/adapter-policy-contract.test.ts` — the cross-policy contract that runs against the real policies via `getPolicyForLanguage`. Its pinned capability table is a deliberate duplicate of what the policies declare, so a new language means editing that table on purpose
- [ ] `pnpm install` run to link workspace
- [ ] `pnpm run lint` clean (`src/**`, `packages/*/src/**`, `scripts/**` and `tools/**` are linted)
- [ ] `pnpm run typecheck:all` clean — `typecheck` (shipped sources, must be zero errors) plus `typecheck:tests` (the per-file ratchet). Both are gated by `.husky/pre-push` and by CI's lint job
- [ ] `tests/typecheck-baseline.json` committed if the ratchet moved. The ratchet fails in *both* directions: a count going up means new type errors to fix; a count going down (or a removed test file) means the baseline is stale — run `pnpm run typecheck:tests:update` and commit the result in the same PR
- [ ] TypeScript builds to `dist/` (ESM)
- [ ] Adapter discovers and loads via `list_supported_languages`
- [ ] No stdout pollution in stdio mode
- [ ] Docs added (`docs/<language>/README.md`, `examples/<language>/`, `skills/debugging/references/<language>.md` + the `SKILL.md` row) and `node scripts/check-docs.mjs` passes — it fails every doc that still states the old language count
- [ ] Canary leg considered in `.github/workflows/canary.yml` (`scripts/canary-smoke.mjs --lang <language>`)
