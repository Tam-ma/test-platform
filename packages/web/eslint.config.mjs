import nextCoreWebVitals from 'eslint-config-next/core-web-vitals';
import nextTypescript from 'eslint-config-next/typescript';

// Next 16 removed `next lint`: the ESLint CLI runs this flat config (`npm run lint`).
const eslintConfig = [
  ...nextCoreWebVitals,
  ...nextTypescript,
  // Findings in code written before the web package had any ESLint config (it ran `next lint`
  // with none). Warnings until fixed, so `npm run lint` fails only on new kinds of problems.
  {
    files: ['**/*.{js,jsx,mjs,ts,tsx,mts,cts}'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-require-imports': 'warn',
      '@typescript-eslint/no-empty-object-type': 'warn',
      'react/no-unescaped-entities': 'warn',
      'react/display-name': 'warn',
      'react-hooks/immutability': 'warn',
      'react-hooks/set-state-in-effect': 'warn',
    },
  },
  { ignores: ['.next/**', 'node_modules/**', 'coverage/**', 'playwright-report/**', 'test-results/**', 'next-env.d.ts'] },
];

export default eslintConfig;
