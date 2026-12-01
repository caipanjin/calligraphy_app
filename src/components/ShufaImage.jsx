import React, { useEffect, useRef, useState } from 'react';
import { SHUFA_REFERER } from '../utils/cnshufa';
import { fetchImageAsDataUrl, isWeb, toDevProxyUrl } from '../utils/httpClient';

/**
 * 防盗链图片的显示组件（cnshufa.com 图床）
 *
 * Web：直接指向 vite 代理路径，交给浏览器缓存（不占内存）
 * 原生：<img> 发不出自定义 Referer，只能先用 CapacitorHttp 取成 dataURL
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

const ShufaImage = ({ url, alt = '', className = '' }) => {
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
      { rootMargin: '200px' },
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
    return () => {
      alive = false;
    };
  }, [url, visible]);

  if (!src) {
    return (
      <span
        className={`shufa-img-placeholder${className ? ` ${className}` : ''}`}
        aria-label={alt}
        ref={holderRef}
      />
    );
  }
  return (
    <img
      className={className || undefined}
      src={src}
      alt={alt}
      loading="lazy"
      referrerPolicy="no-referrer"
    />
  );
};

export default ShufaImage;
