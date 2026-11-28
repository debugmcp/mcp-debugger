import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import { fileURLToPath } from "url";
import structure from "./scripts/eslint-plugin-structure.mjs";

const repoRoot = fileURLToPath(new URL(".", import.meta.url));
// The anchors of the structure rules, found by their declarations: the language type, and the
// session's state property with the one module that owns writes to it.
const languageEnum = {
  enumFile: fileURLToPath(new URL("./packages/shared/src/models/index.ts", import.meta.url)),
  enumName: "DebugLanguage"
};
const sessionStore = fileURLToPath(new URL("./src/session/session-store.ts", import.meta.url));
const sessionState = { typeFile: sessionStore, typeName: "ManagedSession", property: "state", ownerFile: sessionStore };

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

  // Structure rules (scripts/eslint-plugin-structure.mjs says exactly what each reports). They
  // read types, so these files are parsed with the program `npm run typecheck` checks. An item
  // that stays carries
  //   // eslint-disable-next-line structure/<rule> -- <reason>
  // and those comments are the ratchet: a stale one is an error here, so removing an item
  // removes its comment. Direct writes to a session's state are reported everywhere here but
  // in the module that owns them (sessionState.ownerFile).
  {
    files: ["src/**/*.ts", "packages/shared/src/**/*.ts"],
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
      "structure/session-state-write": ["error", sessionState],
      "structure/disable-comment": ["error", { languageBranch: languageEnum, sessionStateWrite: sessionState }]
    }
  },

  // Language branches, outside the policy files: those are where engine differences belong.
  {
    files: ["src/**/*.ts", "packages/shared/src/**/*.ts"],
    ignores: [
      "packages/shared/src/interfaces/adapter-policy-*.ts",
      "packages/shared/src/interfaces/*-policy-shared.ts"
    ],
    rules: {
      "structure/language-branch": ["error", languageEnum]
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
