/**
 * 编辑器状态中枢 —— 整个应用最核心的 composable。
 *
 * useEditor() 在 App.vue 中只调用一次，返回的所有 ref / 函数被解构后分发给各子组件，
 * 因此这里持有全部共享状态：文档内容、块数组、光标/选区、文件与文件夹、历史栈、
 * 查找替换、主题与各种模式开关。职责可归为五组：
 *   1. 文档 I/O：openFile / loadPath / saveFile / newFile / 草稿与历史记录；
 *   2. 块操作：updateBlockSource / insertBlockAfter / splitBlock / deleteBlockRanges 等；
 *   3. 撤销重做：基于内容快照的 history 栈 + 300ms debounce 合并连续输入；
 *   4. 查找替换：在「可编辑文本」坐标系上计算匹配，逐块写回，不破坏 Markdown 前缀；
 *   5. 导入导出：自包含 HTML、html2canvas + jsPDF 分页导出 PDF、图片落地。
 *
 * 有一个贯穿全文件的概念：isTauri 判断当前是否运行在桌面壳里。浏览器预览模式下
 * 所有文件操作通过 requireTauri() 提示后短路，方便用 Vite 直接调试 UI。
 */
import { ref, reactive, computed, watch, nextTick, h } from 'vue'
import { invoke, convertFileSrc } from '@tauri-apps/api/core'
import { revealItemInDir } from '@tauri-apps/plugin-opener'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  parseBlocks, serializeBlocks, detectBlockType, makeBlock, parseFenceStart,
  toEditableText, fromEditableText, parseCodeSource, setImageResolver, createTableSource,
  tableSourceFromData, tableCellFromOffset, visibleOffsetToSource, renderDocumentHtml, stripMarkdownText
} from './useBlocks.js'
import { usePreferences } from './usePreferences.js'

// localStorage 键名：统一 miao-typora 前缀，避免与其他本地应用冲突
const DRAFT_KEY = 'miao-typora:draft'
const THEME_KEY = 'miao-typora:theme'
const RECENT_KEY = 'miao-typora:recent-files'
// 桌面环境检测：Tauri 2 会在 window 上注入 __TAURI_INTERNALS__，
// 浏览器直接 `vite dev` 打开时该字段不存在，用于降级UI提示
const isTauri = typeof window !== 'undefined' && !!window.__TAURI_INTERNALS__

export const WELCOME_MD = ''

export function useEditor() {
  const { prefs } = usePreferences()

  /** 读取最近文件列表；损坏数据回退空数组，避免污染「打开最近」菜单 */
  function loadRecent() {
    try {
      return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]')
    } catch (_) {
      return []
    }
  }

  // 启动行为跟随偏好：选择「打开空白窗口」时不恢复上次草稿
  const initialContent = prefs.startupDesktop === 'open-blank'
    ? WELCOME_MD
    : (localStorage.getItem(DRAFT_KEY) ?? WELCOME_MD)
  const content = ref(initialContent)
  const blocks = ref(parseBlocks(content.value))
  const activeIndex = ref(-1)
  const pendingCaret = ref('end')
  const currentPath = ref('')
  const folderPath = ref('')
  const files = ref([])

  // 图片地址解析：网络/data 地址原样返回；本地相对路径基于当前文档目录解析为绝对路径，
  // 再通过 Tauri asset 协议转换成 webview 可加载的 URL。
  function resolveImageUrl(src) {
    let url = String(src || '').trim()
    if (!url) return url
    if (/^(https?:|data:|asset:|http:\/\/asset\.localhost)/i.test(url)) return url
    // markdown-it 会把 Markdown 路径里的反斜杠编码成 %5C，而 Typora 兼容 Windows
    // 反斜杠相对路径。这里先把编码还原，再按本地路径统一处理。
    if (/%5C/i.test(url)) {
      try {
        url = decodeURIComponent(url)
      } catch (_) {
        url = url.replace(/%5C/gi, '\\')
      }
    }
    let local = url.replace(/^file:\/\//i, '')
    const isAbsolute = /^[A-Za-z]:[\\/]/.test(local) || local.startsWith('/') || local.startsWith('\\\\')
    if (!isAbsolute) {
      const docDir = currentPath.value
        ? currentPath.value.replace(/[\\/][^\\/]+$/, '')
        : folderPath.value
      if (!docDir) return url
      const clean = local.replace(/^(\.\/)+/, '').replace(/[\\/]+/g, '/')
      local = joinPath(docDir, clean)
    }
    try {
      return convertFileSrc(local)
    } catch (_) {
      return url
    }
  }
  setImageResolver(resolveImageUrl)
  const recentFiles = ref(loadRecent())
  const isDirty = ref(false)
  // 最近一次与磁盘/标签页同步过的内容快照：用于判断「撤销回保存点后是否仍标脏」，
  // 以及保存/自动保存期间用户继续输入时的竞态判断。
  let savedText = content.value
  let autoSaveTimer = null
  let autoSaveRetry = null
  const loading = ref(false)
  const theme = ref(localStorage.getItem(THEME_KEY) ?? 'light')
  const sidebarVisible = ref(true)
  const sidebarMode = ref('outline')
  const cursor = ref({ line: 1, column: 1 })
  const searchQuery = ref('')

  const history = ref([content.value])
  const historyIndex = ref(0)
  let historyTimer = null

  const focusMode = ref(false)
  const typewriterMode = ref(false)
  const findQuery = ref('')
  const replaceQuery = ref('')
  const findPanelVisible = ref(false)
  const currentMatchIndex = ref(-1)
  // 查找/替换定位后递增，由视图层监听并把命中位置滚动到视口中央。
  // 同时带上命中处的光标信息，便于长代码块按具体行定位，而不是只滚到整块顶部。
  const findScrollTick = ref(0)
  const findScrollTarget = ref(null)
  const helpVisible = ref(false)
  const helpTab = ref('shortcuts')

  // ===== 标签页模式 =====
  // 勾选偏好「标签页模式」后，所有文档以标签页形式在同一个窗口内管理。
  // 每个标签页保存独立的内容、路径、脏标记与历史栈；切换时先把当前状态写回标签记录，
  // 再把目标标签的状态装回 content/blocks/history，编辑体验与单文档完全一致。
  const tabs = ref([])
  const activeTabId = ref('')
  let restoringTab = false

  function activeTab() {
    return tabs.value.find((t) => t.id === activeTabId.value) || null
  }

  function makeTab(path = '', text = '', dirty = false, snap = null) {
    return {
      id: 'tab-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      path: path || '',
      content: text,
      savedText: text,
      dirty,
      history: snap ? [...snap.history] : [text],
      historyIndex: snap ? snap.historyIndex : 0
    }
  }

  function normalizeTabPath(path) {
    return String(path || '').replace(/\\/g, '/').toLowerCase()
  }

  // 把当前编辑器状态写回当前标签页（切换标签/关闭标签/新建标签前调用）
  function saveActiveTabState() {
    const tab = activeTab()
    if (!tab) return
    flushHistory()
    tab.content = content.value
    tab.path = currentPath.value
    tab.savedText = savedText
    tab.dirty = isDirty.value
    tab.history = [...history.value]
    tab.historyIndex = historyIndex.value
  }

  // 把某个标签页的状态装回编辑器（loading/restoringTab 屏蔽写回与误标脏）
  function applyTabState(tab) {
    restoringTab = true
    loading.value = true
    clearHistoryTimer()
    clearAutoSave()
    cancelDraft()
    currentPath.value = tab.path
    savedText = tab.savedText ?? tab.content
    content.value = tab.content
    blocks.value = parseBlocks(tab.content)
    activeIndex.value = -1
    history.value = [...(tab.history || [tab.content])]
    historyIndex.value = tab.historyIndex ?? 0
    isDirty.value = !!tab.dirty
    nextTick(() => {
      loading.value = false
      restoringTab = false
    })
  }

  function switchTab(id) {
    if (id === activeTabId.value) return
    const target = tabs.value.find((t) => t.id === id)
    if (!target) return
    saveActiveTabState()
    activeTabId.value = id
    applyTabState(target)
  }

  // 标签栏需要实时显示标题与未保存圆点：把当前文档的改动同步回当前标签记录
  watch([content, currentPath], () => {
    if (loading.value || restoringTab) return
    const tab = activeTab()
    if (!tab) return
    tab.content = content.value
    tab.path = currentPath.value
  })
  watch(isDirty, (value) => {
    if (restoringTab) return
    const tab = activeTab()
    if (tab) tab.dirty = value
  })

  // 开启标签页模式：把当前文档作为第一个标签页
  function enableTabMode() {
    flushHistory()
    const tab = makeTab(currentPath.value, content.value, isDirty.value, {
      history: history.value,
      historyIndex: historyIndex.value
    })
    tabs.value = [tab]
    activeTabId.value = tab.id
  }

  // 关闭标签页模式：只保留当前标签页，后续打开文件回到「当前窗口直接加载」。
  // 其余标签若有未保存修改，先弹确认，避免静默丢弃用户内容；
  // 返回 false 表示用户取消，调用方需把偏好开关恢复为 true。
  async function disableTabMode() {
    saveActiveTabState()
    const dirtyOthers = tabs.value.filter((t) => t.id !== activeTabId.value && t.dirty)
    if (dirtyOthers.length) {
      try {
        await ElMessageBox.confirm(
          `还有 ${dirtyOthers.length} 个标签页有未保存的修改，关闭标签页模式会丢弃这些内容，是否继续？`,
          '关闭标签页模式',
          {
            type: 'warning',
            confirmButtonText: '仍要关闭',
            cancelButtonText: '取消',
            customClass: 'unsaved-dialog'
          }
        )
      } catch (_) {
        return false
      }
    }
    const cur = activeTab()
    if (cur) {
      tabs.value = [cur]
      activeTabId.value = cur.id
    }
    return true
  }

  // 取消关闭时把 prefs.tabMode 设回 true 会再次触发 watch，
  // 用这个标记跳过那一次回调，避免走 enableTabMode 把保留的标签页重置掉。
  let revertingTabMode = false
  watch(() => prefs.tabMode, async (on) => {
    if (revertingTabMode) {
      revertingTabMode = false
      return
    }
    if (on) {
      enableTabMode()
    } else {
      const disabled = await disableTabMode()
      if (!disabled) {
        revertingTabMode = true
        prefs.tabMode = true
      }
    }
  })

  // 启动时已开启标签页模式：用初始文档创建首个标签页
  if (prefs.tabMode) enableTabMode()

  const currentName = computed(() => currentPath.value.split(/[\\/]/).pop() || '未命名文档')

  // 取文件所在目录：处理 Windows 盘符根目录（C:\a.md -> C:\）与 POSIX 根目录
  function parentDirOf(path) {
    const s = String(path || '')
    const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
    if (idx < 0) return ''
    if (idx === 0) return s.slice(0, 1)
    const dir = s.slice(0, idx)
    return /^[A-Za-z]:$/.test(dir) ? dir + s[idx] : dir
  }

  // 保存 / 导出对话框的默认目录：优先当前文档所在目录，其次用户打开的文件夹，
  // 避免对话框停在上一次使用过的无关目录，导致文件存到了用户没留意的地方。
  function defaultSaveDir() {
    return parentDirOf(currentPath.value) || folderPath.value || ''
  }

  // 文件大小格式化（用于导出成功提示）
  function formatBytes(size) {
    const n = Number(size) || 0
    if (n < 1024) return `${n} B`
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
    return `${(n / 1024 / 1024).toFixed(2)} MB`
  }

  // 文件面板的根目录：用户显式打开过文件夹则用它；否则跟随当前文件所在目录，
  // 这样直接打开单个 .md 时也能列出并搜索同目录（含子目录）下的所有 Markdown 文件。
  const fileRootPath = computed(() => folderPath.value || parentDirOf(currentPath.value))

  // 文件列表异步加载序号：快速切换文件/目录时丢弃过期结果，避免旧目录列表覆盖新目录
  let folderLoadSeq = 0

  // 清空自动跟随的文件列表（仅在未显式打开文件夹时生效）
  function clearAutoFileList() {
    if (folderPath.value) return
    folderLoadSeq += 1
    files.value = []
  }

  // 查找用文本要与编辑器里 textarea 的内容一致：代码块 source 带 ``` 围栏，需取正文。
  function findTextFor(block) {
    if (block.type === 'code') return parseCodeSource(block.source).code
    return toEditableText(block)
  }

  // 替换后写回 source：代码块要保留原来的围栏首行与结尾围栏。
  function writeFindText(block, text) {
    if (block.type !== 'code') return fromEditableText(block, text)
    const lines = (block.source || '').split('\n')
    const first = lines[0] || '```'
    const fence = parseCodeSource(block.source).fence
    const last = lines[lines.length - 1]
    const closed = lines.length > 1 && last.trimStart().startsWith(fence[0])
    return [first, text, ...(closed ? [last] : [])].join('\n')
  }

  // 按「可编辑文本」统计匹配（与编辑器里的光标偏移一致），逐处记录块索引与起止位置，
  // 这样同一块里的多处匹配也能被逐个定位。
  const findMatches = computed(() => {
    const query = findQuery.value.trim().toLowerCase()
    if (!query) return []
    const matches = []
    blocks.value.forEach((block, index) => {
      const text = findTextFor(block).toLowerCase()
      let from = 0
      let pos
      while ((pos = text.indexOf(query, from)) !== -1) {
        matches.push({ index, start: pos, end: pos + query.length })
        from = pos + query.length
      }
    })
    return matches
  })
  const matchCount = computed(() => findMatches.value.length)

  // 查询串一变，之前的匹配序号就失效，下一次「下一个」从第一处开始。
  watch(findQuery, () => { currentMatchIndex.value = -1 })

  // 大纲数据：只取 heading 块，正则拆出级别与文字，并去掉标题尾部的闭合并列 (#)。
  // 块索引 index 会作为跳转标识传给侧栏，点击后由视图层 activateBlock 定位。
  const headings = computed(() =>
    blocks.value
      .map((block, index) => ({ block, index }))
      .filter(({ block }) => block.type === 'heading')
      .map(({ block, index }) => {
        const match = block.source.match(/^(#{1,6})\s+(.+)$/)
        return {
          level: match ? match[1].length : 1,
          text: match ? match[2].replace(/\s+#+\s*$/, '').trim() : block.source,
          index
        }
      })
  )

  const filteredFiles = computed(() => {
    const q = searchQuery.value.trim().toLowerCase()
    if (!q) return files.value
    return files.value.filter((file) => file.relativePath.toLowerCase().includes(q))
  })

  // 字数统计：中日韩字符按「字」计，拉丁字母/数字/下划线/连字符按「词」计。
  // 【优化】用轻量正则剥离 Markdown 标记后再统计：标记符与链接 URL 不计入，
  // 与 Typora「统计可见文字」口径一致，且避免每次按键全量 render + 建 DOM。
  const wordCount = computed(() => {
    const text = stripMarkdownText(content.value)
    const chinese = (text.match(/[\u3400-\u9fff]/g) || []).length
    const words = (text.match(/[A-Za-z0-9_'-]+/g) || []).length
    return chinese + words
  })

  const lineCount = computed(() => content.value.split('\n').length)

  function syncContent() {
    content.value = serializeBlocks(blocks.value)
    pushHistory()
  }

  function clearHistoryTimer() {
    if (historyTimer) {
      clearTimeout(historyTimer)
      historyTimer = null
    }
  }

  // 把一版内容压入历史栈：先丢弃当前指针之后的 redo 分支，再追加新快照。
  // 每个快照是整篇 content 字符串（UTF-16 下约 2 字节/字符），因此按「总字节预算」
  // 决定栈深：全部快照合计不超过约 24MB，再夹在 [5, 100] 份之间。
  // 此前按「保底 20 份」会让 5MB 文档常驻 200MB 以上快照内存。
  const HISTORY_BUDGET_BYTES = 24 * 1024 * 1024
  function historyLimit() {
    const size = Math.max(content.value.length * 2, 1)
    return Math.min(100, Math.max(5, Math.floor(HISTORY_BUDGET_BYTES / size)))
  }
  function commitSnapshot(text) {
    if (history.value[historyIndex.value] === text) return
    history.value = history.value.slice(0, historyIndex.value + 1)
    history.value.push(text)
    const limit = historyLimit()
    while (history.value.length > limit) history.value.shift()
    historyIndex.value = history.value.length - 1
  }

  // 连续输入用 debounce 合并快照；撤销/重做前必须先把待提交的快照落地，
  // 否则「全部替换」这类批量操作的最终状态还没入栈，撤销会回退到更早（甚至空文档）。
  function pushHistory() {
    const snapshot = content.value
    if (history.value[historyIndex.value] === snapshot) {
      clearHistoryTimer()
      return
    }
    clearHistoryTimer()
    historyTimer = setTimeout(() => {
      historyTimer = null
      commitSnapshot(snapshot)
    }, 300)
  }

  function flushHistory() {
    if (!historyTimer) return
    clearHistoryTimer()
    commitSnapshot(content.value)
  }

  // 源码模式下直接编辑的是 content，不经过 syncContent，历史栈不会自动记录这段改动。
  // 退出源码模式、blocks 按源码重建后调用：把当前内容压入历史栈，
  // 否则退出后按 Ctrl+Z 会直接跳回进入源码模式前的旧快照，丢掉源码里写的内容。
  function syncHistoryWithContent() {
    flushHistory()
    commitSnapshot(content.value)
  }

  // 打开/新建/清空文档时，历史栈必须以该文档的初始内容重建，
  // 否则 history[0] 会停留在启动时的空草稿，撤销一次就回到空白。
  function resetHistory(text) {
    clearHistoryTimer()
    history.value = [text]
    historyIndex.value = 0
  }

  // 应用某个历史快照（撤销/重做共用）：重新 parseBlocks 重建整个块数组，
  // 同时用 loading 标志屏蔽 watch(content) 的「误标脏」，并从 nextTick 起恢复监听。
  function applySnapshot(text) {
    clearHistoryTimer()
    loading.value = true
    content.value = text
    blocks.value = parseBlocks(text)
    activeIndex.value = -1
    scheduleDraft(text)
    isDirty.value = text !== savedText
    nextTick(() => {
      loading.value = false
    })
  }

  // 撤销：先把 debounce 未落地的快照补齐，再回退一格。
  // 不 flush 的话，刚输入的内容还没入栈，撤销会跳过它退到更早版本。
  function undo() {
    flushHistory()
    if (historyIndex.value <= 0) return
    historyIndex.value--
    applySnapshot(history.value[historyIndex.value])
  }

  function redo() {
    flushHistory()
    if (historyIndex.value >= history.value.length - 1) return
    historyIndex.value++
    applySnapshot(history.value[historyIndex.value])
  }

  function setBlocksFromContent() {
    blocks.value = parseBlocks(content.value)
    activeIndex.value = -1
  }

  // 草稿写入 localStorage：300ms 防抖，且必须 try/catch —— 文档超过配额（~5MB）时
  // 每次按键同步写整篇不仅掉帧，还会在 watcher 里抛 QuotaExceededError。
  let draftTimer = null
  function persistDraft(text) {
    try {
      localStorage.setItem(DRAFT_KEY, text)
    } catch (_) {
      // 配额已满或隐私模式：放弃本次草稿写入，不影响正常编辑与保存
    }
  }
  function scheduleDraft(text) {
    if (draftTimer) clearTimeout(draftTimer)
    draftTimer = setTimeout(() => {
      draftTimer = null
      persistDraft(text)
    }, 300)
  }
  // 丢弃尚未落地的草稿定时器：切换文档/标签时必须调用，
  // 否则旧文档排队的回调会把上一个文档的内容写进 DRAFT_KEY，下次启动恢复出错内容。
  function cancelDraft() {
    if (draftTimer) {
      clearTimeout(draftTimer)
      draftTimer = null
    }
  }
  function flushDraft() {
    if (!draftTimer) return
    clearTimeout(draftTimer)
    draftTimer = null
    persistDraft(content.value)
  }
  // 关闭/刷新页面前把防抖中的草稿立即落地
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', flushDraft)
  }

  watch(content, () => {
    if (loading.value) return
    // 与最近保存点比较而不恒为 true：撤销回保存时的内容后不必再提示「未保存」
    isDirty.value = content.value !== savedText
    scheduleDraft(content.value)
  })

  watch(
    theme,
    (value) => {
      document.documentElement.classList.toggle('dark', value === 'dark')
      localStorage.setItem(THEME_KEY, value)
    },
    { immediate: true }
  )

  function notify(text, type = 'info', duration = 2200, options = {}) {
    ElMessage({ message: text, type, duration, ...options })
  }

  function requireTauri() {
    if (!isTauri) {
      notify('浏览器预览模式：文件操作请在桌面应用中使用', 'warning')
      return false
    }
    return true
  }

  function rememberRecentFile(path) {
    if (!prefs.rememberHistory) return
    const next = [path, ...recentFiles.value.filter((p) => p !== path)].slice(0, 30)
    recentFiles.value = next
    localStorage.setItem(RECENT_KEY, JSON.stringify(next))
  }

  // 未显式打开文件夹时，文件面板跟随当前文件所在目录；
  // 同一目录内切换无需重复扫描，列表为空（如刚从其他目录切过来）时补扫。
  function refreshFolderAfterPathChange(path, previousPath) {
    if (
      !folderPath.value &&
      (parentDirOf(path) !== parentDirOf(previousPath) || !files.value.length)
    ) {
      refreshFolder()
    }
  }

  // 标签页模式：打开文件到新标签页；已在标签页中打开则直接切换过去。
  // 当前若是空白未命名的标签页则复用它，避免多出一个空标签。
  async function openPathInTab(path) {
    const key = normalizeTabPath(path)
    const existing = tabs.value.find((t) => t.path && normalizeTabPath(t.path) === key)
    if (existing) {
      switchTab(existing.id)
      return
    }
    const previousPath = currentPath.value
    // 读盘期间先停掉旧文档排队的草稿写入，避免它把旧内容写进 DRAFT_KEY
    cancelDraft()
    try {
      const text = await invoke('read_file', { path })
      saveActiveTabState()
      const cur = activeTab()
      let tab
      if (cur && !cur.path && !cur.dirty && !String(cur.content || '').trim()) {
        tab = cur
        tab.path = path
        tab.content = text
        tab.savedText = text
        tab.dirty = false
        tab.history = [text]
        tab.historyIndex = 0
      } else {
        tabs.value.push(makeTab(path, text, false))
        tab = tabs.value[tabs.value.length - 1]
      }
      activeTabId.value = tab.id
      applyTabState(tab)
      refreshFolderAfterPathChange(path, previousPath)
      rememberRecentFile(path)
    } catch (error) {
      notify(String(error), 'error')
      // 读取失败时文档未切换，补写一次草稿避免刚才取消的写入丢失
      scheduleDraft(content.value)
    }
  }

  async function loadPath(path) {
    if (!requireTauri()) return
    if (prefs.tabMode) {
      await openPathInTab(path)
      return
    }
    const previousPath = currentPath.value
    cancelDraft()
    try {
      const text = await invoke('read_file', { path })
      clearAutoSave()
      loading.value = true
      savedText = text
      content.value = text
      currentPath.value = path
      setBlocksFromContent()
      resetHistory(text)
      isDirty.value = false
      refreshFolderAfterPathChange(path, previousPath)
      rememberRecentFile(path)
      // 关键：watch(content) 是异步的，必须等它执行完再放开 loading，
      // 否则 watch 执行时 loading 已是 false，会把刚加载的文件误判为「已修改」
      nextTick(() => { loading.value = false })
    } catch (error) {
      notify(String(error), 'error')
      loading.value = false
      scheduleDraft(content.value)
    }
  }

  /**
   * 打开文件前若当前文档有未保存修改，先弹确认框。
   * 返回 'save' | 'discard' | 'cancel'（与退出/关窗提示保持一致）。
   */
  async function confirmUnsavedBeforeOpen() {
    try {
      await ElMessageBox.confirm('当前文件有未保存的修改，是否保存？', '未保存的修改', {
        type: 'warning',
        confirmButtonText: '保存',
        cancelButtonText: '不保存',
        distinguishCancelAndClose: true,
        closeOnClickModal: false,
        customClass: 'unsaved-dialog'
      })
      return 'save'
    } catch (action) {
      return action === 'cancel' ? 'discard' : 'cancel'
    }
  }

  /**
   * 打开文件对话框：始终在当前窗口加载所选文件。
   * 之前当前窗口有内容时会 new WebviewWindow 开新窗口，但在 Windows 上 WebView2
   * 创建第二个 webview 容易失败（HRESULT 0x8007139F 组或资源的状态不正确），
   * 导致弹「打开窗口失败」且文件打不开。改为单窗口加载，并在覆盖前确认未保存修改。
   */
  async function openFile() {
    if (!requireTauri()) return
    const selected = await invoke('pick_document')
    if (!selected) return
    // 标签页模式：直接在当前窗口新开一个标签页，不影响当前文档，无需覆盖前确认
    if (prefs.tabMode) {
      await openPathInTab(selected)
      return
    }
    if (isDirty.value) {
      const choice = await confirmUnsavedBeforeOpen()
      if (choice === 'cancel') return
      if (choice === 'save') {
        const saved = await saveFile()
        if (!saved) return
      }
    }
    await loadPath(selected)
  }

  async function openFolder() {
    if (!requireTauri()) return
    const selected = await invoke('pick_folder', { title: '打开文件夹' })
    if (!selected) return
    folderPath.value = selected
    await refreshFolder()
  }

  async function refreshFolder() {
    const root = fileRootPath.value
    if (!root) {
      folderLoadSeq += 1
      files.value = []
      return
    }
    if (!isTauri) return
    const seq = ++folderLoadSeq
    try {
      const list = await invoke('list_markdown_files', { dir: root })
      if (seq === folderLoadSeq) files.value = list
    } catch (error) {
      if (seq !== folderLoadSeq) return
      files.value = []
      // 自动跟随当前文件目录失败时不弹窗打扰；用户显式打开文件夹失败才提示
      if (folderPath.value) notify(String(error), 'error')
    }
  }

  /**
   * 保存文档。saveAs=true 或尚无 currentPath 时弹保存对话框；否则覆盖原文件。
   * 返回 boolean 供关闭确认流程判断——用户取消对话框时返回 false，不应关闭窗口。
   */
  async function saveFile(saveAs = false) {
    if (!requireTauri()) return false
    try {
      let path = currentPath.value
      if (!path || saveAs) {
        const picked = await invoke('pick_save_path', {
          fileName: currentName.value === '未命名文档' ? 'untitled.md' : currentName.value,
          kind: 'md',
          defaultDir: defaultSaveDir()
        })
        if (!picked) return false
        // 标签页模式下保存到另一个已打开标签页的路径会造成两个标签互相覆盖，直接拒绝
        if (prefs.tabMode) {
          const key = normalizeTabPath(picked)
          const clash = tabs.value.find(
            (t) => t.id !== activeTabId.value && t.path && normalizeTabPath(t.path) === key
          )
          if (clash) {
            notify('该文件已在另一个标签页中打开，请先关闭那个标签页再另存', 'warning')
            return false
          }
        }
        path = picked
      }
      clearAutoSave()
      // 写入期间用户可能继续输入：先取快照，写完后只把「快照」记为已保存，
      // 若当前内容已变化则保持未保存状态，避免竞态下把新输入误判为已落盘。
      const snapshot = content.value
      await invoke('write_file', { path, content: snapshot })
      currentPath.value = path
      savedText = snapshot
      if (content.value === snapshot) isDirty.value = false
      notify('保存成功', 'success')
      await refreshFolder()
      return true
    } catch (error) {
      notify(String(error), 'error')
      return false
    }
  }

  // 导出用的样式：内联到 HTML 中，不依赖编辑器自身的 CSS 变量，
  // 保证导出文件脱离应用也能正确显示，并针对打印做分页优化。
  const EXPORT_CSS = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body {
  max-width: 860px;
  margin: 40px auto;
  padding: 0 24px;
  color: #2f3440;
  background: #fff;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC',
    'Hiragino Sans GB', 'Microsoft YaHei', sans-serif;
  font-size: 16px;
  line-height: 1.75;
}
h1, h2, h3, h4, h5, h6 { margin: 1.8em 0 0.7em; font-weight: 650; line-height: 1.35; }
h1 { font-size: 1.9em; padding-bottom: 0.3em; border-bottom: 1px solid #e4e7ed; }
h2 { font-size: 1.5em; padding-bottom: 0.25em; border-bottom: 1px solid #e4e7ed; }
h3 { font-size: 1.25em; }
h4 { font-size: 1.1em; }
h5, h6 { font-size: 1em; }
p { margin: 0 0 1em; }
a { color: #4c7dff; text-decoration: none; }
blockquote {
  margin: 0 0 1em;
  padding: 0.4em 1em;
  border-left: 3px solid #4c7dff;
  background: rgba(76, 125, 255, 0.08);
  color: #5c6370;
  border-radius: 0 5px 5px 0;
  /* 与编辑器内引用块一致：空引用也保持最小高度，不塌陷成一条 */
  min-height: 2.4em;
  box-sizing: border-box;
}
blockquote p:last-child { margin-bottom: 0; }
ul, ol { margin: 0 0 1em; padding-left: 1.8em; }
li { margin: 0.2em 0; }
li > p { margin-bottom: 0.3em; }
code {
  padding: 0.15em 0.4em;
  border-radius: 4px;
  background: #f5f6f8;
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', monospace;
  font-size: 0.88em;
}
pre {
  margin: 0 0 1em;
  padding: 14px 16px;
  border: 1px solid #e4e7ed;
  border-radius: 7px;
  background: #f5f6f8;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
  line-height: 1.6;
}
pre code { display: block; padding: 0; background: transparent; font-size: inherit; }
table { width: 100%; margin: 0 0 1em; border-collapse: collapse; table-layout: fixed; font-size: 0.94em; }
th, td { padding: 7px 12px; border: 1px solid #e4e7ed; text-align: left; }
th { background: #f7f8fa; font-weight: 600; }
tr:nth-child(even) td { background: #f7f8fa; }
img { max-width: 100%; border-radius: 5px; }
hr { height: 2px; margin: 2em 0; border: 0; border-radius: 1px; background: #b4bac6; }
input[type='checkbox'] { margin-right: 5px; }
ul.contains-task-list, ol.contains-task-list { list-style: none; padding-left: 0.7em; }
li.task-list-item { list-style: none; }
.task-list-checkbox {
  display: inline-block;
  box-sizing: border-box;
  width: 16px;
  height: 16px;
  margin-right: 6px;
  border: 1.5px solid #b6bdc9;
  border-radius: 3px;
  background: #ffffff;
  color: #ffffff;
  font-size: 12px;
  font-weight: 700;
  line-height: 13px;
  text-align: center;
  vertical-align: -3px;
}
.task-list-checkbox.checked { background: #4c7dff; border-color: #4c7dff; }
.hljs-comment, .hljs-quote { color: #1a9c5b; font-weight: 600; }
.hljs-keyword, .hljs-literal, .hljs-type { color: #e0163d; }
.hljs-string, .hljs-regexp, .hljs-addition { color: #0a58d6; font-weight: 500; }
.hljs-number, .hljs-symbol, .hljs-bullet, .hljs-meta { color: #a626a4; }
.hljs-title, .hljs-section, .hljs-name { color: #8250df; font-weight: 600; }
.hljs-attr, .hljs-variable, .hljs-template-variable { color: #c24e00; }
.hljs-built_in, .hljs-class .hljs-title { color: #d1242f; }
.hljs-selector-tag, .hljs-selector-class, .hljs-selector-id { color: #0a8f3c; }
.hljs-attribute { color: #0a58d6; }
.hljs-attr-value { color: #8250df; }
.hljs-emphasis { font-style: italic; }
.hljs-strong { font-weight: 700; }
@media print {
  body { max-width: none; margin: 0; padding: 0; font-size: 12pt; }
  h1, h2, h3, h4, h5, h6, pre, blockquote, table, img { break-inside: avoid; }
  a { color: inherit; }
}
`

  // 把导出样式限定到离屏容器内，避免截图时污染编辑器自身样式。
  // body/:root 映射到容器自身，其余选择器加容器前缀；@media print 在屏幕截图中不生效，去掉。
  function scopeExportCss(css, scope) {
    return css
      .replace(/@media print\s*\{[\s\S]*?\n\}/g, '')
      .replace(/(^|})\s*([^{}@]+?)\s*\{/g, (full, prev, selectors) => {
        const parts = selectors.split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => {
            if (s === 'body' || s === ':root') return scope
            if (s === '*') return `${scope} *`
            if (s.startsWith('*')) return s
            return `${scope} ${s}`
          })
        return `${prev}\n${parts.join(', ')} {`
      })
  }

  function escapeHtml(text) {
    return String(text || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  }

  // 读取数值型导出偏好：非法值回退默认并夹在合理区间，避免旧配置或手改 localStorage 导致异常
  function prefNum(value, fallback, min, max) {
    const n = Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, n))
  }

  // 生成自包含的 HTML 文档（含样式），用于导出与打印
  function buildDocumentHtml() {
    const title = currentName.value.replace(/\.(md|markdown)$/i, '') || '未命名文档'
    const fontSize = Math.round(prefNum(prefs.htmlFontSize, 16, 12, 24))
    const styleTag = prefs.htmlSelfContained
      ? `<style>${EXPORT_CSS}${fontSize !== 16 ? `\n.markdown-body { font-size: ${fontSize}px; }` : ''}</style>\n`
      : '<!-- 已关闭内嵌样式，仅导出正文内容 -->\n'
    const titleHtml = prefs.htmlIncludeTitle
      ? `<h1 class="export-doc-title">${escapeHtml(title)}</h1>\n`
      : ''
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}</title>
${styleTag}</head>
<body>
<article class="markdown-body">
${titleHtml}${renderDocumentHtml(content.value)}
</article>
</body>
</html>`
  }

  async function exportHtml() {
    if (!requireTauri()) return false
    try {
      const base = currentName.value.replace(/\.(md|markdown)$/i, '') || '未命名文档'
      const picked = await invoke('pick_save_path', {
        fileName: `${base}.html`,
        kind: 'html',
        defaultDir: defaultSaveDir()
      })
      if (!picked) return false
      await invoke('write_file', { path: picked, content: buildDocumentHtml() })
      notify('导出 HTML 成功', 'success')
      return true
    } catch (error) {
      notify(String(error), 'error')
      return false
    }
  }

  // 导出进度：visible 控制全局遮罩显隐，percent 0-100，text 为当前阶段提示。
  // busy 防止导出过程中重复触发（同一时刻只允许一个 html2canvas 任务）。
  const exportProgress = reactive({ visible: false, busy: false, percent: 0, text: '' })
  function updateExportProgress(percent, text) {
    exportProgress.visible = true
    exportProgress.percent = Math.max(0, Math.min(100, Math.round(percent)))
    if (text !== undefined) exportProgress.text = text
  }
  function hideExportProgress() {
    exportProgress.visible = false
    exportProgress.percent = 0
    exportProgress.text = ''
  }

  // 导出成功提示：展示文件大小与完整落盘路径，并提供「打开所在文件夹」快捷入口
  function notifyPdfSuccess(written, picked) {
    const savedPath = written?.path || picked
    const savedSize = written?.bytes ?? 0
    notify(
      h('div', { class: 'export-toast' }, [
        h('div', { class: 'export-toast-title' }, `已导出 PDF（${formatBytes(savedSize)}）`),
        h('div', { class: 'export-toast-path' }, savedPath),
        h('button', {
          type: 'button',
          class: 'export-toast-action',
          onClick: () => { revealItemInDir(savedPath).catch(() => {}) }
        }, '打开所在文件夹')
      ]),
      'success',
      8000,
      { customClass: 'export-result-toast', showClose: true }
    )
  }

  // 使用浏览器打印导出矢量 PDF（偏好设置「导出 → PDF → 使用浏览器打印」）。
  // 不经过 html2canvas：把渲染后的文档放进打印专用容器（屏幕下移出视口，
  // 打印媒体下隐藏应用界面），由 WebView2 原生 Page.printToPDF 排版并分页，
  // 文字保持矢量、可选中可搜索，体积通常比逐页位图小一个量级，也没有 canvas 内存占用。
  async function exportPdfByBrowserPrint(picked) {
    const PDF_PAGE_SIZES_IN = {
      a4: [595.28 / 72, 841.89 / 72],
      a3: [841.89 / 72, 1190.55 / 72],
      letter: [612 / 72, 792 / 72]
    }
    const [paperWidth, paperHeight] = PDF_PAGE_SIZES_IN[prefs.pdfPageSize] || PDF_PAGE_SIZES_IN.a4
    const marginIn = prefNum(prefs.pdfMargin, 36, 0, 96) / 72

    const style = document.createElement('style')
    style.textContent = [
      scopeExportCss(EXPORT_CSS, '.miao-print-scope'),
      // 屏幕下把打印容器移出视口，不影响当前编辑界面
      `.miao-print-scope { position: fixed !important; left: -10000px; top: 0; width: 794px; max-width: none; margin: 0; padding: 0; z-index: -1; }`,
      // 打印媒体下隐藏应用与所有浮层，只输出正文；分页交给 Chromium，标题不与正文分离
      `@media print {
        html, body { height: auto !important; min-height: 0 !important; margin: 0 !important; padding: 0 !important; overflow: visible !important; background: #fff !important; }
        body > *:not(.miao-print-scope) { display: none !important; }
        .miao-print-scope { position: static !important; left: auto !important; top: auto !important; width: auto !important; max-width: none !important; margin: 0 !important; padding: 0 !important; z-index: auto !important; }
        .miao-print-scope h1, .miao-print-scope h2, .miao-print-scope h3,
        .miao-print-scope h4, .miao-print-scope h5, .miao-print-scope h6 { break-after: avoid; }
        .miao-print-scope img, .miao-print-scope tr { break-inside: avoid; }
        .miao-print-scope pre, .miao-print-scope blockquote, .miao-print-scope table { break-inside: auto; }
      }`
    ].join('\n')
    document.head.appendChild(style)

    const host = document.createElement('div')
    host.className = 'miao-print-scope'
    const article = document.createElement('article')
    article.className = 'markdown-body'
    article.innerHTML = renderDocumentHtml(content.value)
    // 打印时本地图片需要 webview 可加载的 asset 地址（导出的 HTML 仍保留原文相对路径）
    article.querySelectorAll('img').forEach((img) => {
      const raw = img.getAttribute('src') || ''
      const resolved = resolveImageUrl(raw)
      if (resolved && resolved !== raw) img.setAttribute('src', resolved)
    })
    host.appendChild(article)
    document.body.appendChild(host)
    try {
      updateExportProgress(10, '正在准备打印内容…')
      const images = Array.from(host.querySelectorAll('img'))
      if (images.length) {
        let loaded = 0
        updateExportProgress(15, `正在加载图片 0/${images.length}…`)
        await Promise.all(images.map((img) => (img.complete
          ? Promise.resolve()
          : new Promise((resolve) => {
            img.onload = resolve
            img.onerror = resolve
            setTimeout(resolve, 3000)
          })).then(() => {
          loaded += 1
          updateExportProgress(15 + Math.round((loaded / images.length) * 25), `正在加载图片 ${loaded}/${images.length}…`)
        })))
      }
      updateExportProgress(45, '正在使用浏览器打印生成 PDF…')
      await nextTick()
      const written = await invoke('pdf_print_to_file', {
        path: picked,
        options: {
          paperWidth,
          paperHeight,
          marginTop: marginIn,
          marginBottom: marginIn,
          marginLeft: marginIn,
          marginRight: marginIn
        }
      })
      updateExportProgress(98, '正在写入文件…')
      return written
    } finally {
      host.remove()
      style.remove()
    }
  }

  // 导出 PDF：按 A4 分页把内容分块渲染为位图后写入真正的 .pdf 文件，
  // 通过保存对话框由用户指定位置，无需经过系统打印对话框。
  //
  // 关键点：
  // 1) 不能把整篇文档一次交给 html2canvas 截成一张图 —— 文档过长时 canvas 高度
  //    会超过 Chromium 上限（约 32767px，scale=2 下仅约 20 页 A4），超出后拿到
  //    的 canvas 是空白的。这里先把顶层块按页高装进定高的「页容器」，再逐页截图。
  // 2) PDF 的组装与落盘全部在后端流式完成：每页 canvas 编码成 JPEG 后立刻通过
  //    IPC 原始字节通道交给 Rust 追加写入磁盘临时文件，前端内存里始终只有当前
  //    页的图像（数百 KB），不再像 jsPDF 那样把整份 PDF（几百页可达上百 MB）
  //    累积在 WebView2 里，导出结束后内存也能及时回落。
  async function exportPdf() {
    if (!requireTauri()) return false
    if (exportProgress.busy) return false
    exportProgress.busy = true
    // 大对象引用统一提到外层，在 finally 中显式置空：导出过程中产生的 canvas
    // 与页面 DOM 不再被闭包/调用栈拖住，帮助引擎尽早判定不可达并回收。
    let host = null
    let pages = []
    let sessionOpen = false
    let finished = false
    try {
      const base = currentName.value.replace(/\.(md|markdown)$/i, '') || '未命名文档'
      // 先选保存位置：后端拿到授权路径后即可边渲染边流式写入临时文件，
      // 不必等整份 PDF 在内存里组装完成再一次性写入，也避免渲染完才被用户取消。
      const picked = await invoke('pick_save_path', {
        fileName: `${base}.pdf`,
        kind: 'pdf',
        defaultDir: defaultSaveDir()
      })
      if (!picked) return false
      // 偏好设置勾选「使用浏览器打印」时走矢量导出，不加载 html2canvas
      if (prefs.pdfUseBrowserPrint) {
        const written = await exportPdfByBrowserPrint(picked)
        finished = true
        notifyPdfSuccess(written, picked)
        return true
      }
      updateExportProgress(0, '正在准备内容…')
      const { default: html2canvas } = await import('html2canvas')
      await invoke('pdf_begin', { path: picked })
      sessionOpen = true

      // 纸张尺寸（单位 pt）与 PDF 设置：读取偏好设置，非法值回退到原来的默认值
      const PDF_PAGE_SIZES = {
        a4: [595.28, 841.89],
        a3: [841.89, 1190.55],
        letter: [612, 792]
      }
      const [pageW, pageH] = PDF_PAGE_SIZES[prefs.pdfPageSize] || PDF_PAGE_SIZES.a4
      const margin = prefNum(prefs.pdfMargin, 36, 0, 96)
      const contentW = pageW - margin * 2
      const contentH = pageH - margin * 2

      // 排版基准：A4 + 36pt 边距时页宽为 842 CSS px（内容区 794px + 左右 24px 内边距）。
      // cssToPt 固定为「A4 内容宽 / 842」，更换纸张或页边距时只改变每页可容纳的 CSS 宽度，
      // 字号在 PDF 中的物理大小保持不变（大纸张放更多内容，而不是把字整体放大）。
      const pagePadX = 24
      const BASE_CSS_W = 842
      const BASE_CONTENT_W = 595.28 - 36 * 2
      const cssToPt = BASE_CONTENT_W / BASE_CSS_W
      const pageCssW = Math.max(320, Math.round(contentW / cssToPt))
      const pageMaxH = Math.floor(contentH / cssToPt)

      const style = document.createElement('style')
      style.textContent = scopeExportCss(EXPORT_CSS, '.miao-export-scope')
      document.head.appendChild(style)

      // 在主文档中创建离屏容器承载内容。html2canvas 对同源主 DOM 的截图兼容性
      // 远好于 iframe（iframe 常因 srcdoc/canvas 跨域导致整页空白）。
      host = document.createElement('div')
      host.className = 'miao-export-scope'
      host.style.cssText = [
        'position:fixed', 'left:-10000px', 'top:0', `width:${pageCssW}px`,
        'max-width:none', 'margin:0', 'padding:0', 'background:transparent', 'z-index:-1'
      ].join(';')
      const article = document.createElement('article')
      article.className = 'markdown-body'
      article.innerHTML = renderDocumentHtml(content.value)
      host.appendChild(article)
      document.body.appendChild(host)

      try {
        // 等待图片（含 asset 协议的本地图片）加载完成：图片高度会影响分页测量
        const images = Array.from(host.querySelectorAll('img'))
        if (images.length) {
          let loadedImages = 0
          updateExportProgress(3, `正在加载图片 0/${images.length}…`)
          await Promise.all(images.map((img) => (img.complete
            ? Promise.resolve()
            : new Promise((resolve) => {
              img.onload = resolve
              img.onerror = resolve
              setTimeout(resolve, 3000)
            })).then(() => {
            loadedImages += 1
            updateExportProgress(3 + Math.round((loadedImages / images.length) * 5), `正在加载图片 ${loadedImages}/${images.length}…`)
          })))
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
        updateExportProgress(8, '正在排版分页…')
        await nextTick()

        const createPage = () => {
          const el = document.createElement('div')
          el.className = 'miao-export-page'
          el.style.cssText = `width:${pageCssW}px;height:${pageMaxH}px;padding:0 ${pagePadX}px;overflow:hidden;background:#fff;box-sizing:border-box;`
          return el
        }
        const isHeading = (node) => node.nodeType === 1 && /^H[1-6]$/.test(node.nodeName)

        // 1) 把顶层块依次装页：当前页装不下就整块挪到下一页（不切在块中间）
        const blocks = Array.from(article.childNodes).filter(
          (node) => node.nodeType === 1 || (node.nodeType === 3 && node.textContent.trim())
        )
        article.remove()
        let page = createPage()
        host.appendChild(page)
        for (const node of blocks) {
          page.appendChild(node)
          if (page.scrollHeight <= pageMaxH + 1) continue
          if (page.childNodes.length === 1) continue // 单块本身超过一页，留给后面按页裁切
          page.removeChild(node)
          // 避免标题孤立在页尾：把页尾标题一起带到下一页
          let moveAlong = null
          const last = page.lastElementChild
          if (last && isHeading(last) && page.childNodes.length > 1) {
            moveAlong = last
            page.removeChild(last)
          }
          page = createPage()
          host.appendChild(page)
          if (moveAlong) page.appendChild(moveAlong)
          page.appendChild(node)
        }
        pages = Array.from(host.querySelectorAll('.miao-export-page'))

        // 预估最终 PDF 页数：普通页按 1 页计，单块超页按可切出的段数计，用于渲染进度展示
        const totalPages = Math.max(1, pages.reduce(
          (n, el) => n + Math.max(1, Math.ceil(el.scrollHeight / pageMaxH)), 0
        ))
        // 渲染阶段进度区间 10% → 94%，按已完成页数线性推进
        let donePages = 0
        const renderPercent = () => 10 + Math.round((donePages / totalPages) * 84)
        const showRenderProgress = (from, to) => {
          const label = from === to
            ? `正在渲染第 ${from}/${totalPages} 页…`
            : `正在渲染第 ${from}–${to}/${totalPages} 页…`
          updateExportProgress(renderPercent(), label)
        }
        updateExportProgress(10, `正在渲染（共 ${totalPages} 页）…`)
        await nextTick()

        // 2) 逐页截图：连续的普通页合并成一批，一次 html2canvas 后按页裁切
        //    （单批 canvas 高度见 MAX_CANVAS_PX，避免超出浏览器上限）；
        //    单块超页的「高页」单独展开后按页高纵向裁切。
        // 截图倍率：默认 1.5（约 108 DPI，像素量为 2 倍的 56%）；可在「偏好设置 → 导出」调整
        const CAPTURE_SCALE = prefNum(prefs.pdfScale, 1.5, 1, 2)
        // 单张批量 canvas 高度控制在约 12000px（1.5 倍下约 6 页、像素内存约 56MB），
        // 避免超出浏览器 canvas 高度上限并压低导出时的像素内存峰值。
        const MAX_CANVAS_PX = 12000
        // 同时限制单张 canvas 的总像素面积，避免 A3 等更宽的纸张让批次像素内存膨胀
        const MAX_CANVAS_PIXELS = 16 * 1024 * 1024
        // JPEG 质量默认 0.85：正文与代码文字边缘仍清晰，体积明显小于 0.92
        const JPEG_QUALITY = prefNum(prefs.pdfJpegQuality, 0.85, 0.3, 1)
        // 每页在 canvas 中的整数像素高度与宽度：切片与批次都按它对齐，避免倍率非整数时出现半像素行
        const pagePxW = Math.round(pageCssW * CAPTURE_SCALE)
        const pagePxH = Math.round(pageMaxH * CAPTURE_SCALE)
        const batchMaxPages = Math.min(
          Math.max(1, Math.floor(MAX_CANVAS_PX / pagePxH)),
          Math.max(1, Math.floor(MAX_CANVAS_PIXELS / (pagePxW * pagePxH)))
        )
        // canvas 的像素内存（backing store）不会随 JS 变量失效立即释放，要等 GC；
        // 批量导出时每张整页 canvas 都是十几 MB，必须显式清零尺寸，把内存马上交还。
        const releaseCanvas = (canvas) => {
          if (canvas) {
            canvas.width = 0
            canvas.height = 0
          }
        }
        // 把单页 canvas 编码成 JPEG 后立刻交给后端追加到 PDF 文件：
        // 前端内存里始终只有当前这一页的图像字节（数百 KB），不再像 jsPDF
        // 那样把整份文档的图像累计在 JS 内存直到最后 output()。
        const addPageImage = async (canvas, hCss) => {
          const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY))
          if (!blob) throw new Error('页面渲染失败，无法生成 PDF')
          const jpeg = new Uint8Array(await blob.arrayBuffer())
          // 原始字节走 IPC 的 application/octet-stream 通道，页面参数放请求头
          await invoke('pdf_append_page', jpeg, {
            headers: {
              'x-page-width': String(contentW),
              'x-page-height': (hCss * cssToPt).toFixed(3),
              'x-page-x': String(margin),
              'x-page-y': String(margin)
            }
          })
          donePages += 1
          // 不改 text：保留「正在渲染第 x 页」直到下一段开始，只推进进度条
          updateExportProgress(renderPercent())
        }
        // html2canvas 每次截图都会把整个 document 克隆进一个隐藏 iframe，并对克隆到的
        // 每个元素调用 3 次 getComputedStyle。默认会连 #app 整个界面和 host 里尚未截的
        // 上百页容器一起克隆 —— 580 页文档会克隆数百页 DOM 近百次，产生大量临时对象，
        // 把 WebView2 渲染进程的堆撑到数百 MB，且导出后长时间不回落。
        // 这里用 ignoreElements 把克隆范围收窄为「<head>（样式表）+ 目标元素的祖先链 +
        // 目标子树」，其余界面和其它页容器直接跳过，渲染结果不变但分配量大幅下降。
        const captureOptionsFor = (target) => ({
          backgroundColor: '#ffffff',
          scale: CAPTURE_SCALE,
          useCORS: true,
          logging: false,
          windowWidth: pageCssW,
          ignoreElements: (el) => {
            if (el === target || target.contains(el) || el.contains(target)) return false
            if (el.nodeName === 'HEAD' || (el.closest && el.closest('head'))) return false
            return true
          }
        })

        let index = 0
        while (index < pages.length) {
          const pageEl = pages[index]
          const totalH = pageEl.scrollHeight
          if (totalH > pageMaxH + 1) {
            // 超长代码块 / 表格等单块内容：先把容器高度撑开再按 y 偏移分段裁剪
            pageEl.style.height = `${totalH}px`
            pageEl.style.overflow = 'visible'
            for (let offset = 0; offset < totalH; offset += pageMaxH) {
              const hCss = Math.min(pageMaxH, totalH - offset)
              showRenderProgress(donePages + 1, donePages + 1)
              await nextTick()
              const canvas = await html2canvas(pageEl, {
                ...captureOptionsFor(pageEl),
                x: 0,
                y: offset,
                width: pageCssW,
                height: hCss
              })
              try {
                await addPageImage(canvas, hCss)
              } finally {
                releaseCanvas(canvas)
              }
            }
            pageEl.style.height = `${pageMaxH}px`
            pageEl.style.overflow = 'hidden'
            // 已截完的页立即移出文档并断开引用，让 Blink 尽早回收这部分 DOM
            pages[index] = null
            pageEl.remove()
            index += 1
            continue
          }

          // 收集连续的正常页（遇到高页就停，保证同一批里页高完全一致）
          const run = []
          while (index < pages.length && run.length < batchMaxPages) {
            const el = pages[index]
            if (el.scrollHeight > pageMaxH + 1) break
            run.push(el)
            index += 1
          }
          if (run.length === 1) {
            showRenderProgress(donePages + 1, donePages + 1)
            await nextTick()
            const canvas = await html2canvas(run[0], {
              ...captureOptionsFor(run[0]),
              width: pageCssW,
              height: pageMaxH
            })
            try {
              await addPageImage(canvas, pageMaxH)
            } finally {
              releaseCanvas(canvas)
            }
            run[0].remove()
            pages[index - 1] = null
            continue
          }
          // 整批挪进临时容器再截图，html2canvas 只需解析这一批的 DOM
          const startIndex = index - run.length
          const batch = document.createElement('div')
          batch.style.cssText = 'margin:0;padding:0;'
          run.forEach((el) => batch.appendChild(el))
          host.appendChild(batch)
          showRenderProgress(donePages + 1, donePages + run.length)
          await nextTick()
          const canvas = await html2canvas(batch, {
            ...captureOptionsFor(batch),
            width: pageCssW,
            height: pageMaxH * run.length
          })
          try {
            for (let y0 = 0; y0 < canvas.height; y0 += pagePxH) {
              const hPx = Math.min(pagePxH, canvas.height - y0)
              const slice = document.createElement('canvas')
              slice.width = canvas.width
              slice.height = hPx
              const ctx = slice.getContext('2d')
              ctx.fillStyle = '#ffffff'
              ctx.fillRect(0, 0, slice.width, slice.height)
              ctx.drawImage(canvas, 0, y0, canvas.width, hPx, 0, 0, canvas.width, hPx)
              try {
                await addPageImage(slice, hPx / CAPTURE_SCALE)
              } finally {
                releaseCanvas(slice)
              }
            }
          } finally {
            releaseCanvas(canvas)
            batch.remove()
          }
          // 该批页容器已随 batch 移出文档，清掉数组引用让这部分 DOM 能立刻被回收
          for (let i = startIndex; i < index; i++) pages[i] = null
          run.length = 0
        }

        updateExportProgress(95, '正在完成 PDF 文件…')
        await nextTick()
        // 后端写完 trailer 与交叉引用表、原子改名并回读校验后返回真实路径与大小
        const written = await invoke('pdf_finish')
        finished = true
        sessionOpen = false
        notifyPdfSuccess(written, picked)
        return true
      } finally {
        host?.remove()
        style.remove()
        // 断掉仍指向大对象的引用（页面 DOM 等），让 GC 在下一轮就能回收
        pages.length = 0
        host = null
      }
    } catch (error) {
      // 出错时让后端关闭并删除未写完的临时 PDF，避免留下半成品
      if (sessionOpen && !finished) await invoke('pdf_cancel').catch(() => {})
      notify(String(error), 'error')
      return false
    } finally {
      hideExportProgress()
      exportProgress.busy = false
      // 导出结束后请后端通知 WebView2 主动回收渲染进程内存：
      // V8 / Blink 不会立即把空闲页归还系统，任务管理器里会长时间维持高水位
      if (finished) invoke('release_webview_memory').catch(() => {})
    }
  }

  // 清除未保存的草稿
  function clearDrafts() {
    localStorage.removeItem(DRAFT_KEY)
    clearAutoSave()
    cancelDraft()
    savedText = WELCOME_MD
    content.value = WELCOME_MD
    setBlocksFromContent()
    resetHistory(WELCOME_MD)
    currentPath.value = ''
    clearAutoFileList()
    isDirty.value = false
    notify('已清空未保存的草稿', 'success')
  }

  // 清除历史文件记录
  function clearHistory() {
    recentFiles.value = []
    folderPath.value = ''
    if (currentPath.value) refreshFolder()
    else {
      folderLoadSeq += 1
      files.value = []
    }
    try { localStorage.removeItem(RECENT_KEY) } catch (_) { /* 忽略 */ }
    notify('已清除历史文件记录', 'success')
  }

  // 自动保存：内容变化后延时写入当前文件（仅有明确路径时，避免弹出保存对话框）。
  // 调度挂在 content 变化上，而不是只依赖 isDirty 的 false→true 跳变：
  // 上次写入失败后 isDirty 一直是 true，若只看跳变，后续输入再也不会触发保存。
  function clearAutoSave() {
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer)
      autoSaveTimer = null
    }
    if (autoSaveRetry) {
      clearTimeout(autoSaveRetry)
      autoSaveRetry = null
    }
  }
  function scheduleAutoSave() {
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer)
      autoSaveTimer = null
    }
    if (!prefs.autoSave || !isDirty.value || !currentPath.value) return
    const path = currentPath.value
    autoSaveTimer = setTimeout(async () => {
      autoSaveTimer = null
      if (!prefs.autoSave || !isDirty.value || currentPath.value !== path) return
      const snapshot = content.value
      try {
        await invoke('write_file', { path, content: snapshot })
        savedText = snapshot
        if (content.value === snapshot) isDirty.value = false
        else scheduleAutoSave()
      } catch (_) {
        // 静默失败，避免打断写作；5 秒后重试（目标文件可能被其他程序短暂占用）
        if (autoSaveRetry) clearTimeout(autoSaveRetry)
        autoSaveRetry = setTimeout(() => {
          autoSaveRetry = null
          scheduleAutoSave()
        }, 5000)
      }
    }, 1500)
  }
  watch([content, isDirty, currentPath, () => prefs.autoSave], scheduleAutoSave)

  // 新建：用带一级标题的模板初始化，重置路径/脏标记/历史栈，并激活首块准备输入。
  // 注意不清空 content 对应的草稿 watch —— watch 会在下一次输入时自动写入新草稿。
  function newFile() {
    const text = '# 未命名文档\n\n'
    // 标签页模式：新建文档开一个新标签页，不覆盖当前文档
    if (prefs.tabMode) {
      saveActiveTabState()
      tabs.value.push(makeTab('', text, false))
      const tab = tabs.value[tabs.value.length - 1]
      activeTabId.value = tab.id
      applyTabState(tab)
      activateBlock(0, 'end')
      notify('已新建文档')
      return
    }
    savedText = text
    clearAutoSave()
    cancelDraft()
    content.value = text
    setBlocksFromContent()
    resetHistory(text)
    currentPath.value = ''
    clearAutoFileList()
    isDirty.value = false
    // 激活第一行，让 BlockEditor 的 active watch 自动聚焦，无需再点一下
    activateBlock(0, 'end')
    notify('已新建文档')
  }

  // 关闭标签页：先切到该标签；有未保存修改时弹「保存 / 不保存 / 取消」。
  // 关掉最后一个标签页时补一个空白标签页，界面不会出现空窗。
  async function closeTab(id) {
    const idx = tabs.value.findIndex((t) => t.id === id)
    if (idx < 0) return
    if (id !== activeTabId.value) switchTab(id)
    if (isDirty.value) {
      const choice = await confirmUnsavedBeforeOpen()
      if (choice === 'cancel') return
      if (choice === 'save') {
        const saved = await saveFile()
        if (!saved) return
      }
    }
    const closeIdx = tabs.value.findIndex((t) => t.id === id)
    if (closeIdx < 0) return
    tabs.value.splice(closeIdx, 1)
    if (!tabs.value.length) {
      tabs.value.push(makeTab('', '', false))
      const blank = tabs.value[0]
      activeTabId.value = blank.id
      applyTabState(blank)
      return
    }
    const next = tabs.value[Math.min(closeIdx, tabs.value.length - 1)]
    activeTabId.value = next.id
    applyTabState(next)
  }

  /**
   * 退出程序 / 关闭窗口前的统一保存守卫：
   * 逐个检查未保存的文档（标签页模式下逐个标签），弹「保存 / 不保存 / 取消」。
   * 返回 true 表示可以继续关闭，false 表示用户取消或保存对话框被取消。
   */
  async function ensureAllSaved() {
    if (!prefs.tabMode) {
      if (!isDirty.value) return true
      const choice = await confirmUnsavedBeforeOpen()
      if (choice === 'cancel') return false
      if (choice === 'save') return await saveFile()
      return true
    }
    for (const tab of tabs.value) {
      if (!tab.dirty) continue
      switchTab(tab.id)
      const choice = await confirmUnsavedBeforeOpen()
      if (choice === 'cancel') return false
      if (choice === 'save') {
        const saved = await saveFile()
        if (!saved) return false
      }
    }
    return true
  }

  function updateBlockSource({ index, source }) {
    const block = blocks.value[index]
    if (!block) return
    block.source = source
    if (block.type === 'paragraph') {
      const detected = detectBlockType(source)
      // 围栏代码块：用户刚敲 ``` / ```java（只有未闭合的开头行）时先保持段落态，
      // 等按回车（enterCodeBlock）或粘贴完整闭合代码块时再转成代码块。
      // 否则一输入 ``` 就立刻跳成代码编辑器，根本来不及输入语言，与 Typora 不符。
      const incompleteFence = detected === 'code' && !!parseFenceStart(source)
      if (detected !== 'paragraph' && !incompleteFence) {
        block.type = detected
        // 输入 --- / *** / ___ 自动转成水平分割线：下方补一个空段落并把光标移过去，
        // 否则分割线块没有输入控件，光标会丢失，用户还得手动点下一行。
        if (detected === 'hr') {
          activateBelow(blocks.value, index)
          return
        }
      }
    }
    syncContent()
  }

  // 在指定块下方准备一个空段落并把光标定位过去；下方已是空段落则直接复用，避免多出空行。
  function activateBelow(list, index) {
    const next = list[index + 1]
    const nextIsBlank =
      next && next.type === 'paragraph' && !String(next.source || '').trim()
    if (!nextIsBlank) list.splice(index + 1, 0, makeBlock('paragraph', ''))
    syncContent()
    activateBlock(index + 1, 'start')
  }

  function updateCaret(payload) {
    cursor.value = payload
  }

  /**
   * 激活某块并设置光标意图（caret 可以是 'start'/'end'/数字/对象），
   * 真正聚焦由 BlockEditor 监听 active 变化时完成。
   * 注意：这里刻意不直接操作 DOM，保持状态层与视图层解耦。
   */
  function activateBlock(index, caret = 'end') {
    activeIndex.value = index
    pendingCaret.value = caret
  }

  function deactivateBlock(index) {
    setTimeout(() => {
      const active = document.activeElement
      const isEditable =
        active &&
        (active.tagName === 'TEXTAREA' || active.isContentEditable) &&
        !!active.closest('.block.active')
      if (!isEditable && activeIndex.value === index) activeIndex.value = -1
    }, 0)
  }

  function insertBlockAfter(index) {
    blocks.value.splice(index + 1, 0, makeBlock('paragraph', ''))
    syncContent()
    activateBlock(index + 1, 'start')
  }

  function insertBlockWithSource(index, source) {
    blocks.value.splice(index, 0, makeBlock(detectBlockType(source), source))
    syncContent()
    activateBlock(index, 'end')
  }

  // 在段落里输入 ```java / ```rust 后回车：把该段落就地转成对应语言的代码块，
  // 光标（caret=0）直接落进空的代码体，用户可立即输入代码。
  // 空语言（只输入 ``` 回车）生成无语言标记的纯代码块。
  function enterCodeBlock({ index, fence = '```', lang = '' }) {
    const block = blocks.value[index]
    if (!block) return
    const f = fence || '```'
    const source = `${f}${lang ? ` ${lang}` : ''}\n\n${f}`
    setBlockContent(index, source, 'code', 0)
  }

  function setBlockContent(index, source, type, caret = 'end') {
    const block = blocks.value[index]
    if (!block) return
    block.source = source
    if (type) block.type = type
    syncContent()
    activateBlock(index, caret)
  }

  // 把一个块拆成多个块（列表末行退出、一级项转普通文本等）
  // parts: [{ type, source }, ...]，activateOffset 指定激活哪个新块
  function splitBlock({ index, parts, activateOffset = 0 }) {
    if (!blocks.value[index] || !parts?.length) return
    const newBlocks = parts.map((p) => makeBlock(p.type, p.source))
    blocks.value.splice(index, 1, ...newBlocks)
    syncContent()
    activateBlock(index + activateOffset, 'end')
  }

  // 删除跨块选区：items 形如 [{ index, start, end, whole? }]，start/end 为「可见文本」偏移，
  // null 表示延伸到块首/块尾。从后往前处理，避免前面的块删除后索引错位。
  // 首尾块做局部删除，中间块整块移除；复杂块（代码/表格/列表/图片/分隔线）整块移除。
  function deleteBlockRanges(items) {
    if (!items?.length) return
    const sorted = [...items].sort((a, b) => b.index - a.index)
    // 删除后光标落在选区起点（第一块）而不是最后一块，与 Typora 一致
    const firstIndex = Math.min(...items.map((item) => item.index))
    for (const item of sorted) {
      const block = blocks.value[item.index]
      if (!block) continue
      const complex = block.type === 'code' || block.type === 'table' || block.type === 'list' ||
        block.type === 'image' || block.type === 'hr'
      if (item.whole || complex) {
        blocks.value.splice(item.index, 1)
        continue
      }
      const editable = toEditableText(block)
      const start = visibleOffsetToSource(editable, item.start ?? 0)
      const end = visibleOffsetToSource(editable, item.end ?? editable.length)
      if (start === 0 && end >= editable.length) {
        blocks.value.splice(item.index, 1)
        continue
      }
      const next = editable.slice(0, start) + editable.slice(end)
      updateBlockSource({ index: item.index, source: fromEditableText(block, next) })
    }
    if (!blocks.value.length) {
      blocks.value.push(makeBlock('paragraph', ''))
    }
    syncContent()
    const focusIndex = Math.max(0, Math.min(firstIndex, blocks.value.length - 1))
    activateBlock(focusIndex, 'start')
  }

  function backspaceEmpty(index) {
    const block = blocks.value[index]
    if (!block) return
    if (blocks.value.length <= 1) {
      // 唯一块（如单个分隔线）被删除时换成一个空段落，保留可输入的编辑位
      if (block.type === 'paragraph' && !block.source) return
      blocks.value.splice(0, 1, makeBlock('paragraph', ''))
      syncContent()
      activateBlock(0, 'start')
      return
    }
    const previous = blocks.value[index - 1]
    blocks.value.splice(index, 1)
    syncContent()
    activateBlock(previous ? index - 1 : 0, previous ? 'end' : 'start')
  }

  function moveFocus({ index, delta }) {
    const target = index + delta
    if (target < 0 || target >= blocks.value.length) return
    activateBlock(target, delta > 0 ? 'start' : 'end')
  }

  function escapeBlock() {
    activeIndex.value = -1
  }

  function setTheme(value) {
    theme.value = value
  }

  function toggleFocusMode() {
    focusMode.value = !focusMode.value
  }

  function toggleTypewriter() {
    typewriterMode.value = !typewriterMode.value
  }

  function openFind(withReplace = false) {
    findPanelVisible.value = true
    if (withReplace) {
      nextTick(() => {
        const inputs = document.querySelectorAll('.find-panel input')
        inputs[1]?.focus()
      })
    }
  }

  function closeFind() {
    findPanelVisible.value = false
  }

  // 把一处匹配转换成编辑器可识别的光标对象：textarea 用选区范围高亮命中文字，
  // 列表用行号 + 行内偏移定位到对应的 contenteditable 行。
  function caretFromMatch(match) {
    const block = blocks.value[match.index]
    const text = findTextFor(block)
    const before = text.slice(0, match.start)
    if (block.type === 'table') {
      // 表格：把源码偏移换算成「第几行第几列第几个字符」，让查找跳转后单元格真正获得焦点
      const cell = tableCellFromOffset(block.source, match.start)
      return { table: true, ri: cell.ri, ci: cell.ci, offset: cell.offset }
    }
    return {
      selectionStart: match.start,
      selectionEnd: match.end,
      line: before.split('\n').length - 1,
      offset: before.length - before.lastIndexOf('\n') - 1
    }
  }

  /**
   * 跳到下一处匹配：序号在匹配数组上循环（到末尾回到开头，
   * 与 Typora 一致）。先算出命中处的光标信息再 activateBlock，
   * 视图层监听 findScrollTick 把该位置滚动到中央。
   */
  function findNext() {
    const matches = findMatches.value
    if (!matches.length) {
      notify(findQuery.value.trim() ? '未找到匹配' : '请输入查找内容', 'warning')
      return
    }
    currentMatchIndex.value = (currentMatchIndex.value + 1) % matches.length
    const match = matches[currentMatchIndex.value]
    findScrollTarget.value = caretFromMatch(match)
    activateBlock(match.index, findScrollTarget.value)
    findScrollTick.value++
  }

  function findPrev() {
    const matches = findMatches.value
    if (!matches.length) {
      notify(findQuery.value.trim() ? '未找到匹配' : '请输入查找内容', 'warning')
      return
    }
    // 尚未定位过时从最后一处开始往回找，与「下一个」首次落到第一处对称
    const base = currentMatchIndex.value < 0 ? 0 : currentMatchIndex.value
    currentMatchIndex.value = (base - 1 + matches.length) % matches.length
    const match = matches[currentMatchIndex.value]
    findScrollTarget.value = caretFromMatch(match)
    activateBlock(match.index, findScrollTarget.value)
    findScrollTick.value++
  }

  function currentSource() {
    if (activeIndex.value < 0) return ''
    return blocks.value[activeIndex.value]?.source || ''
  }

  function replaceCurrent() {
    const query = findQuery.value.trim()
    if (!query) { notify('请输入查找内容', 'warning'); return }
    let matches = findMatches.value
    if (!matches.length) { notify('未找到匹配', 'warning'); return }

    // 优先替换「上一个/下一个」定位到的当前匹配；未定位过（刚输入查询，
    // 或光标离开编辑器导致 activeIndex 被清空）时回退到第一处，避免误报。
    let mi = currentMatchIndex.value
    if (mi < 0 || !matches[mi]) mi = 0
    const match = matches[mi]
    const block = blocks.value[match.index]
    const editable = findTextFor(block)
    const next = writeFindText(
      block,
      editable.slice(0, match.start) + replaceQuery.value + editable.slice(match.end)
    )
    updateBlockSource({ index: match.index, source: next })

    // 替换后重新计算匹配，自动跳到下一处（查找串若被替换文本包含也能继续命中）。
    matches = findMatches.value
    if (!matches.length) {
      currentMatchIndex.value = -1
      notify('已替换 1 处', 'success')
      return
    }
    const replacedEnd = match.start + replaceQuery.value.length
    let nextIdx = matches.findIndex((m) => m.index === match.index && m.start >= replacedEnd)
    if (nextIdx < 0) nextIdx = matches.findIndex((m) => m.index > match.index)
    if (nextIdx < 0) nextIdx = 0
    currentMatchIndex.value = nextIdx
    const nextMatch = matches[nextIdx]
    findScrollTarget.value = caretFromMatch(nextMatch)
    activateBlock(nextMatch.index, findScrollTarget.value)
    findScrollTick.value++
    notify('已替换 1 处', 'success')
  }

  /**
   * 全部替换：按块分组后逐块基于「可编辑文本」做替换，
   * 保证替换处数与 findMatches 完全一致；绝不能在整篇 Markdown 源上直接替换，
   * 否则会破坏 #、>、列表前缀等结构。替换后清空匹配序号并提示总数。
   */
  function replaceAll() {
    const query = findQuery.value.trim()
    if (!query) { notify('请输入查找内容', 'warning'); return }
    const matches = findMatches.value
    if (!matches.length) { notify('未找到匹配', 'warning'); return }

    // 逐块基于可编辑文本替换，保证与「N 处匹配」完全一致，且不破坏标题/列表前缀。
    const byBlock = new Map()
    matches.forEach((match) => {
      if (!byBlock.has(match.index)) byBlock.set(match.index, [])
      byBlock.get(match.index).push(match)
    })
    byBlock.forEach((items, index) => {
      const block = blocks.value[index]
      const editable = findTextFor(block)
      let next = ''
      let cursor = 0
      items.forEach((match) => {
        next += editable.slice(cursor, match.start) + replaceQuery.value
        cursor = match.end
      })
      next += editable.slice(cursor)
      updateBlockSource({ index, source: writeFindText(block, next) })
    })
    currentMatchIndex.value = -1
    notify(`已替换 ${matches.length} 处`, 'success')
  }

  function selectedText(textarea) {
    if (!textarea || activeIndex.value < 0) return ''
    const block = blocks.value[activeIndex.value]
    if (!block) return ''
    if (block.type === 'code' || block.type === 'table') {
      return textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)
    }
    return toEditableText(block).slice(textarea.selectionStart, textarea.selectionEnd)
  }

  function applyToSelection(textarea, text) {
    if (!textarea || activeIndex.value < 0) return
    const block = blocks.value[activeIndex.value]
    if (!block) return
    const start = textarea.selectionStart
    const end = textarea.selectionEnd
    if (block.type === 'code' || block.type === 'table') {
      updateBlockSource({
        index: activeIndex.value,
        source: textarea.value.slice(0, start) + text + textarea.value.slice(end)
      })
    } else {
      const editable = toEditableText(block)
      updateBlockSource({
        index: activeIndex.value,
        source: fromEditableText(block, editable.slice(0, start) + text + editable.slice(end))
      })
    }
    nextTick(() => {
      textarea.focus()
      const position = start + text.length
      textarea.setSelectionRange(position, position)
    })
  }

  async function copyText(textarea) {
    const text = selectedText(textarea)
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
    } catch (_) {
      notify('复制失败：剪贴板不可用', 'warning')
    }
  }

  async function cutText(textarea) {
    const text = selectedText(textarea)
    if (!text) return
    await copyText(textarea)
    applyToSelection(textarea, '')
  }

  async function pasteText(textarea) {
    try {
      const text = await navigator.clipboard.readText()
      if (text) applyToSelection(textarea, text)
    } catch (_) {
      notify('粘贴失败：剪贴板不可用', 'warning')
    }
  }

  function selectAllText(textarea) {
    if (!textarea) return
    textarea.focus()
    textarea.select()
  }

  function clearInlineFormat(textarea) {
    const text = selectedText(textarea)
    if (!text) return
    applyToSelection(textarea, text.replace(/(\*\*|__|\*|_|`|~~|<\/?u>)/g, ''))
  }

  /**
   * 段落/块级格式切换（标题级别、正文、列表、引用等）。
   * 实现策略：先逐行剥离已有的块前缀（保留缩进），再按目标格式重新加前缀，
   * 从而支持「在已有格式间直接切换」而非简单叠加。代码块/表格则走插入新块分支。
   */
  function setBlockFormat(cmd) {
    let index = activeIndex.value
    if (index < 0) index = Math.max(0, blocks.value.length - 1)
    const block = blocks.value[index]
    if (!block) return

    const headingLevels = {
      'heading-1': 1, 'heading-2': 2, 'heading-3': 3,
      'heading-4': 4, 'heading-5': 5, 'heading-6': 6
    }
    // 标题快捷键切换：当前块已是同一级别标题时再次按下，取消标题并恢复为正文。
    // 若当前是其他级别标题，则仍按原语义切换级别（例如 H2 上按 Ctrl+1 变为 H1）。
    let effectiveCmd = cmd
    if (headingLevels[cmd]) {
      const headingMatch = (block.source || '').match(/^\s*(#{1,6})\s+/)
      if (headingMatch && headingMatch[1].length === headingLevels[cmd]) effectiveCmd = 'paragraph'
    }
    const prefixes = { ul: '- ', ol: '1. ', task: '- [ ] ', quote: '> ' }
    const isFormatCmd = headingLevels[effectiveCmd] || effectiveCmd === 'paragraph' || prefixes[effectiveCmd]
    if (isFormatCmd) {
      // 记住编辑态光标/选区：格式切换只增删块前缀，可编辑文本不变，偏移可直接复用。
      // 传对象形态的 caret，BlockEditor 的 caret watch 才会对已激活块重新设置选区。
      const el = document.activeElement
      const caret = el && el.tagName === 'TEXTAREA' && el.closest('.block.active')
        ? {
            selectionStart: Math.min(el.selectionStart ?? el.value.length, el.value.length),
            selectionEnd: Math.min(el.selectionEnd ?? el.selectionStart ?? el.value.length, el.value.length)
          }
        : 'end'
      // 逐行去掉已有块前缀（保留缩进层级），再按目标格式重新加前缀。
      // 任务列表前缀必须排在普通列表前，否则 '- [ ] a' 会残留 '[ ] '。
      const lines = (block.source || '').split('\n').map((line) => {
        const indent = (line.match(/^\s*/) || [''])[0]
        const text = line.slice(indent.length).replace(
          /^(?:#{1,6}\s+|[-*+]\s+\[[ x]\]\s+|>\s+|[-*+]\s+|\d+\.\s+)/,
          ''
        )
        return { indent, text }
      })
      let next
      if (headingLevels[effectiveCmd]) {
        const hashes = '#'.repeat(headingLevels[effectiveCmd])
        next = lines.map((ln, i) => `${ln.indent}${i === 0 ? hashes + ' ' : ''}${ln.text}`).join('\n')
      } else if (effectiveCmd === 'paragraph') {
        next = lines.map((ln) => `${ln.indent}${ln.text}`).join('\n')
      } else if (effectiveCmd === 'ol') {
        next = lines.map((ln, i) => `${ln.indent}${i + 1}. ${ln.text}`).join('\n')
      } else {
        next = lines.map((ln) => `${ln.indent}${prefixes[effectiveCmd]}${ln.text}`).join('\n')
      }
      const type = headingLevels[effectiveCmd] ? 'heading'
        : effectiveCmd === 'paragraph' ? 'paragraph' : detectBlockType(next)
      setBlockContent(index, next, type, caret)
      return
    }
    if (cmd === 'hr') {
      insertHorizontalRule(index)
      return
    }
    if (cmd === 'code-block') insertBlockWithSource(index + 1, '```js\n// 代码\n```')
  }

  // 插入水平分割线：当前块是空段落时直接就地替换，否则插在当前块之后；
  // 并在分割线下方补一个空段落、把光标定位过去，方便继续写作。
  function insertHorizontalRule(index) {
    const current = blocks.value[index]
    if (!current) return
    const isBlankParagraph =
      current.type === 'paragraph' && !String(current.source || '').trim()
    let hrIndex
    if (isBlankParagraph) {
      current.source = '---'
      current.type = 'hr'
      hrIndex = index
    } else {
      hrIndex = index + 1
      blocks.value.splice(hrIndex, 0, makeBlock('hr', '---'))
    }
    activateBelow(blocks.value, hrIndex)
  }

  // 按「列 × 行」插入空表格块（对话框确认后调用）。
  // index 是打开对话框前捕获的块下标：对话框输入框获得焦点会让当前块失焦（activeIndex 归 -1），
  // 不能等到确认时再读取，否则表格会被插到文末。
  // 当前块是空段落时直接替换它，否则插在该块之后；插入后光标落在表头首格可直接输入。
  function insertTable({ rows = 3, cols = 3, index = -1 } = {}) {
    const rowNum = Number(rows)
    const colNum = Number(cols)
    const safeRows = Number.isFinite(rowNum) ? Math.min(200, Math.max(1, Math.floor(rowNum))) : 3
    const safeCols = Number.isFinite(colNum) ? Math.min(20, Math.max(1, Math.floor(colNum))) : 3
    const source = createTableSource(safeRows, safeCols)
    const target = Number.isInteger(index) && index >= 0 && index < blocks.value.length
      ? index
      : (activeIndex.value >= 0 ? activeIndex.value : Math.max(0, blocks.value.length - 1))
    const block = blocks.value[target]
    if (!block) return
    const caret = { table: true, ri: -1, ci: 0, offset: 0 }
    if (!block.source.trim()) {
      setBlockContent(target, source, 'table', caret)
    } else {
      blocks.value.splice(target + 1, 0, makeBlock('table', source))
      syncContent()
      activateBlock(target + 1, caret)
    }
  }

  /**
   * 把剪贴板里的表格数据（二维数组，第一行作表头）粘贴为真正的表格块。
   * 行为模仿 Typora：
   *  - 剪贴在空段落上：该段落就地替换成表格；
   *  - 剪贴在段落中间：按光标位置拆成「前文段落 + 表格 + 后文段落」；
   *  - 前后文都为空且下标失效时退化为在末尾插入。
   * 光标直接落到表格第一个表头单元格，方便继续编辑。
   */
  function insertTableData({ rows, index = -1, before = '', after = '' } = {}) {
    const source = tableSourceFromData(rows)
    if (!source || !blocks.value.length) return
    const target = Number.isInteger(index) && index >= 0 && index < blocks.value.length
      ? index
      : (activeIndex.value >= 0 ? activeIndex.value : blocks.value.length - 1)
    const block = blocks.value[target]
    if (!block) return
    const caret = { table: true, ri: -1, ci: 0, offset: 0 }
    const beforeText = String(before ?? '')
    const afterText = String(after ?? '')
    if (block.type === 'paragraph') {
      // 段落任意位置都可用：空段落原位替换，段落中间拆分为前后文本 + 表格
      const replacement = []
      if (beforeText) replacement.push(makeBlock('paragraph', beforeText))
      const tableOffset = replacement.length
      replacement.push(makeBlock('table', source))
      if (afterText) replacement.push(makeBlock('paragraph', afterText))
      blocks.value.splice(target, 1, ...replacement)
      syncContent()
      activateBlock(target + tableOffset, caret)
      return
    }
    // 非段落块（标题/引用/列表等）：保持原块不动，在它后面插入表格
    blocks.value.splice(target + 1, 0, makeBlock('table', source))
    syncContent()
    activateBlock(target + 1, caret)
  }

  // 把路径规范为当前系统风格的绝对路径片段（仅做字符串处理，不依赖 Node path）
  function joinPath(base, rel) {
    if (!base) return rel
    const sep = base.includes('\\') ? '\\' : '/'
    return base.replace(/[\\/]+$/, '') + sep + String(rel).replace(/^[\\/]+/, '')
  }
  function escapeUrl(url) {
    // 只对空格和中文等非 ASCII 字符转义，保留已有的 URL 结构
    return url.replace(/[^\x20-\x7E]/g, (ch) => encodeURIComponent(ch)).replace(/ /g, '%20')
  }

  /**
   * 插入图片：按偏好把本地图片复制到指定目录，并生成 Markdown 图片语法。
   * 返回要插入到编辑器的纯文本 `![alt](url)`，由调用方决定插入位置。
   */
  async function insertImage() {
    if (!requireTauri()) return null
    try {
      const picked = await invoke('pick_image')
      if (!picked) return null

      const alt = String(picked).split(/[\\/]/).pop().replace(/\.[^.]+$/, '') || '图片'
      let url = String(picked)

      // 本地图片 + 复制到指定路径
      if (prefs.imageApplyLocal && prefs.imageInsertAction === 'copy-to-path') {
        const docDir = currentPath.value
          ? currentPath.value.replace(/[\\/][^\\/]+$/, '')
          : folderPath.value
        if (docDir) {
          // ${filename} 替换为当前文档名（不含扩展名）
          const docName = currentName.value.replace(/\.[^.]+$/, '')
          const rawPath = String(prefs.imagePath || '/image').replace(/\$\{filename\}/g, docName)
          const isAbsolute = /^[A-Za-z]:[\\/]/.test(rawPath) || rawPath.startsWith('/') || rawPath.startsWith('\\\\')
          // Typora 中以 / 或 . 开头表示相对当前文档目录
          const relativePart = rawPath.replace(/^(\.?[\\/])+/, '')
          const targetDir = isAbsolute && !rawPath.startsWith('.') ? rawPath : joinPath(docDir, relativePart)
          const fileName = String(picked).split(/[\\/]/).pop()
          const finalName = await invoke('copy_image_file', {
            source: String(picked),
            targetDir,
            filename: fileName
          })
          if (isAbsolute && !rawPath.startsWith('.')) {
            // 绝对路径：Markdown 里用 file 风格正斜杠，渲染时由 resolveImageUrl 处理
            url = rawPath.replace(/\\/g, '/').replace(/\/+$/, '') + '/' + finalName
          } else {
            // 相对当前文档目录：统一正斜杠并以 ./ 开头
            url = './' + relativePart.replace(/\\/g, '/').replace(/^\.?\/+/, '') + '/' + finalName
          }
        } else {
          notify('当前文档尚未保存，图片复制已跳过（使用原路径）', 'warning')
        }
      }

      if (prefs.imagePreferRelative && currentPath.value) {
        // 尽量生成相对当前文档的路径
        const docDir = currentPath.value.replace(/[\\/][^\\/]+$/, '')
        if (url.startsWith(docDir)) url = url.slice(docDir.length).replace(/^[\\/]/, '')
      }
      if (prefs.imagePrefixSlash && !url.startsWith('/')) url = '/' + url
      if (prefs.imageEscapeUrl) url = escapeUrl(url)

      return `![${alt}](${url})`
    } catch (error) {
      notify(String(error), 'error')
      return null
    }
  }

  function adjustHeading(delta) {
    const index = activeIndex.value
    if (index < 0) return
    const block = blocks.value[index]
    const match = block.source.match(/^(#{1,6})(\s+)(.*)$/)
    if (!match) {
      notify('当前块不是标题', 'warning')
      return
    }
    const level = Math.min(6, Math.max(1, match[1].length + delta))
    setBlockContent(index, `${'#'.repeat(level)}${match[2]}${match[3]}`, 'heading')
  }

  /**
   * 智能助手：把生成结果按目标范围写回文档，合并为一条可撤销的历史快照。
   * target: 'block' 替换当前块 / 'document' 整篇替换 / 'append' 追加到文末
   */
  function applyAiEdit(target, text) {
    let next = String(text ?? '').trim()
    // 容忍模型偶尔套一层 Markdown 代码围栏
    next = next.replace(/^```(?:markdown|md)?\s*\n/i, '').replace(/\n```\s*$/, '').trim()
    if (!next) return false
    flushHistory()
    if (target === 'block') {
      const index = activeIndex.value
      if (index < 0 || !blocks.value[index]) return false
      const existing = String(blocks.value[index].source || '').replace(/\s+$/, '')
      if (!existing) {
        setBlockContent(index, next, detectBlockType(next))
      } else {
        // 「当前块」采用追加语义：先插一个空段落块留出可见空行，再放 AI 输出
        const inserted = [makeBlock('paragraph', ''), ...parseBlocks(next)]
        blocks.value.splice(index + 1, 0, ...inserted)
        syncContent()
        activateBlock(index + 2, 'end')
      }
      commitSnapshot(content.value)
      return true
    }
    if (target === 'append') {
      // 追加到文末：先留一个空行间隔，再插入 AI 输出；末尾已有空段落则不重复加
      const added = parseBlocks(next)
      const last = blocks.value[blocks.value.length - 1]
      const hasTrailingBlank = last && last.type === 'paragraph' && !String(last.source || '').trim()
      const inserted = hasTrailingBlank ? added : [makeBlock('paragraph', ''), ...added]
      const firstAdded = blocks.value.length
      blocks.value.push(...inserted)
      syncContent()
      activateBlock(firstAdded + inserted.length - added.length, 'end')
      commitSnapshot(content.value)
      return true
    }
    applySnapshot(next)
    commitSnapshot(next)
    return true
  }

  function showHelp(tab = 'shortcuts') {
    helpTab.value = tab
    helpVisible.value = true
  }

  return {
    content,
    blocks,
    tabs,
    activeTabId,
    switchTab,
    closeTab,
    ensureAllSaved,
    activeIndex,
    pendingCaret,
    currentPath,
    currentName,
    folderPath,
    fileRootPath,
    files,
    filteredFiles,
    isDirty,
    theme,
    sidebarVisible,
    sidebarMode,
    headings,
    wordCount,
    lineCount,
    cursor,
    searchQuery,
    openFile,
    openFolder,
    loadPath,
    saveFile,
    exportHtml,
    exportPdf,
    exportProgress,
    newFile,
    refreshFolder,
    recentFiles,
    clearDrafts,
    clearHistory,
    updateBlockSource,
    updateCaret,
    activateBlock,
    deactivateBlock,
    insertBlockAfter,
    insertBlockWithSource,
    enterCodeBlock,
    insertHorizontalRule,
    insertTable,
    insertTableData,
    setBlockContent,
    splitBlock,
    deleteBlockRanges,
    backspaceEmpty,
    moveFocus,
    escapeBlock,
    setBlocksFromContent,
    flushHistory,
    syncHistoryWithContent,
    setTheme,
    history,
    historyIndex,
    undo,
    redo,
    focusMode,
    typewriterMode,
    toggleFocusMode,
    toggleTypewriter,
    findQuery,
    replaceQuery,
    findPanelVisible,
    matchCount,
    currentMatchIndex,
    findScrollTick,
    findScrollTarget,
    helpVisible,
    helpTab,
    openFind,
    closeFind,
    findNext,
    findPrev,
    replaceCurrent,
    replaceAll,
    copyText,
    cutText,
    pasteText,
    selectAllText,
    clearInlineFormat,
    setBlockFormat,
    insertImage,
    adjustHeading,
    applyAiEdit,
    showHelp,
    notify
  }
}
