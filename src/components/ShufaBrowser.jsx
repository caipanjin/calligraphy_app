import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FaTimes,
  FaSearch,
  FaChevronLeft,
  FaCheck,
  FaDownload,
  FaExclamationTriangle,
  FaBookOpen,
  FaUser,
  FaLink,
  FaLayerGroup
} from 'react-icons/fa';
import { SHUFA_VOLS, SHUFA_DYNASTIES } from '../data/shufaCatalog';
import { SHUFA_AUTHORS } from '../data/shufaAuthors';
import {
  SHUFA_REFERER,
  SHUFA_PAGE_HEADERS,
  SHUFA_SITE,
  authorPageUrl,
  buildPages,
  coverUrl,
  isShufaUrl,
  pageImageUrl,
  pageThumbUrl,
  parseAuthorVols,
  parsePanoHtml,
  parseVolHtml,
  pickShufaUrl,
  searchAuthors,
  searchVols,
  volPageUrl
} from '../utils/cnshufa';
import { fetchImageAsDataUrl, fetchText, isWeb, toDevProxyUrl } from '../utils/httpClient';

/** 单次渲染的作品条数（548 件全渲染会让低端机掉帧） */
const PAGE_SIZE = 36;

const volCache = new Map(); // slug → {id,name,pages}
const authorVolCache = new Map(); // authorSlug → cards[]

/**
 * 图片 URL → 可显示的 src（原生端是 dataURL）。
 *
 * 必须限量：原生端每张缩略图的 dataURL 约 30KB，一本 882 页的册页全缓存下来
 * 就是 20MB+ 的常驻内存，iOS 会直接 jetsam 掉 WebView。
 */
const displaySrcCache = new Map();
const DISPLAY_CACHE_MAX = 60;

const cacheDisplaySrc = (url, src) => {
  displaySrcCache.set(url, src);
  // Map 保持插入顺序，超量时淘汰最早的那条
  while (displaySrcCache.size > DISPLAY_CACHE_MAX) {
    const oldest = displaySrcCache.keys().next().value;
    displaySrcCache.delete(oldest);
  }
};

/**
 * 字帖库浏览器
 *
 * 数据源 cnshufa.com：
 *   1. 内置册页目录（548 件，离线，见 src/data/shufaCatalog.js）
 *   2. 书家页「册页作品」区（在线，与目录互补，覆盖王羲之等大批量书家）
 *   3. 直接粘贴作品链接
 *
 * 图片有 Referer 白名单且无 CORS 头：
 *   Web  → 走 vite 代理 /shufa-img（见 vite.config.js），可直接给 <img src>
 *   原生 → CapacitorHttp 带 Referer 取 base64，再给 <img src>
 */
const ShufaBrowser = ({ onImport, onClose, initialUrl = '', maxPages = 30 }) => {
  const [tab, setTab] = useState(initialUrl ? 'link' : 'catalog'); // catalog | author | link
  const [query, setQuery] = useState('');
  const [dynasty, setDynasty] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);

  const [detail, setDetail] = useState(null); // {slug, id, name, pages[], pageCount}
  const [detailStatus, setDetailStatus] = useState('idle'); // idle | loading | error
  const [detailError, setDetailError] = useState('');
  const [selected, setSelected] = useState(() => new Set());

  const [authorQuery, setAuthorQuery] = useState('');
  const [activeAuthor, setActiveAuthor] = useState(null); // [dynasty, name, slug, count]
  const [authorVols, setAuthorVols] = useState([]);
  const [authorStatus, setAuthorStatus] = useState('idle');

  const [linkInput, setLinkInput] = useState(initialUrl);
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const cancelledRef = useRef(false);

  useEffect(() => () => { cancelledRef.current = true; }, []);

  /* ---------------- 目录 ---------------- */

  const filtered = useMemo(
    () => searchVols(SHUFA_VOLS, { query, dynasty }),
    [query, dynasty]
  );
  const visible = useMemo(() => filtered.slice(0, limit), [filtered, limit]);

  useEffect(() => { setLimit(PAGE_SIZE); }, [query, dynasty]);

  const authorMatches = useMemo(
    () => searchAuthors(SHUFA_AUTHORS, authorQuery).slice(0, 60),
    [authorQuery]
  );

  /* ---------------- 作品详情 ---------------- */

  /** 默认选中前 maxPages 页（超过单本上限时只选能装下的部分） */
  const selectDefault = useCallback(
    (count) => {
      const limitCount = Math.min(count, maxPages);
      setSelected(new Set(Array.from({ length: limitCount }, (_, i) => i)));
    },
    [maxPages]
  );

  /**
   * 打开一个册页。
   *
   * 内置目录里已经有 id 与页数，而页文件名规律是确定的（p01.jpg、p100.jpg），
   * 所以**不需要抓作品页**就能列出全部页——目录路径完全离线可用。
   * 只有「粘贴链接」进来的陌生作品才需要抓页面读 window.VOL。
   */
  const openVol = useCallback(
    (vol) => {
      const cached = volCache.get(vol.slug);
      const pages = cached ? cached.pages : buildPages(vol.id, vol.pages);
      setSelected(new Set());
      setErrorMessage('');
      setDetail({
        slug: vol.slug,
        id: vol.id,
        name: vol.name,
        pages,
        pageCount: pages.length
      });
      selectDefault(pages.length);
      setDetailStatus('done');
    },
    [selectDefault]
  );

  const openVolBySlug = useCallback(
    async (slug) => {
      const known = SHUFA_VOLS.find((vol) => vol.slug === slug);
      if (known) {
        openVol(known);
        return;
      }
      setSelected(new Set());
      setErrorMessage('');
      setDetail({ slug, id: '', name: '', pages: [], pageCount: 0 });
      setDetailStatus('loading');
      try {
        const { text } = await fetchText(volPageUrl(slug), {
          timeoutMs: 25000,
          headers: SHUFA_PAGE_HEADERS
        });
        const parsed = parseVolHtml(text);
        if (!parsed) {
          const pano = parsePanoHtml(text);
          setDetailError(
            pano
              ? '这是长卷（整幅平铺），暂不支持导入，请换「册页」类作品。'
              : '没找到册页数据，请确认链接指向的是册页作品。'
          );
          setDetailStatus('error');
          return;
        }
        volCache.set(slug, parsed);
        setDetail({
          slug,
          id: parsed.id,
          name: parsed.name,
          pages: parsed.pages,
          pageCount: parsed.pages.length
        });
        selectDefault(parsed.pages.length);
        setDetailStatus('done');
      } catch (error) {
        setDetailError('网络请求失败，请检查网络后重试。');
        setDetailStatus('error');
      }
    },
    [openVol, selectDefault]
  );

  const openAuthor = useCallback(async (author) => {
    const slug = author[2];
    setActiveAuthor(author);
    setErrorMessage('');
    const cached = authorVolCache.get(slug);
    if (cached) {
      setAuthorVols(cached);
      setAuthorStatus('done');
      return;
    }
    setAuthorVols([]);
    setAuthorStatus('loading');
    try {
      const { text } = await fetchText(authorPageUrl(slug), {
        timeoutMs: 25000,
        headers: SHUFA_PAGE_HEADERS
      });
      const cards = parseAuthorVols(text);
      authorVolCache.set(slug, cards);
      if (cancelledRef.current) return;
      setAuthorVols(cards);
      setAuthorStatus('done');
    } catch (error) {
      if (cancelledRef.current) return;
      setAuthorStatus('error');
    }
  }, []);

  const toggle = (index) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else if (next.size >= maxPages) {
        setErrorMessage(`一本字帖最多 ${maxPages} 页，请先取消一些页`);
        return prev;
      } else next.add(index);
      setErrorMessage('');
      return next;
    });
  };

  /* ---------------- 导入 ---------------- */

  const handleImport = useCallback(async () => {
    if (!detail || selected.size === 0) return;
    const indexes = [...selected].sort((a, b) => a - b);
    setImporting(true);
    setErrorMessage('');
    const items = [];
    let failed = 0;
    try {
      for (let i = 0; i < indexes.length; i += 1) {
        const index = indexes[i];
        const page = detail.pages[index];
        setProgress(`下载第 ${i + 1}/${indexes.length} 页…`);
        try {
          const dataUrl = await fetchImageAsDataUrl(pageImageUrl(detail.id, page.img), {
            timeoutMs: 30000,
            referer: SHUFA_REFERER
          });
          items.push({ url: dataUrl, source: pageImageUrl(detail.id, page.img) });
        } catch (error) {
          failed += 1;
        }
        if (cancelledRef.current) return;
      }
      if (items.length === 0) {
        setErrorMessage('所有页都下载失败，请检查网络后重试。');
        return;
      }
      await onImport(items, { title: detail.name, skipped: failed });
    } finally {
      if (!cancelledRef.current) {
        setImporting(false);
        setProgress('');
      }
    }
  }, [detail, selected, onImport]);

  const handleLinkGo = useCallback(() => {
    const url = pickShufaUrl(linkInput) || linkInput.trim();
    if (!url) {
      setErrorMessage('请粘贴作品页链接');
      return;
    }
    if (!isShufaUrl(url)) {
      setErrorMessage('请粘贴 cnshufa.com 的作品页链接');
      return;
    }
    const match = /\/zuopin\/([A-Za-z0-9._-]+)\.html/.exec(url);
    if (!match) {
      setErrorMessage('链接格式不对，应形如 cnshufa.com/zuopin/xxx.html');
      return;
    }
    setErrorMessage('');
    openVolBySlug(match[1]);
  }, [linkInput, openVolBySlug]);

  const handlePaste = useCallback(async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) setLinkInput(pickShufaUrl(text) || text.trim());
    } catch (error) {
      setErrorMessage('无法读取剪贴板，请手动粘贴');
    }
  }, []);

  /**
   * 深链进来的作品链接：直接打开，不要只填进输入框让用户再点一次。
   * 用户是从别处点链接过来的，意图已经很明确。
   */
  const autoOpenedRef = useRef('');
  useEffect(() => {
    if (!initialUrl || autoOpenedRef.current === initialUrl) return undefined;
    const match = /\/zuopin\/([A-Za-z0-9._-]+)\.html/.exec(initialUrl);
    if (!match) return undefined;
    autoOpenedRef.current = initialUrl;
    openVolBySlug(match[1]);
    return undefined;
  }, [initialUrl, openVolBySlug]);

  /* ---------------- 渲染 ---------------- */

  const showDetail = Boolean(detail);
  const overLimit = detail && detail.pageCount > maxPages;

  return (
    <>
      <div className="sheet-backdrop" onClick={importing ? undefined : onClose} />
      <div className="sheet sheet--tall" role="dialog" aria-label="字帖库">
        <header className="sheet__header">
          {showDetail ? (
            <button
              className="icon-btn"
              onClick={() => {
                setDetail(null);
                setDetailStatus('idle');
                setSelected(new Set());
                setErrorMessage('');
              }}
              aria-label="返回"
            >
              <FaChevronLeft size={14} />
            </button>
          ) : (
            <span className="sheet__icon"><FaBookOpen size={15} /></span>
          )}
          <h2 className="sheet__title">
            {showDetail ? (detail.name || '作品详情') : '字帖库'}
          </h2>
          <button className="icon-btn" onClick={onClose} aria-label="关闭" disabled={importing}>
            <FaTimes size={15} />
          </button>
        </header>

        {!showDetail && (
          <div className="shufa-tabs">
            <button
              className={`shufa-tab${tab === 'catalog' ? ' shufa-tab--active' : ''}`}
              onClick={() => setTab('catalog')}
            >
              <FaLayerGroup size={12} /> 册页目录
            </button>
            <button
              className={`shufa-tab${tab === 'author' ? ' shufa-tab--active' : ''}`}
              onClick={() => setTab('author')}
            >
              <FaUser size={12} /> 按书家
            </button>
            <button
              className={`shufa-tab${tab === 'link' ? ' shufa-tab--active' : ''}`}
              onClick={() => setTab('link')}
            >
              <FaLink size={12} /> 粘贴链接
            </button>
          </div>
        )}

        <div className="sheet__body">
          {/* ---------- 目录 ---------- */}
          {!showDetail && tab === 'catalog' && (
            <>
              <div className="import-url-row">
                <div className="import-url-input">
                  <FaSearch size={13} />
                  <input
                    type="text"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="搜索作品、书家，如「兰亭」「米芾」"
                    spellCheck={false}
                  />
                </div>
              </div>

              <div className="shufa-chips">
                <button
                  className={`chip${dynasty === '' ? ' chip--active' : ''}`}
                  onClick={() => setDynasty('')}
                >
                  全部
                </button>
                {SHUFA_DYNASTIES.filter((name) => name !== '待分类').map((name) => (
                  <button
                    key={name}
                    className={`chip${dynasty === name ? ' chip--active' : ''}`}
                    onClick={() => setDynasty(dynasty === name ? '' : name)}
                  >
                    {name}
                  </button>
                ))}
              </div>

              {filtered.length === 0 ? (
                <div className="sheet-empty">
                  <FaSearch />
                  <span>没有匹配的册页，换个关键词试试</span>
                </div>
              ) : (
                <>
                  <div className="shufa-count">共 {filtered.length} 件册页</div>
                  <div className="shufa-grid">
                    {visible.map((vol) => (
                      <button
                        key={vol.id}
                        className="shufa-card"
                        onClick={() => openVol(vol)}
                      >
                        <span className="shufa-card__cover">
                          <ShufaImage url={coverUrl(vol.id)} alt="" />
                          <span className="shufa-card__pages">{vol.pages} 页</span>
                        </span>
                        <span className="shufa-card__name">{vol.title || vol.name}</span>
                        <span className="shufa-card__meta">
                          {[vol.dynasty, vol.author].filter(Boolean).join(' · ')}
                        </span>
                      </button>
                    ))}
                  </div>
                  {filtered.length > visible.length && (
                    <button
                      className="btn btn--ghost btn--block shufa-more"
                      onClick={() => setLimit((value) => value + PAGE_SIZE)}
                    >
                      加载更多（还有 {filtered.length - visible.length} 件）
                    </button>
                  )}
                </>
              )}
            </>
          )}

          {/* ---------- 书家 ---------- */}
          {!showDetail && tab === 'author' && (
            <>
              {!activeAuthor && (
                <>
                  <div className="import-url-row">
                    <div className="import-url-input">
                      <FaSearch size={13} />
                      <input
                        type="text"
                        value={authorQuery}
                        onChange={(event) => setAuthorQuery(event.target.value)}
                        placeholder="搜索书家，如「王羲之」「苏轼」"
                        spellCheck={false}
                      />
                    </div>
                  </div>
                  <div className="shufa-count">
                    {authorQuery ? `匹配 ${authorMatches.length} 位（最多显示 60）` : '按朝代列出前 60 位，可用搜索缩小'}
                  </div>
                  <div className="shufa-authors">
                    {authorMatches.map((author) => (
                      <button
                        key={author[2]}
                        className="shufa-author"
                        onClick={() => openAuthor(author)}
                      >
                        <span className="shufa-author__name">{author[1]}</span>
                        <span className="shufa-author__meta">
                          {author[0]} · {author[3]} 件
                        </span>
                      </button>
                    ))}
                  </div>
                </>
              )}

              {activeAuthor && (
                <>
                  <div className="shufa-author-head">
                    <button
                      className="btn btn--text"
                      onClick={() => {
                        setActiveAuthor(null);
                        setAuthorVols([]);
                        setAuthorStatus('idle');
                      }}
                    >
                      <FaChevronLeft size={11} /> 换书家
                    </button>
                    <span className="shufa-author-head__name">
                      {activeAuthor[1]}
                      <em>{activeAuthor[0]}</em>
                    </span>
                  </div>

                  {authorStatus === 'loading' && (
                    <div className="sheet-empty"><span>正在读取书家页…</span></div>
                  )}
                  {authorStatus === 'error' && (
                    <div className="sheet-empty">
                      <FaExclamationTriangle />
                      <span>读取失败，请检查网络后重试</span>
                    </div>
                  )}
                  {authorStatus === 'done' && authorVols.length === 0 && (
                    <div className="sheet-empty">
                      <span>这位书家暂无册页作品，可在「册页目录」里搜索</span>
                    </div>
                  )}
                  {authorStatus === 'done' && authorVols.length > 0 && (
                    <div className="shufa-grid">
                      {authorVols.map((vol) => (
                        <button
                          key={vol.id}
                          className="shufa-card"
                          onClick={() => openVol(vol)}
                        >
                          <span className="shufa-card__cover">
                            <ShufaImage url={coverUrl(vol.id)} alt="" />
                            <span className="shufa-card__pages">{vol.pages} 页</span>
                          </span>
                          <span className="shufa-card__name">{vol.name}</span>
                          <span className="shufa-card__meta">册页</span>
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}
            </>
          )}

          {/* ---------- 链接 ---------- */}
          {!showDetail && tab === 'link' && (
            <>
              <div className="import-url-row">
                <div className="import-url-input">
                  <FaLink size={13} />
                  <input
                    type="text"
                    value={linkInput}
                    onChange={(event) => setLinkInput(event.target.value)}
                    placeholder="粘贴作品页链接 cnshufa.com/zuopin/..."
                    spellCheck={false}
                  />
                </div>
                <button className="icon-btn" onClick={handlePaste} aria-label="粘贴">
                  <FaLink size={14} />
                </button>
              </div>
              <button className="btn btn--primary btn--block import-fetch" onClick={handleLinkGo}>
                打开这个作品
              </button>
              <p className="import-note">
                只支持「册页」类作品（逐页图片）。长卷是一整幅平铺图，暂不支持。
                也可以直接访问 <a href={SHUFA_SITE} target="_blank" rel="noreferrer">cnshufa.com</a> 复制链接。
              </p>
            </>
          )}

          {/* ---------- 详情 ---------- */}
          {showDetail && (
            <>
              {detailStatus === 'loading' && (
                <div className="sheet-empty"><span>正在读取页目录…</span></div>
              )}
              {detailStatus === 'error' && (
                <div className="sheet-empty">
                  <FaExclamationTriangle />
                  <span>{detailError || '读取失败'}</span>
                </div>
              )}
              {detailStatus === 'done' && (
                <>
                  <div className="shufa-detail-meta">
                    共 {detail.pageCount} 页
                    {overLimit && <span className="shufa-warn">（单本上限 {maxPages} 页，已默认选中前 {maxPages} 页）</span>}
                  </div>
                  <div className="import-grid">
                    {detail.pages.map((page, index) => (
                      <button
                        key={page.img}
                        className={`import-thumb${selected.has(index) ? ' import-thumb--selected' : ''}`}
                        onClick={() => toggle(index)}
                        aria-label={`第 ${index + 1} 页`}
                      >
                        <ShufaImage url={pageThumbUrl(detail.id, page.img)} alt="" />
                        <span className="import-thumb__no">{index + 1}</span>
                        {selected.has(index) && (
                          <span className="import-thumb__check">
                            <FaCheck size={11} />
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </>
          )}

          {errorMessage && (
            <div className="shufa-error">
              <FaExclamationTriangle size={12} />
              <span>{errorMessage}</span>
            </div>
          )}
        </div>

        <div className="sheet__footer">
          {showDetail && detailStatus === 'done' ? (
            <>
              <button
                className="btn btn--ghost"
                onClick={() =>
                  setSelected((prev) =>
                    prev.size === detail.pages.length
                      ? new Set()
                      : new Set(Array.from({ length: Math.min(detail.pages.length, maxPages) }, (_, i) => i))
                  )
                }
                disabled={importing}
              >
                {selected.size === Math.min(detail.pages.length, maxPages) ? '取消全选' : '全选'}
              </button>
              <button
                className="btn btn--primary btn--block"
                onClick={handleImport}
                disabled={selected.size === 0 || importing}
              >
                <FaDownload size={13} />
                {importing ? progress || '下载中…' : `导入 ${selected.size} 页`}
              </button>
            </>
          ) : (
            <button className="btn btn--ghost btn--block" onClick={onClose} disabled={importing}>
              取消
            </button>
          )}
        </div>
      </div>
    </>
  );
};

/**
 * 防盗链图片的显示组件
 *
 * Web：直接指向 vite 代理路径，交给浏览器缓存（不占内存）
 * 原生：<img> 发不出自定义 Referer，只能先用 CapacitorHttp 取成 dataURL
 */
const ShufaImage = ({ url, alt = '' }) => {
  const [src, setSrc] = useState(() => {
    // Web 端不能直接用图床原地址：它有 Referer 白名单，浏览器 <img>
    // 发不出自定义 Referer，直连只会拿到 404。必须换成同源的 /shufa-img 代理。
    if (isWeb()) return toDevProxyUrl(url);
    return displaySrcCache.get(url) || '';
  });
  const holderRef = useRef(null);
  const [visible, setVisible] = useState(() => isWeb());

  // 原生端必须先取成 dataURL 才能显示，但绝不能一次性把所有页都取下来：
  // 一本 882 页的册页会把内存打爆。这里用 IntersectionObserver 做懒加载，
  // 只取滚到视野附近的图。
  useEffect(() => {
    if (isWeb() || visible) return undefined;
    const node = holderRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (isWeb()) {
      setSrc(toDevProxyUrl(url));
      return undefined;
    }
    const cached = displaySrcCache.get(url);
    if (cached) {
      setSrc(cached);
      return undefined;
    }
    if (!visible) return undefined;
    let alive = true;
    fetchImageAsDataUrl(url, { referer: SHUFA_REFERER, timeoutMs: 20000 })
      .then((dataUrl) => {
        cacheDisplaySrc(url, dataUrl);
        if (alive) setSrc(dataUrl);
      })
      .catch(() => {
        if (alive) setSrc('');
      });
    return () => { alive = false; };
  }, [url, visible]);

  if (!src) {
    return <span className="shufa-img-placeholder" aria-label={alt} ref={holderRef} />;
  }
  return <img src={src} alt={alt} loading="lazy" referrerPolicy="no-referrer" />;
};

export default ShufaBrowser;
