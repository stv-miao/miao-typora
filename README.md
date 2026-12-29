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

- **导出 HTML**：生成自包含的 HTML 文件（内联样式）；可在「偏好设置 → 导出 → HTML」配置是否内嵌样式、正文字号、是否在正文顶部加入文档标题。
- **导出 PDF**：默认由 html2canvas 按分页渲染、Rust 后端流式组装并写入（逐页落盘，不在内存累积整份文件）；在「偏好设置 → 导出 → PDF」勾选「使用浏览器打印」后改为 WebView2 原生打印（DevTools `Page.printToPDF`）生成矢量 PDF，文字可选中、可搜索，文件体积通常只有位图方式的十分之一左右，也不再逐页截图占用内存。两种方式均可在「偏好设置 → 导出 → PDF」配置纸张大小（A4 / A3 / Letter）与页边距，位图方式另可配置渲染清晰度（1× / 1.5× / 2×）与 JPEG 质量。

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
| 导出 | html2canvas（位图渲染）、WebView2 原生打印（矢量 PDF）、Rust（流式 PDF 组装与写入） |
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
│  │  ├─ ExportProgress.vue      # 导出进度遮罩（进度条 + 当前阶段提示）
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
│  ├─ src/pdf.rs                 # 极简流式 PDF 写入器：逐页嵌入 JPEG，边生成边写盘
│  ├─ Cargo.toml
│  └─ tauri.conf.json            # Tauri 配置
├─ scripts/
│  ├─ sync-version.mjs           # 同步版本号到各配置/文档（dev/build 前自动执行）
│  └─ diagnose-memory.mjs        # 内存诊断脚本
├─ tests/
│  └─ useBlocks.test.js          # 块解析 / 表格 / 偏移换算等纯函数的 vitest 单测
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
| `pnpm test` | 运行 vitest 单元测试 |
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
- 智能助手仅在启用并配置模型后，才会把对话内容发送到你自行填写的 API 地址；API Key 保存在本机系统凭据库（Windows 凭据管理器等）中，不写入偏好设置的本地存储，请勿在公共设备上保存敏感密钥。
- 未保存的草稿与偏好设置存放在应用本地存储中；可在「偏好设置 → 文件」中清空草稿历史与最近记录。
- 文件与文件夹只能通过原生对话框选择后被访问：选过的目录会记录在应用配置目录的 `authorized-paths.json` 中，用于重启后继续访问最近文件与图片；其余路径的读写请求会被后端拒绝。

---

## 问题修复记录

> 约定：每次修改代码或配置后，都在本节追加一条记录（日期 + 问题 + 修改内容），保证改动可回溯。

### 2026-12-29

- **代码评审修复：Rust 后端健壮性与安全基线**
  - 附件改为按需读取并做 UTF-8 截断对齐；SSE 改为字节缓冲、按行解码，避免中文被分块切碎
  - 补齐非流式整段 JSON 兜底与空响应报错；文件 / 网络 / 凭据命令全部改为 async，不再阻塞窗口主线程
  - 写文件改为「临时文件 + rename」原子替换；图片文件名取 basename 防止路径越界；`read_file` 仅放行 `md / markdown / txt`
  - 补齐生产与开发环境 CSP，收窄 asset scope 并在打开 / 保存文档时按目录动态放行；`reqwest::Client` 全局复用
  - 新增系统凭据库命令（keyring）保存 API Key；移除未使用的 `tauri-plugin-fs`，`tauri-plugin-dialog` 对齐 2.8.4
- **代码评审修复：前端数据安全与编辑体验**
  - API Key 从 localStorage 迁移到系统凭据库；草稿写入改为 300ms 防抖并容错，超配额不再抛异常
  - 保存竞态处理、撤销回保存点不再标脏、自动保存失败后 5 秒重试、另存到已打开标签页路径时拦截
  - 表格转义竖线往返、表格单元格与链接内偏移修正；历史栈改为按 24MB 总预算限制
  - 全局快捷键与查找 / 对话框输入框的冲突修正；版本号同步覆盖 README；新增 vitest 单测（29 例）
- **代码评审复查 1–7 条**
  - 表格块内连续查找时聚焦到新单元格
  - 切换文档、标签页、新建、清空草稿时取消旧草稿定时器，避免把上一个文档写入草稿
  - 关闭标签页模式前确认未保存标签，取消则保留原状
  - 另存冲突检查覆盖所有会弹出保存框的场景
  - 全局快捷键仅放行文档编辑器输入控件，其余输入框保留原生快捷键行为
  - AI 流式中断错误常显，并禁用「应用到文档」
  - 读取文件时剥离 UTF-8 BOM，非 UTF-8 文件给出中文提示
- **文档**：README 新增「问题修复记录」；修正 API Key 存储说明（已改为系统凭据库）；目录结构补充 `tests/`，常用脚本补充 `pnpm test`
- **代码评审复查第二轮 1–7 条**
  - 凭据同步：`syncKeys` 先等待启动时的密钥迁移 / 恢复完成，并记录读取失败的模型，避免内存 `apiKey` 尚为空时误删系统凭据库中的 Key；AI 发送前等待密钥就绪
  - 「恢复默认设置」增加确认弹窗，说明会清除 AI 模型与系统凭据库中的 API Key；`resetAll({ clearSecrets })` 默认保留凭据，仅在用户确认后清理
  - 文件访问授权：打开 / 保存 / 选文件夹 / 选附件 / 选图片全部改由 Rust 原生对话框发起并登记授权路径（持久化到应用配置目录），`read_file / write_file / write_binary_file / list_markdown_files / copy_image_file / read_ai_attachments` 校验路径必须在授权范围内；写入限制为 `md / txt / html / htm`，二进制仅 `pdf`；移除前端 `@tauri-apps/plugin-dialog` 依赖与 `dialog:default` 权限
  - asset scope 收窄：静态 scope 仅保留 `$PICTURE/**`，移除 `$HOME/**` 等宽范围；`list_markdown_files` 不再放行 scope；只对已授权目录去重放行，重启时按授权表恢复
  - AI 请求可取消与读超时：`reqwest` 增加 60s `read_timeout`，`ai_chat` 登记取消令牌并新增 `ai_cancel`，AI 面板新增「停止」按钮、关闭面板自动取消，读超时给出中文提示
  - 捕获阶段快捷键：统一用「文档编辑器白名单」排除写作区外的输入控件（含 AI 面板、对话框等）；焦点离开写作区时清除跨块选区
  - 移除 Element Plus 全量注册与整包 CSS，改为按需引入 `base` 与 `message / message-box` 样式，主包从约 1.38MB（gzip 451KB）降到约 570KB（gzip 200KB）
- **文件侧栏只列当前目录**
  - 问题：文件列表会递归扫描所有子目录，展示成 `electron\code\README.md` 这类长路径，既冗长又会在大型仓库下扫描很慢
  - 修改：`list_markdown_files` 移除 `recursive` 参数与递归逻辑，只扫描传入目录的直接子文件并跳过子目录 / 隐藏文件；前端 `refreshFolder` 不再传 `recursive`；移除不再使用的 `IGNORED_DIRS` 常量
- **偏好设置隐藏未实现的占位分类**
  - 问题：「Markdown / 导出 / 外观 / 通用」四页只是占位提示，点了没有任何可用设置
  - 修改：`PreferencesDialog.vue` 的 `sections` 中注释掉这 4 项导航，待实现后再恢复
- **大纲默认折叠**
  - 问题：大纲首次展示或切换文档时所有标题全部展开，长文档标题多时列表过长
  - 修改：`FileSidebar.vue` 新增 `collapseAllNodes`，在组件挂载、`doc-key`（标签页 + 路径）变化、标题从空变为非空时收起所有含子节点的标题；`toggleAll` 复用该函数；`App.vue` 传入 `:doc-key="activeTabId + '|' + currentPath"`
- **修复大文档导出 PDF 为空白页**
  - 问题：`exportPdf` 把整篇文档用一次 `html2canvas`（`scale: 2`）截成一张超高 canvas，文档一长高度就超过 Chromium 上限（约 32767px，约 20 页 A4），canvas 失效变空白，导出的 PDF 全是白页
  - 修改：改为按页分块渲染——先把渲染后的顶层块按 A4 页高装进定高的「页容器」（装不下就整块换页，标题不留在页尾），再把连续普通页按批（单张 canvas 高度 ≤30000px）合并截图并按页裁切；单块超过一页的超长代码块 / 表格则展开容器后按页高纵向裁切；每个 canvas 只有 1～12 页大小，不再触发上限
- **导出 PDF 增加进度提示**
  - 问题：大文档导出耗时较长，期间没有任何反馈，用户不确定是否卡死，且可重复点击「导出 PDF」触发多个渲染任务
  - 修改：`useEditor.js` 新增响应式 `exportProgress`（`visible / busy / percent / text`），`exportPdf` 分阶段更新——准备内容 → 加载图片（逐张计数）→ 排版分页 → 渲染第 x/N 页（按已完成页数推进 10%→94%）→ 生成 PDF 文件 → 写入文件；新增 `ExportProgress.vue` 全局遮罩（居中卡片 + 进度条 + 百分比，`Teleport` 到 body，拦截点击），保存对话框弹出前自动收起遮罩、导出结束或出错时在 `finally` 中复位；导出进行中重复触发直接忽略
- **修复导出 PDF 提示成功却找不到文件**
  - 问题：保存对话框未指定初始目录，会停在上次使用过的无关文件夹，导出后用户在原文档目录里找不到文件；同时写入成功提示缺少落盘位置，后端也未在写入后校验文件是否真的存在
  - 修改：`pick_save_path` 新增可选 `defaultDir`（`set_directory`），保存 Markdown / 导出 HTML / 导出 PDF 均以「当前文档所在目录 → 已打开文件夹」作为初始目录；`write_binary_file` 改为返回 `{ path, bytes }` 并在 `write_atomic` 后回读元数据校验文件存在且字节数一致，不一致直接报错而不是提示成功；成功提示改为展示完整落盘路径与文件大小，并附带「打开所在文件夹」按钮（`plugin-opener` 的 `revealItemInDir`），提示延长至 8 秒可手动关闭
- **修复大文档导出 PDF 报错 `RangeError: Invalid array length`**
  - 问题：写完 PDF 后前端把整个文件转成普通数字数组 `Array.from(new Uint8Array(bytes))` 走 JSON IPC 传给后端；大文档导出的 PDF 体积很大（实测约 280 页 ≈ 180 MB），上亿个元素的数组在 V8 中会直接抛 `RangeError: Invalid array length`，小文件则不受影响
  - 修改：`write_binary_file` 改为接收 Tauri 原始二进制请求体（`tauri::ipc::Request` 的 `InvokeBody::Raw`），目标路径改由十六进制编码放进 `x-write-path` 请求头（`decode_header_path` 解码，附单元测试）；前端 `exportPdf` 直接以 `Uint8Array` 作为 IPC 负载传给 `invoke`，Tauri 走 `application/octet-stream` 通道，不再把字节展开成数字数组，也不再 JSON 序列化
- **修复导出时任务列表不显示复选框**
  - 问题：markdown-it 默认不识别任务列表，`- [ ] / - [x]` 在导出的 HTML / PDF 中退化成普通圆点列表，并保留字面 `[x]` 文本（编辑器内显示正常，仅导出异常）
  - 修改：`useBlocks.js` 为 markdown-it 新增 `task_lists` core rule，扫描列表项首个段落开头的 `[ ] / [x] / [X]`，摘掉前缀并替换为自绘复选框 span（`task-list-checkbox`，勾选态加 `checked`，不使用原生 `<input>` 以保证 PDF 截图渲染稳定）；给 `li` 与所属列表加上 `task-list-item` / `contains-task-list` 类名以去掉圆点；导出 CSS（`useEditor.js`）与全局 `.markdown-body` 样式（`main.css`）补齐对应样式；新增 4 个任务列表渲染单测
- **修复导出时引用块样式异常（多行被折叠成一行 / 行距异常）**
  - 问题：导出 HTML / PDF 使用的 `renderDocumentHtml` 直接把整篇 Markdown 交给 markdown-it，未像编辑器渲染那样对引用块补齐硬换行；`breaks:false` 下多行引用会被折叠成一行，空引用行还会被当作段落分隔符产生额外段距，导出结果与编辑器内显示不一致
  - 修改：`useBlocks.js` 抽出 `hardenQuotes`（为每个引用行补行尾两个空格变成硬换行、空引用行用零宽空格占位，并跳过围栏代码块及其内部的 `>` 行），`renderDocumentHtml` 与 `renderBlockSource` 统一走该处理，导出与预览（含 AI 结果）表现一致；导出 CSS 为 `blockquote` 补 `min-height: 2.4em; box-sizing: border-box`，空引用不塌陷；新增 4 个引用块导出单测
- **优化导出 PDF 后的内存占用回落**
  - 问题：导出大文档后进程内存长时间维持高位不回落。导出过程中每页都要截图生成 canvas（整页 canvas 单张十余 MB，批处理时叠加 12 张切片），用完后仅依赖 GC 回收；`toDataURL` 还会让每页多出一份 base64 字符串（+33% 体积）参与解码；`pdf`、`bytes`、`raw` 等大对象在导出结束前一直被调用栈引用
  - 修改：`exportPdf` 在每张 canvas（单页、批处理切片、整批）用完即 `width = height = 0` 显式释放像素内存；页面编码由 `toDataURL` 改为 `toBlob('image/jpeg') → Uint8Array` 直接交给 `jsPDF.addImage`，去掉 base64 字符串副本与 `atob` 开销；`pdf / bytes / raw / host / pages` 等大对象引用在 `finally` 中置空，让 GC 下一轮即可回收；导出成功后的提示与流程不变
- **导出 PDF 改为后端流式写入，降低大文档导出时的内存占用**
  - 问题：580 页文档导出的 PDF 约 152 MB，之前用 jsPDF 在前端内存里组装整份 PDF（每页 JPEG 全部累计在 JS 堆中，`output()` 再复制一份 152 MB 缓冲，最后整份经 IPC 传给后端），导出后 WebView2 进程内存长时间维持高位不回落
  - 修改：新增 `src-tauri/src/pdf.rs` 极简流式 PDF 写入器（每页一个 `/Page` + 内容流 + `/DCTDecode` 图像 XObject，按 JPEG 原始字节解析 SOF 宽高；完稿时写 Catalog、页树、交叉引用表与 trailer）；新命令 `pdf_begin / pdf_append_page / pdf_finish / pdf_cancel`（`PdfState` 单会话，沿用路径授权校验，同目录临时文件 + 原子改名 + 回读校验）；前端 `exportPdf` 改为先弹保存对话框，然后每页 canvas 直接 `toBlob('image/jpeg') → Uint8Array` 走二进制 IPC 逐页追加，前端内存中始终只有当前页（数百 KB），不再引入 jsPDF、不再累积整份 PDF；单批截图上限由 30000px 降到 12000px（约 4 页/批，峰值像素内存约 66 MB）；渲染出错时调用 `pdf_cancel` 清理半成品；移除旧 `write_binary_file`、`decode_header_path` 与 `jspdf` 依赖；`pdf.rs` 新增 4 个单元测试（真实 JPEG 宽高解析、无效数据拒绝、PDF 结构与 xref 偏移校验）
- **调低导出 PDF 的截图倍率与 JPEG 质量，进一步降低内存峰值和文件体积**
  - 问题：580 页文档导出的 PDF 约 152 MB，2 倍截图 + 0.92 JPEG 质量的像素量与文件体积都偏大，导出时的 canvas 峰值内存也偏高
  - 修改：`exportPdf` 的 `CAPTURE_SCALE` 由 2 降到 1.5（约 108 DPI，像素量为原来的 56%），`JPEG_QUALITY` 由 0.92 降到 0.85；切片像素高度改为 `pagePxH = Math.round(pageMaxH * CAPTURE_SCALE)`，批次划分与切片循环共用该值，非整数倍率下不会出现半像素切片；1.5 倍下 12000px 单批约 6 页、canvas 像素内存约 56 MB
- **修复导出 PDF 后 WebView2 内存长时间不回落**
  - 原因：html2canvas 每次截图都会把整个 `document` 克隆进临时 iframe，并对克隆到的每个元素各调用 3 次 `getComputedStyle`；原实现未限制克隆范围，580 页文档导出时每一批（约 6 页）都要把 `#app` 整个界面和 `host` 中尚未截取的数百页容器一起克隆、解析近百次，产生巨量临时 DOM / 对象，把渲染进程堆推高约 200 MB，导出后 V8 / Blink 也不会及时把空闲页归还系统
  - 修改：`exportPdf` 通过 `ignoreElements` 把克隆范围收窄为「`<head>`（样式表）+ 目标元素的祖先链 + 目标子树」，其余界面与其它页容器全部跳过（无头 Chrome 对比过滤前后 canvas 逐像素一致）；每批/每页截完立即从文档移除页容器并清空数组引用，让 Blink 逐批回收；导出成功后调用后端新命令 `release_webview_memory`，经 WebView2 DevTools 协议执行 `HeapProfiler.collectGarbage` 与 `Memory.simulatePressureNotification(critical)`，促使其立即回收渲染进程内存（仅 Windows 生效，失败静默忽略）
  - 实测：同一份 580 页大文档导出 PDF，本程序内存占用保持在 1 GB 以内（改造前导出后渲染进程一度滞留约 300 MB 且不回落）；同等条件下 Typora 导出时内存占用约 2 GB，本程序的导出性能与内存表现更优
- **恢复「偏好设置 → 导出」分类并接入具体设置**
  - 问题：之前「导出」分类是注释掉的占位项，导出 PDF / HTML 的纸张、清晰度、质量、样式等参数都写死在代码里，无法调整
  - 修改：`PreferencesDialog.vue` 恢复「导出」导航项，实现左侧「导出类型」（PDF / HTML 切换）+ 右侧具体设置的两栏布局；`usePreferences.js` 新增 `pdfPageSize / pdfMargin / pdfScale / pdfJpegQuality / htmlSelfContained / htmlIncludeTitle / htmlFontSize` 默认值（旧配置自动补齐，修改即时持久化）；`useEditor.js` 的 `exportPdf` 读取纸张（A4 / A3 / Letter，`cssToPt` 固定为 A4 基准以保证换纸不改变字号）、页边距、渲染倍率、JPEG 质量，并按纸张宽度动态限制单批 canvas 面积（16M 像素）防止内存膨胀；`buildDocumentHtml` 按设置决定是否内嵌样式、是否在正文顶部插入文档标题、正文字号；README 功能说明同步更新
- **PDF 导出新增「使用浏览器打印」选项（矢量 PDF，显著缩小文件体积）**
  - 问题：默认位图导出把每页截成 JPEG 再组装，580 页文档约 38 MB（每页约 65 KB，已接近位图压缩极限）；同文档 Typora 导出仅约 4 MB，因为其 PDF 是矢量文字 + 字体子集，而非整页位图
  - 修改：`usePreferences.js` 新增 `pdfUseBrowserPrint`（默认关闭）；`PreferencesDialog.vue` 的 PDF 设置新增「生成方式」复选项（「使用浏览器打印（矢量 PDF，体积小、文字可选中）」），勾选后禁用不适用的清晰度与图片质量；`useEditor.js` 在勾选时走 `exportPdfByBrowserPrint`——把 `renderDocumentHtml` 的正文放进 `.miao-print-scope` 打印容器（屏幕下移出视口，`@media print` 下隐藏应用与所有浮层、只输出正文；标题不与后文分离、图片与表行不跨页断开；本地图片按当前文档目录解析为 asset 地址加载），渲染完成后调用 `pdf_print_to_file`；`lib.rs` 新增 `pdf_print_to_file` 与 `build_print_params`，经 WebView2 DevTools 协议调用 `Page.printToPDF`（开启背景保留代码块/表头底色、关闭页眉页脚，传入纸张与页边距英寸值，纸张校验、页边距夹取），回调经通道交回异步任务，base64 解码后原子写入并回读校验（仅 Windows 生效），新增 3 个参数单测；用无头 Chrome 验证同一套打印 CSS 只输出正文、多页分页正常、文字保持矢量并嵌入字体子集
