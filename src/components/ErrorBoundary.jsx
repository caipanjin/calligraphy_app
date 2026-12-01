import React from 'react';
import { FaChevronLeft } from 'react-icons/fa';

/**
 * 错误边界：某个子树崩溃时，只倒下这一块，而不是整棵 App 白屏。
 *
 * 背景：v1.4.1 的 ShufaBrowser「返回」ReferenceError 曾让整个应用卸载成白屏，
 * 用户唯一的自救是杀掉 App 重开。边界必须兜住这种渲染期异常。
 *
 * 用法：
 *   <ErrorBoundary label="字帖库" onBackToLibrary={fn}>…</ErrorBoundary>
 * - label：错误页里显示的功能名
 * - onBackToLibrary：提供时显示「回到字帖库」按钮（通常是关闭当前 sheet / 回列表）
 * - 未提供 onBackToLibrary 时（根部边界）显示「重新加载」整页兜底
 */
class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null, info: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    this.setState({ info });
    // 保留现场：真实用户设备上的崩溃只有这里能看到
    console.error(`[ErrorBoundary:${this.props.label || 'app'}]`, error, info?.componentStack);
  }

  handleRetry = () => {
    this.setState({ error: null, info: null });
  };

  handleBackToLibrary = () => {
    const { onBackToLibrary } = this.props;
    if (onBackToLibrary) onBackToLibrary();
    this.handleRetry();
  };

  render() {
    const { error, info } = this.state;
    if (!error) return this.props.children;

    const { label = '页面', onBackToLibrary } = this.props;
    const detail = [error?.message, info?.componentStack].filter(Boolean).join('\n');

    return (
      <div className="error-page" role="alert">
        <div className="error-page__card">
          <h2 className="error-page__title">{label}出了问题</h2>
          <p className="error-page__desc">
            数据不会因此丢失。可以重试，或回到字帖库继续使用其他功能。
          </p>
          <pre className="error-page__detail" aria-label="错误详情">
            {detail}
          </pre>
          <div className="error-page__actions">
            <button className="btn btn--ghost" onClick={this.handleRetry}>
              重新加载
            </button>
            {onBackToLibrary && (
              <button className="btn btn--primary" onClick={this.handleBackToLibrary}>
                <FaChevronLeft size={12} style={{ marginRight: 6 }} />
                回到字帖库
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}

export default ErrorBoundary;
