import React, { useEffect, useRef } from 'react';

/**
 * 通用确认对话框：统一的 role/aria、Escape 关闭、焦点陷阱。
 *
 * 取代散落各处的手写 .modal-backdrop 结构——那些写法没有 aria 标注、
 * 没有 Escape、焦点可以 Tab 到对话框背后的页面元素上。
 *
 * 用法：
 *   <ConfirmDialog open={…} title="…" desc="…" danger confirmLabel="删除"
 *                  onConfirm={fn} onCancel={fn} />
 *   // 自定义正文（如重命名输入框）用 children；此时 desc 可不传
 *
 * @param {object} props
 * @param {boolean} props.open
 * @param {string} props.title
 * @param {string} [props.desc]
 * @param {import('react').ReactNode} [props.children]
 * @param {string} [props.confirmLabel]
 * @param {string} [props.cancelLabel]
 * @param {boolean} [props.danger]
 * @param {() => void} props.onConfirm
 * @param {() => void} props.onCancel
 */
const FOCUSABLE = 'button, input, [tabindex]:not([tabindex="-1"])';

const ConfirmDialog = ({
  open,
  title,
  desc = '',
  children = null,
  confirmLabel = '确定',
  cancelLabel = '取消',
  danger = false,
  onConfirm,
  onCancel,
}) => {
  const dialogRef = useRef(null);
  const cancelRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    // 初始焦点放在「取消」上：危险操作回车误触的代价不对称
    if (cancelRef.current) cancelRef.current.focus();

    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onCancel?.();
        return;
      }
      if (event.key !== 'Tab') return;
      const nodes = dialogRef.current?.querySelectorAll(FOCUSABLE);
      if (!nodes || nodes.length === 0) return;
      const list = [...nodes];
      const first = list[0];
      const last = list[list.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open, onCancel]);

  if (!open) return null;

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div
        ref={dialogRef}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(event) => event.stopPropagation()}
      >
        <h3 className="modal__title">{title}</h3>
        {desc && <p className="modal__desc">{desc}</p>}
        {children}
        <div className="modal__actions">
          <button ref={cancelRef} className="btn btn--ghost" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button className={`btn ${danger ? 'btn--danger' : 'btn--primary'}`} onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
};

export default ConfirmDialog;
