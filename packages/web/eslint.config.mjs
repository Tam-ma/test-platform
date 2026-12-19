import nextCoreWebVitals from 'eslint-config-next/core-web-vitals';
import nextTypescript from 'eslint-config-next/typescript';

// Next 16 removed `next lint`: `npm run lint` runs the ESLint CLI on this flat config (it replaces
// .eslintrc.cjs, which ESLint 9 no longer reads).
const eslintConfig = [
  ...nextCoreWebVitals,
  ...nextTypescript,
  // Findings in existing code: warnings until they are fixed. The first three carry over from
  // .eslintrc.cjs; the react-hooks ones are new in eslint-plugin-react-hooks 7.
  {
    files: ['**/*.{js,jsx,mjs,ts,tsx,mts,cts}'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      'react/no-unescaped-entities': 'warn',
      '@typescript-eslint/no-empty-object-type': 'warn',
      'react/display-name': 'warn',
      'react-hooks/immutability': 'warn',
      'react-hooks/set-state-in-effect': 'warn',
    },
  },
  // CommonJS config files (next.config.js, jest.config.js, postcss.config.js) use require().
  { files: ['*.config.js', 'jest.setup.js'], rules: { '@typescript-eslint/no-require-imports': 'off' } },
  { ignores: ['coverage/**', 'playwright-report/**', 'test-results/**'] },
];

export default eslintConfig;
