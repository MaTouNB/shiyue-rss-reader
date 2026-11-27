# 拾阅

一款本地优先的桌面 RSS 阅读器。基于 Tauri、React 和 SQLite，所有订阅与阅读状态都保存在当前设备。

## 开发

```bash
npm install
npm run tauri dev
```

仅检查前端：`npm run check`。检查 Rust 后端：`cargo check --manifest-path src-tauri/Cargo.toml`。

## 功能

- RSS / Atom 订阅添加、编辑、删除与刷新
- 分类、已读/未读、收藏和全文搜索
- OPML 导入与导出
- 本地 SQLite 存储
- 全文在应用内展开；文章图片只按阅读位置临时载入内存，按实际像素成本在 40 MB 预算内动态淘汰，不写入磁盘
- 深色模式、键盘快捷键和响应式三栏布局
