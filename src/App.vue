<template>
  <div class="app-shell" :class="{ focus: focusMode }">
    <template v-if="!focusMode">
      <MenuBar
        :theme="theme"
        :focus-mode="focusMode"
        :typewriter-mode="typewriterMode"
        :source-mode="sourceMode"
        :sidebar-visible="sidebarVisible"
        @command="handleCommand"
        />
    </template>

    <div class="main-area">
      <FileSidebar
        v-if="sidebarVisible && !focusMode"
        :mode="sidebarMode"
        :files="filteredFiles"
        :headings="headings"
        :active-heading-index="activeHeadingIndex"
        :current-path="currentPath"
        :doc-key="activeTabId + '|' + currentPath"
        :folder-path="fileRootPath"
        :search-query="searchQuery"
        :outline-collapsible="prefs.outlineCollapsible"
        @update:mode="sidebarMode = $event"
        @update:search-query="searchQuery = $event"
        @select-file="loadPath"
        @jump-heading="jumpToHeading"
        @open-folder="openFolder"
        @refresh="refreshFolder"
        />

      <div class="editor-pane">
        <TabBar
          v-if="prefs.tabMode && !focusMode"
          :tabs="tabs"
          :active-id="activeTabId"
          @select="switchTab"
          @close="closeTab"
          @new="newFile"
          />
        <main
          ref="writingArea"
          class="writing-area"
          @scroll.passive="onWritingScroll"
          @mousedown="onWritingMouseDown"
          @mousemove="onWritingMouseMove"
          @click.capture="onWritingClickCapture"
          >
          <textarea
            v-if="sourceMode"
            v-model="content"
            class="source-input"
            spellcheck="false"
            placeholder="Markdown 源码…"
            ></textarea>
          <div v-else class="document">
            <!-- 虚拟列表上下占位：撑出未渲染块的高度，保持滚动条与块位置正确 -->
            <div class="virtual-spacer" :style="{ height: padTop + 'px' }"></div>
            <BlockEditor
              v-for="entry in visibleBlocks"
              :key="entry.block.id"
              :ref="(el) => setBlockRef(el, entry.index)"
              :block="entry.block"
              :index="entry.index"
              :active="activeIndex === entry.index"
              :caret="pendingCaret"
              @activate="activateBlock"
              @deactivate="deactivateBlock"
              @update-source="updateBlockSource"
              @enter="insertBlockAfter"
              @enter-code="enterCodeBlock"
              @paste-table="insertTableData"
              @split-block="splitBlock"
              @backspace-empty="backspaceEmpty"
              @move="moveFocus"
              @escape="escapeBlock"
              @caret="onCaret"
              @measure="onBlockMeasure"
              />
            <div class="virtual-spacer" :style="{ height: padBottom + 'px' }"></div>
            <div class="document-end" @click="insertBlockAfter(blocks.length - 1)">点击此处继续写作</div>
          </div>
        </main>
      </div>
    </div>

    <StatusBar
      v-if="!focusMode"
      :word-count="wordCount"
      :line-count="lineCount"
      :cursor="cursor"
      :is-dirty="isDirty"
      :current-path="currentPath"
      :block-count="blocks.length"
      :active-index="activeIndex"
      />

    <FindPanel
      :visible="findPanelVisible"
      :find-query="findQuery"
      :replace-query="replaceQuery"
      :match-count="matchCount"
      :current-match="currentMatchIndex"
      @update:find-query="findQuery = $event"
      @update:replace-query="replaceQuery = $event"
      @find-prev="findPrev"
      @find-next="findNext"
      @replace="replaceCurrent"
      @replace-all="replaceAll"
      @close="closeFind"
      />

    <HelpDialog
      :visible="helpVisible"
      :tab="helpTab"
      @close="helpVisible = false"
      />

    <PreferencesDialog
      :visible="prefsVisible"
      :prefs="prefs"
      @close="prefsVisible = false"
      @reset="resetPreferences"
      @clear-drafts="clearDrafts"
      @clear-history="clearHistory"
      />

    <InsertTableDialog
      :visible="tableDialogVisible"
      @confirm="confirmInsertTable"
      @close="tableDialogVisible = false"
      />

    <AssistantPanel
      v-if="prefs.aiEnabled"
      :ai="ai"
      :get-context="getAiContext"
      :apply="applyAiResult"
      @applied="notify('AI 编辑已应用，可按 Ctrl+Z 撤销', 'success')"
      />

    <button v-if="focusMode" class="exit-focus" @click="toggleFocusMode">退出专注模式 (Esc)</button>

    <ContextMenu
      :visible="contextMenuVisible"
      :x="contextMenuPos.x"
      :y="contextMenuPos.y"
      @command="onContextCommand"
      @close="contextMenuVisible = false"
      />

    <ExportProgress :progress="exportProgress" />
  </div>
</template>
<script setup>
/**
 * 根组件：组合所有子组件，并承担三件「跨组件」职责——
 *  1. 全局快捷键与命令分发：把键盘/菜单/右键菜单统一收敛到 handleCommand()；
 *  2. 跨块文本选择：活动块用独立 textarea，浏览器原生选区无法跨块，
 *     这里在写作区上接管拖选，解析成「块索引+可见偏移」后交给 useEditor 消费；
 *  3. 视图联动：大纲高亮扫描、查找命中滚动定位、打字机模式居中、关闭窗口守卫。
 * 具体文档逻辑全部委托给 useEditor()，本组件几乎不碰 Markdown 文本本身。
 */
import { ref, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import MenuBar from './components/MenuBar.vue'
import FileSidebar from './components/FileSidebar.vue'
import BlockEditor from './components/BlockEditor.vue'
import StatusBar from './components/StatusBar.vue'
import FindPanel from './components/FindPanel.vue'
import HelpDialog from './components/HelpDialog.vue'
import PreferencesDialog from './components/PreferencesDialog.vue'
import InsertTableDialog from './components/InsertTableDialog.vue'
import AssistantPanel from './components/AssistantPanel.vue'
import ContextMenu from './components/ContextMenu.vue'
import TabBar from './components/TabBar.vue'
import ExportProgress from './components/ExportProgress.vue'
import { useEditor } from './composables/useEditor.js'
import { usePreferences } from './composables/usePreferences.js'
import { useAi } from './composables/useAi.js'
import { ElMessageBox } from 'element-plus'
import { detectBlockType } from './composables/useBlocks.js'
import { useVirtualList } from './composables/useVirtualList.js'

const {
  content, blocks, tabs, activeTabId, switchTab, closeTab, ensureAllSaved,
  activeIndex, pendingCaret, currentPath, currentName,
  fileRootPath, files, filteredFiles, isDirty, theme, sidebarVisible, sidebarMode,
  headings, wordCount, lineCount, cursor, searchQuery,
  focusMode, typewriterMode, findQuery, replaceQuery, findPanelVisible, matchCount,
  currentMatchIndex, findScrollTick, findScrollTarget, helpVisible, helpTab,
  openFile, openFolder, loadPath, saveFile, exportHtml, exportPdf, exportProgress, newFile, refreshFolder,
  clearDrafts, clearHistory,
  updateBlockSource, updateCaret, activateBlock, deactivateBlock,
  insertBlockAfter, insertBlockWithSource, enterCodeBlock, insertTable, insertTableData, setBlockContent, splitBlock, deleteBlockRanges,
  backspaceEmpty, moveFocus, escapeBlock, setBlocksFromContent, flushHistory, syncHistoryWithContent,
  setTheme, undo, redo, toggleFocusMode, toggleTypewriter,
  openFind, closeFind, findNext, findPrev, replaceCurrent, replaceAll,
  copyText, cutText, pasteText, selectAllText, clearInlineFormat,
  setBlockFormat, insertImage, adjustHeading, applyAiEdit, showHelp, notify
} = useEditor()

const { prefs, resetAll: resetAllPreferences } = usePreferences()
const ai = useAi()
const prefsVisible = ref(false)

// 恢复默认设置会清空 AI 模型并删除系统凭据库里保存的 API Key（不可恢复），必须先确认
async function resetPreferences() {
  try {
    await ElMessageBox.confirm(
      '将重置所有偏好设置，并清除已配置的 AI 模型与系统凭据库中保存的 API Key（不可恢复）。是否继续？',
      '恢复默认设置',
      {
        type: 'warning',
        confirmButtonText: '恢复默认',
        cancelButtonText: '取消',
        confirmButtonClass: 'el-button--danger'
      }
    )
  } catch (_) {
    return
  }
  await resetAllPreferences({ clearSecrets: true })
  notify('已恢复默认设置', 'success')
}
// 插入表格对话框：记录打开前的目标块下标（对话框聚焦会让当前块失焦，activeIndex 会被清空）
const tableDialogVisible = ref(false)
let tableInsertIndex = -1

function openTableDialog() {
  tableInsertIndex = activeIndex.value >= 0
    ? activeIndex.value
    : Math.max(0, blocks.value.length - 1)
  tableDialogVisible.value = true
}

function confirmInsertTable({ rows, cols }) {
  insertTable({ rows, cols, index: tableInsertIndex })
  tableInsertIndex = -1
}

function getAiContext(target) {
  if (target === 'document') return content.value
  if (target === 'append') return ''
  const index = activeIndex.value
  return index >= 0 && blocks.value[index] ? (blocks.value[index].source || '') : ''
}

function applyAiResult(target, text) {
  // 源码模式下 blocks 是过期快照，块级/追加应用会基于旧数据覆盖源码；
  // 整篇替换（document）直接写 content，不受影响，仍然允许。
  if (sourceMode.value && target !== 'document') {
    notify('源码模式下仅支持「整篇文档」替换，请退出源码模式（Ctrl+/）后再插入到块或文末', 'warning')
    return false
  }
  return applyAiEdit(target, text)
}

const blockRefs = []
const sourceMode = ref(false)
const writingArea = ref(null)

// 【虚拟列表】只渲染视口附近的块，视口外不创建组件/DOM。
// scrollTop / viewportHeight 由 writingArea 的滚动事件同步。
const scrollTop = ref(0)
const viewportHeight = ref(800)
const virt = useVirtualList({ blocks, scrollTop, viewportHeight, activeIndex })
const { visibleBlocks, padTop, padBottom, totalHeight } = virt
// 当前正文所在标题的块索引，用于大纲高亮（随滚动更新）
const activeHeadingIndex = ref(-1)
let headingScanFrame = 0

// ===== 跨块文本选择 =====
// 活动块使用独立 textarea，浏览器原生选区无法跨越多个块。
// 这里在写作区上接管鼠标拖选：把选区解析为「块索引 + 可见文本偏移」的列表，
// 复制/剪切/删除命令统一消费它，从而实现 Typora 式的跨段落连续选择。
const docSelection = ref(null) // { items: [{ index, start, end, whole }], text }
let selectingInDocument = false
let textareaDrag = null // 从活动 textarea 起拖、尚未越界的临时状态
let suppressNextClick = false

/**
 * 把含行内标记的源文本前缀换算成渲染态的「可见文本」长度。
 * 因为拖选起点来自 textarea（含 ** []() 等标记），而落点要映射到渲染 DOM，
 * 必须先去掉这些不可见标记才能对齐偏移。与 useBlocks.visibleOffsetToSource 互逆。
 */
function sourcePrefixVisibleLength(text) {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<\/?u>/g, '')
    .replace(/\\(.)/g, '$1')
    .replace(/(\*\*|__|~~|\*|_|`)/g, '').length
}

// 在块渲染 DOM 中定位「可见文本偏移」对应的文本节点与偏移
function pointAtVisibleOffset(blockEl, target) {
  const walker = document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT)
  let node
  let acc = 0
  while ((node = walker.nextNode())) {
    const len = node.nodeValue.length
    if (acc + len >= target) return { node, offset: Math.max(0, Math.min(len, target - acc)) }
    acc += len
  }
  return null
}

// 渲染块的鼠标拖选由浏览器原生处理（产生蓝色高亮），这里只在 mouseup 后解析选区。
// 活动块的 textarea 选区不进入 window.getSelection()，因此不会误触发。
function onWritingMouseDown(event) {
  if (event.button !== 0 || sourceMode.value) return
  const target = event.target instanceof Element ? event.target : null
  if (!target) return
  if (target.closest('button, input, select, .lang-menu, .image-edit-bar, .code-input, .find-panel')) return
  const ta = target.closest('textarea.block-input')
  if (ta && ta === activeTextarea()) {
    textareaDrag = { el: ta, index: activeIndex.value }
    return
  }
  textareaDrag = null
  selectingInDocument = !!target.closest('.block-render, .list-line, .code-wrap')
}

// 从活动 textarea 起拖，一旦越出该块边界，就切到渲染态并由浏览器接管跨块选区
function onWritingMouseMove(event) {
  if (!textareaDrag) return
  const rect = textareaDrag.el.getBoundingClientRect()
  if (event.clientX >= rect.left && event.clientX <= rect.right &&
      event.clientY >= rect.top && event.clientY <= rect.bottom) return
  const ta = textareaDrag.el
  const index = textareaDrag.index
  const start = Math.min(ta.selectionStart, ta.selectionEnd)
  const visibleStart = sourcePrefixVisibleLength(ta.value.slice(0, start))
  textareaDrag = null
  selectingInDocument = true
  activeIndex.value = -1 // 该块切换为渲染态，textarea 销毁
  const x = event.clientX
  const y = event.clientY
  nextTick(() => {
    const blockEl = writingArea.value?.querySelector(`.block[data-index="${index}"]`)
    const anchor = blockEl && pointAtVisibleOffset(blockEl, visibleStart)
    const caret = caretAtPoint(x, y)
    if (!anchor || !caret) return
    const sel = window.getSelection()
    if (!sel) return
    try {
      const range = document.createRange()
      range.setStart(anchor.node, anchor.offset)
      range.setEnd(caret.startContainer, caret.startOffset)
      sel.removeAllRanges()
      sel.addRange(range)
    } catch (_) { /* 忽略失效节点 */ }
  })
}

function onWritingMouseUp() {
  textareaDrag = null
  if (!selectingInDocument) return
  selectingInDocument = false
  nextTick(() => {
    const sel = window.getSelection()
    if (!sel || !sel.rangeCount || sel.isCollapsed) { docSelection.value = null; return }
    const range = sel.getRangeAt(0)
    const items = buildDocSelectionItems(range)
    if (!items || !items.length) { docSelection.value = null; return }
    // 拖选结束后浏览器补发 click 会激活块并清空选区，抑制一次
    suppressNextClick = true
    setTimeout(() => { suppressNextClick = false }, 0)
    docSelection.value = { items, text: sel.toString() }
  })
}

function onWritingClickCapture(event) {
  if (suppressNextClick) {
    suppressNextClick = false
    event.stopPropagation()
    event.preventDefault()
    return
  }
  // 普通点击意味着放弃此前的跨块选区
  if (docSelection.value) clearDocSelection()
}

function clearDocSelection() {
  docSelection.value = null
  const sel = window.getSelection()
  if (sel && !sel.isCollapsed) sel.removeAllRanges()
}

function blockIndexOfNode(node) {
  const el = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement
  const blockEl = el?.closest?.('.block[data-index]')
  if (!blockEl || !writingArea.value?.contains(blockEl)) return -1
  return Number(blockEl.dataset.index)
}

function visibleOffsetInBlock(blockEl, container, offset) {
  if (!blockEl) return 0
  const r = document.createRange()
  try {
    r.selectNodeContents(blockEl)
    r.setEnd(container, offset)
    return r.toString().length
  } catch (_) {
    return 0
  }
}

// 把 DOM Range 展开为逐块的可见文本范围
function buildDocSelectionItems(range) {
  const lo = blockIndexOfNode(range.startContainer)
  const hi = blockIndexOfNode(range.endContainer)
  if (lo < 0 || hi < 0) return []
  const items = []
  for (let i = lo; i <= hi; i++) {
    const el = writingArea.value?.querySelector(`.block[data-index="${i}"]`)
    if (!el) continue
    const block = blocks.value[i]
    if (!block) continue
    const complex = ['code', 'table', 'list', 'image', 'hr'].includes(block.type)
    if (i === lo && i === hi) {
      const start = visibleOffsetInBlock(el, range.startContainer, range.startOffset)
      const end = visibleOffsetInBlock(el, range.endContainer, range.endOffset)
      if (end > start) items.push({ index: i, start, end })
      continue
    }
    if (i === lo) {
      const start = visibleOffsetInBlock(el, range.startContainer, range.startOffset)
      items.push({ index: i, start, end: null, whole: complex })
    } else if (i === hi) {
      const end = visibleOffsetInBlock(el, range.endContainer, range.endOffset)
      items.push({ index: i, start: 0, end, whole: complex })
    } else {
      items.push({ index: i, whole: true })
    }
  }
  return items
}

async function copyDocSelection(cut = false) {
  const sel = docSelection.value
  if (!sel?.text) return
  try {
    await navigator.clipboard.writeText(sel.text)
  } catch (_) {
    // Tauri webview 中剪贴板 API 可能不可用，降级到 execCommand
    const ta = document.createElement('textarea')
    ta.value = sel.text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    document.body.removeChild(ta)
  }
  if (cut) deleteDocSelection()
}

function deleteDocSelection() {
  const sel = docSelection.value
  if (!sel?.items?.length) return
  clearDocSelection()
  deleteBlockRanges(sel.items)
}

function setBlockRef(el, index) {
  if (el) blockRefs[index] = el
  else delete blockRefs[index]
}

function activeTextarea() {
  const index = activeIndex.value
  return index >= 0 && blockRefs[index] ? blockRefs[index].getTextarea() : null
}

function ensureActive() {
  let index = activeIndex.value
  if (index < 0) index = Math.max(0, blocks.value.length - 1)
  if (!blocks.value[index]) return -1
  if (!blockRefs[index]) activateBlock(index, 'end')
  return index
}

const inlineFormats = {
  bold: ['**', '**', ''],
  italic: ['*', '*', '斜体文字'],
  strike: ['~~', '~~', '删除线文字'],
  underline: ['<u>', '</u>', '下划线文字'],
  'inline-code': ['`', '`', 'code'],
  link: ['[', '](https://)', '链接文字'],
  image: ['![', '](https://example.com/image.png)', '图片描述']
}

// 加粗的选区规则（Typora 风格）：
// 有选区 → 包裹选区；空行 → 插入 **** 并把光标放在中间；
// 行内有内容 → 取光标两侧最近的非标点片段加粗。
const boldDelimiterChars = new Set(
  " \t\n,.;:!?，。；：！？、（）()【】[]{}'\"“”‘’《》<>|\\/`*_~".split('')
)

function boldRangeInLine(text, pos) {
  const isDelimiter = (ch) => !ch || boldDelimiterChars.has(ch)
  let left = pos
  let right = pos
  while (left > 0 && !isDelimiter(text[left - 1])) left--
  while (right < text.length && !isDelimiter(text[right])) right++
  if (left !== right) return { left, right }

  // 光标正落在标点/空白上：优先向后找最近片段，其次向前找
  let next = pos
  while (next < text.length && isDelimiter(text[next])) next++
  if (next < text.length) {
    left = next
    right = next
    while (right < text.length && !isDelimiter(text[right])) right++
    return { left, right }
  }
  let prev = pos
  while (prev > 0 && isDelimiter(text[prev - 1])) prev--
  if (prev > 0) {
    right = prev
    left = prev
    while (left > 0 && !isDelimiter(text[left - 1])) left--
    return { left, right }
  }
  return { left: 0, right: text.length }
}

function applyBold() {
  if (sourceMode.value) return
  const index = ensureActive()
  if (index < 0 || blocks.value[index]?.type === 'code') return
  nextTick(() => {
    const ref = blockRefs[index]
    if (!ref) return
    const ta = ref.getTextarea?.()
    // 列表/表格的 contenteditable 没有 textarea：用零宽字符占位，保持“无提示文字”
    if (!ta) {
      ref.insertFormat('**', '**', '\u200B')
      return
    }
    const selStart = ta.selectionStart
    const selEnd = ta.selectionEnd
    ta.focus({ preventScroll: true })
    if (selStart !== selEnd) {
      ref.insertFormat('**', '**', '')
      return
    }
    const line = currentLineRange(ta)
    if (line.start === line.end) {
      ta.setSelectionRange(line.start, line.start)
      ref.insertFormat('**', '**', '')
      return
    }
    const text = ta.value.slice(line.start, line.end)
    const { left, right } = boldRangeInLine(text, selStart - line.start)
    ta.setSelectionRange(line.start + left, line.start + right)
    ref.insertFormat('**', '**', '')
  })
}

function applyInline(cmd) {
  if (sourceMode.value) return
  if (cmd === 'bold') {
    applyBold()
    return
  }
  const index = ensureActive()
  if (index < 0) return
  nextTick(() => {
    const ref = blockRefs[index]
    const format = inlineFormats[cmd]
    if (ref && format) ref.insertFormat(...format)
  })
}

async function applyImage() {
  if (sourceMode.value) return
  const markdown = await insertImage()
  if (!markdown) return
  const index = ensureActive()
  if (index < 0) return
  nextTick(() => {
    const ref = blockRefs[index]
    if (ref) ref.insertFormat(markdown, '', '')
  })
}

function handleInsert(item) {
  if (sourceMode.value) return
  let index = activeIndex.value
  if (index < 0) index = Math.max(0, blocks.value.length - 1)
  if (!blocks.value[index]) return
  if (!blockRefs[index]) {
    activateBlock(index, 'end')
    return
  }
  if (item.kind === 'inline') {
    blockRefs[index].insertFormat(item.prefix, item.suffix, item.placeholder)
  } else if (!blocks.value[index].source.trim()) {
    setBlockContent(index, item.block, detectBlockType(item.block))
  } else {
    insertBlockWithSource(index + 1, item.block)
  }
}

/**
 * 源码模式下必须禁用的命令：编辑区是纯文本 textarea，blocks 仍停留在进入源码模式前的
 * 旧快照（只有退出源码模式时才会重建）。这些命令全部基于 blocks 执行，一旦在源码模式
 * 下触发，要么拿旧 blocks 重新序列化覆盖刚写的源码，要么把内容写到已卸载的块上。
 */
const SOURCE_MODE_BLOCKED_COMMANDS = new Set([
  // 段落 / 块格式
  'heading-1', 'heading-2', 'heading-3', 'heading-4', 'heading-5', 'heading-6',
  'paragraph', 'ul', 'ol', 'task', 'quote', 'code-block', 'hr', 'table',
  'heading-up', 'heading-down',
  // 行内格式
  'bold', 'italic', 'strike', 'underline', 'inline-code', 'link', 'image', 'clear-format',
  // 历史栈 / 查找替换 / 基于块选区的操作
  'undo', 'redo', 'find', 'replace', 'copy-as-markdown', 'paste-plain',
  'cut', 'copy', 'paste', 'select-all',
  'select-line', 'select-word', 'delete-word', 'delete-line'
])

/**
 * 统一命令分发中心：菜单项、右键菜单、快捷键最终都汇入这里，
 * 保证「同一个功能只有一处实现」。未知命令静默忽略，方便未来增量添加。
 */
function handleCommand(cmd) {
  // 源码模式：块级/行内/查找替换/撤销等命令一律忽略，避免旧 blocks 覆盖源码内容。
  // 快捷键层（onKeydown）对源码模式做了单独分流，原生撤销、复制等交给 textarea 自己处理。
  if (sourceMode.value && SOURCE_MODE_BLOCKED_COMMANDS.has(cmd)) return
  if (cmd === 'export-pdf') { exportPdf(); return }
  if (cmd === 'export-html') { exportHtml(); return }
  switch (cmd) {
    case 'new': newFile(); break
    case 'preferences': prefsVisible.value = true; break
    case 'quit': quitApp(); break
    case 'close-window':
      // 标签页模式：Ctrl+W / 关闭窗口 关闭当前标签页；否则保持原「退出窗口」行为
      if (prefs.tabMode) closeTab(activeTabId.value)
      else quitApp()
      break
    case 'open': openFile(); break
    case 'open-folder': openFolder(); break
    case 'save': saveFile(); break
    case 'save-as': saveFile(true); break
    case 'undo': undo(); break
    case 'redo': redo(); break
    case 'cut': cutText(activeTextarea()); break
    case 'copy': copyText(activeTextarea()); break
    case 'paste': pasteText(activeTextarea()); break
    case 'select-all': selectAllText(activeTextarea()); break
    case 'select-line': selectCurrentLine(); break
    case 'select-word': selectCurrentWord(); break
    case 'delete-word': deleteCurrentWord(); break
    case 'delete-line': deleteCurrentLine(); break
    case 'copy-as-markdown': copyAsMarkdown(); break
    case 'paste-plain': pasteText(activeTextarea()); break
    case 'jump-top': jumpDocument('top'); break
    case 'jump-bottom': jumpDocument('bottom'); break
    case 'find': openFind(false); break
    case 'replace': openFind(true); break
    case 'heading-1':
    case 'heading-2':
    case 'heading-3':
    case 'heading-4':
    case 'heading-5':
    case 'heading-6':
    case 'paragraph':
    case 'ul':
    case 'ol':
    case 'task':
    case 'quote':
    case 'code-block':
    case 'hr':
      setBlockFormat(cmd); break
    case 'table':
      openTableDialog(); break
    case 'heading-up': adjustHeading(-1); break
    case 'heading-down': adjustHeading(1); break
    case 'bold':
    case 'italic':
    case 'strike':
    case 'underline':
    case 'inline-code':
    case 'link':
      applyInline(cmd); break
    case 'image':
      applyImage(); break
    case 'clear-format': clearInlineFormat(activeTextarea()); break
    case 'toggle-sidebar': sidebarVisible.value = !sidebarVisible.value; break
    case 'show-outline': sidebarVisible.value = true; sidebarMode.value = 'outline'; break
    case 'show-files': sidebarVisible.value = true; sidebarMode.value = 'files'; break
    case 'source-mode': toggleSourceMode(); break
    case 'focus-mode': toggleFocusMode(); break
    case 'typewriter': toggleTypewriter(); break
    case 'fullscreen': toggleFullscreen(); break
    case 'zoom-in': adjustZoom(0.1); break
    case 'zoom-out': adjustZoom(-0.1); break
    case 'zoom-reset': adjustZoom(0, true); break
    case 'theme-light': setTheme('light'); break
    case 'theme-dark': setTheme('dark'); break
    case 'shortcuts': showHelp('shortcuts'); break
    case 'about': showHelp('about'); break
  }
}

let scrollFrame = 0

// 在块内定位命中行：代码块用高亮层文本节点的 Range（自动换行也准确），
// 列表用行元素，普通输入框按行高估算。取不到时回退到整块定位。
function caretRectInBlock(blockEl, caret) {
  if (!caret || caret.line == null) return null

  if (blockEl.classList.contains('block-code')) {
    const codeEl = blockEl.querySelector('.code-highlight code, .code-wrap code')
    if (!codeEl) return null
    const lineStart = Math.max(0, (caret.selectionStart || 0) - (caret.offset || 0))
    const walker = document.createTreeWalker(codeEl, NodeFilter.SHOW_TEXT)
    let remaining = lineStart
    let node
    while ((node = walker.nextNode())) {
      const len = node.nodeValue.length
      if (remaining <= len) {
        const range = document.createRange()
        range.setStart(node, remaining)
        range.collapse(true)
        const rect = range.getClientRects()[0] || range.getBoundingClientRect()
        return rect && rect.height ? rect : null
      }
      remaining -= len
    }
    return codeEl.getBoundingClientRect()
  }

  if (blockEl.classList.contains('block-list')) {
    const lineEl = blockEl.querySelectorAll('.block-render li, [data-list-line]')[caret.line]
    return lineEl ? lineEl.getBoundingClientRect() : null
  }

  const input = blockEl.querySelector('.block-input')
  if (input) {
    const style = getComputedStyle(input)
    const lineHeight = parseFloat(style.lineHeight) || (parseFloat(style.fontSize) || 16) * 1.85
    const rect = input.getBoundingClientRect()
    const top = rect.top + (parseFloat(style.paddingTop) || 0) + caret.line * lineHeight
    return { top, height: lineHeight }
  }
  return null
}

// behavior 传 'instant' 时跳过平滑动画，直接定位（用于查找/替换的连续跳转）。
// caret 为命中处的光标信息：长代码块按具体行居中，而不是只把整块顶部对齐。
// align='center'（默认）：查找跳转/打字机模式，把目标居中；
// align='top'：大纲点击跳转，把目标标题对齐到视口顶部。
// 之所以区分：scanActiveHeading 的判定线在视口顶部下方 120px，若把标题滚到正中，
// 判定线会落在它上方的标题上，导致点击 A 却高亮 B。顶部对齐让二者一致。
function centerBlock(index, behavior = 'smooth', caret = null, align = 'center') {
  if (index < 0 || sourceMode.value || !writingArea.value) return
  if (scrollFrame) cancelAnimationFrame(scrollFrame)
  const off = virt.offsets.value
  if (index >= off.length - 1) return
  const area = writingArea.value
  // 【虚拟列表】目标块可能未渲染：先用 offsets 把它滚进视口（同步 scrollTop 驱动渲染），
  // 等下一帧块已挂载后再做基于真实 DOM 的精细定位（caret 行级定位需要 DOM）。
  const blockTop = off[index]
  const blockBottom = off[index + 1]
  const areaH = area.clientHeight
  const aim = align === 'top'
    ? blockTop - 16
    : (blockTop + blockBottom) / 2 - areaH / 2
  const wantTop = Math.max(0, Math.min(aim, virt.totalHeight.value - areaH))
  if (Math.abs(wantTop - area.scrollTop) > 1) {
    area.scrollTop = wantTop
    scrollTop.value = wantTop
  }
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0
    const el = area?.querySelector(`.block[data-index="${index}"]`)
    if (!el) return
    const areaRect = area.getBoundingClientRect()
    const anchor = (caret && caretRectInBlock(el, caret)) || el.getBoundingClientRect()
    // 超过视口高度的锚点改为顶部对齐，避免底部被裁切
    const targetTop = align === 'top'
      ? areaRect.top + 16
      : (anchor.height > areaRect.height
        ? areaRect.top + 16
        : areaRect.top + (areaRect.height - anchor.height) / 2)
    const delta = anchor.top - targetTop
    if (Math.abs(delta) < 1) return
    area.scrollTo({ top: Math.max(0, area.scrollTop + delta), behavior })
  })
}

// 查找/替换跳转：activateBlock 只改状态，滚动统一由这里消费，每帧最多滚一次。
// 连续查找时要求即时定位，不播放滚动动画。
watch(findScrollTick, () => centerBlock(activeIndex.value, 'instant', findScrollTarget.value))

// 大纲联动：以写作区顶部下方的判定线为准，取最后一个已越过该线的标题。
// 每帧最多扫描一次，避免滚动时反复触发布局计算。
function scanActiveHeading() {
  headingScanFrame = 0
  if (sourceMode.value || !headings.value.length || !writingArea.value) {
    activeHeadingIndex.value = -1
    return
  }
  // 【虚拟列表】标题块可能未渲染，改用 offsets 数据算位置，脱离 DOM 依赖。
  // offsets[i] 是第 i 块相对文档顶部的 Y；加上文档 padding-top 与视口顶部即屏幕坐标。
  const areaRect = writingArea.value.getBoundingClientRect()
  const probe = areaRect.top + Math.min(120, areaRect.height * 0.25)
  const docTop = areaRect.top - scrollTop.value
  const off = virt.offsets.value
  let current = headings.value[0].index
  for (const heading of headings.value) {
    const y = docTop + (off[heading.index] || 0)
    if (y > probe) break
    current = heading.index
  }
  activeHeadingIndex.value = current
}

function scheduleActiveHeadingScan() {
  if (headingScanFrame) return
  headingScanFrame = requestAnimationFrame(scanActiveHeading)
}

// 【虚拟列表】滚动时同步 scrollTop，驱动可见块区间重算。
// passive 监听，不阻塞滚动；rAF 合并一帧内的多次滚动事件。
let virtScrollFrame = 0
function onWritingScroll() {
  scheduleActiveHeadingScan()
  if (virtScrollFrame) return
  virtScrollFrame = requestAnimationFrame(() => {
    virtScrollFrame = 0
    if (writingArea.value) scrollTop.value = writingArea.value.scrollTop
  })
}

// 【虚拟列表】接收 BlockEditor 上报的实测高度，更新高度缓存与滚动锚点
function onBlockMeasure(index, height) {
  virt.onMeasure(index, height)
}

function onViewportResize() {
  if (writingArea.value) viewportHeight.value = writingArea.value.clientHeight || viewportHeight.value
}

// 文档整体替换（加载文件/撤销重做重建块）后清空高度缓存，避免旧块 id 残留导致偏移错乱
watch(() => blocks.value.map((b) => b.id).join(','), () => virt.reset())

// 标题集合变化（文档切换、编辑标题）后重新判定；源码模式没有块，清空高亮。
watch(() => headings.value.map((h) => h.index).join(','), scheduleActiveHeadingScan)
watch(sourceMode, scheduleActiveHeadingScan)

function jumpToHeading({ index }) {
  if (sourceMode.value) return
  activateBlock(index, 'end')
  // 顶部对齐 + 立即置高亮，随后滚动触发的 scanActiveHeading 会算出同一标题，不会再覆盖。
  activeHeadingIndex.value = index
  centerBlock(index, 'smooth', null, 'top')
}

function toggleSourceMode() {
  if (sourceMode.value) {
    // 退出源码模式：按源码重建 blocks，并把源码期间的改动记入历史栈，
    // 这样退出后按 Ctrl+Z 是回到「源码编辑前」，而不会把源码里写的内容整个丢掉。
    setBlocksFromContent()
    syncHistoryWithContent()
  } else {
    // 进入源码模式：先把尚未落地的编辑快照写进历史，作为源码编辑前的基线；
    // blocks 随后变成过期快照，关闭基于它工作的查找面板，并清理跨块选区 / 右键菜单。
    flushHistory()
    closeFind()
    clearDocSelection()
    contextMenuVisible.value = false
  }
  sourceMode.value = !sourceMode.value
}

// Typora 风格的文本选择/删除：仅对当前 textarea 块生效
function currentLineRange(ta) {
  const pos = ta.selectionStart
  const start = ta.value.lastIndexOf('\n', Math.max(0, pos - 1)) + 1
  const next = ta.value.indexOf('\n', pos)
  const end = next < 0 ? ta.value.length : next
  return { start, end }
}

function currentWordRange(ta) {
  const pos = ta.selectionStart
  const value = ta.value
  const isWord = (ch) => /[\w\u3400-\u9fff]/.test(ch)
  if (pos > 0 && isWord(value[pos - 1]) && isWord(value[pos] || '')) {
    let start = pos
    let end = pos
    while (start > 0 && isWord(value[start - 1])) start--
    while (end < value.length && isWord(value[end])) end++
    return { start, end }
  }
  return { start: pos, end: pos }
}

function selectCurrentLine() {
  const ta = activeTextarea()
  if (!ta) return
  const { start, end } = currentLineRange(ta)
  ta.focus({ preventScroll: true })
  ta.setSelectionRange(start, end)
}

function selectCurrentWord() {
  const ta = activeTextarea()
  if (!ta) return
  const { start, end } = currentWordRange(ta)
  ta.focus({ preventScroll: true })
  ta.setSelectionRange(start, end)
}

function deleteCurrentWord() {
  const ta = activeTextarea()
  if (!ta) return
  const { start, end } = currentWordRange(ta)
  if (start === end) return
  ta.focus({ preventScroll: true })
  ta.setSelectionRange(start, end)
  nextTick(() => blockRefs[activeIndex.value]?.insertText(''))
}

function deleteCurrentLine() {
  const ta = activeTextarea()
  if (!ta) return
  const { start, end } = currentLineRange(ta)
  ta.focus({ preventScroll: true })
  ta.setSelectionRange(start, end)
  nextTick(() => blockRefs[activeIndex.value]?.insertText(''))
}

function jumpDocument(edge) {
  const area = writingArea.value
  if (!area) return
  if (!sourceMode.value && blocks.value.length) {
    const index = edge === 'top' ? 0 : blocks.value.length - 1
    activateBlock(index, edge === 'top' ? 'start' : 'end')
  }
  area.scrollTo({ top: edge === 'top' ? 0 : area.scrollHeight, behavior: 'instant' })
}

async function copyAsMarkdown() {
  const index = activeIndex.value
  const text = index >= 0 ? (blocks.value[index]?.source ?? '') : content.value
  try {
    await navigator.clipboard.writeText(text)
  } catch (_) {
    // 剪贴板不可用时静默失败，避免打断写作
  }
}

let zoomLevel = 1
function adjustZoom(delta, reset = false) {
  zoomLevel = reset ? 1 : Math.min(1.5, Math.max(0.7, Math.round((zoomLevel + delta) * 100) / 100))
  document.documentElement.style.zoom = String(zoomLevel)
}

function toggleFullscreen() {
  try {
    if (document.fullscreenElement) document.exitFullscreen()
    else document.documentElement.requestFullscreen?.()
  } catch (_) {
    // 浏览器预览模式可能禁止全屏，忽略
  }
}

function onCaret(payload) {
  updateCaret(payload)
  if (!typewriterMode.value || activeIndex.value < 0) return
  centerBlock(activeIndex.value)
}

// 写作区外的输入控件（对话框、侧栏搜索、AI 面板、查找框等）保留原生按键行为。
// 只放行文档编辑器自身：.block-input / .code-input / .source-input，
// 以及写作区内列表行、表格单元格的 contenteditable。
function isDocEditorControl(el) {
  if (!(el instanceof Element)) return false
  return el.matches('.block-input, .code-input, .source-input') ||
    (el.isContentEditable && !!el.closest('.writing-area'))
}

function isForeignInput(target) {
  if (!(target instanceof Element)) return false
  const control = target.closest('input, textarea, select, [contenteditable="true"]')
  return !!control && !isDocEditorControl(control)
}

// 查找面板打开时，正文块会重新获得焦点；其自身的 Enter 处理会先插入新块。
// 因此在捕获阶段拦截：焦点不在面板内时，Enter = 下一个，Shift+Enter = 上一个。
function onFindKeydownCapture(event) {
  if (!findPanelVisible.value || event.key !== 'Enter' || event.isComposing) return
  if (event.ctrlKey || event.metaKey || event.altKey) return
  // 焦点在查找/替换、AI 输入框、对话框等非文档输入控件上：由控件自身处理 Enter
  if (isForeignInput(event.target)) return
  event.preventDefault()
  event.stopPropagation()
  if (event.shiftKey) findPrev()
  else findNext()
}

// 跨块选区存在时，在捕获阶段接管复制/剪切/删除，避免落到 textarea 的原生处理
function onDocSelectionKeydownCapture(event) {
  if (!docSelection.value) return
  // 焦点在菜单或写作区外的输入控件时，保留其原生快捷键行为
  if (event.target instanceof Element && event.target.closest('.lang-menu, .image-edit-bar')) return
  if (isForeignInput(event.target)) return
  const mod = event.ctrlKey || event.metaKey
  const key = event.key.toLowerCase()
  if (event.key === 'Escape') {
    clearDocSelection()
    return
  }
  if (mod && key === 'c') {
    event.preventDefault()
    event.stopPropagation()
    copyDocSelection(false)
    return
  }
  if (mod && key === 'x') {
    event.preventDefault()
    event.stopPropagation()
    copyDocSelection(true)
    return
  }
  if (event.key === 'Delete' || event.key === 'Backspace') {
    event.preventDefault()
    event.stopPropagation()
    deleteDocSelection()
    return
  }
  // 普通输入/格式键：选区失效，交回常规流程
  if (!mod && !['Shift', 'Control', 'Alt', 'Meta', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
    clearDocSelection()
  }
}

/**
 * 全局键盘快捷键处理器（冒泡阶段）。
 * 分三层：无修饰键的功能键(F3/F8/F9/F11) -> Shift 组合 -> Ctrl/Meta 组合。
 * 用 event.code（物理键位）判断符号，可避免不同键盘布局下 event.key 变化导致快捷键失效。
 * 注意捕获阶段还有两个更优先的处理器（查找面板、跨块选区），会先于本函数拦截按键。
 */
function onKeydown(event) {
  // 插入表格对话框打开时，键盘事件全部交给对话框自身（输入、Enter 确认、Esc 取消），
  // 不再触发全局快捷键，避免在数字输入框里按 Ctrl+A 等被文档命令抢走。
  if (tableDialogVisible.value) return
  const mod = event.ctrlKey || event.metaKey
  const key = /^Digit\d$/.test(event.code) ? event.code.slice(5) : event.key.toLowerCase()

  if (event.key === 'Escape') {
    if (prefsVisible.value) prefsVisible.value = false
    else if (focusMode.value) toggleFocusMode()
    else if (helpVisible.value) helpVisible.value = false
    else if (findPanelVisible.value) closeFind()
    else if (ai.panelVisible.value) ai.panelVisible.value = false
    else if (activeIndex.value >= 0 && blocks.value[activeIndex.value]?.type === 'hr') escapeBlock()
    return
  }

  // 智能助手面板内的输入框保留原生编辑快捷键（Ctrl+Z / Ctrl+A 等），避免误触发文档撤销
  if (event.target?.closest?.('.ai-panel')) return

  // 焦点落在任何输入控件上都默认交给控件自身处理（对话框、侧栏文件搜索、图片地址、
  // 代码块语言搜索等），否则按 Ctrl+Z / Ctrl+B / Ctrl+1..6 会被全局处理器 preventDefault
  // 拿去操作背后的文档。只放行文档编辑器自己的输入控件。
  if (isForeignInput(event.target)) return

  // 分隔线块没有文本输入控件：焦点不在块内时也允许 Delete / Backspace 删除、上下键切换块
  if (!mod && !event.altKey && activeIndex.value >= 0 && blocks.value[activeIndex.value]?.type === 'hr') {
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      backspaceEmpty(activeIndex.value)
      return
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      moveFocus({ index: activeIndex.value, delta: event.key === 'ArrowUp' ? -1 : 1 })
      return
    }
  }

  // 源码模式：编辑区是原生 textarea，撤销/重做、加粗、标题、段落、Shift+选择/删除等
  // 都应交给浏览器原生行为，否则会被全局处理器 preventDefault 后拿去操作已过期的 blocks。
  // 这里只保留文件、视图、缩放类不影响文档内容的快捷键。
  if (sourceMode.value) {
    if (!mod && !event.altKey) {
      const fnMap = { F8: 'focus-mode', F9: 'typewriter', F11: 'fullscreen' }
      if (fnMap[event.key]) {
        event.preventDefault()
        handleCommand(fnMap[event.key])
      }
      return
    }
    if (!mod || event.altKey) return
    if (event.shiftKey) {
      // 用 event.code 判符号键：Ctrl+Shift+= 等组合的 event.key 会变成 '+'
      const shiftMap = {
        KeyS: 'save-as',
        KeyL: 'toggle-sidebar',
        Digit1: 'show-outline',
        Digit2: 'focus-mode',
        Digit3: 'show-files',
        Equal: 'zoom-in',
        Minus: 'zoom-out',
        Digit0: 'zoom-reset'
      }
      const cmd = shiftMap[event.code]
      if (cmd) {
        event.preventDefault()
        handleCommand(cmd)
      }
      return
    }
    const simpleMap = {
      s: 'save', o: 'open', n: 'new', w: 'close-window',
      ',': 'preferences', '/': 'source-mode'
    }
    const cmd = simpleMap[key]
    if (cmd) {
      event.preventDefault()
      handleCommand(cmd)
    }
    return
  }

  // Typora 无修饰键功能键：F3 查找下一个/上一个，F8 专注，F9 打字机，F11 全屏
  if (!mod && !event.altKey) {
    if (event.key === 'F3') {
      event.preventDefault()
      if (event.shiftKey) findPrev()
      else findNext()
      return
    }
    const functionCommands = { F8: 'focus-mode', F9: 'typewriter', F11: 'fullscreen' }
    if (functionCommands[event.key]) {
      event.preventDefault()
      handleCommand(functionCommands[event.key])
      return
    }
  }

  // Typora 删除线：Alt+Shift+5（用物理键位，避免不同键盘布局的符号差异）
  if (event.altKey && event.shiftKey && event.code === 'Digit5') {
    event.preventDefault()
    handleCommand('strike')
    return
  }

  if (!mod) return

  // Ctrl+Home / Ctrl+End：跳到文档首尾
  if (event.key === 'Home' || event.key === 'End') {
    event.preventDefault()
    jumpDocument(event.key === 'Home' ? 'top' : 'bottom')
    return
  }

  if (event.shiftKey) {
    // 使用 event.code 判断符号键：按住 Shift 时 event.key 会变成 '{' / '}' / '+' / '_'
    const shiftByCode = {
      BracketRight: 'ul',
      BracketLeft: 'ol',
      Backquote: 'inline-code',
      Equal: 'zoom-in',
      Minus: 'zoom-out',
      Digit0: 'zoom-reset'
    }
    if (shiftByCode[event.code]) {
      event.preventDefault()
      handleCommand(shiftByCode[event.code])
      return
    }
    if (event.key === 'Backspace') {
      event.preventDefault()
      handleCommand('delete-line')
      return
    }
    const shiftCommands = {
      z: 'redo', s: 'save-as', c: 'copy-as-markdown', v: 'paste-plain',
      d: 'delete-word', q: 'quote', k: 'code-block', i: 'image', l: 'toggle-sidebar',
      '1': 'show-outline', '2': 'focus-mode', '3': 'show-files'
    }
    if (shiftCommands[key]) {
      event.preventDefault()
      handleCommand(shiftCommands[key])
    }
    return
  }

  const commands = {
    s: 'save', o: 'open', n: 'new', z: 'undo', y: 'redo', f: 'find',
    h: 'replace', t: 'table', u: 'underline', w: 'close-window',
    ',': 'preferences', '/': 'source-mode', '=': 'heading-up', '-': 'heading-down',
    '\\': 'clear-format',
    '0': 'paragraph',
    '1': 'heading-1', '2': 'heading-2', '3': 'heading-3',
    '4': 'heading-4', '5': 'heading-5', '6': 'heading-6'
  }
  const cmd = commands[key] || (event.code === 'Backslash' ? 'clear-format' : '')
  if (cmd) {
    event.preventDefault()
    handleCommand(cmd)
    return
  }
  if (['b', 'i', 'k'].includes(key)) {
    event.preventDefault()
    applyInline(key === 'b' ? 'bold' : key === 'i' ? 'italic' : 'link')
  }
}

// 右键菜单状态
const contextMenuVisible = ref(false)
const contextMenuPos = ref({ x: 0, y: 0 })

// 全局屏蔽 WebView2 页面级默认右键菜单（刷新 / 另存为 / 打印 / 检查）；
// 仅在写作区的块上弹出自定义格式/插入菜单（Typora 风格）；
// input / textarea 内保留浏览器原生编辑菜单（撤销 / 剪切 / 复制 / 粘贴）。
function onContextMenu(event) {
  // 表格等组件已自行接管右键时，关闭可能残留的通用右键菜单
  if (event.defaultPrevented) {
    contextMenuVisible.value = false
    return
  }
  const el = event.target instanceof Element ? event.target : null
  const block = el?.closest('.block') || null
  const inWritingBlock = !sourceMode.value && !!block && !!writingArea.value?.contains(block)

  if (inWritingBlock) {
    event.preventDefault()
    // 右键落在哪个块上，就让哪个块成为活动块（选区/插入点以它为准）
    const index = Number(block.dataset.index)
    if (Number.isInteger(index) && index >= 0 && index !== activeIndex.value) {
      activateBlock(index, 'end')
    }
    contextMenuPos.value = { x: event.clientX, y: event.clientY }
    contextMenuVisible.value = true
    return
  }

  contextMenuVisible.value = false
  if (!el?.closest('input, textarea')) event.preventDefault()
}

// 右键菜单命令：复用统一命令分发；菜单项用 mousedown.prevent 保住 textarea 选区
function onContextCommand(cmd) {
  contextMenuVisible.value = false
  handleCommand(cmd)
}

// 菜单「退出程序」：先按未保存状态提示（标签页模式下逐个检查未保存的标签），
// 确认后用 destroy 强制关闭（不触发 closeRequested，避免卡死）
async function quitApp() {
  const ok = await ensureAllSaved()
  if (!ok) return
  try {
    const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow')
    isDirty.value = false
    // 关闭所有窗口（包括通过「打开」创建的文件窗口），确保进程完全退出
    const windows = await WebviewWindow.getAll()
    await Promise.all(windows.map((w) => w.destroy().catch(() => {})))
  } catch (err) {
    // 浏览器预览模式无 Tauri 窗口 API，忽略
  }
}

// 焦点移到写作区之外时清掉跨块选区：否则残留的 docSelection 会让后续按键被捕获处理
function onDocFocusIn(event) {
  if (!docSelection.value) return
  if (event.target instanceof Element && !event.target.closest('.writing-area')) {
    clearDocSelection()
  }
}

let unlistenClose = null
async function setupCloseGuard() {
  try {
    const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow')
    const win = getCurrentWebviewWindow()
    // 关键：handler 保持同步并立即返回，绝不在其中 await 对话框。
    // 在 Windows WebView2 上，窗口处于「待关闭」状态时弹出的模态对话框可能死锁，
    // 导致 handler 永不结束、窗口卡关。这里改为脱离 handler 异步处理，最后用 destroy 强制关闭。
    unlistenClose = await win.onCloseRequested((event) => {
      // 无未保存内容：直接放行关闭（标签页模式检查所有标签）
      const hasUnsaved = prefs.tabMode ? tabs.value.some((t) => t.dirty) : isDirty.value
      if (!hasUnsaved) return
      // 有未保存内容：先阻止本次关闭，随后异步询问
      event.preventDefault()
      setTimeout(async () => {
        try {
          const ok = await ensureAllSaved()
          if (!ok) return // 取消关闭 / 保存对话框被取消：保持窗口编辑状态
        } catch (_) {
          // 弹框异常：保持窗口，避免误关丢失内容
          return
        }
        isDirty.value = false
        try { await win.destroy() } catch (_) { /* 忽略 */ }
      }, 0)
    })
  } catch (_) {
    // 浏览器预览模式无 Tauri 窗口 API，忽略
  }
}

onMounted(async () => {
  window.addEventListener('keydown', onFindKeydownCapture, true)
  window.addEventListener('keydown', onDocSelectionKeydownCapture, true)
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('mouseup', onWritingMouseUp)
  document.addEventListener('focusin', onDocFocusIn)
  document.addEventListener('contextmenu', onContextMenu)
  window.addEventListener('resize', onViewportResize)
  // 【虚拟列表】初次测量视口高度，决定可见块区间大小
  if (writingArea.value) viewportHeight.value = writingArea.value.clientHeight || viewportHeight.value
  // 不再支持通过 URL ?file= 传入任意路径直接读盘：文件只能经由打开对话框或文件树
  // （后端会校验扩展名并放行对应目录的图片 scope）。
  await setupCloseGuard()
  // 启动聚焦第一行，由 BlockEditor 的 active watch 把光标落到首块，无需手动点一下。
  if (!sourceMode.value && blocks.value.length) {
    nextTick(() => activateBlock(0, 'start'))
  }
  scheduleActiveHeadingScan()
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onFindKeydownCapture, true)
  window.removeEventListener('keydown', onDocSelectionKeydownCapture, true)
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('mouseup', onWritingMouseUp)
  document.removeEventListener('focusin', onDocFocusIn)
  document.removeEventListener('contextmenu', onContextMenu)
  window.removeEventListener('resize', onViewportResize)
  if (headingScanFrame) cancelAnimationFrame(headingScanFrame)
  if (virtScrollFrame) cancelAnimationFrame(virtScrollFrame)
  if (unlistenClose) unlistenClose()
})
</script>



<style scoped>
.app-shell {
  position: relative;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--bg);
}
.main-area {
  flex: 1;
  display: flex;
  min-height: 0;
}
.editor-pane {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.writing-area {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  background: var(--bg);
}
.document {
  max-width: 1400px;
  margin: 0 auto;
  padding: 48px 64px 40vh;
}
/* 虚拟列表占位：撑出视口外未渲染块的高度，保持滚动条与定位正确 */
.virtual-spacer {
  width: 100%;
  pointer-events: none;
}
.app-shell.focus .document { padding-top: 12vh; }
.source-input {
  display: block;
  width: 100%;
  min-height: 100%;
  padding: 48px 64px;
  border: 0;
  outline: 0;
  resize: none;
  background: var(--bg);
  color: var(--text);
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', 'Microsoft YaHei', monospace;
  font-size: 14px;
  line-height: 1.8;
}
.document-end {
  margin-top: 20px;
  font-size: 12px;
  color: var(--text-soft);
  opacity: 0;
  cursor: text;
  transition: opacity 0.2s;
}
.document:hover .document-end { opacity: 0.55; }
.document-end:hover { opacity: 1 !important; }
.exit-focus {
  position: absolute;
  top: 12px;
  right: 14px;
  z-index: 500;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-soft);
  color: var(--text-soft);
  font-size: 12px;
  padding: 6px 10px;
  cursor: pointer;
  opacity: 0.5;
  transition: opacity 0.2s;
}
.exit-focus:hover { opacity: 1; }
</style>
