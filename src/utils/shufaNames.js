/**
 * 作品名解析：把「朝代 书家 作品名」这类自由文本拆成结构化字段。
 *
 * 为什么需要单独一层：cnshufa.com 的册页标题格式并不统一，
 *   「北宋 米芾 行书多景楼诗册」      → 规范三段式（509/548）
 *   「张雨 自书杂诗册」              → 只有两段（31 件），朝代要靠书家名录反查
 *   「渤海藏真帖 第八册 …（明刻本）」 → 首段是**帖名**不是书家
 *   「晋王羲之定武兰亭序墨拓本册…」  → 完全没空格（8 件）
 * 硬按空格三段切会把这些全切错，所以这里按「朝代别名 → 书家名录」逐步确认。
 */

/**
 * 朝代别名 → 站点「朝代分组」。
 *
 * 站点名录只用 13 个分组名（先秦/秦汉/魏晋南北朝/隋唐/五代十国/宋辽金/元/明/清/
 * 近现代/待分类/日本/朝鲜），但作品标题里写的是「北宋」「东汉」「唐」这种具体朝代。
 * 不归一化的话这些作品会掉进「两段式」分支、朝代留空（实测 101/548 件）。
 */
export const DYNASTY_ALIASES = {
  先秦: '先秦',
  秦: '秦汉',
  汉: '秦汉',
  西汉: '秦汉',
  东汉: '秦汉',
  秦汉: '秦汉',
  三国: '魏晋南北朝',
  魏: '魏晋南北朝',
  蜀: '魏晋南北朝',
  吴: '魏晋南北朝',
  晋: '魏晋南北朝',
  西晋: '魏晋南北朝',
  东晋: '魏晋南北朝',
  北魏: '魏晋南北朝',
  东魏: '魏晋南北朝',
  西魏: '魏晋南北朝',
  北齐: '魏晋南北朝',
  北周: '魏晋南北朝',
  南朝: '魏晋南北朝',
  齐: '魏晋南北朝',
  梁: '魏晋南北朝',
  陈: '魏晋南北朝',
  南北朝: '魏晋南北朝',
  魏晋南北朝: '魏晋南北朝',
  隋: '隋唐',
  唐: '隋唐',
  初唐: '隋唐',
  盛唐: '隋唐',
  中唐: '隋唐',
  晚唐: '隋唐',
  隋唐: '隋唐',
  五代: '五代十国',
  五代十国: '五代十国',
  宋: '宋辽金',
  北宋: '宋辽金',
  南宋: '宋辽金',
  辽: '宋辽金',
  金: '宋辽金',
  西夏: '宋辽金',
  宋辽金: '宋辽金',
  元: '元',
  明: '明',
  清: '清',
  民国: '近现代',
  近代: '近现代',
  现代: '近现代',
  当代: '近现代',
  近现代: '近现代',
  日本: '日本',
  朝鲜: '朝鲜',
  待分类: '待分类',
};

/** 别名按长度倒序，保证「北宋」先于「北」「宋」被匹配到 */
const ALIAS_ENTRIES = Object.keys(DYNASTY_ALIASES).sort((a, b) => b.length - a.length);

/**
 * 把标题首段的朝代写法归一化成站点分组名。
 * @returns {string} 无法识别时返回 ''
 */
export const canonicalDynasty = (token) => {
  if (!token) return '';
  return DYNASTY_ALIASES[token] || '';
};

/**
 * 解析单条作品名。
 *
 * @param {string} name 原始标题
 * @param {{ dynasties?: Iterable<string>, authors?: Map<string, Set<string>> }} context
 *   dynasties：站点规范朝代集合；authors：书家名 → 其所属朝代集合（用于反查与校验）
 * @returns {{dynasty: string, author: string, title: string}}
 */
export const parseVolName = (name, context = {}) => {
  const raw = String(name || '').trim();
  const fallback = { dynasty: '', author: '', title: raw };
  if (!raw) return fallback;

  const dynastySet = context.dynasties ? new Set(context.dynasties) : null;
  const authorMap = context.authors instanceof Map ? context.authors : null;

  /** 书家名是否可信：名录里有，且（若给了规范集合）其朝代在集合内 */
  const isAuthor = (candidate) => {
    if (!candidate || !authorMap) return false;
    const set = authorMap.get(candidate);
    if (!set || set.size === 0) return false;
    if (!dynastySet) return true;
    return [...set].some((value) => dynastySet.has(value));
  };

  /** 由书家反查朝代；同名书家跨朝代时留空，宁缺勿错 */
  const dynastyOfAuthor = (author) => {
    if (!authorMap) return '';
    const set = authorMap.get(author);
    if (!set || set.size !== 1) return '';
    return [...set][0];
  };

  const tokens = raw.split(/\s+/).filter(Boolean);

  // 三段式：「朝代 书家 作品名」
  if (tokens.length >= 3) {
    const dynasty = canonicalDynasty(tokens[0]);
    // 首段是规范朝代、且后面还有 ≥2 段 → 第二段必然是书家位。
    // 即使名录里查不到也照收（如「清 朱耷 …」——名录里记的是「八大山人」，
    // 别名对不上，但位置是可靠的），这样书家筛选才不至于漏掉整批作品。
    if (dynasty) {
      return { dynasty, author: tokens[1], title: tokens.slice(2).join(' ') };
    }
  }

  // 两段式：「书家 作品名」/「朝代 作品名」/「帖名 分册…」
  if (tokens.length === 2) {
    const [first, second] = tokens;
    if (isAuthor(first)) {
      return { dynasty: dynastyOfAuthor(first), author: first, title: second };
    }
    // 「东魏 元显墓志铭（淮南僖王墓志·民国拓本）」：只有朝代 + 书名，没有书家
    const dynasty = canonicalDynasty(first);
    if (dynasty) {
      return { dynasty, author: '', title: second };
    }
    // 首段既不是朝代也不是书家 → 整条都是标题（例「渤海藏真帖 第八册 …」）
    return fallback;
  }

  if (tokens.length > 2) {
    // 首段既非朝代也非书家 → 整条都是标题
    return fallback;
  }

  // 无空格：「晋王羲之定武兰亭序墨拓本册（徐崇立跋）」这类粘连写法。
  // 必须「朝代别名 + 名录内书家」同时命中才敢拆，否则「元显儁墓志」会被
  // 误当成「元」朝作品（元显儁其实是北魏人）。
  const head = tokens[0];
  for (const alias of ALIAS_ENTRIES) {
    if (!head.startsWith(alias)) continue;
    const rest = head.slice(alias.length);
    if (!rest) continue;
    // 书名可能以书家名开头：找最长的匹配前缀
    for (let end = rest.length - 1; end >= 2; end -= 1) {
      const candidate = rest.slice(0, end);
      if (!isAuthor(candidate)) continue;
      const title = rest.slice(end);
      if (!title) continue;
      return {
        dynasty: DYNASTY_ALIASES[alias],
        author: candidate,
        title,
      };
    }
  }
  return fallback;
};
