# PicViewer

简体中文 | [English](./README.md)

一个使用 Tauri 构建的本地图片瀑布流工具。可创建多个图库、关联不同的本地目录，并随机浏览其中的图片；图片只在当前设备中读取，不会上传。

![PicViewer 应用截图](./docs/screenshot.png)

## 启动

正式版本可从 [GitHub Releases](https://github.com/Lethita/PicViewer/releases) 下载，推荐使用 NSIS `.exe` 安装包。每次推送到 `dev` 都会刷新一个 `beta` 预发布包：版本号是下一个补丁号加 `-dev`（如 `PicViewer-0.0.3-dev-windows-x64-setup.exe`，仅 NSIS），想提前试用未发布改动可以直接下载它。推送与应用版本一致的 `v*` 标签时，GitHub Actions 会自动构建并发布安装包。

不想构建桌面端时，任何平台都可以直接启动内置静态服务：

```bash
pnpm start
```

Windows 用户也可以双击 `start.cmd`，它只依赖 Windows 自带的 PowerShell，不需要安装 Node.js、Python 或其他依赖。关闭命令窗口即可停止服务。也可以从终端指定端口：

```powershell
.\start.cmd -Port 8080
```

如果默认端口上已经运行着 PicViewer，启动器会直接打开现有页面。目录访问功能建议使用 Chrome 或 Edge。

## 功能

- 添加和移除多个本地目录，可按图库单独启用或停用
- **桌面端使用原生目录访问**：通过系统选择框打开目录并以路径记忆，不再每次启动都弹授权，文件变化时自动重新索引
- 创建、切换和删除多个独立图库
- 按文件名搜索、按类型/目录筛选、按随机/最新修改/名称/收藏时间排序
- 收藏按图库隔离；「只看未看过」标记与重置；幻灯片模式；`?` 快捷键帮助
- 递归发现 JPG、PNG、GIF、WebP、BMP、AVIF、SVG 图片，以及 MP4、M4V、MOV、WebM、MKV、AVI 视频
- 视频在灯箱中用原生控件播放（空格切换播放/暂停）；网格卡片显示首帧海报与时长。浏览器版用 canvas 截帧；桌面版在 PATH 中存在 `ffmpeg` 时用它生成海报。都拿不到海报时会退回到一个内联的静音 `<video>` 元素直接显示首帧，只有编码不受支持时才显示占位卡片
- 随机瀑布流与滚动分批加载
- 大图预览、缩放（可拖拽平移）、全屏及键盘切换
- 查找重复（**仅当前选择的图库**）：按内容哈希（大小 + 首尾 SHA-256，再全文件 SHA-256）找完全相同的副本，按感知哈希（64 位 dHash）找视觉相似，不会混入其他图库的内容；结果按相似等级（完全相同/高度/中度/轻微）筛选，可整组勾选或全选当前结果批量处理、每组保留一张（其余隐藏，桌面端也可移入系统回收站）；支持逐组审查与上一组/下一组切换，可任意勾选要保留的多张图片，再一键隐藏其余或移入回收站并进入下一组；支持隐藏撤销，以及自适应可用空间的并排对比或全宽叠图擦除对比（拖动分隔线、同步缩放/平移、1:1 查看），展开时铺满窗口并自动以叠图方式对比两张图片
- 通过浏览器 File System Access API 添加的目录句柄来源无法移入回收站，删除这类图片为永久删除；原生路径来源的文件夹仍使用系统回收站
- 使用 IndexedDB 记住目录授权句柄和缩略图；目录索引分片缓存，二次启动几乎立刻出图而不必全量重扫
- 缩略图在后台线程生成（桌面端为 Rust，浏览器端为 Web Worker），按实际列宽分档，并按字节预算自动淘汰
- 支持中英文界面

桌面端支持 Windows、macOS 和 Linux；浏览器版本依赖 File System Access API，需要 Chrome 或 Edge。

## 开发

需要 Node.js、pnpm、Rust 以及对应平台的 [Tauri 开发环境](https://v2.tauri.app/start/prerequisites/)：

```bash
pnpm install
pnpm dev      # 先复制前端资源到 .tauri-dist，再启动 Tauri
```

构建安装包使用 `pnpm build`（打包目标随平台而定：Windows 为 NSIS/MSI，macOS 为 app/dmg，Linux 为 deb/appimage）。

| 命令 | 说明 |
| --- | --- |
| `pnpm start` | 在浏览器中运行网页版 |
| `pnpm dev` | 运行 Tauri 桌面应用 |
| `pnpm build` | 构建桌面安装包 |
| `pnpm check` | 语法检查 + 前端资源打包 |
| `pnpm test` | 单元测试（纯函数 + i18n 一致性） |
| `pnpm test:e2e` | 浏览器端到端测试（Playwright，真实 IndexedDB + OPFS） |
| `pnpm capture:screenshot` | 重新生成 `docs/screenshot.png` |
| `pnpm icons` | 从 `icons/app-icon-1024.png` 重新生成图标集 |

Rust 测试与静态检查：

```bash
cd src-tauri && cargo test && cargo clippy --all-targets -- -D warnings
```

目录结构：

```
index.html, styles.css     界面与主题
app.js                     入口：语言、全局快捷键、启动
state.js                   共享状态、DOM 引用、小工具
db.js                      IndexedDB：图库、目录源、收藏、已看、缩略图、索引
media.js                   文件访问、缩略图/封面生成、内容哈希
gallery.js                 扫描、图库加载、瀑布流、工具栏
lightbox.js                灯箱：缩放/平移、视频、幻灯片、全屏
duplicate-core.js          指纹、哈希、隐藏/处置动作、重复扫描
compare.js                 并排 / 叠图对比视图
duplicates.js              重复工作台：等级筛选、分组列表、批量操作
i18n.js                    中英文词典（由单元测试校验）
shared.js                  纯函数工具（同时被单元测试引用）
native.js                  Tauri 桥接（原生目录、缩略图、目录监听）
scan-core.js               与 Worker 共用的目录遍历逻辑
scan-worker.js             在 Worker 中扫描目录（浏览器版）
thumbnail-worker.js        在 Worker 中生成 WebP 缩略图（浏览器版）
server.ps1, start.cmd      零依赖的 Windows 启动器
scripts/                   跨平台开发服务器与 Tauri 资源复制脚本
tests/                     单元测试 + Playwright 端到端测试
src-tauri/src/library.rs   原生扫描、缩略图、目录监听
src-tauri/src/watch.rs     去抖后的文件系统事件泵
```

模块之间是单向依赖链：`state -> db -> media -> lightbox -> gallery -> duplicate-core -> compare -> duplicates -> app`。

桌面端由 Rust 负责打开目录、扫描与缩略图；浏览器端回退到 File System Access API。端到端测试同时覆盖两条链路（原生桥接用 OPFS 做契约级 mock，见 `tests/e2e/native-mock.mjs`）。

端到端测试需要一个可用的浏览器：优先使用本机安装的 Chrome，否则 `npx playwright install chromium` 后使用自带的 Chromium。

## 许可证

基于 [MIT License](./LICENSE) 开源。
