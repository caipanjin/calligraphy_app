/**
 * 精选书家（按书法史地位排序，非按站内作品数）
 *
 * 为什么需要这份名单：书家名录有 2671 位，按站点原始顺序（朝代 + 拼音）列出时，
 * 前 60 位里挤满了只有 1 件作品的冷门人物（天球、之芑、仇绋、堂溪协…）和「佚名」，
 * 而颜真卿、柳公权、欧阳询这些必学的人反而排在几百位之后。
 *
 * 名单顺序参考书法史通行叙述（秦篆→汉隶→魏晋→唐→宋→元→明清→近现代），
 * 同代内按影响力与取法价值排列。**只收站内确有书家页的人**，
 * 全部 slug 已与 src/data/shufaAuthors.js 校验过，60 位无一落空。
 *
 * 注意：
 *   - 王铎站内归在「明」，弘一归在「清」，与常见断代不同，这里以站内为准，
 *     否则按名单去查会查不到（slug 是唯一依据，朝代只是展示用的补充信息）。
 *   - 「八大山人」「宋徽宗」用的是站内条目名，不是「朱耷」「赵佶」。
 *     赵佶确实另有一条（zhao-ji-2，仅 1 件），用「宋徽宗」（56 件）才对。
 *   - 王僧虔、程邈、管道升、王冕等名家站内没有书家页，不能进名单。
 */
import { SHUFA_AUTHORS } from './shufaAuthors.js';

export const FEATURED_AUTHOR_SLUGS = [
  // 秦汉：篆隶源头
  'li-si',
  'cai-yong',
  'cui-yuan',
  // 魏晋南北朝：楷行草的成型
  'zhang-zhi',
  'zhong-yao',
  'suo-jing',
  'lu-ji',
  'wang-xi-zhi',
  'wang-xian-zhi',
  'wang-xun',
  'xie-an',
  'huang-xiang',
  'zheng-dao-zhao',
  // 隋唐：法度与狂草
  'zhi-yong',
  'yu-shi-nan',
  'ou-yang-xun',
  'chu-sui-liang',
  'sun-guo-ting',
  'li-yong',
  'zhang-xu',
  'huai-su',
  'yan-zhen-qing',
  'liu-gong-quan',
  'li-yang-bing',
  // 五代：唐宋之间的桥梁
  'yang-ning-shi',
  // 宋：尚意
  'li-jian-zhong',
  'cai-xiang',
  'su-shi',
  'huang-ting-jian',
  'mi-fu',
  'xue-shao-peng',
  'song-hui-zong',
  'lu-you',
  // 元：复古
  'zhao-meng-fu',
  'xian-yu-shu',
  'deng-wen-yuan',
  'kang-li-nao-nao',
  'yang-wei-zhen',
  // 明：吴门与晚明
  'wen-zheng-ming',
  'zhu-yun-ming',
  'wang-chong',
  'chen-chun',
  'xu-wei',
  'dong-qi-chang',
  'zhang-rui-tu',
  'huang-dao-zhou',
  'wang-duo',
  // 清：碑学
  'fu-shan',
  'ba-da-shan-ren',
  'jin-nong',
  'liu-yong',
  'deng-shi-ru',
  'yi-bing-shou',
  'he-shao-ji',
  'wu-chang-shuo',
  'hong-yi',
  // 近现代
  'shen-yin-mo',
  'yu-you-ren',
  'qi-bai-shi',
  'qi-gong',
];

/**
 * 把 slug 名单映射成书家条目 [朝代, 名, slug, 件数]
 *
 * 找不到的 slug 直接跳过——名录随站点更新时个别书家可能消失，
 * 这时应该少显示一位，而不是让整个列表崩掉。
 */
export const pickFeaturedAuthors = (authors) => {
  const list = Array.isArray(authors) ? authors : [];
  const bySlug = new Map(list.map((item) => [item[2], item]));
  return FEATURED_AUTHOR_SLUGS.map((slug) => bySlug.get(slug)).filter(Boolean);
};

/** 精选书家条目（模块加载时算一次，供 UI 直接使用） */
export const FEATURED_AUTHORS = pickFeaturedAuthors(SHUFA_AUTHORS);
