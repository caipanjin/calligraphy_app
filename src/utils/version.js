/**
 * 版本号唯一来源
 *
 * 之前设置页「关于」里把版本写死成 "1.1.0"，发到 1.4.1 之后它还是 1.1.0 ——
 * 用户看到的是过期信息，而这种错不会报错、不会挂测试，只能靠人肉记得改。
 *
 * 现在改成构建时注入：vite.config.js 用 define 把 package.json 的 version
 * 塞进 __APP_VERSION__，开发态也走同一条路径，所以任何环境都不会不同步。
 *
 * @type {string}
 */
// @ts-ignore —— __APP_VERSION__ 由 vite define 注入，tsconfig types 里没有它
export const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';

export default APP_VERSION;
