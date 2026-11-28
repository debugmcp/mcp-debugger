/** Types for `eslint-plugin-structure.mjs`, so its TypeScript tests import a real API. */
import type { ESLint, Rule } from 'eslint';

declare const plugin: ESLint.Plugin & {
  rules: {
    'language-branch': Rule.RuleModule;
  };
};

export default plugin;
