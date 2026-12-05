import { sortBoxesByReadingOrder } from './boxEdit.js';

/**
 * 切分结果的本地缓存（IndexedDB）
 *
 * 大图切分需要 2 秒左右，同一张字帖反复打开没必要重算。
 * 缓存键 = 图片内容哈希 + 版面模式（竖排/横排各自一份），
 * 算法版本存在记录里（见 SEGMENT_ALGORITHM_VERSION），不写进键，
 * 这样旧缓存会在重算时被同键覆盖，不会留下一批永不命中的孤儿记录。
 */
export const SEGMENT_STORE = 'segmentations';

/**
 * 切分算法版本。
 *
 * 任何会改变「同一张图切出哪些框」的改动（src/utils/segment.js），
 * 都必须把这里 +1，否则用户装了新版仍会命中旧算法留下的缓存。
 *
 *   v1 = 历史版本：记录里没有 algorithmVersion 字段
 *   v2 = mergeSplitGlyphs 扁部件合并修复之后（含「石」字被切成两字的修复）
 *   v3 = 双联形态下把字距搜索上限放宽到 0.55W（两联不再被拆成 6 列）
 *   v4 = 单列大字特写不再按笔画级字距拆列（两个大字不再被切成 132 个小框）
 *   v5 = 单列大字判据忽略贴边细带（拓片纸边不再被当成第二列，避免切成 124 个小框）
 *   v6 = 单列大字判据合并窄间隙列带（字内投影低谷不再把一列劈成两列）
 *   v7 = 单列大字的字框宽度上限放宽到 0.95W（0.85W 会删光正确框，返回切分失败）
 *   v8 = 多列版式识别笔画级伪字距（正文列 + 印章列不再被拆成 6 列 / 53 个小框）
 *   v9 = 高字带按空白引导切分（行草单字不再被机械等分水平切开）
 *   v10 = 字框水平扩展改用列间空隙限额、左右独立（探出笔画不再被裁；单列大字宽度上限放宽到整幅）
 *   v11 = 检测并零化装裱边框（白纸黑字 + 深色装裱边不再被误反色/边框污染切碎）
 *   v12 = 超长字带按本列真实字距重切（红底双联左联下半不再被五等分穿字）
 *   v13 = 阅读顺序排序的分列步长改用框宽中位数（带题款双联不再把同列字误判成换列而倒序）
 *   v14 = 显式选色时按纸色像素分位框裁铺纸区（照片深色背景/灰阶卡不再混进墨迹）
 *   v15 = 格线行距基准改跟列格同量级（方格字帖不再一格塞两字）+ 空格不过滤 +
 *         格线框按真实墨迹收边 + 二值图 Otsu 退化修复
 *   v16 = 格线检测校验横竖步长同量级（朱丝栏/栏界不再被误判成字格，
 *         整页不再塌成几个跨半页的超长框）
 *   v17 = 投影前擦除规则线（界栏/中缝/装裱线不再变成一列并被等分成上百个幻影框，
 *         字框也不再沿线拉长）+ 碎片过滤基准不再被窄框带偏（断线/淡墨线兜底）
 *   v18 = 拍照倾斜纠偏（倾斜 1° 不再直接 0 框、2° 不再塌成 2 框；
 *         纠偏结果必须让列数变多或框数明显减少才采用，框映射回原图坐标）
 *   v19 = 主内容区检测（照片里的拍摄标板 / 色卡 / 边框这类满宽实心带不再毁掉列带划分，
 *         也不再被切成框）+ 字距虚高护栏（列宽极不均匀时自相关锁到的大周期置 0）+
 *         碎片过滤基准池窄框下限改用 min(图宽 5%, 框宽中位数一半)（小字版式不再被误删）
 *   v20 = 过宽列带按带内深谷补刀拆分（列间距被拍照压缩到 3~5px 的相邻两列不再并成一条
 *         宽带只出 3 个大框：实测 21 字 → 21 框）+ 合并护栏收紧（defaultMerge 增加
 *         「合并后总高 ≤ 1.3 倍列宽」防级联吞列；flatFragmentMerge 总高上限 1.3 → 1.05）
 *   v21 = 黑底帖检测改按暗色列带找主体暗区（藏品照片两侧的拍摄色卡 / 灰阶卡不再把暗色
 *         外接矩形拉到整幅宽，导致黑底白字拓片被判成白底黑字、黑色拓底整片变成墨迹；
 *         实测 45 框/8 列 → 112 框/10 列）+ 支持多块暗区（双联拓片之间的白纸中缝不算墨迹）
 *         + 行范围取最长连续暗行段（底部深色标签条不再被并进内容区）
 */
export const SEGMENT_ALGORITHM_VERSION = 21;

const MANUAL_SUFFIX = ':manual';

/**
 * 切分缓存的键推导（唯一来源：编辑页读写、临摹页读取、重切/还原的删除都调它）。
 *
 * 曾经每个组件各推一份，`ignoreRed` 进 baseKey 后读写两处不一致，手动框写进去
 * 却永远读不回来。键的结构固定为：
 *
 *   base   = `${hash}:${layout}:${grid|free}`
 *   auto   = `${base}:${no-red|all}:${inkStyle}${colorSuffix}`  ← 只给自动结果
 *   manual = `${base}:manual`                                  ← 与 v1.6.0 一致
 *
 * 手动键不含底色/选色/朱红：这些只改变自动切分的输入，不该让用户的手动框
 * 在换底色后“消失”；算法版本也不进键（版本存在记录里，见上方说明）。
 *
 * @param {string} hash 图片内容哈希
 * @param {{layout?:string, hasGrid?:boolean, ignoreRed?:boolean, inkStyle?:string, colorKey?:string}} [settings]
 *   colorKey 是选色器拼好的 `c{r,g,b}_{r,g,b}`（未选满时为空字符串）
 * @returns {{base:string, auto:string, manual:string}}
 */
export const segmentationKeys = (
  hash,
  {
    layout = 'vertical',
    hasGrid = false,
    ignoreRed = false,
    inkStyle = 'auto',
    colorKey = '',
  } = {},
) => {
  const base = `${hash}:${layout}:${hasGrid ? 'grid' : 'free'}`;
  return {
    base,
    auto: `${base}:${ignoreRed ? 'no-red' : 'all'}:${inkStyle}${colorKey ? `:${colorKey}` : ''}`,
    manual: `${base}${MANUAL_SUFFIX}`,
  };
};

/** 该记录是否由当前算法产出（旧记录没有版本字段，一律视为过期） */
export const isCurrentSegmentation = (record) =>
  Boolean(record) && record.algorithmVersion === SEGMENT_ALGORITHM_VERSION;

/**
 * 能否直接复用这条缓存，省掉一次重算。
 *
 * 手动结果是用户亲手确认的最终框，与算法版本无关，永远保留；
 * 自动结果必须严格匹配当前算法版本。
 */
export const canReuseSegmentation = (record, key) => {
  if (!record || !Array.isArray(record.boxes) || record.boxes.length === 0) return false;
  if (String(key).endsWith(MANUAL_SUFFIX)) return true;
  return isCurrentSegmentation(record);
};

const withStore = (db, mode, fn) => {
  if (!db) return null;
  try {
    const transaction = db.transaction(SEGMENT_STORE, mode);
    return fn(transaction.objectStore(SEGMENT_STORE), transaction);
  } catch {
    return null;
  }
};

/**
 * 读缓存时统一按阅读顺序重排，作为最后一道兜底。
 *
 * 早期算法的排序在带题款的双联上会退化成按 x 降序，把左联尾部几个字的
 * 数组顺序弄反（框位置没错，但「下一字」会跳错）。这里顺手修正，
 * 让旧缓存和 :manual 手动结果不必重算也能按正确顺序练习。
 * 排序只改变数组顺序，不改任何框坐标。
 */
export const readSegmentation = (db, key) =>
  new Promise((resolve) => {
    const request = withStore(db, 'readonly', (store) => store.get(key));
    if (!request) {
      resolve(null);
      return;
    }
    request.onsuccess = () => {
      const record = request.result || null;
      if (!record || !Array.isArray(record.boxes) || record.boxes.length === 0) {
        resolve(record);
        return;
      }
      resolve({
        ...record,
        boxes: sortBoxesByReadingOrder(
          record.boxes,
          (record.layout || 'vertical') !== 'horizontal',
        ),
      });
    };
    request.onerror = () => resolve(null);
  });

export const writeSegmentation = (db, key, payload) =>
  new Promise((resolve) => {
    // 注意：必须返回 transaction 本身，而不是 store。
    // 之前误把 store 当成 transaction，导致 oncomplete 永远不触发，
    // 依赖它完成的逻辑（如关闭面板前等待保存）会一直挂起。
    const transaction = withStore(db, 'readwrite', (store, tx) => {
      // 版本号放在最后，调用方无法覆盖：所有写入（含手动结果）都带当前算法版本。
      store.put({
        id: key,
        ...payload,
        algorithmVersion: SEGMENT_ALGORITHM_VERSION,
        savedAt: Date.now(),
      });
      return tx;
    });
    if (!transaction || typeof transaction.addEventListener !== 'function') {
      resolve(false);
      return;
    }
    transaction.oncomplete = () => resolve(true);
    transaction.onerror = () => resolve(false);
    transaction.onabort = () => resolve(false);
  });

/**
 * 字帖级设置（版面模式 / 是否带格子线）
 *
 * 这些是「用户对这张字帖的判断」，与切分结果分开存：
 * 下次打开同一张字帖时能恢复上次的选择。
 */
export const SETTINGS_STORE = 'segmentationSettings';

const withSettingsStore = (db, mode, fn) => {
  if (!db || !db.objectStoreNames.contains(SETTINGS_STORE)) return null;
  try {
    const transaction = db.transaction(SETTINGS_STORE, mode);
    return fn(transaction.objectStore(SETTINGS_STORE), transaction);
  } catch {
    return null;
  }
};

export const readSettings = (db, key) =>
  new Promise((resolve) => {
    const request = withSettingsStore(db, 'readonly', (store) => store.get(key));
    if (!request) {
      resolve(null);
      return;
    }
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => resolve(null);
  });

export const writeSettings = (db, key, payload) =>
  new Promise((resolve) => {
    // 与 writeSegmentation 相同的坑：必须返回 transaction，
    // 返回 store 会让 oncomplete 永远不触发、Promise 永不 resolve。
    const transaction = withSettingsStore(db, 'readwrite', (store, tx) => {
      store.put({ id: key, ...payload, savedAt: Date.now() });
      return tx;
    });
    if (!transaction || typeof transaction.addEventListener !== 'function') {
      resolve(false);
      return;
    }
    transaction.oncomplete = () => resolve(true);
    transaction.onerror = () => resolve(false);
    transaction.onabort = () => resolve(false);
  });

/** 删除单条缓存 */
export const deleteSegmentation = (db, key) =>
  new Promise((resolve) => {
    const request = withStore(db, 'readwrite', (store) => store.delete(key));
    if (!request) {
      resolve(false);
      return;
    }
    request.onsuccess = () => resolve(true);
    request.onerror = () => resolve(false);
  });

/**
 * 删除某张图片的全部记录：切分缓存（含手动结果）+ 字帖设置
 *
 * 注意：getAllKeys 是异步的，必须等它在事务内完成删除后，事务才会提交，
 * 因此 resolve 要挂在 transaction.oncomplete 上。
 */
export const deleteSegmentationByPrefix = (db, prefix) =>
  new Promise((resolve) => {
    if (!db || !prefix) {
      resolve(false);
      return;
    }

    const storeNames = [];
    if (db.objectStoreNames.contains(SEGMENT_STORE)) storeNames.push(SEGMENT_STORE);
    if (db.objectStoreNames.contains(SETTINGS_STORE)) storeNames.push(SETTINGS_STORE);
    if (storeNames.length === 0) {
      resolve(false);
      return;
    }

    let transaction;
    try {
      transaction = db.transaction(storeNames, 'readwrite');
    } catch {
      resolve(false);
      return;
    }

    transaction.oncomplete = () => resolve(true);
    transaction.onerror = () => resolve(false);
    transaction.onabort = () => resolve(false);

    storeNames.forEach((name) => {
      const store = transaction.objectStore(name);
      const keysRequest = store.getAllKeys();
      keysRequest.onsuccess = () => {
        keysRequest.result
          .filter((key) => String(key).startsWith(prefix))
          .forEach((key) => store.delete(key));
      };
    });
  });

/** 清空所有切分缓存 */
export const clearSegmentations = (db) =>
  new Promise((resolve) => {
    if (!db) {
      resolve(false);
      return;
    }

    const storeNames = [];
    if (db.objectStoreNames.contains(SEGMENT_STORE)) storeNames.push(SEGMENT_STORE);
    if (db.objectStoreNames.contains(SETTINGS_STORE)) storeNames.push(SETTINGS_STORE);
    if (storeNames.length === 0) {
      resolve(false);
      return;
    }

    let transaction;
    try {
      transaction = db.transaction(storeNames, 'readwrite');
    } catch {
      resolve(false);
      return;
    }

    transaction.oncomplete = () => resolve(true);
    transaction.onerror = () => resolve(false);
    transaction.onabort = () => resolve(false);

    storeNames.forEach((name) => {
      transaction.objectStore(name).clear();
    });
  });
