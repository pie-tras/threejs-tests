import { globalIgnores } from 'eslint/config'
import {
  configureVueProject,
  defineConfigWithVueTs,
  vueTsConfigs,
} from '@vue/eslint-config-typescript'
import pluginVue from 'eslint-plugin-vue'
import pluginOxlint from 'eslint-plugin-oxlint'
import skipFormatting from 'eslint-config-prettier/flat'
import globals from 'globals'

/*
 * Lint policy: as close to Rust's guarantees as TypeScript can reasonably enforce.
 *
 *   Rust                          here
 *   ──────────────────────────    ─────────────────────────────────────────────────
 *   exhaustive `match`            switch-exhaustiveness-check (no `default` escape
 *                                 hatch for unions; `default` required otherwise)
 *   no truthiness, only bool      strict-boolean-expressions (no numbers / strings
 *                                 in conditions: `if (count)` misses 0)
 *   Option<T> must be handled     strict null checks + noUncheckedIndexedAccess
 *                                 (tsconfig) + no-unnecessary-condition
 *   `.unwrap()` is explicit       non-null `x!` banned; only `arr[i]!` allowed — the
 *                                 equivalent of Rust's panicking index, an explicit
 *                                 in-bounds assertion
 *   no `unsafe` without reason    no-explicit-any, no-unsafe-* (strictTypeChecked)
 *   must use Result / Future      no-floating-promises, no-misused-promises
 *   only Error types are thrown   only-throw-error, prefer-promise-reject-errors
 *   immutable by default          prefer-const, prefer-readonly, no-param-reassign
 *   fn signatures are explicit    explicit return types on named functions; closures
 *                                 passed as arguments are inferred (like Rust closures)
 *
 * Type-aware rules come from typescript-eslint's strictTypeChecked +
 * stylisticTypeChecked; @vue/eslint-config-typescript wires the type-aware parser
 * for .vue files (projectService) so the same rules apply inside <script setup>.
 */

configureVueProject({ scriptLangs: ['ts'] })

export default defineConfigWithVueTs(
  {
    name: 'app/files-to-lint',
    files: ['**/*.{vue,ts,mts,tsx}'],
  },

  globalIgnores(['**/dist/**', '**/dist-ssr/**', '**/coverage/**', 'public/basis/**']),

  {
    name: 'app/linter-options',
    // A disable comment that no longer suppresses anything is itself an error.
    linterOptions: { reportUnusedDisableDirectives: 'error' },
  },

  ...pluginVue.configs['flat/recommended'],
  vueTsConfigs.strictTypeChecked,
  vueTsConfigs.stylisticTypeChecked,

  // Globals per environment: app code runs in the browser, config files in Node.
  // (Mixing them would let `process` / `Buffer` slip into browser code unnoticed.)
  {
    name: 'app/globals-browser',
    files: ['src/**'],
    languageOptions: { globals: globals.browser },
  },
  {
    name: 'app/globals-node',
    files: ['*.config.*'],
    languageOptions: { globals: globals.node },
  },

  {
    name: 'app/rust-like',
    rules: {
      // --- Explicit signatures ----------------------------------------------------
      // Named functions / methods declare return types; callbacks whose type comes
      // from context (map, watch, computed, event handlers) are inferred.
      '@typescript-eslint/explicit-function-return-type': [
        'error',
        {
          allowExpressions: true,
          allowTypedFunctionExpressions: true,
          allowHigherOrderFunctions: true,
          allowDirectConstAssertionInArrowFunctions: true,
        },
      ],
      // `public` is the default; only non-public members need a modifier.
      '@typescript-eslint/explicit-member-accessibility': ['error', { accessibility: 'no-public' }],

      // --- Exhaustiveness / no truthiness -----------------------------------------
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        {
          considerDefaultExhaustiveForUnions: false,
          allowDefaultCaseForExhaustiveSwitch: false,
          requireDefaultForNonUnion: true,
        },
      ],
      '@typescript-eslint/strict-boolean-expressions': [
        'error',
        { allowString: false, allowNumber: false, allowNullableObject: true },
      ],

      // --- Option / unwrap ----------------------------------------------------------
      // `x!` (unwrap without a check) is banned. `arr[i]!` stays allowed: with
      // noUncheckedIndexedAccess every index is `T | undefined`, and asserting an
      // in-bounds index in a numeric loop is the same contract as Rust's `v[i]`.
      '@typescript-eslint/no-non-null-assertion': 'off',
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'TSNonNullExpression:not([expression.type="MemberExpression"][expression.computed=true])',
          message:
            'Non-null assertion (`x!`) unwraps without a check. Narrow with a condition, use `??`, or throw a descriptive error. (`arr[i]!` index assertions are allowed.)',
        },
      ],
      '@typescript-eslint/consistent-type-assertions': [
        'error',
        { assertionStyle: 'as', objectLiteralTypeAssertions: 'never' },
      ],

      // --- Async / errors -----------------------------------------------------------
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { attributes: false } }, // async handlers in Vue templates
      ],

      // --- Immutability ---------------------------------------------------------------
      '@typescript-eslint/prefer-readonly': 'error',
      'no-param-reassign': ['error', { props: false }],
      'prefer-const': 'error',
      'no-var': 'error',

      // --- Hygiene --------------------------------------------------------------------
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrors: 'all',
          caughtErrorsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      // Numbers in template strings are fine (Rust's format! takes them too).
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      // `() => (x.value = y)` style arrow shorthands are idiomatic in Vue handlers.
      '@typescript-eslint/no-confusing-void-expression': ['error', { ignoreArrowShorthand: true }],
      eqeqeq: ['error', 'always'],
      'no-implicit-coercion': 'error',
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      'no-debugger': 'error',
    },
  },

  {
    name: 'app/vue',
    files: ['**/*.vue'],
    rules: {
      'vue/block-lang': ['error', { script: { lang: 'ts' } }],
      'vue/component-api-style': ['error', ['script-setup']],
      'vue/define-props-declaration': ['error', 'type-based'],
      'vue/define-emits-declaration': ['error', 'type-based'],
      'vue/require-explicit-emits': 'error',
      'vue/require-typed-ref': 'error',
      'vue/no-unused-emit-declarations': 'error',
      'vue/no-unused-refs': 'error',
      'vue/no-ref-object-reactivity-loss': 'error',
      'vue/no-required-prop-with-default': 'error',
      'vue/prefer-use-template-ref': 'error',
      // COSMOS (7.5+) rejects inline JavaScript in templates such as
      // `@click="open = !open"` or `@click="remove(item.key)"`. Handlers must be
      // references to script functions; per-item handlers belong in a child
      // component that has the item as a prop.
      'vue/no-restricted-syntax': [
        'error',
        {
          // v-on value that is a statement (`x = 1`, `f(a)`) or a function literal.
          selector:
            "VAttribute[directive=true][key.name.name='on'] > VExpressionContainer > :matches(VOnExpression, ArrowFunctionExpression, FunctionExpression)",
          message:
            'Inline JavaScript in event handlers is rejected by COSMOS. Bind a script function (`@click="togglePanel"`); for per-item actions use a child component.',
        },
      ],
      // An optional typed prop (`x?: T`) already means `T | undefined` — Option<T>.
      // Requiring a default for it only adds `x: undefined` boilerplate.
      'vue/require-default-prop': 'off',
      'vue/multi-word-component-names': 'off',
    },
  },

  ...pluginOxlint.buildFromOxlintConfigFile('.oxlintrc.json'),

  // Formatting is Prettier's job (`npm run format`); this only disables clashing rules.
  skipFormatting,
)
