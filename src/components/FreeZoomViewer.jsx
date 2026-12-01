/**
 * 整幅自由缩放查看器
 *
 * 解决的问题：临摹页原来的图片模式只能「点字 → 进单字视图」，
 * 想整体看一眼这页写了什么、或者放大看清某一行的笔势，都没有入口。
 * 单字视图虽然能缩放，但它被 viewBox 框住、且会把取景调整写回切分数据，
 * 不适合「只是看看」。
 *
 * 设计取舍：
 *  - 全屏覆盖层而不是原地放大：原地放大会和点选热区抢手势，
 *    全屏后点击语义明确（拖/捏/双击），退出后回到原来的字帖页，不改任何数据。
 *  - 用 CSS transform 而不是改 img 尺寸：transform 走合成层，
 *    缩放时不触发重排与重绘，长卷大图也跟手。
 *  - 用 <img> 而不是 SVG <image>：单字视图用 SVG 是因为要画 viewBox 与网格，
 *    这里只要显示一张图，img 的 object-fit 更省事，也不会额外生成位图副本。
 *  - 双击缩放锚定在手指位置：手机上双击右下角却从中心放大会让人反复找目标。
 *  - 双击判定只有一条路径（自己按时间差判），不监听 dblclick：
 *    两条路径同时存在时，桌面端一次双击会既触发 click×2 又触发 dblclick，
 *    结果缩放两次，正好互相抵消，表现为「双击没反应」。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FaChevronLeft,
  FaCompressArrowsAlt,
  FaRegHandPointer,
  FaSearchMinus,
  FaSearchPlus,
} from 'react-icons/fa';
import {
  MAX_SCALE,
  MIN_SCALE,
  ZOOM_STEP,
  clampPan,
  isZoomed,
  panBy,
  pinchView,
  resetView,
  toggleView,
  zoomAt,
} from '../utils/freeZoom';

/** 判定「这是一次点击而不是拖动」的位移阈值（px） */
const TAP_SLOP = 6;
/** 两次点击间隔小于该值算双击（ms） */
const DOUBLE_TAP_MS = 300;

const touchDistance = (touches) => {
  if (!touches || touches.length < 2) return 0;
  return Math.hypot(
    touches[0].clientX - touches[1].clientX,
    touches[0].clientY - touches[1].clientY,
  );
};

const touchCenter = (touches, rect) => ({
  x: (touches[0].clientX + touches[1].clientX) / 2 - (rect.left + rect.width / 2),
  y: (touches[0].clientY + touches[1].clientY) / 2 - (rect.top + rect.height / 2),
});

const FreeZoomViewer = ({ src, title = '', onClose }) => {
  const stageRef = useRef(null);
  const imageRef = useRef(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [content, setContent] = useState({ width: 0, height: 0 });
  const [view, setView] = useState(resetView);
  const [dragging, setDragging] = useState(false);
  // 手势状态放 ref：拖动/捏合每帧都在变，放 state 会引发大量重渲染
  const gestureRef = useRef({ mode: 'none', x: 0, y: 0, moved: 0 });
  const pinchRef = useRef(null);
  // 双指操作结束后浏览器仍会补一个 click，用它来屏蔽误判的双击
  const suppressTapRef = useRef(false);
  const lastTapRef = useRef(0);

  /* ---------------- 尺寸测量 ---------------- */

  // 舞台尺寸：决定可视区，也决定 panLimit 的边界
  useEffect(() => {
    const node = stageRef.current;
    if (!node) return undefined;
    const measure = () => {
      const rect = node.getBoundingClientRect();
      setViewport({ width: rect.width, height: rect.height });
    };
    measure();
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  /**
   * 图片的「整幅」布局尺寸。
   * 这里刻意不去算 contain，而是让 CSS 把图片约束成 contain 之后读回布局尺寸：
   * 自己算的话，只要 naturalWidth 还没就绪（图片仍在 decode）就会得到 0×0，
   * 于是平移上限恒为 0，表现为放大后完全拖不动。
   */
  useEffect(() => {
    const node = imageRef.current;
    if (!node) return undefined;
    const measure = () => {
      const width = node.offsetWidth || 0;
      const height = node.offsetHeight || 0;
      setContent((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height },
      );
    };
    measure();
    // 图片解码完成前 offsetWidth 可能是 0，onload 时再量一次
    node.addEventListener('load', measure);
    let observer = null;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(measure);
      observer.observe(node);
    }
    return () => {
      node.removeEventListener('load', measure);
      if (observer) observer.disconnect();
    };
  }, [src, viewport]);

  // 尺寸变化后原来的偏移可能已经越界，重新夹一次（旋转屏幕、地址栏伸缩都会触发）
  useEffect(() => {
    setView((prev) => clampPan(prev, viewport, content));
  }, [viewport, content]);

  /* ---------------- 缩放与平移 ---------------- */

  const zoomBy = useCallback(
    (factor) => {
      setView((prev) => zoomAt(prev, prev.scale * factor, { x: 0, y: 0 }, viewport, content));
    },
    [viewport, content],
  );

  const handleReset = useCallback(() => setView(resetView()), []);

  const dragBy = useCallback(
    (dx, dy) => setView((prev) => panBy(prev, dx, dy, viewport, content)),
    [viewport, content],
  );

  /* ---------------- 触摸手势 ---------------- */

  const startPinch = useCallback(
    (touches) => {
      const rect = stageRef.current.getBoundingClientRect();
      const center = touchCenter(touches, rect);
      pinchRef.current = {
        view,
        distance: touchDistance(touches),
        x: center.x,
        y: center.y,
      };
    },
    [view],
  );

  const handleTouchStart = (event) => {
    if (event.touches.length >= 2) {
      startPinch(event.touches);
      gestureRef.current = { mode: 'pinch', x: 0, y: 0, moved: 0 };
      suppressTapRef.current = true;
      setDragging(false);
      return;
    }
    const touch = event.touches[0];
    gestureRef.current = { mode: 'drag', x: touch.clientX, y: touch.clientY, moved: 0 };
    // 整幅状态下没得拖，不显示抓手
    setDragging(isZoomed(view));
  };

  const handleTouchMove = (event) => {
    if (event.touches.length >= 2) {
      if (!pinchRef.current) startPinch(event.touches);
      const rect = stageRef.current.getBoundingClientRect();
      const center = touchCenter(event.touches, rect);
      setView(
        pinchView(
          pinchRef.current,
          { distance: touchDistance(event.touches), x: center.x, y: center.y },
          viewport,
          content,
        ),
      );
      event.preventDefault();
      return;
    }

    if (gestureRef.current.mode === 'pinch') {
      // 抬起一指后改判为拖动，避免突然跳一下
      pinchRef.current = null;
      const touch = event.touches[0];
      gestureRef.current = { mode: 'drag', x: touch.clientX, y: touch.clientY, moved: 0 };
      return;
    }
    if (gestureRef.current.mode !== 'drag') return;

    const touch = event.touches[0];
    const dx = touch.clientX - gestureRef.current.x;
    const dy = touch.clientY - gestureRef.current.y;
    gestureRef.current.x = touch.clientX;
    gestureRef.current.y = touch.clientY;
    gestureRef.current.moved += Math.abs(dx) + Math.abs(dy);
    if (isZoomed(view)) {
      dragBy(dx, dy);
      event.preventDefault();
    }
  };

  const handleTouchEnd = (event) => {
    if (event.touches.length === 0) {
      gestureRef.current = { mode: 'none', x: 0, y: 0, moved: 0 };
      pinchRef.current = null;
      setDragging(false);
      if (suppressTapRef.current) {
        window.setTimeout(() => {
          suppressTapRef.current = false;
        }, DOUBLE_TAP_MS);
      }
      return;
    }
    pinchRef.current = null;
    const touch = event.touches[0];
    gestureRef.current = { mode: 'drag', x: touch.clientX, y: touch.clientY, moved: 0 };
  };

  /* ---------------- 鼠标手势 ---------------- */

  const handleMouseDown = (event) => {
    if (!isZoomed(view)) return;
    gestureRef.current = { mode: 'drag', x: event.clientX, y: event.clientY, moved: 0 };
    setDragging(true);
  };

  const handleMouseMove = (event) => {
    if (gestureRef.current.mode !== 'drag') return;
    const dx = event.clientX - gestureRef.current.x;
    const dy = event.clientY - gestureRef.current.y;
    gestureRef.current.x = event.clientX;
    gestureRef.current.y = event.clientY;
    gestureRef.current.moved += Math.abs(dx) + Math.abs(dy);
    dragBy(dx, dy);
  };

  const handleMouseUp = () => {
    if (gestureRef.current.mode !== 'drag') return;
    gestureRef.current = { mode: 'none', x: 0, y: 0, moved: 0 };
    setDragging(false);
  };

  /* ---------------- 单击 / 双击 ---------------- */

  const toggleAt = useCallback(
    (clientX, clientY) => {
      const rect = stageRef.current.getBoundingClientRect();
      const anchor = {
        x: clientX - (rect.left + rect.width / 2),
        y: clientY - (rect.top + rect.height / 2),
      };
      setView((prev) => toggleView(prev, anchor, viewport, content));
    },
    [viewport, content],
  );

  const handleClick = (event) => {
    // 拖动收尾与双指收尾都会补一次 click，不能当成点击
    if (suppressTapRef.current) return;
    if (gestureRef.current.moved > TAP_SLOP) {
      gestureRef.current.moved = 0;
      return;
    }
    const now = Date.now();
    if (now - lastTapRef.current < DOUBLE_TAP_MS) {
      lastTapRef.current = 0;
      toggleAt(event.clientX, event.clientY);
      return;
    }
    lastTapRef.current = now;
  };

  /* ---------------- 键盘与滚轮 ---------------- */

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        zoomBy(ZOOM_STEP);
        return;
      }
      if (event.key === '-') {
        event.preventDefault();
        zoomBy(1 / ZOOM_STEP);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, zoomBy]);

  // React 的 onWheel 是 passive 的，preventDefault 会失效并告警，这里挂原生监听
  useEffect(() => {
    const node = stageRef.current;
    if (!node) return undefined;
    const onWheel = (event) => {
      // 触控板双指滚动也会带 deltaY，只在按住 ctrl（捏合）或明确滚轮时才拦
      if (!event.ctrlKey && Math.abs(event.deltaY) < 4) return;
      event.preventDefault();
      zoomBy(event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP);
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => node.removeEventListener('wheel', onWheel);
  }, [zoomBy]);

  const zoomed = isZoomed(view);
  const percent = Math.round(view.scale * 100);
  const imageStyle = {
    transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
    transformOrigin: 'center center',
  };

  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label="查看整幅">
      <div className="viewer__bar">
        <button className="icon-btn viewer__icon" onClick={onClose} aria-label="退出查看">
          <FaChevronLeft size={17} />
        </button>
        <div className="viewer__title">{title || '查看整幅'}</div>
        <div className="viewer__percent">{percent}%</div>
      </div>

      <div
        className={`viewer__stage${dragging ? ' viewer__stage--dragging' : ''}`}
        ref={stageRef}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
        onClick={handleClick}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
      >
        <img
          className="viewer__image"
          ref={imageRef}
          src={src}
          alt={title || '字帖'}
          style={imageStyle}
          draggable={false}
        />
      </div>

      <div className="viewer__dock">
        <button
          className="viewer__btn"
          onClick={() => zoomBy(1 / ZOOM_STEP)}
          disabled={view.scale <= MIN_SCALE}
          aria-label="缩小"
        >
          <FaSearchMinus />
        </button>
        <button
          className="viewer__btn"
          onClick={handleReset}
          disabled={!zoomed}
          aria-label="看整幅"
        >
          <FaCompressArrowsAlt />
        </button>
        <button
          className="viewer__btn"
          onClick={() => zoomBy(ZOOM_STEP)}
          disabled={view.scale >= MAX_SCALE}
          aria-label="放大"
        >
          <FaSearchPlus />
        </button>
      </div>

      <div className="viewer__hint">
        <FaRegHandPointer size={11} />
        {zoomed ? '拖动查看细节，双击复原' : '双指或双击放大'}
      </div>
    </div>
  );
};

export default FreeZoomViewer;
