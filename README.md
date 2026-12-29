# miaoTypora

> 起舞弄清影，何似在人间。

miaoTypora 是一款基于 **Tauri 2 + Vue 3** 的桌面 Markdown 编辑器，主打「所见即所得（WYSIWYG）」的块式编辑体验，交互与快捷键尽量对齐 Typora。应用体积小、启动快，文档数据全部保存在本地。

当前版本：**2.2.0**

---

## 功能特性

### 编辑体验

- **所见即所得块编辑**：标题、段落、引用、列表、任务列表、代码块、表格、分割线、图片均以渲染态直接编辑，点击即进入编辑态。
- **源码模式**：可一键切换为纯 Markdown 源码编辑（`Ctrl + /`）。
- **智能围栏**：在段落中输入 `` ```java ``、`` ```rust `` 等按回车，会直接生成对应语言的代码块；输入语言前缀时会弹出候选列表（`↑`/`↓` 选择，`Enter` 确认）。
- **代码高亮**：基于 highlight.js，支持 30+ 常用语言及别名归一化（`js→javascript`、`py→python`、`c++→cpp` 等）。
- **表格**：插入表格前可选择行列数；支持单元格 Tab 导航、行列增删、表格复制粘贴（TSV / HTML 表格 / Markdown 表格文本会自动转成真正的表格块）。
- **任务列表**：点击前侧方框即可在 `- [ ]` 与 `- [x]` 间切换，已勾选项蓝底白勾。
- **列表与缩进**：自动续行、Tab/Shift+Tab 缩进层级、有序/无序/任务列表自动识别。
- **查找与替换**：支持当前块/全文查找、匹配高亮、逐个或全部替换。
- **撤销 / 重做**：内容快照式历史栈，连续输入自动合并，带内存上限保护。
- **图片与附件**：支持本地图片插入、图片粘贴与 AI 对话附件读取。

### 写作与界面

- **标签页模式**：在「偏好设置 → 常规」开启后，多个 Markdown 文件以标签页形式在同一窗口内打开；每个标签页有独立内容、撤销历史与保存状态（绿色＝已保存/未修改，橙色＝有未保存修改）。
- **文件侧栏**：打开文件后自动列出所在目录（含子目录）的所有 `.md` / `.markdown` 文件，支持搜索、刷新与切换文件夹。
- **文档大纲**：按标题层级生成树形大纲，支持折叠/展开、点击跳转、滚动联动高亮当前标题。
- **专注模式 / 打字机模式 / 全屏**：隐藏多余界面，专注当前写作位置。
- **主题**：内置浅色 / 深色主题，跟随偏好即时切换。
- **状态栏**：显示光标行列、总行数、字数与当前块序号。
- **界面缩放**：`Ctrl + Shift + =` / `Ctrl + Shift + -` / `Ctrl + Shift + 0` 调整或还原缩放并记忆。
- **草稿与自动保存**：编辑内容自动写入本地草稿；可配置自动保存；新建、关闭或退出前对未保存内容做确认提示。

### 导出

- **导出 HTML**：生成自包含的 HTML 文件（内联样式）。
- **导出 PDF**：基于 html2canvas + jsPDF 按 A4 分页导出。

### 智能助手（可选）

- 在偏好设置中配置 OpenAI 兼容接口（base URL、模型 ID、API Key，可添加多个模型并单选启用），支持 DeepSeek、Ollama 等。
- 支持流式输出（SSE）、多轮对话、读取文档上下文与附件。
- 关闭状态下不影响编辑器的其他功能。

---

## 技术栈

| 层 | 技术 |
| --- | --- |
| 桌面壳 | Tauri 2（Rust，`tauri-plugin-dialog`、`tauri-plugin-opener`） |
| 后端能力 | Rust：文件读写、目录扫描、图片复制、AI 附件读取、OpenAI 兼容流式请求（`reqwest`） |
| 前端框架 | Vue 3（`<script setup>`）+ Vite 8 |
| UI 组件 | Element Plus（按需自动引入 + 全局注册命令式 API） |
| Markdown 渲染 | markdown-it、highlight.js |
| 导出 | html2canvas、jsPDF |
| 包管理 | pnpm |

---

## 目录结构

```text
miao-typora/
├─ src/                          # 前端源码（Vue 3）
│  ├─ App.vue                    # 应用外壳：菜单、侧栏、标签栏、编辑区的装配与快捷键分发
│  ├─ main.js                    # 入口：Vue、Element Plus 与全局样式装配
│  ├─ components/
│  │  ├─ MenuBar.vue             # 顶部菜单栏
│  │  ├─ TabBar.vue              # 标签页栏（标签页模式）
│  │  ├─ FileSidebar.vue         # 左侧「文件 / 大纲」侧栏
│  │  ├─ BlockEditor.vue         # 单块编辑器（段落/标题/列表/代码/表格/图片等）
│  │  ├─ FindPanel.vue           # 查找替换面板
│  │  ├─ AssistantPanel.vue      # 智能助手面板
│  │  ├─ PreferencesDialog.vue   # 偏好设置弹窗
│  │  ├─ InsertTableDialog.vue   # 插入表格（行列数）弹窗
│  │  ├─ HelpDialog.vue          # 帮助（快捷键 / 关于）
│  │  ├─ ContextMenu.vue         # 右键菜单
│  │  └─ StatusBar.vue           # 底部状态栏
│  ├─ composables/
│  │  ├─ useEditor.js            # 编辑器状态中枢：文档 I/O、块操作、历史栈、查找替换、导出、标签页
│  │  ├─ useBlocks.js            # Markdown 块解析/序列化、表格、代码围栏、内联渲染等纯函数
│  │  ├─ usePreferences.js       # 偏好设置单例（localStorage 持久化）
│  │  ├─ useAi.js                # 智能助手对话与流式响应
│  │  └─ useVirtualList.js       # 块级虚拟列表（长文档性能优化）
│  ├─ styles/main.css            # 主题变量与全局样式
│  └─ assets/                    # Logo 等静态资源
├─ src-tauri/                    # Tauri 2 Rust 后端
│  ├─ src/lib.rs                 # 后端命令：文件读写、目录扫描、图片、AI 请求
│  ├─ Cargo.toml
│  └─ tauri.conf.json            # Tauri 配置
├─ scripts/
│  ├─ sync-version.mjs           # 同步版本号到各配置/文档（dev/build 前自动执行）
│  └─ diagnose-memory.mjs        # 内存诊断脚本
├─ doc/
│  └─ 快捷键说明文档.md          # 完整快捷键实现状态对照表
├─ run-dev.bat                   # Windows 一键启动开发环境
├─ run-build.bat                 # Windows 一键打包安装版 + 便携版
└─ vite.config.js
```

---

## 快速开始

### 环境要求

- Node.js（建议 20+）与 pnpm
- Rust 工具链（stable，含 Cargo）
- 对应平台的 Tauri 2 系统依赖：
  - Windows：WebView2 Runtime、Microsoft C++ Build Tools
  - macOS：Xcode Command Line Tools
  - Linux：`webkit2gtk`、`libayatana-appindicator3` 等（参见 Tauri 官方文档）

### 安装依赖

```bash
pnpm install
```

### 开发运行

```bash
pnpm tauri dev
```

也可以直接双击 Windows 脚本 `run-dev.bat`（会自动检查 pnpm、安装依赖并启动）。

> 仅调试前端界面时可用 `pnpm dev`，浏览器打开 `http://localhost:1420`；但在浏览器中无法调用文件读写等 Tauri 能力，文件相关操作会被禁用。

### 构建发布

```bash
pnpm tauri build
```

或使用 Windows 一键打包脚本 `run-build.bat`：会额外生成 NSIS 安装包与绿色便携版 zip，并输出到 `release-build/` 目录。

### 常用脚本

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 仅启动 Vite 前端开发服务（固定端口 1420） |
| `pnpm build` | 仅构建前端产物到 `dist/` |
| `pnpm tauri dev` | 启动完整桌面开发环境（自动先同步版本号） |
| `pnpm tauri build` | 构建桌面安装包 |
| `pnpm sync-version` | 把 `package.json` 的版本同步到 Tauri 配置、Cargo、帮助面板与文档 |
| `pnpm diagnose:memory` | 运行内存诊断脚本 |

---

## 快捷键与帮助

- 完整快捷键列表与 Typora 对照（含已实现 / 部分实现 / 未实现标注）见 [`doc/快捷键说明文档.md`](doc/快捷键说明文档.md)。
- 应用内可通过菜单「帮助 → 快捷键」查看常用快捷键，或在「偏好设置」（`Ctrl + ,`）中调整各项编辑偏好。

---

## 数据与隐私

- 所有文档与草稿默认保存在本地磁盘，应用不收集、不上传用户数据。
- 智能助手仅在启用并配置模型后，才会把对话内容发送到你自行填写的 API 地址；API Key 保存在本机浏览器存储（localStorage）中，请勿在公共设备上保存敏感密钥。
- 未保存的草稿与偏好设置存放在应用本地存储中；可在「偏好设置 → 文件」中清空草稿历史与最近记录。
