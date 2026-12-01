import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import react from 'eslint-plugin-react';

/**
 * ESLint 9 扁平配置。
 *
 * 只开真正抓 bug 的规则，不开风格类（格式统一交给 Prettier，
 * 避免两大工具互相打架）：
 *  - react-hooks/rules-of-hooks：Hook 只能在顶层调用（曾抓过条件分支里调 Hook 的隐患）
 *  - react-hooks/exhaustive-deps：useCallback/useEffect 依赖缺失（本项目大量 useCallback，
 *    依赖写错会闭包陈旧值——activatePage 曾因此用过期的 albumsRef）
 *  - no-undef / no-unused-vars：低噪音基础卫生
 */
export default [
  { ignores: ['dist/', 'node_modules/', 'ios/', 'android/', 'coverage/'] },
  {
    files: ['src/**/*.{js,jsx}', 'scripts/**/*.mjs', 'vite.config.js', 'eslint.config.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: { ...globals.browser, ...globals.node, __APP_VERSION__: 'readonly' }
    },
    plugins: { 'react-hooks': reactHooks, react },
    linterOptions: { reportUnusedDisableDirectives: true },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      // 只用这两条「让 no-unused-vars 认识 JSX」，不开任何风格规则
      'react/jsx-uses-vars': 'error',
      'react/jsx-uses-react': 'error'
    }
  }
];
