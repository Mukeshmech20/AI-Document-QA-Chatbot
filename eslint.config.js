import js from '@eslint/js';
import react from 'eslint-plugin-react';
import globals from 'globals';
export default [{ ignores: ['dist/'] }, js.configs.recommended, {
  files: ['**/*.{js,jsx}'], plugins: { react },
  languageOptions: { globals: { ...globals.node, ...globals.browser }, parserOptions: { ecmaFeatures: { jsx: true } } },
  rules: { 'react/jsx-uses-vars': 'error' }
}];
