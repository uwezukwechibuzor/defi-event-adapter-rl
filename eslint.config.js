// @ts-check
import tseslint from 'typescript-eslint';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const bigintOnlyMessage = 'BigInt only — see AGENTS.md §2.2';

export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'coverage/**',
      '.vite/**',
      'eslint.config.js',
      'baselines/**',   // model-generated output — not our code
    ],
  },
  {
    files: ['src/**/*.ts'],
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: __dirname,
      },
    },
    rules: {
      'no-restricted-globals': [
        'error',
        { name: 'parseFloat', message: bigintOnlyMessage },
        { name: 'parseInt', message: bigintOnlyMessage },
      ],
      'no-restricted-properties': [
        'error',
        { object: 'Number', property: 'parseFloat', message: bigintOnlyMessage },
        { object: 'Number', property: 'parseInt', message: bigintOnlyMessage },
      ],
      '@typescript-eslint/restrict-template-expressions': [
        'error',
        { allowNumber: true },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.name='Number']",
          message: bigintOnlyMessage,
        },
        {
          selector: "CallExpression[callee.name='parseFloat']",
          message: bigintOnlyMessage,
        },
        {
          selector: "CallExpression[callee.name='parseInt']",
          message: bigintOnlyMessage,
        },
        {
          selector: "MemberExpression[object.name='Math']",
          message: bigintOnlyMessage,
        },
        {
          selector: "CallExpression[callee.property.name='toFixed']",
          message: bigintOnlyMessage,
        },
        {
          selector: 'Literal[raw=/^[0-9][0-9_]*\\.[0-9]/]',
          message: bigintOnlyMessage,
        },
      ],
    },
  },
  {
    files: ['tests/**/*.ts', 'scripts/**/*.ts', 'data/**/*.ts'],
    extends: [tseslint.configs.recommended],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: __dirname,
      },
    },
  },
);
