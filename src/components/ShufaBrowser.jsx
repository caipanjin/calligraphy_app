import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FaTimes,
  FaSearch,
  FaChevronLeft,
  FaExclamationTriangle,
  FaBookOpen,
  FaUser,
  FaLink,
  FaLayerGroup
} from 'react-icons/fa';
import { SHUFA_VOLS, SHUFA_DYNASTIES } from '../data/shufaCatalog';
import { SHUFA_AUTHORS, SHUFA_AUTHOR_TOTAL } from '../data/shufaAuthors';
import { FEATURED_AUTHORS } from '../data/featuredAuthors';
import {
  SHUFA_PAGE_HEADERS,
  SHUFA_SITE,
  authorPageUrl,
  buildPages,
  coverUrl,
  isShufaUrl,
  pageThumbUrl,
  parseAuthorVols,
  parsePanoHtml,
  parseVolHtml,
  pickShufaUrl,
  searchAuthors,
  searchVols,
  volPageUrl
} from '../utils/cnshufa';
import { fetchText } from '../utils/httpClient';
import ShufaImage from './ShufaImage';

/** 单次渲染的作品条数（548 件全渲染会让低端机掉帧） */
const PAGE_SIZE = 36;

const volCache = new Map(); // slug → {id,name,pages}
const authorVolCache = new Map(); // authorSlug → cards[]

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
const ShufaBrowser = ({ onOpenVol, onClose, initialUrl = '' }) => {
  const [tab, setTab] = useState(initialUrl ? 'link' : 'catalog'); // catalog | author | link
  const [query, setQuery] = useState('');
  const [dynasty, setDynasty] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);

  const [detail, setDetail] = useState(null); // {slug, id, name, pages[], pageCount}
  const [detailStatus, setDetailStatus] = useState('idle'); // idle | loading | error
  const [detailError, setDetailError] = useState('');

  const [authorQuery, setAuthorQuery] = useState('');
  const [activeAuthor, setActiveAuthor] = useState(null); // [dynasty, name, slug, count]
  const [authorVols, setAuthorVols] = useState([]);
  const [authorStatus, setAuthorStatus] = useState('idle');

  const [linkInput, setLinkInput] = useState(initialUrl);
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

  // 无查询词时展示精选名家（书法史顺序），有查询词时才去全名录里搜。
  // 名录原始顺序是「朝代 + 拼音」，直接截前 60 位会全是冷门人物。
  const authorMatches = useMemo(() => {
    const keyword = (authorQuery || '').trim();
    if (!keyword) return FEATURED_AUTHORS;
    return searchAuthors(SHUFA_AUTHORS, keyword).slice(0, 60);
  }, [authorQuery]);

  /* ---------------- 作品详情 ---------------- */

  const openVol = useCallback(
    (vol) => {
      const cached = volCache.get(vol.slug);
      const pages = cached ? cached.pages : buildPages(vol.id, vol.pages);
      setErrorMessage('');
      setDetail({
        slug: vol.slug,
        id: vol.id,
        name: vol.name,
        pages,
        pageCount: pages.length
      });
      setDetailStatus('done');
    },
    []
  );

  const openVolBySlug = useCallback(
    async (slug) => {
      const known = SHUFA_VOLS.find((vol) => vol.slug === slug);
      if (known) {
        openVol(known);
        return;
      }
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
              ? '这是长卷（整幅平铺），暂不支持，请换「册页」类作品。'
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
        setDetailStatus('done');
      } catch (error) {
        setDetailError('网络请求失败，请检查网络后重试。');
        setDetailStatus('error');
      }
    },
    [openVol]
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

  /* ---------------- 打开整本 ---------------- */

  /**
   * 不再预先勾选、批量下载：把整本交给 App，真正打开哪页才下哪页。
   *
   * 这样 882 页的《敬胜斋法帖》也能进书库，而用户可能只想临其中一页——
   * 预先下载 882 页既慢（每页约 3MB）又白占上百 MB 存储。
   */
  const handleOpen = useCallback(() => {
    if (!detail) return;
    onOpenVol({
      id: detail.id,
      name: detail.name,
      pages: detail.pages,
      coverUrl: coverUrl(detail.id),
      pageCount: detail.pageCount
    });
  }, [detail, onOpenVol]);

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

  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} />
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
          <button className="icon-btn" onClick={onClose} aria-label="关闭">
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
                    {authorQuery.trim()
                      ? `匹配 ${authorMatches.length} 位（最多显示 60）`
                      : `精选 ${authorMatches.length} 位名家 · 按书法史排序，搜别的书家请用上方搜索`}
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
                  {authorMatches.length === 0 && (
                    <p className="sheet-empty">
                      没有匹配的书家。名录共 {SHUFA_AUTHOR_TOTAL} 位，试试只输姓氏，如「王」。
                    </p>
                  )}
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
                      <span>
                        这位书家站内暂无册页作品（只有长卷，暂不支持）。
                        <br />
                        换一位书家，或到「册页目录」里搜。
                      </span>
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
                    <span className="shufa-hint">打开后按需下载，翻到哪页才下哪页</span>
                  </div>
                  <div className="import-grid">
                    {detail.pages.map((page, index) => (
                      <div key={page.img} className="import-thumb import-thumb--preview">
                        <ShufaImage url={pageThumbUrl(detail.id, page.img)} alt="" />
                        <span className="import-thumb__no">{index + 1}</span>
                      </div>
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
            <button className="btn btn--primary btn--block" onClick={handleOpen}>
              <FaBookOpen size={13} />
              打开整本（{detail.pageCount} 页）
            </button>
          ) : (
            <button className="btn btn--ghost btn--block" onClick={onClose}>
              取消
            </button>
          )}
        </div>
      </div>
    </>
  );
};

export default ShufaBrowser;
