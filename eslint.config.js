import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettierConfig from 'eslint-config-prettier';

export default tseslint.config(
  // Global ignores
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**'],
  },

  // Base ESLint recommended rules
  eslint.configs.recommended,

  {
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            ':function > AssignmentPattern, :function > :matches(ObjectPattern, ArrayPattern) AssignmentPattern, TSParameterProperty > AssignmentPattern',
          message:
            'Pass the argument explicitly instead of setting a default parameter.',
        },
        {
          selector:
            ':function > Identifier > TSTypeAnnotation > TSBooleanKeyword, TSParameterProperty > Identifier > TSTypeAnnotation > TSBooleanKeyword',
          message: 'Pass boolean flags as named fields of an options object.',
        },
      ],
    },
  },

  // Only TypeScript files belong to the TypeScript project.
  {
    files: ['**/*.ts'],
    extends: [
      ...tseslint.configs.strictTypeChecked,
      ...tseslint.configs.stylisticTypeChecked,
    ],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },

  // Custom rules for all TypeScript files
  {
    files: ['**/*.ts'],
    rules: {
      // Disallow void to suppress floating promises - force explicit handling
      '@typescript-eslint/no-floating-promises': [
        'error',
        { ignoreVoid: false },
      ],

      // Type imports - enforce consistency
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      '@typescript-eslint/consistent-type-exports': [
        'error',
        { fixMixedExportsWithInlineTypeSpecifier: true },
      ],

      // Allow unused vars with underscore prefix
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],

      // NestJS requires empty classes for modules
      '@typescript-eslint/no-extraneous-class': 'off',

      // Disallow console - use NestJS Logger instead
      'no-console': 'error',
    },
  },

  // Relaxed rules for test files
  {
    files: ['**/*.spec.ts', '**/*.e2e-spec.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/unbound-method': 'off',
    },
  },

  // Prettier must be last to override formatting rules
  prettierConfig,
);
