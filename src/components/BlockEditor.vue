<script setup>
/**
 * 单个块的编辑器 —— 全项目最复杂的组件，负责「一个块怎么显示、怎么编辑」。
 *
 * 设计核心：同一个块有两种形态，由 active 状态切换——
 *  - 非激活：渲染态。普通块用 v-html 显示 Markdown 渲染结果；代码块/表格/列表
 *    用专门容器；点击时在点击位置计算可见偏移，换算后 emit('activate') 进入编辑态。
 *  - 激活态：根据 block.type 选择 textarea（段落/标题/引用）、覆盖式 textarea+高亮层
 *    （代码）、contenteditable 表格、行级 contenteditable 列表。
 *
 * 几个必须理解的实现细节：
 *  1. IME 组合期（composing）禁止把中间态拼音写入内容/历史，否则拼音会被固化；
 *  2. 代码块用「透明 textarea 盖在高亮 <pre> 上」实现语法高亮，两层排版必须逐像素一致；
 *  3. 表格/列表用 shallowRef 保存状态，输入期以 DOM 为准、失焦时才提交，
 *     避免 Vue 重写 contenteditable 导致光标跳到开头；
 *  4. 组件按 block.id 复用，类型切换时组件不重建，需手动同步 listState 并主动补焦点。
 */
import { ref, shallowRef, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import {
  renderBlockSource, parseCodeSource, highlightCode, CODE_LANGUAGES,
  parseTable, serializeTable, toEditableText, fromEditableText,
  getHeadingLevel, parseListLines, serializeListLines, listMarkerAt, renderInlineText, htmlToMarkdown,
  visibleOffsetToSource, parseImageSource, parseFenceStart, suggestCodeLanguages,
  parseTableText
} from '../composables/useBlocks.js'

const props = defineProps({
  block: { type: Object, required: true },
  index: { type: Number, required: true },
  active: { type: Boolean, default: false },
  caret: { type: [String, Number], default: 'end' }
})

const emit = defineEmits([
  'activate', 'deactivate', 'update-source', 'enter', 'enter-code', 'split-block',
  'backspace-empty', 'move', 'escape', 'caret', 'measure', 'paste-table'
])

const inputRef = ref(null)
const rootEl = ref(null)
// IME 组合标志：组合期间禁止把拼音中间态写入内容/历史（部分输入法的 input 事件 isComposing 不可靠）
let composing = false
const highlightRef = ref(null)
const codeLangRef = ref(null)
const tableRef = ref(null)
const listRef = ref(null)
// 浅响应式：输入期间不让 Vue 重写 contenteditable 的 textContent，避免光标被顶到开头
const tableState = shallowRef(null)
const tableVersion = ref(0)
// 结构变更（插入/删除/移动行列）后 <table :key="tableVersion"> 要到下一帧才重建，
// 期间旧单元格失焦触发的 commitTable 会用陈旧 DOM 的行索引读回内容，覆盖刚改好的
// tableState（表现为插入空行带入当前行内容、行内容错位）。与 suppressListCommit 同理，
// 操作期间暂时屏蔽，focusCell 完成聚焦后再复位。
let suppressTableCommit = false
// 列宽权重（分隔行 '-' 数量）。拖拽期间先改本地数组，松手时写回源码。
const tableWidths = ref([])
let dragWidths = null
const listState = shallowRef(props.block.type === 'list' ? parseListLines(props.block.source) : null)
const listVersion = ref(0)
const activeLineIndex = ref(0)
// 删除块时阻止卸载阶段的 commitList 把旧内容回写到已错位的 index
let deleting = false

const rendered = computed(() => renderBlockSource(props.block.source))
// 渲染态表格：按分隔行 '-' 数量（列宽权重）注入 <colgroup>，让拖拽后的列宽在非编辑态也生效。
const renderedTable = computed(() => {
  const html = rendered.value
  if (!isTable.value) return html
  const widths = tableWidths.value
  if (!widths.length) return html
  const total = widths.reduce((a, b) => a + b, 0)
  const cols = widths.map((w) => `<col style="width:${(w / total * 100).toFixed(2)}%">`).join('')
  return html.replace('<table>', `<table><colgroup>${cols}</colgroup>`)
})
const isCode = computed(() => props.block.type === 'code')
const isTable = computed(() => props.block.type === 'table')
const isList = computed(() => props.block.type === 'list')
const isHr = computed(() => props.block.type === 'hr')
const isImage = computed(() => props.block.type === 'image')
const imageInfo = computed(() => parseImageSource(props.block.source))
const imageAltDraft = ref('')
const imageUrlDraft = ref('')
const editableText = computed(() => toEditableText(props.block))
const headingLevel = computed(() => getHeadingLevel(props.block))
const headingSizes = ['1.9em', '1.5em', '1.25em', '1.1em', '1em', '1em']
const codeInfo = computed(() => parseCodeSource(props.block.source))
// 【优化】渲染态与编辑态共用同一份高亮结果：二者原本是两个计算完全相同的 computed，
// 会对同一段代码跑两遍 highlight.js 并各存一份 HTML。合并后只算一次、只存一份。
const codeHtml = computed(() => highlightCode(codeInfo.value.code, codeInfo.value.lang))
// 空代码块连续退格计数：空内容时连按两次退格删除整个代码块
const emptyCodeBackspaces = ref(0)
// 空列表连续退格计数：只剩一个空列表行时，连按两次退格删除整个列表块
const emptyListBackspaces = ref(0)

const langMenuOpen = ref(false)
const langSearch = ref('')
// 语言菜单默认在按钮上方展开；代码块靠近文档/视口顶部时上方空间不足会被裁掉，
// 此时翻转到按钮下方展开，并按可用高度收缩列表
const langMenuBelow = ref(false)
const langListMaxHeight = ref(220)
// 代码块复制反馈
const codeCopied = ref(false)
let copyResetTimer = null
const filteredLangs = computed(() => {
  const q = langSearch.value.trim().toLowerCase()
  return q ? CODE_LANGUAGES.filter((l) => l.includes(q)) : CODE_LANGUAGES
})

function closeLangMenu() {
  langMenuOpen.value = false
  langSearch.value = ''
}

// ===== 围栏语言自动补全（Typora 风格：段落里输入 ```ja 弹出候选，回车确认转代码块） =====
// 仅当激活的是段落块、且整段可编辑文本为「围栏 + 非空语言前缀」时出现；
// 只敲 ``` 不弹列表，也不立即转代码块（见 useEditor.updateBlockSource 的未闭合围栏保护）。
const fenceQuery = computed(() => {
  if (!props.active || props.block.type !== 'paragraph') return null
  const match = (editableText.value || '').trim().match(/^(`{3,}|~{3,})\s*([A-Za-z0-9_+#.-]+)$/)
  return match ? match[2] : null
})
const langSuggestions = computed(() => (fenceQuery.value ? suggestCodeLanguages(fenceQuery.value) : []))
const langSuggestIndex = ref(0)
const langSuggestDismissed = ref(false)
const showLangSuggest = computed(() =>
  fenceQuery.value != null && !langSuggestDismissed.value && langSuggestions.value.length > 0
)
const langPopLeft = ref(4)
const langPopRef = ref(null)

// 查询变化时回到第一项并重新允许弹出（此前按 Esc 关闭过也只是临时关闭）
watch(fenceQuery, () => {
  langSuggestIndex.value = 0
  langSuggestDismissed.value = false
})
watch(langSuggestions, (list) => {
  if (langSuggestIndex.value >= list.length) langSuggestIndex.value = 0
})
// 弹窗出现/查询变化时，按围栏文本宽度把弹窗贴到光标右侧下方
watch([fenceQuery, showLangSuggest], async ([, visible]) => {
  if (!visible) return
  await nextTick()
  const el = inputRef.value
  if (!el) return
  const cs = window.getComputedStyle(el)
  const text = (el.value || '').slice(0, el.selectionStart ?? el.value.length)
  const ctx = document.createElement('canvas').getContext('2d')
  if (!ctx) return
  ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
  const width = ctx.measureText(text).width
  langPopLeft.value = Math.max(4, Math.min(Math.round(width) + 2, Math.max(4, el.clientWidth - 170)))
})
// 键盘移动高亮项时把该项滚进可视区
watch(langSuggestIndex, async () => {
  await nextTick()
  langPopRef.value?.querySelector('.fence-lang-item.selected')?.scrollIntoView({ block: 'nearest' })
})

function applyLangSuggestion(lang) {
  const fenceInfo = parseFenceStart(editableText.value)
  if (!fenceInfo) return
  emit('enter-code', { index: props.index, fence: fenceInfo.fence, lang: lang || fenceInfo.lang })
}

function toggleLangMenu() {
  const willOpen = !langMenuOpen.value
  langMenuOpen.value = willOpen
  if (!willOpen) return
  langSearch.value = ''
  const btn = codeLangRef.value?.querySelector('.code-lang-btn')
  if (!btn) return
  const rect = btn.getBoundingClientRect()
  const spaceAbove = rect.top
  const spaceBelow = window.innerHeight - rect.bottom
  const MENU_HEIGHT = 264
  const below = spaceAbove < MENU_HEIGHT + 8 && spaceBelow > spaceAbove
  langMenuBelow.value = below
  // 列表可用高度 = 所在方向的空间减去搜索框与菜单内边距（约 48px）
  const avail = (below ? spaceBelow : spaceAbove) - 48
  langListMaxHeight.value = Math.max(80, Math.min(220, Math.floor(avail)))
}

async function copyCode() {
  try {
    await navigator.clipboard.writeText(codeInfo.value.code)
  } catch (_) {
    // Tauri webview 中 navigator.clipboard 可能不可用，降级到 execCommand
    const ta = document.createElement('textarea')
    ta.value = codeInfo.value.code
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    document.body.removeChild(ta)
  }
  codeCopied.value = true
  clearTimeout(copyResetTimer)
  copyResetTimer = setTimeout(() => { codeCopied.value = false }, 1500)
}

function selectLang(lang) {
  const { fence, code } = codeInfo.value
  const label = lang === 'text' ? '' : lang
  const next = `${fence}${label ? ` ${label}` : ''}\n${code}\n${fence}`
  emit('update-source', { index: props.index, source: next })
  closeLangMenu()
}

function onDocumentClick(event) {
  if (langMenuOpen.value && !codeLangRef.value?.contains(event.target)) closeLangMenu()
}

function commitImage() {
  if (!isImage.value) return
  const alt = imageAltDraft.value.trim()
  const url = imageUrlDraft.value.trim()
  if (!url) return
  const next = `![${alt}](${url})`
  if (next !== props.block.source) emit('update-source', { index: props.index, source: next })
}

// 点击图片：进入编辑态（由父级 active 控制），初始化地址/描述草稿
function onImageClick(event) {
  event.stopPropagation()
  if (!props.active) {
    emit('activate', props.index, 'end')
    return
  }
  const info = imageInfo.value
  if (info) {
    imageAltDraft.value = info.alt
    imageUrlDraft.value = info.url
  }
}

function onImageError(event) {
  const img = event?.target
  if (img && !img.dataset.warned) {
    img.dataset.warned = '1'
    img.style.opacity = '0.35'
    img.title = '图片加载失败：请检查路径或网络'
  }
}

// 让 textarea 高度贴合内容：先归零再读 scrollHeight，
// 否则 textarea 默认的两行高度会让块在获得焦点时突然「跳高」。
function resize() {
  if (isCode.value || isTable.value) return
  const el = inputRef.value
  if (!el) return
  // textarea 默认 rows=2，height:auto 时 scrollHeight 至少是两行，
  // 先压到 0 再读，才能让高度贴合真实内容、避免点击时块高度突变。
  el.style.height = '0px'
  el.style.height = `${el.scrollHeight}px`
}

function onPlainBlur() {
  composing = false
  emit('deactivate', props.index)
}

function onCodeBlur() {
  composing = false
  emptyCodeBackspaces.value = 0
  emit('deactivate', props.index)
}

function reportCodeCaret() {
  const el = inputRef.value
  if (!el) return
  const lines = el.value.slice(0, el.selectionStart).split('\n')
  emit('caret', {
    line: lines.length + (codeInfo.value.fence ? 1 : 0),
    column: lines[lines.length - 1].length + 1
  })
}

function reportCaret() {
  if (isCode.value) return reportCodeCaret()
  if (isTable.value) return
  const el = inputRef.value
  if (!el) return
  const upto = editableText.value.slice(0, el.selectionStart)
  const lines = upto.split('\n')
  emit('caret', { line: lines.length, column: lines[lines.length - 1].length + 1 })
}

function syncScroll() {
  const ta = inputRef.value
  const pre = highlightRef.value
  if (!ta || !pre) return
  pre.scrollLeft = ta.scrollLeft
  pre.scrollTop = ta.scrollTop
}

// 计算鼠标点击处在该渲染容器可见文本中的字符偏移。
// 这是实现「点一次就定位」的关键：第一次点击渲染态时先记下位置，
// 切换到编辑态后按这个偏移还原光标，而不是粗暴地放到末尾。
function getRenderCaretOffset(event, rootEl) {
  if (!rootEl) return null
  let range = null
  if (document.caretRangeFromPoint) {
    range = document.caretRangeFromPoint(event.clientX, event.clientY)
  } else if (document.caretPositionFromPoint) {
    const pos = document.caretPositionFromPoint(event.clientX, event.clientY)
    if (pos) {
      range = document.createRange()
      range.setStart(pos.offsetNode, pos.offset)
      range.collapse(true)
    }
  }
  if (!range || !rootEl.contains(range.startContainer)) {
    const sel = window.getSelection()
    if (sel && sel.rangeCount) {
      const candidate = sel.getRangeAt(0)
      if (rootEl.contains(candidate.startContainer)) range = candidate
    }
  }
  if (!range || !rootEl.contains(range.startContainer)) return null
  const pre = range.cloneRange()
  pre.selectNodeContents(rootEl)
  pre.setEnd(range.startContainer, range.startOffset)
  return pre.toString().length
}

// 在 contenteditable 元素里按「可见文本偏移」放置光标（兼容里面有 <strong> 等标签）
function setCaretInContentEditable(el, offset) {
  if (!el) return
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  let node = null
  let remaining = offset ?? 0
  let last = null
  while ((node = walker.nextNode())) {
    const len = node.nodeValue.length
    if (remaining <= len) {
      const range = document.createRange()
      range.setStart(node, Math.max(0, remaining))
      range.collapse(true)
      const sel = window.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
      return
    }
    remaining -= len
    last = node
  }
  const range = document.createRange()
  if (last) range.setStartAfter(last)
  else range.selectNodeContents(el)
  range.collapse(true)
  const sel = window.getSelection()
  sel.removeAllRanges()
  sel.addRange(range)
}

// 在 contenteditable 里按可见文本偏移选中一段（查找命中高亮），兼容内部 <strong> 等标签
function selectInContentEditable(el, start, end) {
  if (!el || end <= start) return
  const pointAt = (target) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    let node = null
    let remaining = target
    let last = null
    while ((node = walker.nextNode())) {
      const len = node.nodeValue.length
      if (remaining <= len) return { node, offset: Math.max(0, remaining) }
      remaining -= len
      last = node
    }
    return last ? { node: last, offset: last.nodeValue.length } : null
  }
  const a = pointAt(start)
  const b = pointAt(end)
  if (!a || !b) return
  const range = document.createRange()
  range.setStart(a.node, a.offset)
  range.setEnd(b.node, b.offset)
  const sel = window.getSelection()
  sel.removeAllRanges()
  sel.addRange(range)
}

function focusCell(ri, ci, offset = null) {
  nextTick(() => {
    const cell = tableRef.value?.querySelector(`[data-cell="${ri}-${ci}"]`)
    if (!cell) { suppressTableCommit = false; return }
    cell.focus({ preventScroll: true })
    // 旧单元格 blur 已在 focus() 内同步触发并被屏蔽，此处可以恢复提交
    suppressTableCommit = false
    if (offset == null) {
      const range = document.createRange()
      range.selectNodeContents(cell)
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
    } else {
      setCaretInContentEditable(cell, offset)
    }
  })
}

/**
 * 按 caret 意图把光标放进当前块。caret 的形态随块类型而变：
 *  - textarea 块：'start'/'end'/数字/带 selectionStart-End 的对象（查找高亮）
 *  - 代码块：同上，额外同步高亮层滚动
 *  - 表格：{ table:true, ri, ci, offset } 定位到单元格
 *  - 列表：数字或 { line, offset } 定位到某一行
 * 所有偏移都 clamp 到合法范围，避免外部传入越界值导致异常。
 */
function focus(caret = props.caret) {
  nextTick(() => {
    if (isCode.value) {
      const el = inputRef.value
      if (!el) return
      el.focus({ preventScroll: true })
      const range = caret && typeof caret === 'object' && caret.selectionStart != null ? caret : null
      const raw = range ? range.selectionStart : caret === 'end' || caret == null ? el.value.length : caret === 'start' ? 0 : Number(caret)
      const pos = Math.max(0, Math.min(Number.isFinite(raw) ? raw : el.value.length, el.value.length))
      const rawEnd = range ? (range.selectionEnd ?? pos) : pos
      const end = Math.max(0, Math.min(Number.isFinite(rawEnd) ? rawEnd : pos, el.value.length))
      el.setSelectionRange(Math.min(pos, end), Math.max(pos, end))
      syncScroll()
      reportCodeCaret()
      return
    }
    if (isTable.value) {
      if (caret && typeof caret === 'object' && caret.table) focusCell(caret.ri, caret.ci, caret.offset)
      return
    }
    if (isHr.value) {
      // 分隔线没有文本输入控件，聚焦到块容器以接收 Delete / Esc / 方向键
      rootEl.value?.querySelector('.hr-editor')?.focus({ preventScroll: true })
      return
    }
    if (isList.value) {
      const lines = listState.value || []
      let li = 0
      let offset = null
      let endOffset = null
      if (caret && typeof caret === 'object' && caret.line != null) {
        li = caret.line
        offset = caret.offset
        if (offset != null && caret.selectionStart != null && caret.selectionEnd != null) {
          endOffset = offset + (caret.selectionEnd - caret.selectionStart)
        }
      } else if (typeof caret === 'number') {
        li = caret
      } else {
        li = lines.length - 1
      }
      focusListLine(Math.max(0, Math.min(li, lines.length - 1)), offset, endOffset)
      return
    }
    const el = inputRef.value
    if (!el) return
    el.focus({ preventScroll: true })
    const range = caret && typeof caret === 'object' && caret.selectionStart != null ? caret : null
    const raw = range ? range.selectionStart : caret === 'end' || caret == null ? el.value.length : caret === 'start' ? 0 : Number(caret)
    const pos = Math.max(0, Math.min(Number.isFinite(raw) ? raw : el.value.length, el.value.length))
    const rawEnd = range ? (range.selectionEnd ?? pos) : pos
    const end = Math.max(0, Math.min(Number.isFinite(rawEnd) ? rawEnd : pos, el.value.length))
    el.setSelectionRange(Math.min(pos, end), Math.max(pos, end))
    resize()
    reportCaret()
  })
}

function onInput(event) {
  // IME（中文/日文等）组合期间，event.target.value 是拼音/假名中间态，
  // 只更新视图，不写入内容与历史栈，否则拼音会被固化为撤销快照。
  if (composing || event.isComposing) {
    resize()
    reportCaret()
    return
  }
  const next = fromEditableText(props.block, event.target.value)
  emit('update-source', { index: props.index, source: next })
  resize()
  reportCaret()
}

function onCompositionStart() {
  composing = true
}

function onCompositionEnd(event) {
  // 组合结束，event.target.value 已是最终确认的中文；提交一次形成完整快照。
  // 浏览器随后通常还会发一个 isComposing=false 的 input，重复提交会被历史去重。
  composing = false
  const next = fromEditableText(props.block, event.target.value)
  if (next !== props.block.source) {
    emit('update-source', { index: props.index, source: next })
  }
  resize()
  reportCaret()
}

// ===== 剪贴板表格识别 =====
// 从表格里选中若干单元格复制，剪贴板里通常是「HTML 表格 + TSV 文本」。
// 如果直接按普通多行文本粘贴进段落，离开编辑后会被渲染逻辑压成一行；
// 这里统一解析回二维数组，交给表格块或表格单元格按结构粘贴。
function tableRowsFromHtml(html) {
  if (!html || !/<table[\s>]/i.test(html)) return null
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const table = doc.querySelector('table')
    if (!table) return null
    const rows = []
    table.querySelectorAll('tr').forEach((tr) => {
      const cells = Array.from(tr.children).filter((el) => /^(TD|TH)$/i.test(el.tagName))
      if (!cells.length) return
      const row = cells.map((cell) => {
        const clone = cell.cloneNode(true)
        clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'))
        return (clone.textContent || '')
          .replace(/\u00a0/g, ' ')
          .split('\n')
          .map((line) => line.replace(/[ \t]+/g, ' ').trim())
          .join('\n')
          .trim()
      })
      if (row.some((c) => c !== '') || row.length > 1) rows.push(row)
    })
    if (!rows.length) return null
    const cols = Math.max(...rows.map((r) => r.length))
    if (cols < 2) return null
    return rows.map((r) => {
      const next = r.slice()
      while (next.length < cols) next.push('')
      return next
    })
  } catch (_) {
    return null
  }
}

function clipboardTableRows(clipboardData) {
  if (!clipboardData) return null
  const fromHtml = tableRowsFromHtml(clipboardData.getData('text/html'))
  if (fromHtml) return fromHtml
  return parseTableText(clipboardData.getData('text/plain'))
}

// 段落里粘贴表格选区：转成真正的表格块（空段原位替换，段落中间则拆成前后段落 + 表格），
// 而不是把带制表符/换行的文本塞进段落导致离开编辑后被压成一行。
function onPlainPaste(event) {
  if (props.block.type !== 'paragraph') return
  const grid = clipboardTableRows(event.clipboardData)
  if (!grid) return
  const el = event.target
  const value = el.value ?? editableText.value
  const start = typeof el.selectionStart === 'number' ? el.selectionStart : value.length
  const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : start
  event.preventDefault()
  emit('paste-table', {
    index: props.index,
    rows: grid,
    before: value.slice(0, start),
    after: value.slice(end)
  })
}

// 表格单元格里粘贴多单元格数据：从当前格开始向右向下填充，行列不够时自动扩展
function onTableCellPaste(event, ri, ci) {
  const grid = clipboardTableRows(event.clipboardData)
  if (!grid) return
  if (grid.length <= 1 && (grid[0]?.length || 0) <= 1) return
  event.preventDefault()
  const table = ensureTableState()
  if (!table) return
  // ri = -1 表示表头行；统一换算成「含表头」的行坐标，0 即表头
  const startRow = ri + 1
  const startCol = ci
  const needCols = startCol + Math.max(...grid.map((r) => r.length))
  while (table.header.length < needCols) insertColumnAt(table.header.length)
  const needDataRows = Math.max(0, startRow + grid.length - 1)
  while (table.rows.length < needDataRows) table.rows.push(table.header.map(() => ''))
  const toCell = (v) => String(v ?? '').trim().replace(/\r?\n/g, '<br>')
  grid.forEach((row, dr) => {
    const targetRow = startRow + dr
    row.forEach((val, dc) => {
      const targetCol = startCol + dc
      if (targetCol >= needCols) return
      if (targetRow === 0) table.header[targetCol] = toCell(val)
      else if (table.rows[targetRow - 1]) table.rows[targetRow - 1][targetCol] = toCell(val)
    })
  })
  tableWidths.value = (table.widths || []).slice()
  suppressTableCommit = true
  tableVersion.value++
  commitSource()
  focusCell(ri, ci)
}

function onCodeInput(event) {
  emptyCodeBackspaces.value = 0
  if (composing || event.isComposing) {
    syncScroll()
    reportCodeCaret()
    return
  }
  const { fence, lang } = codeInfo.value
  const label = lang ? ` ${lang}` : ''
  const next = `${fence}${label}\n${event.target.value}\n${fence}`
  emit('update-source', { index: props.index, source: next })
  syncScroll()
  reportCodeCaret()
}

function onCodeCompositionEnd(event) {
  composing = false
  const { fence, lang } = codeInfo.value
  const label = lang ? ` ${lang}` : ''
  const next = `${fence}${label}\n${event.target.value}\n${fence}`
  if (next !== props.block.source) {
    emit('update-source', { index: props.index, source: next })
  }
  syncScroll()
  reportCodeCaret()
}

function onKeydown(event) {
  const el = event.target
  // 语言候选弹窗打开时优先接管方向键 / 回车 / Esc，避免落到上下块切换等逻辑
  if (showLangSuggest.value) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const len = langSuggestions.value.length
      if (len) {
        const step = event.key === 'ArrowDown' ? 1 : -1
        langSuggestIndex.value = (langSuggestIndex.value + step + len) % len
      }
      return
    }
    if (
      event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey &&
      !event.isComposing && !composing
    ) {
      event.preventDefault()
      applyLangSuggestion(langSuggestions.value[langSuggestIndex.value])
      return
    }
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault()
      langSuggestDismissed.value = true
      return
    }
  }
  // 段落里输入 ```java、```rust、~~~py 等围栏后回车：就地转成对应语言的代码块，
  // 而不是像普通段落那样另起一段。仅在整段只有围栏标记时生效（parseFenceStart 判定），
  // 且排除 Shift/Ctrl/Alt 组合键与 IME 组合态。标题/引用/列表中不触发。
  if (
    event.key === 'Enter' &&
    !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey &&
    !event.isComposing && !composing &&
    props.block.type === 'paragraph'
  ) {
    const fenceInfo = parseFenceStart(el.value)
    if (fenceInfo) {
      event.preventDefault()
      emit('enter-code', { index: props.index, fence: fenceInfo.fence, lang: fenceInfo.lang })
      return
    }
  }
  if (
    event.key === 'Enter' &&
    !event.shiftKey &&
    !isCode.value &&
    !isTable.value &&
    props.block.type !== 'quote' &&
    props.block.type !== 'hr'
  ) {
    event.preventDefault()
    emit('enter', props.index)
    return
  }
  if (
    event.key === 'Backspace' &&
    el.selectionStart === 0 &&
    el.selectionEnd === 0 &&
    !editableText.value
  ) {
    event.preventDefault()
    emit('backspace-empty', props.index)
    return
  }
  if (event.key === 'ArrowUp' && el.selectionStart === 0) {
    event.preventDefault()
    emit('move', { index: props.index, delta: -1 })
    return
  }
  const upto = editableText.value.slice(0, el.selectionStart)
  if (
    event.key === 'ArrowDown' &&
    !upto.includes('\n') &&
    el.selectionStart === editableText.value.length
  ) {
    event.preventDefault()
    emit('move', { index: props.index, delta: 1 })
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('escape')
    return
  }
  if (event.key === 'Tab') {
    event.preventDefault()
    insertText('  ')
  }
}

// 分隔线激活后没有 textarea，块容器自己处理按键：删除、退出编辑、上下切换块
function onHrKeydown(event) {
  const key = event.key
  if (key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    emit('escape')
    return
  }
  if (key === 'Delete' || key === 'Backspace') {
    event.preventDefault()
    event.stopPropagation()
    emit('backspace-empty', props.index)
    return
  }
  if (key === 'ArrowUp' || key === 'ArrowDown') {
    event.preventDefault()
    event.stopPropagation()
    emit('move', { index: props.index, delta: key === 'ArrowUp' ? -1 : 1 })
  }
}

function onCodeKeydown(event) {
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('escape')
    return
  }
  // 空代码块：连按两次 Backspace 删除整个块（第一次仅提示，第二次删除）
  if (event.key === 'Backspace') {
    const el = event.target
    if (!el.value) {
      event.preventDefault()
      emptyCodeBackspaces.value += 1
      if (emptyCodeBackspaces.value >= 2) {
        emptyCodeBackspaces.value = 0
        emit('backspace-empty', props.index)
      }
      return
    }
    emptyCodeBackspaces.value = 0
  }
  if (event.key === 'Tab') {
    event.preventDefault()
    const el = event.target
    const start = el.selectionStart
    const end = el.selectionEnd
    const { fence, lang } = codeInfo.value
    const code = el.value.slice(0, start) + '  ' + el.value.slice(end)
    emit('update-source', {
      index: props.index,
      source: `${fence}${lang ? ` ${lang}` : ''}\n${code}\n${fence}`
    })
    nextTick(() => {
      el.focus({ preventScroll: true })
      el.setSelectionRange(start + 2, start + 2)
      syncScroll()
      reportCodeCaret()
    })
  }
}

function initTable() {
  const t = parseTable(props.block.source)
  tableState.value = t
  tableWidths.value = t.widths || []
  tableVersion.value++
}

// 输入期间以 DOM 为准，提交时才把单元格文字读回数据，
// 避免 Vue 重写 contenteditable 的 textContent 导致光标跳到开头。
function readTableFromDom() {
  const root = tableRef.value
  const table = tableState.value
  if (!root || !table) return
  root.querySelectorAll('thead th[data-cell]').forEach((cell) => {
    // data-cell 形如 "-1-0"（表头）或 "0-1"（数据行），列号是最后一段。
    // 不能用 split('-')[1]：表头 "-1-0" 会取到 "1"，导致编辑写错列。
    const key = cell.dataset.cell
    const ci = Number(key.slice(key.lastIndexOf('-') + 1))
    if (ci >= 0 && ci < table.header.length) {
      // <br> 由 htmlToMarkdown 读成 \n，这里转回 <br> 标签写进源码，
      // 渲染层会把它还原成真正的换行；不能丢弃否则换行编辑后丢失。
      table.header[ci] = htmlToMarkdown(cell).replace(/\n/g, '<br>')
    }
  })
  root.querySelectorAll('tbody tr').forEach((tr, ri) => {
    const row = table.rows[ri]
    if (!row) return
    tr.querySelectorAll('td[data-cell]').forEach((cell, ci) => {
      if (ci >= 0 && ci < row.length) row[ci] = htmlToMarkdown(cell).replace(/\n/g, '<br>')
    })
  })
}

function commitSource() {
  if (!tableState.value) return
  emit('update-source', { index: props.index, source: serializeTable(tableState.value) })
}

function commitTable() {
  if (suppressTableCommit) return
  readTableFromDom()
  commitSource()
}

function addRow() {
  const table = tableState.value
  if (!table) return
  readTableFromDom()
  table.rows.push(table.header.map(() => ''))
  tableVersion.value++
  commitSource()
}

// ===== 表格右键菜单（Typora 风格：按右键所在单元格定位行/列） =====
const tableMenu = ref(null)
const TABLE_MENU_W = 200
const TABLE_MENU_H = 372

const tableMenuStyle = computed(() => {
  const m = tableMenu.value
  if (!m) return {}
  return {
    left: `${Math.max(4, Math.min(m.x, window.innerWidth - TABLE_MENU_W - 4))}px`,
    top: `${Math.max(4, Math.min(m.y, window.innerHeight - TABLE_MENU_H - 4))}px`
  }
})

const tableMenuItems = computed(() => {
  const m = tableMenu.value
  if (!m) return []
  const t = tableState.value
  const cols = t?.header?.length || 0
  const rows = t?.rows?.length || 0
  const { ri, ci } = m
  return [
    { cmd: 'rowAbove', label: '上方插入行', disabled: ri === -1 },
    { cmd: 'rowBelow', label: '下方插入行' },
    { cmd: 'colLeft', label: '左侧插入列' },
    { cmd: 'colRight', label: '右侧插入列' },
    { sep: true },
    { cmd: 'rowUp', label: '上移该行', disabled: ri <= 0 },
    { cmd: 'rowDown', label: '下移该行', disabled: ri < 0 || ri >= rows - 1 },
    { cmd: 'colLeftMove', label: '左移该列', disabled: ci <= 0 },
    { cmd: 'colRightMove', label: '右移该列', disabled: ci >= cols - 1 },
    { sep: true },
    { cmd: 'deleteRow', label: '删除该行', disabled: ri < 0 || rows === 0 },
    { cmd: 'deleteCol', label: '删除该列', disabled: cols <= 1 }
  ]
})

function ensureTableState() {
  if (!props.active || !tableState.value) initTable()
  else readTableFromDom()
  return tableState.value
}

function onTableContextMenu(event) {
  if (!isTable.value) return
  // 标记已由表格菜单接管，App.vue 的全局 onContextMenu 见 defaultPrevented 会跳过
  event.preventDefault()
  const target = event.target instanceof Element ? event.target : null
  let ri = -1
  let ci = 0
  const cell = target?.closest('[data-cell]')
  if (cell && tableRef.value?.contains(cell)) {
    // 编辑态 data-cell 形如 "-1-0"（表头）或 "2-1"（数据行）
    const key = cell.dataset.cell
    const last = key.lastIndexOf('-')
    ri = Number(key.slice(0, last))
    ci = Number(key.slice(last + 1))
  } else {
    // 渲染态：从 <td>/<th> 在行与表体中的下标推断
    const td = target?.closest('td, th')
    const tableEl = td?.closest('table')
    if (td && tableEl) {
      ci = td.parentElement ? Array.from(td.parentElement.children).indexOf(td) : 0
      const bodyIdx = Array.from(tableEl.querySelectorAll('tbody tr')).indexOf(td.closest('tr'))
      ri = bodyIdx >= 0 ? bodyIdx : -1
    }
  }
  if (!Number.isInteger(ri) || !Number.isInteger(ci)) { ri = -1; ci = 0 }
  ensureTableState()
  tableMenu.value = { x: event.clientX, y: event.clientY, ri, ci }
}

function insertColumnAt(at) {
  const table = tableState.value
  table.header.splice(at, 0, `列${table.header.length + 1}`)
  table.aligns.splice(at, 0, 'left')
  if (!table.widths) table.widths = table.header.map(() => 6)
  else table.widths.splice(at, 0, 6)
  table.rows.forEach((row) => {
    while (row.length < at) row.push('')
    row.splice(at, 0, '')
  })
}

function swapColumns(table, a, b) {
  ;[table.header[a], table.header[b]] = [table.header[b], table.header[a]]
  ;[table.aligns[a], table.aligns[b]] = [table.aligns[b], table.aligns[a]]
  if (table.widths) [table.widths[a], table.widths[b]] = [table.widths[b], table.widths[a]]
  table.rows.forEach((row) => { [row[a], row[b]] = [row[b], row[a]] })
}

function runTableMenu(cmd) {
  const menu = tableMenu.value
  tableMenu.value = null
  if (!menu) return
  suppressTableCommit = true
  const table = ensureTableState()
  const { ri, ci } = menu
  const cols = table.header.length
  const emptyRow = () => table.header.map(() => '')
  let nextFocus = null

  switch (cmd) {
    case 'rowAbove':
      if (ri >= 0) {
        table.rows.splice(ri, 0, emptyRow())
        nextFocus = [ri, ci]
      }
      break
    case 'rowBelow': {
      const at = ri === -1 ? 0 : ri + 1
      table.rows.splice(at, 0, emptyRow())
      nextFocus = [at, ci]
      break
    }
    case 'colLeft':
      insertColumnAt(ci)
      nextFocus = [ri, ci]
      break
    case 'colRight':
      insertColumnAt(ci + 1)
      nextFocus = [ri, ci + 1]
      break
    case 'rowUp':
      if (ri > 0) {
        const [row] = table.rows.splice(ri, 1)
        table.rows.splice(ri - 1, 0, row)
        nextFocus = [ri - 1, ci]
      }
      break
    case 'rowDown':
      if (ri >= 0 && ri < table.rows.length - 1) {
        const [row] = table.rows.splice(ri, 1)
        table.rows.splice(ri + 1, 0, row)
        nextFocus = [ri + 1, ci]
      }
      break
    case 'colLeftMove':
      if (ci > 0) {
        swapColumns(table, ci - 1, ci)
        nextFocus = [ri, ci - 1]
      }
      break
    case 'colRightMove':
      if (ci < cols - 1) {
        swapColumns(table, ci, ci + 1)
        nextFocus = [ri, ci + 1]
      }
      break
    case 'deleteRow':
      if (ri >= 0 && ri < table.rows.length) {
        table.rows.splice(ri, 1)
        nextFocus = [Math.min(ri, table.rows.length - 1), ci]
      }
      break
    case 'deleteCol':
      if (cols > 1 && ci >= 0 && ci < cols) {
        table.header.splice(ci, 1)
        table.aligns.splice(ci, 1)
        if (table.widths?.length > ci) table.widths.splice(ci, 1)
        table.rows.forEach((row) => row.splice(ci, 1))
        nextFocus = [ri, Math.min(ci, table.header.length - 1)]
      }
      break
  }

  tableWidths.value = (table.widths || []).slice()
  tableVersion.value++
  commitSource()
  const wasActive = props.active
  if (!wasActive) emit('activate', props.index)
  const applyFocus = () => {
    if (nextFocus && nextFocus[0] >= 0 && nextFocus[0] < table.rows.length) {
      focusCell(nextFocus[0], nextFocus[1])
    } else {
      suppressTableCommit = false
    }
  }
  // 渲染态执行菜单操作后，active 与表格 DOM 都要等下一帧才就绪
  if (wasActive) applyFocus()
  else nextTick(applyFocus)
}

function onTableMenuDocMousedown(event) {
  if (!tableMenu.value || event.button !== 0) return
  if (event.target instanceof Element && event.target.closest('.table-context-menu')) return
  tableMenu.value = null
}

function onTableMenuKeydown(event) {
  if (!tableMenu.value || event.key !== 'Escape') return
  event.preventDefault()
  event.stopPropagation()
  tableMenu.value = null
}

watch(tableMenu, (menu) => {
  if (menu) {
    document.addEventListener('mousedown', onTableMenuDocMousedown, true)
    document.addEventListener('keydown', onTableMenuKeydown, true)
  } else {
    document.removeEventListener('mousedown', onTableMenuDocMousedown, true)
    document.removeEventListener('keydown', onTableMenuKeydown, true)
  }
})

// 删除整个表格块（复用父级的 backspace-empty：删除块并把焦点交还给相邻块）
function deleteTable(event) {
  event?.stopPropagation()
  emit('backspace-empty', props.index)
}

// 列表行级编辑：点击哪行编辑哪行，保留各自缩进层级
function readListFromDom() {
  const root = listRef.value
  const lines = listState.value
  if (!root || !lines) return
  root.querySelectorAll('[data-list-line]').forEach((el) => {
    const li = Number(el.dataset.listLine)
    if (lines[li]) lines[li].text = htmlToMarkdown(el).replace(/\n/g, '')
  })
}

// 仅把当前 listState 推送为源码，不读取 DOM。
// 供增删行/缩进等结构变更使用：这些函数已经 readListFromDom 并按新结构改好 listState，
// 此时 DOM 尚未按新结构重渲染，若再 readListFromDom 会用旧行索引覆盖新状态导致内容错位丢失。
// 结构变更（增删行/缩进）后 DOM 会用新的行索引重建；在重建完成前的这一 tick 内，
// 旧行失焦触发的 commitList 会用陈旧 DOM 覆盖刚改好的 listState（导致相邻行内容丢失），
// 故暂时屏蔽。focusListLine 的 nextTick 里复位。
let suppressListCommit = false

function emitListSource() {
  if (deleting || !isList.value) return
  if (!listState.value) return
  emit('update-source', { index: props.index, source: serializeListLines(listState.value) })
}

function commitList() {
  // 块已被切换成非列表类型或正在删除时，禁止旧内容回写到错位的 index
  if (deleting || !isList.value || suppressListCommit) return
  readListFromDom()
  emitListSource()
}

function focusListLine(li, offset = null, endOffset = null) {
  activeLineIndex.value = li
  nextTick(() => {
    const cell = listRef.value?.querySelector(`[data-list-line="${li}"]`)
    // DOM 已按新行索引重建完成：先聚焦新行（会触发旧行 blur，此时仍需屏蔽 commit），
    // 聚焦后再解除屏蔽，之后的用户编辑/失焦正常提交。
    if (!cell) { suppressListCommit = false; return }
    cell.focus({ preventScroll: true })
    suppressListCommit = false
    if (offset == null) {
      const range = document.createRange()
      range.selectNodeContents(cell)
      range.collapse(false)
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
    } else {
      setCaretInContentEditable(cell, offset)
      if (endOffset != null && endOffset > offset) selectInContentEditable(cell, offset, endOffset)
    }
  })
}

// 任务列表标记点击：☐ ↔ ☑ 切换，不进入编辑态；普通列表标记仍走行内定位
function onListMarkerClick(li, event) {
  event.stopPropagation()
  const line = listState.value?.[li]
  if (line && /\[[ xX]\]/.test(line.prefix)) {
    toggleTaskLine(li)
    return
  }
  onListLineClick(li, event)
}

function toggleTaskLine(li) {
  readListFromDom()
  const lines = listState.value
  const line = lines?.[li]
  if (!line) return
  const checked = /\[x\]/i.test(line.prefix)
  const nextPrefix = line.prefix.replace(/\[[ xX]\]/, checked ? '[ ]' : '[x]')
  if (nextPrefix === line.prefix) return
  line.prefix = nextPrefix
  line.marker = checked ? '☐' : '☑'
  listVersion.value++
  emit('update-source', { index: props.index, source: serializeListLines(lines) })
  // 正在编辑该行时，DOM 重建后把焦点还回原行，避免勾选后光标丢失
  if (props.active && activeLineIndex.value === li) nextTick(() => focusListLine(li))
}

function onListLineClick(li, event) {
  event.stopPropagation()
  if (!props.active) {
    const lineEl = event.target.closest?.('[data-list-line]')
    const offset = getRenderCaretOffset(event, lineEl)
    emit('activate', props.index, { line: li, offset })
    return
  }
  if (activeLineIndex.value !== li) {
    // 列表块已激活、切换到另一行时，同样要带上点击处的偏移，
    // 否则 focusListLine 默认把光标 collapse 到行尾，看起来像「点一次到末尾」。
    const lineEl = event.target.closest?.('[data-list-line]')
    const offset = getRenderCaretOffset(event, lineEl)
    commitList()
    activeLineIndex.value = li
    focusListLine(li, offset)
  }
}

function insertListLine(li) {
  readListFromDom()
  const lines = listState.value
  if (!lines) return
  const cur = lines[li]
  const prefix = cur.ordered ? cur.prefix.replace(/\d+\./, '1.') : cur.prefix
  suppressListCommit = true
  lines.splice(li + 1, 0, { indent: cur.indent, prefix, ordered: cur.ordered, marker: cur.marker, text: '' })
  listVersion.value++
  emitListSource()
  focusListLine(li + 1)
}

function removeListLine(li) {
  readListFromDom()
  const lines = listState.value
  if (!lines || lines.length <= 1) return
  suppressListCommit = true
  lines.splice(li, 1)
  listVersion.value++
  emitListSource()
  focusListLine(Math.max(0, li - 1))
}

function indentListLine(li, delta) {
  readListFromDom()
  const lines = listState.value
  const line = lines?.[li]
  if (!line) return
  if (delta > 0) {
    line.indent += '  '
    suppressListCommit = true
    line.prefix = line.indent + line.prefix.trimStart()
    listVersion.value++
    emitListSource()
    focusListLine(li)
    return
  }
  // 一级项（无缩进）减少缩进：本身转成普通文本段落，
  // 其下的子列表整体减一级缩进，顺延成为一级列表
  if (line.indent.length < 2) {
    const before = lines.slice(0, li)
    const baseLen = line.indent.length
    // 只顺延当前项直属的子列表（缩进更深且连续的行）；遇到同级/更浅的兄弟项即停止
    let inChildren = true
    const after = lines.slice(li + 1).map((l) => {
      if (inChildren && l.indent.length >= baseLen + 2) {
        const nextIndent = l.indent.slice(2)
        return { ...l, indent: nextIndent, prefix: nextIndent + l.prefix.trimStart() }
      }
      inChildren = false
      return l
    })
    const parts = []
    if (before.length) parts.push({ type: 'list', source: serializeListLines(before) })
    parts.push({ type: 'paragraph', source: line.text })
    if (after.length) parts.push({ type: 'list', source: serializeListLines(after) })
    suppressListCommit = true
    emit('split-block', { index: props.index, parts, activateOffset: before.length ? 1 : 0 })
    return
  }
  line.indent = line.indent.slice(0, -2)
  suppressListCommit = true
  line.prefix = line.indent + line.prefix.trimStart()
  listVersion.value++
  emitListSource()
  focusListLine(li)
}

function onListKeydown(event, li) {
  activeLineIndex.value = li
  if (event.key === 'Escape') {
    event.preventDefault()
    commitList()
    emit('escape')
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    readListFromDom()
    const lines = listState.value || []
    const cur = lines[li]
    // 最后一项且无内容：删掉这个空列表项，退出列表进入新的空白段落
    if (li === lines.length - 1 && cur && !cur.text.trim()) {
      const before = lines.slice(0, li)
      const parts = []
      if (before.length) parts.push({ type: 'list', source: serializeListLines(before) })
      parts.push({ type: 'paragraph', source: '' })
      suppressListCommit = true
      emit('split-block', { index: props.index, parts, activateOffset: parts.length - 1 })
      return
    }
    insertListLine(li)
    return
  }
  // 列表缩进：Ctrl+] 增加、Ctrl+[ 减少（按物理键位判断，避免布局差异）
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey &&
      (event.code === 'BracketRight' || event.code === 'BracketLeft')) {
    event.preventDefault()
    indentListLine(li, event.code === 'BracketRight' ? 1 : -1)
    return
  }
  if (event.key === 'Tab') {
    event.preventDefault()
    indentListLine(li, event.shiftKey ? -1 : 1)
    return
  }
  if (event.key === 'Backspace') {
    const el = event.target
    if (!el.innerText.trim()) {
      event.preventDefault()
      // 空行且只剩最后一行时，连按两次退格删除整个列表块（跟代码块一致）
      if ((listState.value?.length || 0) <= 1) {
        emptyListBackspaces.value += 1
        if (emptyListBackspaces.value >= 2) {
          emptyListBackspaces.value = 0
          deleting = true
          emit('backspace-empty', props.index)
          nextTick(() => { deleting = false })
        }
      } else {
        // 多行时空行一次退格删除该行（不属于“删整块”，重置计数）
        emptyListBackspaces.value = 0
        removeListLine(li)
      }
    } else {
      // 行内有内容时退格是正常删字，重置计数
      emptyListBackspaces.value = 0
    }
    return
  }
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    const sel = window.getSelection()
    if (!sel.rangeCount) return
    const range = sel.getRangeAt(0)
    if (!event.target.contains(range.startContainer)) return
    const target = li + (event.key === 'ArrowUp' ? -1 : 1)
    if (target < 0 || target >= (listState.value?.length || 0)) return
    event.preventDefault()
    focusListLine(target)
  }
}

function onTableKeydown(event, ri, ci) {
  if (event.key === 'Escape') {
    event.preventDefault()
    commitTable()
    emit('escape')
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    addRow()
    focusCell(tableState.value.rows.length - 1, ci)
    return
  }
  if (event.key === 'Tab') {
    event.preventDefault()
    const table = tableState.value
    if (!table) return
    const cols = table.header.length
    const step = event.shiftKey ? -1 : 1
    let nextRi = ri
    let nextCi = ci + step
    if (nextCi >= cols) { nextCi = 0; nextRi += 1 }
    if (nextCi < 0) { nextCi = cols - 1; nextRi -= 1 }
    if (nextRi === -2) { focusCell(-1, cols - 1); return }
    if (nextRi >= table.rows.length) addRow()
    focusCell(nextRi, nextCi)
  }
}

function applyEditable(next, selectionStart, selectionEnd) {
  emit('update-source', { index: props.index, source: fromEditableText(props.block, next) })
  nextTick(() => {
    const el = inputRef.value
    if (!el) return
    el.focus({ preventScroll: true })
    el.setSelectionRange(selectionStart, selectionEnd)
    resize()
    reportCaret()
  })
}

// 列表行 / 表格单元格是 contenteditable：对选区套用行内格式并写回 Markdown
function applyInlineToEditable(prefix, suffix, placeholder) {
  const root = isList.value ? listRef.value : tableRef.value
  if (!root) return false
  const sel = window.getSelection()
  if (!sel || !sel.rangeCount) return false
  const range = sel.getRangeAt(0)
  if (range.collapsed) return false
  const node = range.commonAncestorContainer
  const anchor = node.nodeType === 3 ? node.parentElement : node
  const editable = anchor?.closest?.('[contenteditable="true"]')
  if (!editable || !root.contains(editable)) return false
  const selected = sel.toString() || placeholder
  const span = document.createElement('span')
  span.innerHTML = renderInlineText(prefix + selected + suffix)
  const frag = document.createDocumentFragment()
  while (span.firstChild) frag.appendChild(span.firstChild)
  const last = frag.lastChild
  range.deleteContents()
  range.insertNode(frag)
  if (last) {
    const after = document.createRange()
    after.setStartAfter(last)
    after.collapse(true)
    sel.removeAllRanges()
    sel.addRange(after)
  }
  editable.focus({ preventScroll: true })
  if (isList.value) commitList()
  else commitTable()
  return true
}

function insertInlineAtCaret(prefix, suffix, placeholder) {
  const root = isList.value ? listRef.value : tableRef.value
  if (!root) return
  const sel = window.getSelection()
  let editable = null
  if (sel && sel.rangeCount) {
    const node = sel.getRangeAt(0).commonAncestorContainer
    const anchor = node.nodeType === 3 ? node.parentElement : node
    editable = anchor?.closest?.('[contenteditable="true"]')
  }
  if (!editable || !root.contains(editable)) {
    editable = root.querySelector(isList.value ? `[data-list-line="${activeLineIndex.value}"]` : '[contenteditable="true"]')
  }
  if (!editable) return
  editable.focus({ preventScroll: true })
  const range = document.createRange()
  range.selectNodeContents(editable)
  range.collapse(false)
  if (sel) { sel.removeAllRanges(); sel.addRange(range) }
  const span = document.createElement('span')
  span.innerHTML = renderInlineText(prefix + placeholder + suffix)
  const frag = document.createDocumentFragment()
  while (span.firstChild) frag.appendChild(span.firstChild)
  range.insertNode(frag)
  if (isList.value) commitList()
  else commitTable()
}

function insertFormat(prefix, suffix, placeholder) {
  if (isCode.value || isHr.value) return
  if (isList.value || isTable.value) {
    if (!applyInlineToEditable(prefix, suffix, placeholder)) insertInlineAtCaret(prefix, suffix, placeholder)
    return
  }
  const el = inputRef.value
  if (!el) return
  const start = el.selectionStart
  const end = el.selectionEnd
  const text = editableText.value
  const selected = text.slice(start, end) || placeholder
  const next = text.slice(0, start) + prefix + selected + suffix + text.slice(end)
  applyEditable(next, start + prefix.length, start + prefix.length + selected.length)
}

function insertText(text) {
  if (isCode.value || isTable.value || isHr.value) return
  const el = inputRef.value
  if (!el) return
  const start = el.selectionStart
  const end = el.selectionEnd
  const next = editableText.value.slice(0, start) + text + editableText.value.slice(end)
  applyEditable(next, start + text.length, start + text.length)
}

watch(
  () => props.active,
  async (active) => {
    await nextTick()
    if (active) {
      if (isTable.value) initTable()
      if (isImage.value) {
        const info = imageInfo.value
        imageAltDraft.value = info?.alt || ''
        imageUrlDraft.value = info?.url || ''
        return
      }
      if (!isCode.value && !isList.value) resize()
      focus()
    } else {
      if (isTable.value) { commitTable(); tableState.value = null }
      if (isList.value) commitList()
      emptyCodeBackspaces.value = 0
      emptyListBackspaces.value = 0
    }
  }
)

// 「下一个」可能命中当前已激活块里的另一处：active 没变，但选区要跟着更新。
// 表格块的查找命中的是 { table:true, ri, ci, offset }，没有 selectionStart，
// 只判断 selectionStart 会让已激活的表格停留在旧单元格。
watch(
  () => props.caret,
  (caret) => {
    if (props.active && caret && typeof caret === 'object' &&
      (caret.selectionStart != null || caret.table)) focus(caret)
  }
)

watch(
  () => [props.block.type, props.block.source],
  ([type, source], [prevType] = []) => {
    if (isTable.value && !dragWidths) tableWidths.value = parseTable(source).widths || []
    if (type === 'list') {
      // 块按 block.id 复用：从段落/其他类型切换到列表时组件不会重建，
      // 必须在类型变化的瞬间用最新 source 重建行状态，否则空行没有列表标记、
      // 有内容的行也会整段消失。编辑态下的后续输入由 commitList 自行回写，避免打断光标。
      if (type !== prevType) {
        listState.value = parseListLines(source)
        listVersion.value++
        activeLineIndex.value = 0
        // 从段落/标题切换成列表时，输入元素由 textarea 换成 contenteditable，
        // 旧元素销毁导致焦点丢失；此时 active 未变、active watch 不会聚焦，
        // 必须在这里主动聚焦，否则插入列表后要再点一下才能输入。
        if (props.active) nextTick(() => focus())
      } else if (!props.active) {
        // 非编辑态的外部 source 变化（加载文档 / 撤销重做）也需同步
        listState.value = parseListLines(source)
        listVersion.value++
      }
    } else if (prevType === 'list') {
      listState.value = null
      // 反向切换（列表 → 段落/标题/引用）：contenteditable 换成 textarea，
      // 同样会丢焦点，active watch 不触发，这里主动聚焦新建的 textarea。
      if (props.active && type !== prevType) nextTick(() => focus())
    } else if (type === 'code' && prevType && prevType !== 'code') {
      // 从段落/其他类型就地转成代码块（如输入 ```lang 回车）：textarea 换成 code-input，
      // active 未变不会触发 active watch，这里补一次聚焦让光标落进代码体。
      // 必须限定 prevType !== 'code'：否则每次代码输入改 source 都会重跑 focus()，
      // 而 caret 仍是 pendingCaret（转块时传入的 0），会把光标反复拉回开头。
      emptyCodeBackspaces.value = 0
      if (props.active) nextTick(() => focus())
    }
    if (props.active && !isCode.value && !isTable.value && !isList.value) nextTick(resize)
  },
  { immediate: true }
)

/**
 * 表格列宽拖拽（编辑态与渲染态共用一套逻辑）。
 * 权重 = 分隔行横线数量，松手时写回 source，因此列宽是真正持久化的 Markdown。
 * 拖动过程中直接改现有 <colgroup> 的百分比，不触发 tableVersion++/v-html 重建，
 * 否则表格 DOM 被替换会中断拖拽。
 */
// 拖拽列宽：按住表头右边缘的分隔手柄，调整相邻两列的 '-' 权重。
// 权重即分隔行横线数量，松手时写回 source，实现真正 Markdown 兼容的持久化。
let colDrag = null
let lastColDragAt = 0
const RESIZE_EDGE = 6
function isNearRightEdge(event, th) {
  const box = th.getBoundingClientRect()
  return box.right - event.clientX <= RESIZE_EDGE && event.clientX <= box.right + RESIZE_EDGE
}
function onThMouseMove(event, ci) {
  const th = event.currentTarget
  const near = !colDrag && ci < (tableState.value?.header?.length || 0) - 1 && isNearRightEdge(event, th)
  th.style.cursor = near ? 'col-resize' : ''
}
function onThMouseLeave(event) {
  if (!colDrag) event.currentTarget.style.cursor = ''
}
function onThMouseDown(event, ci) {
  if (ci >= (tableState.value?.header?.length || 0) - 1) return
  if (!isNearRightEdge(event, event.currentTarget)) return
  onColResizeStart(event, ci)
}

// 渲染态表格：事件委托到容器，找到最接近右边缘的 th 启动拖拽
function findRenderedTh(event) {
  const root = event.currentTarget
  const ths = [...(root.querySelectorAll?.('thead th') || [])]
  return ths.find((th) => isNearRightEdge(event, th)) || null
}
function onRenderedTableMouseMove(event) {
  if (!isTable.value || colDrag) return
  const th = findRenderedTh(event)
  event.currentTarget.style.cursor = th ? 'col-resize' : ''
}
function onRenderedTableMouseDown(event) {
  if (!isTable.value) return
  const th = findRenderedTh(event)
  if (!th) return
  const ths = [...event.currentTarget.querySelectorAll('thead th')]
  const ci = ths.indexOf(th)
  if (ci < 0 || ci >= ths.length - 1) return
  onColResizeStart(event, ci, th)
}
function onColResizeStart(event, ci, explicitTh = null) {
  if (!isTable.value) return
  event.preventDefault()
  event.stopPropagation()
  const th = explicitTh || event.currentTarget.closest('th')
  if (!th) return
  const widths = (tableWidths.value.length ? tableWidths.value : parseTable(props.block.source).widths).slice()
  const tableEl = th.closest('table')
  const startX = event.clientX
  const startW = widths[ci]
  const nextW = widths[ci + 1]
  colDrag = { ci, startX, widths, startW, nextW, tableEl, rendered: !props.active }
  dragWidths = widths
  document.addEventListener('mousemove', onColResizeMove)
  document.addEventListener('mouseup', onColResizeEnd)
}
function onColResizeMove(event) {
  if (!colDrag) return
  const table = colDrag.tableEl || tableRef.value?.querySelector('table')
  if (!table) return
  const box = table.getBoundingClientRect()
  const total = colDrag.widths.reduce((a, b) => a + b, 0)
  const pxPerWeight = box.width / total
  // 用浮点权重实时反映拖动，避免两列时一格≈150px 导致小幅拖动被 round 成 0
  const deltaWeight = (event.clientX - colDrag.startX) / pxPerWeight
  const { ci, widths, startW, nextW } = colDrag
  let w1 = Math.max(3, startW + deltaWeight)
  let w2 = Math.max(3, nextW - deltaWeight)
  widths[ci] = w1
  widths[ci + 1] = w2
  // 两种状态都直接改现有 colgroup，避免 tableVersion++/v-html 重建 table 打断拖拽
  const cols = table.querySelectorAll('colgroup col')
  const newTotal = widths.reduce((a, b) => a + b, 0)
  if (cols[ci]) cols[ci].style.width = `${(w1 / newTotal * 100).toFixed(2)}%`
  if (cols[ci + 1]) cols[ci + 1].style.width = `${(w2 / newTotal * 100).toFixed(2)}%`
}
function onColResizeEnd(event) {
  document.removeEventListener('mousemove', onColResizeMove)
  document.removeEventListener('mouseup', onColResizeEnd)
  if (!colDrag) return
  lastColDragAt = Date.now()
  const { widths, ci, startW, nextW, startX } = colDrag
  colDrag = null
  dragWidths = null
  // 浮点权重取整写回；只要确实拖动过，保证至少变化一横线
  const delta = (event?.clientX ?? startX) - startX
  const r1 = Math.max(3, Math.round(widths[ci]))
  const r2 = Math.max(3, Math.round(widths[ci + 1]))
  if (Math.abs(delta) > 2 && r1 === Math.round(startW) && r2 === Math.round(nextW)) {
    widths[ci] = Math.max(3, Math.round(startW) + (delta > 0 ? 1 : -1))
    widths[ci + 1] = Math.max(3, Math.round(nextW) + (delta > 0 ? -1 : 1))
  } else {
    widths[ci] = r1
    widths[ci + 1] = r2
  }
  // 把新权重写回 tableState 并序列化到源码
  if (tableState.value) {
    tableState.value.widths = widths
    readTableFromDom()
    commitSource()
  } else {
    // 非编辑态：直接基于原 source 重建表格并替换分隔行
    const t = parseTable(props.block.source)
    t.widths = widths
    emit('update-source', { index: props.index, source: serializeTable(t) })
  }
}
onBeforeUnmount(() => {
  clearTimeout(copyResetTimer)
  document.removeEventListener('mousemove', onColResizeMove)
  document.removeEventListener('mouseup', onColResizeEnd)
})

// 【虚拟列表】块真实高度（含 0.35em 下边距）测量后上报给 App，
// 用于维护每块高度缓存与前缀和偏移。ResizeObserver 能覆盖编辑换行、字体缩放、
// 图片加载完成等一切高度变化；边缘差值过滤避免布局抖动引起的无意义更新。
let heightObserver = null
function reportHeight() {
  const el = rootEl.value
  if (!el) return
  const h = el.getBoundingClientRect().height
  if (h > 0) emit('measure', props.index, h)
}

onMounted(() => {
  if (props.active) {
    // 新插入的块挂载时 active 已为 true，watch(active) 不会触发，
    // 需在这里补一次表格/图片初始化，否则 tableState 恒为 null 导致加行/加列无效。
    if (isTable.value) initTable()
    if (isImage.value) {
      const info = imageInfo.value
      imageAltDraft.value = info?.alt || ''
      imageUrlDraft.value = info?.url || ''
    }
    focus()
  }
  document.addEventListener('click', onDocumentClick)
  if (typeof ResizeObserver !== 'undefined') {
    heightObserver = new ResizeObserver(reportHeight)
    if (rootEl.value) heightObserver.observe(rootEl.value)
    nextTick(reportHeight)
  }
})

onBeforeUnmount(() => {
  document.removeEventListener('click', onDocumentClick)
  document.removeEventListener('mousedown', onTableMenuDocMousedown, true)
  document.removeEventListener('keydown', onTableMenuKeydown, true)
  heightObserver?.disconnect()
  heightObserver = null
})

/**
 * 点击渲染态块：计算点击处的可见文本偏移并切到编辑态。
 * 难点在于不同块的「可见文本」载体不同：
 *  - 代码块取高亮层 <code>（偏移可直接使用）；
 *  - 表格定位到具体单元格 {ri,ci}；
 *  - 列表定位到具体行；
 *  - 普通块先把可见偏移经 visibleOffsetToSource 换算回 Markdown 源偏移，
 *    否则点在一行中间会落到末尾。
 * 列宽拖拽刚结束时会补发 click，用时间戳屏蔽，避免误激活表格块。
 */
function onBlockClick(event) {
  if (props.active) return
  // 列宽拖拽结束后浏览器会补发一次 click，不应因此激活表格块
  if (Date.now() - lastColDragAt < 350) return
  const blockEl = event.currentTarget

  // 代码块：高亮层的可见文本就是纯代码，偏移可直接作为 textarea 光标位置
  if (isCode.value) {
    const codeEl = blockEl.querySelector('.code-wrap code')
    const offset = getRenderCaretOffset(event, codeEl)
    emit('activate', props.index, offset == null ? 'end' : offset)
    return
  }

  // 表格：定位到被点击的单元格，并尽量落在点击的那个字符上
  if (isTable.value) {
    const cell = event.target.closest?.('th, td')
    if (cell) {
      const rowEl = cell.parentElement
      const isHead = rowEl?.parentElement?.tagName === 'THEAD'
      const ri = isHead ? -1 : Array.from(rowEl?.parentElement?.children || []).indexOf(rowEl)
      const ci = Array.from(rowEl?.children || []).indexOf(cell)
      const offset = getRenderCaretOffset(event, cell)
      emit('activate', props.index, { table: true, ri, ci, offset })
      return
    }
    emit('activate', props.index, 'end')
    return
  }

  if (isList.value) {
    const lineEl = event.target.closest?.('li, [data-list-line]')
    if (lineEl) {
      const allLines = [...blockEl.querySelectorAll('.block-render li, [data-list-line]')]
      const idx = allLines.indexOf(lineEl)
      if (idx >= 0) {
        emit('activate', props.index, { line: idx, offset: getRenderCaretOffset(event, lineEl) })
        return
      }
    }
  }

  // 普通段落 / 标题 / 引用：渲染态可见偏移 -> 编辑态 Markdown 源偏移
  const renderEl = blockEl.querySelector('.block-render')
  const visibleOffset = getRenderCaretOffset(event, renderEl)
  const offset = visibleOffset == null
    ? 'end'
    : visibleOffsetToSource(editableText.value, visibleOffset)
  emit('activate', props.index, offset)
}

defineExpose({ insertFormat, insertText, focus, getTextarea: () => inputRef.value })
</script>

<template>
  <div
    ref="rootEl"
    class="block"
    :class="[`block-${block.type}`, { active }]"
    :data-index="index"
    @click="onBlockClick"
    @contextmenu="onTableContextMenu"
  >
    <button
      v-if="isTable"
      class="table-delete-btn"
      title="删除整个表格"
      @mousedown.prevent
      @click.stop="deleteTable($event)"
    >
      <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
        <path fill="currentColor" d="M6 7h12l-1 13H7L6 7zm3-3h6l1 2H8l1-2zM4 7h16v2H4V7z" />
      </svg>
    </button>
    <div
      v-if="active && !isCode && !isTable && !isList && !isHr && !isImage"
      class="plain-editor"
      :class="`plain-${block.type}`"
      :data-level="block.type === 'heading' ? headingLevel : null"
    >
      <textarea
        ref="inputRef"
        class="block-input"
        :style="block.type === 'heading' ? { fontSize: headingSizes[headingLevel - 1] } : {}"
        :value="editableText"
        spellcheck="false"
        @input="onInput"
        @paste="onPlainPaste"
        @compositionstart="onCompositionStart"
        @compositionend="onCompositionEnd"
        @keydown="onKeydown"
        @click.stop="reportCaret"
        @keyup="reportCaret"
        @select="reportCaret"
        @blur="onPlainBlur"
      ></textarea>
      <div
        v-if="showLangSuggest"
        ref="langPopRef"
        class="fence-lang-pop"
        :style="{ left: langPopLeft + 'px' }"
      >
        <button
          v-for="(lang, i) in langSuggestions"
          :key="lang"
          class="fence-lang-item"
          :class="{ selected: i === langSuggestIndex }"
          @mousedown.prevent
          @mouseenter="langSuggestIndex = i"
          @click="applyLangSuggestion(lang)"
        >{{ lang }}</button>
        <div class="fence-lang-tip">↑↓ 选择 · Enter 确认 · Esc 关闭</div>
      </div>
    </div>
    <div
      v-else-if="isHr"
      class="block-render markdown-body hr-editor"
      :class="{ active }"
      :tabindex="active ? -1 : null"
      @keydown="onHrKeydown"
    >
      <hr />
      <span v-if="active" class="hr-hint">分隔线（Delete / Backspace 删除，Esc 完成编辑）</span>
    </div>

    <div v-else-if="isImage" class="image-block" :class="{ active }" @click="onImageClick">
      <div v-if="imageInfo" class="image-preview" v-html="rendered" @error.capture="onImageError"></div>
      <div v-if="active && imageInfo" class="image-edit-bar">
        <input
          v-model="imageUrlDraft"
          class="image-url-input"
          placeholder="图片地址"
          spellcheck="false"
          @blur="commitImage"
          @keydown.enter.prevent="commitImage"
        />
        <input
          v-model="imageAltDraft"
          class="image-alt-input"
          placeholder="图片描述"
          @blur="commitImage"
          @keydown.enter.prevent="commitImage"
        />
      </div>
    </div>

    <template v-if="isCode">
      <div v-if="active" class="code-editor">
        <pre ref="highlightRef" class="code-highlight hljs"><code v-html="codeHtml"></code></pre>
        <textarea
          ref="inputRef"
          class="code-input"
          :value="codeInfo.code"
          spellcheck="false"
          wrap="soft"
          @input="onCodeInput"
          @compositionstart="onCompositionStart"
          @compositionend="onCodeCompositionEnd"
          @keydown="onCodeKeydown"
          @scroll="syncScroll"
          @click.stop="reportCodeCaret"
          @keyup="reportCodeCaret"
          @select="reportCodeCaret"
          @blur="onCodeBlur"
        ></textarea>
        <span v-if="emptyCodeBackspaces === 1" class="code-delete-hint">再按一次退格删除代码块</span>
      </div>
      <div v-else class="code-wrap">
        <pre class="hljs"><code v-html="codeHtml"></code></pre>
      </div>
      <button
        class="code-copy-btn"
        :title="codeCopied ? '已复制' : '复制代码'"
        @mousedown.prevent
        @click.stop="copyCode"
      >
        <svg v-if="!codeCopied" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
          <path fill="currentColor" d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z" />
        </svg>
        <svg v-else viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
          <path fill="currentColor" d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />
        </svg>
      </button>
      <div ref="codeLangRef" class="code-lang-wrap">
        <button class="code-lang-btn" @click.stop="toggleLangMenu">{{ codeInfo.lang || 'text' }}</button>
        <div v-if="langMenuOpen" class="lang-menu" :class="{ below: langMenuBelow }" @click.stop>
          <input
            v-model="langSearch"
            class="lang-search"
            placeholder="搜索语言…"
            @keydown.esc.stop="closeLangMenu"
          />
          <div class="lang-list" :style="{ maxHeight: langListMaxHeight + 'px' }">
            <button
              v-for="lang in filteredLangs"
              :key="lang"
              class="lang-option"
              :class="{ selected: lang === (codeInfo.lang || 'text') }"
              @click="selectLang(lang)"
            >{{ lang }}</button>
            <div v-if="!filteredLangs.length" class="lang-empty">无匹配语言</div>
          </div>
        </div>
      </div>
    </template>

    <div
      v-else-if="active && isTable"
      ref="tableRef"
      class="table-editor"
      title="Tab 切换单元格 · Enter 新增行 · 右键菜单操作行列 · Esc 完成"
    >
      <table :key="tableVersion">
        <colgroup v-if="tableWidths.length">
          <col v-for="(w, ci) in tableWidths" :key="ci" :style="{ width: (w / tableWidths.reduce((a,b)=>a+b,0) * 100).toFixed(2) + '%' }" />
        </colgroup>
        <thead>
          <tr>
            <th
              v-for="(cell, ci) in tableState?.header || []"
              :key="ci"
              class="resizable-th"
              :class="{ 'no-resize': ci === (tableState?.header?.length || 0) - 1 }"
              contenteditable="true"
              spellcheck="false"
              :data-cell="`-1-${ci}`"
              v-html="renderInlineText(cell)"
              @keydown="onTableKeydown($event, -1, ci)"
              @paste="onTableCellPaste($event, -1, ci)"
              @blur="commitTable"
              @mousedown="onThMouseDown($event, ci)"
              @mousemove="onThMouseMove($event, ci)"
              @mouseleave="onThMouseLeave"
            ></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, ri) in tableState?.rows || []" :key="ri">
            <td
              v-for="(cell, ci) in row"
              :key="ci"
              contenteditable="true"
              spellcheck="false"
              :data-row="ri"
              :data-cell="`${ri}-${ci}`"
              v-html="renderInlineText(cell)"
              @keydown="onTableKeydown($event, ri, ci)"
              @paste="onTableCellPaste($event, ri, ci)"
              @blur="commitTable"
            ></td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-else-if="isList" ref="listRef" class="list-editor">
      <div
        v-for="(line, li) in listState || []"
        :key="`${listVersion}-${li}`"
        class="list-row"
        :style="{ marginLeft: Math.floor(line.indent.length / 2) * 1.8 + 'em' }"
      >
        <span
          class="list-marker"
          :class="{ 'task-marker': /\[[ xX]\]/.test(line.prefix || '') }"
          @mousedown.prevent
          @click="onListMarkerClick(li, $event)"
        >
          <span
            v-if="/\[[ xX]\]/.test(line.prefix || '')"
            class="task-box"
            :class="{ checked: /\[x\]/i.test(line.prefix || '') }"
          >{{ /\[x\]/i.test(line.prefix || '') ? '✓' : '' }}</span>
          <template v-else>{{ listMarkerAt(listState, li) }}</template>
        </span>
        <span
          class="list-line"
          :data-list-line="li"
          :contenteditable="active && activeLineIndex === li ? 'true' : 'false'"
          spellcheck="false"
          v-html="renderInlineText(line.text)"
          @click="onListLineClick(li, $event)"
          @keydown="onListKeydown($event, li)"
          @input="emptyListBackspaces = 0"
          @blur="commitList"
        ></span>
      </div>
    </div>
    <div
      v-else-if="!active && !isImage && !isHr"
      class="block-render markdown-body"
      :class="{ 'table-render': isTable }"
      v-html="renderedTable"
      @mousedown="onRenderedTableMouseDown"
      @mousemove="onRenderedTableMouseMove"
    ></div>

    <Teleport to="body">
      <div
        v-if="tableMenu"
        class="table-context-menu"
        :style="tableMenuStyle"
        @contextmenu.prevent
      >
        <template v-for="(item, idx) in tableMenuItems" :key="idx">
          <div v-if="item.sep" class="tcm-sep"></div>
          <button
            v-else
            class="tcm-item"
            :disabled="item.disabled"
            @mousedown.prevent
            @click="runTableMenu(item.cmd)"
          >{{ item.label }}</button>
        </template>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.block {
  position: relative;
  margin: 0 0 0.35em;
  border-radius: 4px;
}
.block:hover::before {
  content: '';
  position: absolute;
  left: -26px;
  top: 0.55em;
  width: 3px;
  height: 1.2em;
  border-radius: 2px;
  background: var(--border);
}
.block.active::before {
  background: var(--accent);
}
.block-input {
  display: block;
  width: 100%;
  min-height: 1.8em;
  padding: 0;
  margin: 0;
  border: 0;
  outline: 0;
  resize: none;
  overflow: hidden;
  background: transparent;
  color: var(--text);
  font-family: inherit;
  font-size: 1em;
  line-height: 1.85;
  tab-size: 2;
  caret-color: var(--accent);
}
.block-input::placeholder {
  color: var(--text-soft);
  opacity: 0.65;
}

/* WYSIWYG plain-block editing — dimensions mirror rendered state so nothing jumps */
.plain-editor {
  position: relative;
  font-size: 16px;
  line-height: 1.85;
}
.plain-heading .block-input {
  min-height: 0;
  font-weight: 650;
  line-height: 1.35;
  letter-spacing: 0;
  margin: 0.5em 0 0.25em;
}
.plain-heading[data-level='1'] .block-input,
.plain-heading[data-level='2'] .block-input {
  padding-bottom: 0.3em;
  border-bottom: 1px solid var(--border);
}
.plain-quote .block-input {
  margin: 0.4em 0;
  padding: 0.4em 1em;
  min-height: 2.4em;
  box-sizing: border-box;
  border-left: 3px solid var(--accent);
  background: var(--accent-soft);
  color: var(--text-soft);
  border-radius: 0 5px 5px 0;
}
/* 分隔线激活前后共用同一套 DOM 与尺寸，只叠加绝对定位的提示，
   点击切换编辑态时高度不变，不会把下方内容顶得上下位移 */
.hr-editor {
  position: relative;
  outline: none;
}
.hr-editor.active hr {
  background: var(--accent);
}
.hr-hint {
  position: absolute;
  left: 50%;
  top: 0;
  transform: translate(-50%, -50%);
  padding: 1px 8px;
  border-radius: 4px;
  background: var(--bg);
  color: var(--text-soft);
  font-size: 11px;
  line-height: 1.4;
  white-space: nowrap;
  pointer-events: none;
  user-select: none;
}
.image-block {
  padding: 4px 0;
  cursor: pointer;
}
.image-block.active {
  outline: 1px dashed var(--accent);
  outline-offset: 4px;
  border-radius: 4px;
}
.image-preview :deep(img) {
  display: block;
  max-width: 100%;
  max-height: 70vh;
  height: auto;
  border-radius: 4px;
}
.image-edit-bar {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}
.image-edit-bar input {
  padding: 5px 8px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
  outline: none;
}
.image-edit-bar input:focus { border-color: var(--accent); }
.image-url-input { flex: 1; min-width: 0; }
.image-alt-input { width: 140px; }

.block-render {
  min-height: 1.8em;
  cursor: text;
}
.block-render :deep(p) { margin: 0; }
.block-render :deep(h1),
.block-render :deep(h2),
.block-render :deep(h3),
.block-render :deep(h4),
.block-render :deep(h5),
.block-render :deep(h6) { margin: 0.5em 0 0.25em; }
.block-render :deep(pre) { margin: 0.4em 0; }
.block-render :deep(blockquote) { margin: 0.4em 0; }
.block-render :deep(ul),
.block-render :deep(ol) { margin: 0.3em 0; }
.block-render :deep(table) { margin: 0.4em 0; }

/* Typora-style code block with language badge */
.code-wrap,
.code-editor {
  position: relative;
  margin: 0.4em 0;
}
.code-wrap pre,
.code-editor .code-highlight,
.code-editor .code-input {
  margin: 0;
  padding: 13px 16px 26px;
  border: 1px solid var(--border);
  border-radius: 5px;
  line-height: 1.6;
  font-size: 16px;
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', monospace;
  /* 自动换行，不出现横向滚动条；highlight 层与 textarea 必须完全同宽同行才能光标对齐 */
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
  tab-size: 2;
}
/* 关键：让内部 <code> 完全继承 pre 的排版。浏览器默认给 code 设了 monospace 字体，
   且 inline 元素会引入自己的行盒，导致高亮层文字相对 textarea 错位（选中蓝底与文字对不上）。 */
.code-wrap pre code,
.code-editor .code-highlight code {
  display: block;
  font: inherit;
  line-height: inherit;
  white-space: inherit;
  overflow-wrap: inherit;
  word-break: inherit;
  tab-size: inherit;
  letter-spacing: inherit;
  padding: 0;
  background: transparent;
}
.code-wrap pre {
  background: var(--code-bg);
  overflow: hidden;
}
.code-editor .code-highlight {
  position: relative;
  min-height: 60px;
  background: var(--code-bg);
  overflow: hidden;
  pointer-events: none;
}
.code-editor .code-input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  resize: none;
  outline: 0;
  background: transparent;
  color: transparent;
  -webkit-text-fill-color: transparent;
  caret-color: var(--text);
  overflow: hidden;
}
.code-editor .code-input::selection {
  background: rgba(76, 125, 255, 0.28);
}
.code-delete-hint {
  position: absolute;
  left: 16px;
  bottom: 7px;
  z-index: 2;
  color: #c0392b;
  font-size: 11px;
  font-family: inherit;
  pointer-events: none;
  animation: hint-in 0.15s ease-out;
}
@keyframes hint-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
.code-lang-wrap {
  position: absolute;
  right: 8px;
  bottom: 6px;
}
.code-copy-btn {
  position: absolute;
  top: 10px;
  right: 8px;
  z-index: 6;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 4px;
  background: transparent;
  color: var(--text-soft);
  cursor: pointer;
  opacity: 0.55;
  transition: opacity 0.15s, color 0.15s, background 0.15s, border-color 0.15s;
}
.block-code:hover .code-copy-btn { opacity: 1; }
.code-copy-btn:hover {
  color: var(--accent);
  background: var(--bg-soft);
  border-color: var(--border);
}
.code-lang-btn {
  padding: 1px 9px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-soft);
  color: var(--text-soft);
  font-size: 11px;
  line-height: 18px;
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s;
}
.code-lang-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.lang-menu {
  position: absolute;
  right: 0;
  bottom: 26px;
  z-index: 40;
  width: 168px;
  padding: 6px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  box-shadow: var(--shadow);
}
.lang-menu.below {
  top: 26px;
  bottom: auto;
}
.lang-search {
  width: 100%;
  padding: 5px 8px;
  margin-bottom: 4px;
  border: 1px solid var(--border);
  border-radius: 4px;
  outline: 0;
  background: var(--bg-soft);
  color: var(--text);
  font-size: 12px;
}
.lang-search:focus { border-color: var(--accent); }
.lang-list {
  max-height: 220px;
  overflow-y: auto;
}
.lang-option {
  display: block;
  width: 100%;
  padding: 4px 8px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.lang-option:hover, .lang-option.selected {
  background: var(--accent-soft);
  color: var(--accent);
}
.lang-empty {
  padding: 6px 8px;
  color: var(--text-soft);
  font-size: 12px;
}

/* 围栏语言候选弹窗（段落里输入 ```ja 时出现） */
.fence-lang-pop {
  position: absolute;
  top: calc(100% + 4px);
  z-index: 60;
  width: 172px;
  max-height: 226px;
  overflow-y: auto;
  padding: 5px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
  box-shadow: var(--shadow);
}
.fence-lang-item {
  display: block;
  width: 100%;
  padding: 5px 10px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--text);
  font-family: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.fence-lang-item.selected,
.fence-lang-item:hover {
  background: var(--accent-soft);
  color: var(--accent);
}
.fence-lang-tip {
  position: sticky;
  bottom: -5px;
  margin-top: 4px;
  padding: 4px 8px 5px;
  border-top: 1px solid var(--border);
  background: var(--bg);
  color: var(--text-soft);
  font-size: 11px;
  line-height: 1.4;
}

/* 表格/列表右上角删除整块图标 */
.table-delete-btn {
  position: absolute;
  top: -8px;
  right: -8px;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 50%;
  background: var(--bg);
  color: var(--text-soft);
  cursor: pointer;
  opacity: 0.55;
  transition: opacity 0.15s, color 0.15s, border-color 0.15s, background 0.15s;
}
.block-table:hover .table-delete-btn,
.block-list:hover .table-delete-btn,
.table-delete-btn:focus-visible {
  opacity: 1;
}
.table-delete-btn:hover {
  color: #fff;
  background: #c0392b;
  border-color: #c0392b;
}

/* Typora-style visual table editor：编辑态与渲染态视觉一致，点击不跳样式、无蓝框 */
.block-table:hover::before,
.block-table.active::before { display: none; }
.table-editor {
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  font-size: 16px;
  line-height: 1.85;
  word-wrap: break-word;
}
.table-editor table {
  width: 100%;
  margin: 0.4em 0;
  table-layout: fixed;
  border-collapse: collapse;
  font-size: 0.94em;
}
/* 表头右边缘的列宽拖拽手柄 */
.table-editor th.resizable-th { position: relative; }
.table-editor th.resizable-th:not(.no-resize)::after {
  content: '';
  position: absolute;
  top: 0;
  right: -2px;
  width: 5px;
  height: 100%;
  cursor: col-resize;
  z-index: 3;
}
.table-editor th.resizable-th:not(.no-resize):hover::after {
  background: var(--accent);
  opacity: 0.5;
}
.table-editor th,
.table-editor td {
  height: calc(1.85em + 16px);
  padding: 7px 12px;
  border: 1px solid var(--border);
  text-align: left;
  box-sizing: border-box;
}
.table-editor th { background: var(--bg-soft); font-weight: 600; }
.table-editor tbody tr:nth-child(even) td { background: var(--bg-soft); }
/* 编辑单元格只保留文字光标，不再出现蓝色描边或底色变化 */
.table-editor [contenteditable]:focus {
  outline: 0;
}
/* 表格右键菜单（Teleport 到 body，避免被写作区 overflow 裁剪） */
.table-context-menu {
  position: fixed;
  z-index: 4200;
  width: 200px;
  padding: 5px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: var(--shadow);
  user-select: none;
}
.tcm-item {
  display: block;
  width: 100%;
  height: 30px;
  padding: 0 10px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.tcm-item:hover:not(:disabled) { background: var(--accent-soft); color: var(--accent); }
.tcm-item:disabled { opacity: 0.4; cursor: not-allowed; }
.tcm-sep { height: 1px; margin: 4px 6px; background: var(--border); }

/* 列表：始终用同一套渲染，点击只让单行可编辑，整块外观不变、不显示激活蓝条 */
.block-list.active::before { display: none; }
.list-editor {
  position: relative;
  margin: 0.3em 0;
  padding: 0;
}
.list-row {
  display: flex;
  align-items: flex-start;
  gap: 0;
  font-size: 16px;
  line-height: 1.85;
  margin: 0.2em 0;
}
.list-marker {
  flex: 0 0 auto;
  min-width: 1.8em;
  color: var(--text);
  user-select: none;
  text-align: left;
}
.list-marker.task-marker {
  cursor: pointer;
  transition: color 0.12s ease;
}
.list-marker.task-marker:hover .task-box:not(.checked) { border-color: var(--accent); }
.task-box {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  width: 16px;
  height: 16px;
  border: 1.5px solid var(--text-soft, #888);
  border-radius: 3px;
  background: transparent;
  color: transparent;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
  vertical-align: middle;
  transition: background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}
.task-box.checked {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.list-line {
  flex: 1;
  min-width: 0;
  /* 空行也需要可点击高度，否则点击会穿透到相邻行、无法定位光标 */
  min-height: 1.85em;
  outline: 0;
  padding: 0;
  caret-color: var(--accent);
  word-break: break-word;
}
.list-line[contenteditable='false'] { cursor: text; }
.list-line:focus { background: transparent; }
</style>
