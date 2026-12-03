import js from '@eslint/js';
import jsdoc from 'eslint-plugin-jsdoc';
import globals from 'globals';

export default [
  { ignores: ['dist/', 'coverage/', 'node_modules/'] },
  js.configs.recommended,
  jsdoc.configs['flat/recommended'],
  {
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.browser },
    },
    rules: {
      'jsdoc/require-jsdoc': ['error', { publicOnly: true }],
      'jsdoc/tag-lines': 'off',
      // Types carry the contract; prose descriptions are optional.
      'jsdoc/require-param-description': 'off',
      'jsdoc/require-returns-description': 'off',
      'jsdoc/require-property-description': 'off',
    },
  },
  {
    // The core must run outside an extension (a static web app imports it).
    files: ['src/core/**/*.js'],
    rules: {
      'no-restricted-globals': [
        'error',
        { name: 'chrome', message: 'src/core must not use extension APIs; pass them in from src/ext.' },
        { name: 'browser', message: 'src/core must not use extension APIs; pass them in from src/ext.' },
      ],
      'no-restricted-properties': [
        'error',
        ...['globalThis', 'self', 'window'].flatMap((object) => [
          { object, property: 'chrome', message: 'src/core must not use extension APIs.' },
          { object, property: 'browser', message: 'src/core must not use extension APIs.' },
        ]),
      ],
    },
  },
  {
    files: ['src/ext/**/*.js', 'ui/**/*.js'],
    languageOptions: { globals: { ...globals.webextensions } },
  },
  {
    files: ['scripts/**/*.js', 'test/**/*.js', '*.config.js'],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    files: ['test/**/*.js'],
    rules: { 'jsdoc/require-jsdoc': 'off' },
  },
];
