import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import { fileURLToPath } from "url";
import structure from "./scripts/eslint-plugin-structure.mjs";

const repoRoot = fileURLToPath(new URL(".", import.meta.url));

// The files the language-branch rule does not cover, listed one by one: the adapter policies,
// the registry, and the module the LLDB policies share. Engine differences belong there. A file
// becomes exempt only by being listed here, never by its name; `npm run structure:check` reads
// this list (it is the one copy) and fails on any other source file of the TypeScript program
// under src/ or packages/shared/src/ that lint does not cover with the rule.
export const languageBranchExempt = [
  "packages/shared/src/interfaces/adapter-policy-cobol.ts",
  "packages/shared/src/interfaces/adapter-policy-cpp.ts",
  "packages/shared/src/interfaces/adapter-policy-dart.ts",
  "packages/shared/src/interfaces/adapter-policy-dotnet.ts",
  "packages/shared/src/interfaces/adapter-policy-go.ts",
  "packages/shared/src/interfaces/adapter-policy-java.ts",
  "packages/shared/src/interfaces/adapter-policy-js.ts",
  "packages/shared/src/interfaces/adapter-policy-map.ts",
  "packages/shared/src/interfaces/adapter-policy-mock.ts",
  "packages/shared/src/interfaces/adapter-policy-python.ts",
  "packages/shared/src/interfaces/adapter-policy-ruby.ts",
  "packages/shared/src/interfaces/adapter-policy-rust.ts",
  "packages/shared/src/interfaces/lldb-policy-shared.ts"
];

export default [
  // Global ignores - exclude build artifacts and non-essential files
  {
    ignores: [
      "**/*.d.ts", // Ignore all TypeScript declaration files
      "build/",
      "node_modules/",
      "coverage/",
      "*.log",
      "sessions/",
      
      // Exclude experimental/probe scripts
      "scripts/experiments/**",
      
      // Exclude build artifacts and manual test files
      "tests/manual/build/**",
      "tests/jest-register.js",
      "test-*.js", "test-*.cjs",
      
      // Exclude helper scripts (non-production code)
      "tests/test-utils/helpers/*.cjs",
      "tests/test-utils/helpers/*.js",
      "tests/manual/*.cjs", "tests/manual/*.js", "tests/manual/*.mjs",
      "tests/mcp_debug_test.js"
    ]
  },

  // TypeScript flat recommended config (scoped by typescript-eslint to TS files)
  ...tseslint.configs.recommended,

  // Configure no-unused-vars to ignore variables starting with underscore
  {
    files: ["**/*.ts"],
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          "argsIgnorePattern": "^_",
          "varsIgnorePattern": "^_",
          "caughtErrorsIgnorePattern": "^_"
        }
      ]
    }
  },

  // JavaScript rules (only JS files)
  {
    files: ["**/*.{js,mjs,cjs}"],
    ...js.configs.recommended,
    languageOptions: {
      globals: {
        ...globals.node,
      },
      ecmaVersion: "latest",
      sourceType: "module",
    },
  },

  // Node.js globals for TS/test sources
  {
    files: ["src/**/*.ts", "packages/*/src/**/*.ts", "tests/**/*.ts"],
    languageOptions: {
      globals: {
        ...globals.node,
      },
      
    },
  },

  // Language branches outside the policy files listed above (scripts/eslint-plugin-structure.mjs
  // says exactly what is reported). The rule reads types, so these files are parsed with the
  // program `npm run typecheck` checks. A branch that stays carries, on the line directly above it,
  //   // eslint-disable-next-line structure/language-branch -- <reason>
  // A stale one is an error here. A comment can switch this rule off, so `npm run
  // structure:check` runs it again with inline configuration ignored, and fails on any branch
  // without exactly that comment above it, and on any source file of the TypeScript program
  // under src/ or packages/shared/src/ (the listed files apart) this block does not cover. Both
  // `npm run lint` and the check name this file explicitly, so no nested eslint.config.* is read.
  {
    files: ["src/**/*.ts", "packages/shared/src/**/*.ts"],
    ignores: languageBranchExempt,
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.typecheck.json",
        tsconfigRootDir: repoRoot
      }
    },
    linterOptions: {
      reportUnusedDisableDirectives: "error"
    },
    plugins: { structure },
    rules: {
      "structure/language-branch": ["error", {
        enumFile: fileURLToPath(new URL("./packages/shared/src/models/index.ts", import.meta.url)),
        enumName: "DebugLanguage"
      }]
    }
  },

  // More lenient rules for test files
  {
    files: ["tests/**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": "warn",
      "@typescript-eslint/ban-ts-comment": "warn",
      // Catch unhandled promises - prevents fire-and-forget async calls that silently swallow errors
      "@typescript-eslint/no-floating-promises": "error"
    }
  },
  
  // Very lenient for mock files (they need flexibility)
  {
    files: ["tests/test-utils/mocks/**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unsafe-function-type": "off",
      "@typescript-eslint/ban-ts-comment": "off"
    }
  },
  
  // Script utilities (Node CJS/JS): relax some rules to avoid noise in maintenance scripts
  {
    files: ["scripts/**/*.{js,mjs,cjs}"],
    rules: {
      "no-unused-vars": "off",
      "no-useless-escape": "off",
      "no-useless-assignment": "off",
      "@typescript-eslint/no-unused-vars": "off",
      "@typescript-eslint/no-require-imports": "off"
    }
  },
];
