// 导入 React 核心库
import React from 'react';
// 导入 ReactDOM 客户端渲染库
import ReactDOM from 'react-dom/client';
// 导入主应用组件
import App from './App.jsx';
// 导入错误边界（根部兜底）
import ErrorBoundary from './components/ErrorBoundary.jsx';
// 导入全局样式
import './index.css';

// 创建 React 根节点并渲染应用
ReactDOM.createRoot(document.getElementById('root')).render(
  // 根部兜底：任何未被子边界拦住的渲染异常都不至于整屏白掉
  <ErrorBoundary label="书法临摹">
    <App />
  </ErrorBoundary>,
);
