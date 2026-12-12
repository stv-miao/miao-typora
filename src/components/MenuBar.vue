<script setup>
/**
 * 顶部菜单栏（文件/编辑/段落/格式/视图/主题/帮助）。
 * 菜单结构由 menus 数组声明式描述，模板只负责渲染；每个菜单项只发一个 cmd 字符串，
 * 具体行为由 App.handleCommand 统一分发，因此这里没有任何业务逻辑。
 * mousedown.prevent 是关键：防止点击菜单项时 textarea 先失焦、导致选区丢失，
 * 否则「加粗选中文字」这类操作会拿不到选区。
 */
import { ref, onMounted, onBeforeUnmount } from 'vue'

defineProps({
  theme: { type: String, default: 'light' },
  focusMode: { type: Boolean, default: false },
  typewriterMode: { type: Boolean, default: false },
  sourceMode: { type: Boolean, default: false },
  sidebarVisible: { type: Boolean, default: true }
})

const emit = defineEmits(['command'])
const openKey = ref('')
const rootRef = ref(null)

const menus = [
  {
    key: 'F', label: '文件',
    items: [
      { cmd: 'new', label: '新建', shortcut: 'Ctrl+N' },
      { cmd: 'open', label: '打开...', shortcut: 'Ctrl+O' },
      { cmd: 'open-folder', label: '打开文件夹...' },
      { divider: true },
      { cmd: 'save', label: '保存', shortcut: 'Ctrl+S' },
      { cmd: 'save-as', label: '另存为...', shortcut: 'Ctrl+Shift+S' },
      { divider: true },
      { cmd: 'export-pdf', label: '导出 PDF...' },
      { cmd: 'export-html', label: '导出 HTML...' },
      { divider: true },
      { cmd: 'preferences', label: '偏好设置', shortcut: 'Ctrl+,' },
      { cmd: 'close-window', label: '关闭窗口', shortcut: 'Ctrl+W' },
      { cmd: 'quit', label: '退出程序' }
    ]
  },
  {
    key: 'E', label: '编辑',
    items: [
      { cmd: 'undo', label: '撤销', shortcut: 'Ctrl+Z' },
      { cmd: 'redo', label: '重做', shortcut: 'Ctrl+Y' },
      { divider: true },
      { cmd: 'cut', label: '剪切', shortcut: 'Ctrl+X' },
      { cmd: 'copy', label: '复制', shortcut: 'Ctrl+C' },
      { cmd: 'paste', label: '粘贴', shortcut: 'Ctrl+V' },
      { cmd: 'copy-as-markdown', label: '复制为 Markdown', shortcut: 'Ctrl+Shift+C' },
      { cmd: 'paste-plain', label: '粘贴为纯文本', shortcut: 'Ctrl+Shift+V' },
      { divider: true },
      { cmd: 'select-all', label: '全选', shortcut: 'Ctrl+A' },
      { cmd: 'select-line', label: '选择当前行', shortcut: 'Ctrl+L' },
      { cmd: 'select-word', label: '选择单词', shortcut: 'Ctrl+D' },
      { cmd: 'delete-word', label: '删除单词', shortcut: 'Ctrl+Shift+D' },
      { cmd: 'delete-line', label: '删除当前行', shortcut: 'Ctrl+Shift+Backspace' },
      { divider: true },
      { cmd: 'jump-top', label: '跳到文档开头', shortcut: 'Ctrl+Home' },
      { cmd: 'jump-bottom', label: '跳到文档末尾', shortcut: 'Ctrl+End' },
      { divider: true },
      { cmd: 'find', label: '查找', shortcut: 'Ctrl+F' },
      { cmd: 'replace', label: '替换', shortcut: 'Ctrl+H' }
    ]
  },
  {
    key: 'P', label: '段落',
    items: [
      { cmd: 'heading-1', label: '一级标题', shortcut: 'Ctrl+1' },
      { cmd: 'heading-2', label: '二级标题', shortcut: 'Ctrl+2' },
      { cmd: 'heading-3', label: '三级标题', shortcut: 'Ctrl+3' },
      { cmd: 'heading-4', label: '四级标题', shortcut: 'Ctrl+4' },
      { cmd: 'heading-5', label: '五级标题', shortcut: 'Ctrl+5' },
      { cmd: 'heading-6', label: '六级标题', shortcut: 'Ctrl+6' },
      { cmd: 'paragraph', label: '正文段落', shortcut: 'Ctrl+0' },
      { cmd: 'heading-up', label: '提升标题级别', shortcut: 'Ctrl+=' },
      { cmd: 'heading-down', label: '降低标题级别', shortcut: 'Ctrl+-' },
      { divider: true },
      { cmd: 'ul', label: '无序列表', shortcut: 'Ctrl+Shift+]' },
      { cmd: 'ol', label: '有序列表', shortcut: 'Ctrl+Shift+[' },
      { cmd: 'task', label: '任务列表' },
      { divider: true },
      { cmd: 'quote', label: '引用', shortcut: 'Ctrl+Shift+Q' },
      { cmd: 'code-block', label: '代码块', shortcut: 'Ctrl+Shift+K' },
      { cmd: 'table', label: '表格', shortcut: 'Ctrl+T' },
      { cmd: 'hr', label: '分隔线' }
    ]
  },
  {
    key: 'O', label: '格式',
    items: [
      { cmd: 'bold', label: '加粗', shortcut: 'Ctrl+B' },
      { cmd: 'italic', label: '斜体', shortcut: 'Ctrl+I' },
      { cmd: 'strike', label: '删除线', shortcut: 'Alt+Shift+5' },
      { cmd: 'underline', label: '下划线', shortcut: 'Ctrl+U' },
      { cmd: 'inline-code', label: '行内代码', shortcut: 'Ctrl+Shift+`' },
      { cmd: 'link', label: '链接', shortcut: 'Ctrl+K' },
      { cmd: 'image', label: '图片', shortcut: 'Ctrl+Shift+I' },
      { divider: true },
      { cmd: 'clear-format', label: '清除行内格式', shortcut: 'Ctrl+\\' }
    ]
  },
  {
    key: 'V', label: '视图',
    items: [
      { cmd: 'toggle-sidebar', label: '侧边栏', shortcut: 'Ctrl+Shift+L' },
      { cmd: 'show-outline', label: '大纲', shortcut: 'Ctrl+Shift+1' },
      { cmd: 'show-files', label: '文件树', shortcut: 'Ctrl+Shift+3' },
      { divider: true },
      { cmd: 'source-mode', label: '源码模式', shortcut: 'Ctrl+/' },
      { cmd: 'focus-mode', label: '专注模式', shortcut: 'F8 / Ctrl+Shift+2' },
      { cmd: 'typewriter', label: '打字机模式', shortcut: 'F9' },
      { divider: true },
      { cmd: 'fullscreen', label: '全屏', shortcut: 'F11' },
      { cmd: 'zoom-in', label: '放大', shortcut: 'Ctrl+Shift+=' },
      { cmd: 'zoom-out', label: '缩小', shortcut: 'Ctrl+Shift+-' },
      { cmd: 'zoom-reset', label: '实际大小', shortcut: 'Ctrl+Shift+0' }
    ]
  },
  {
    key: 'T', label: '主题',
    items: [
      { cmd: 'theme-light', label: '亮色主题' },
      { cmd: 'theme-dark', label: '暗色主题' }
    ]
  },
  {
    key: 'H', label: '帮助',
    items: [
      { cmd: 'shortcuts', label: '快捷键' },
      { cmd: 'about', label: '关于 miaoTypora' }
    ]
  }
]

function isChecked(cmd, props) {
  if (cmd === 'theme-light') return props.theme === 'light'
  if (cmd === 'theme-dark') return props.theme === 'dark'
  if (cmd === 'focus-mode') return props.focusMode
  if (cmd === 'typewriter') return props.typewriterMode
  if (cmd === 'source-mode') return props.sourceMode
  if (cmd === 'toggle-sidebar') return props.sidebarVisible
  return false
}

function run(cmd) {
  openKey.value = ''
  emit('command', cmd)
}

function onDocClick(event) {
  if (rootRef.value && !rootRef.value.contains(event.target)) openKey.value = ''
}

onMounted(() => document.addEventListener('click', onDocClick))
onBeforeUnmount(() => document.removeEventListener('click', onDocClick))
</script>

<template>
  <nav ref="rootRef" class="menu-bar">
    <div v-for="menu in menus" :key="menu.key" class="menu-wrap">
      <button
        class="menu-label"
        :class="{ open: openKey === menu.key }"
        @mousedown.prevent
        @click.stop="openKey = openKey === menu.key ? '' : menu.key"
        @mouseenter="openKey && (openKey = menu.key)"
      >{{ menu.label }}<span class="mnemonic">({{ menu.key }})</span></button>
      <div v-if="openKey === menu.key" class="menu-dropdown">
        <template v-for="(item, index) in menu.items" :key="index">
          <div v-if="item.divider" class="menu-divider"></div>
          <button v-else class="menu-item" @mousedown.prevent @click="run(item.cmd)">
            <span class="check">{{ isChecked(item.cmd, $props) ? '✓' : '' }}</span>
            <span class="label">{{ item.label }}</span>
            <span class="shortcut">{{ item.shortcut || '' }}</span>
          </button>
        </template>
      </div>
    </div>
  </nav>
</template>

<style scoped>
.menu-bar {
  height: 30px;
  flex: 0 0 30px;
  display: flex;
  align-items: center;
  padding: 0 6px;
  background: var(--bg-soft);
  border-bottom: 1px solid var(--border);
  user-select: none;
}
.menu-wrap { position: relative; }
.menu-label {
  border: 0;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  padding: 4px 9px;
  border-radius: 4px;
  cursor: default;
  white-space: nowrap;
}
.menu-label:hover, .menu-label.open { background: var(--bg-hover); }
.mnemonic { color: var(--text-soft); margin-left: 2px; }
.menu-dropdown {
  position: absolute;
  top: 100%;
  left: 0;
  z-index: 1000;
  min-width: 248px;
  padding: 5px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 7px;
  box-shadow: var(--shadow);
}
.menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
}
.menu-item:hover { background: var(--accent-soft); color: var(--accent); }
.menu-item .check { width: 12px; flex: 0 0 12px; color: var(--accent); }
.menu-item .label { flex: 1; }
.menu-item .shortcut { color: var(--text-soft); font-size: 11px; }
.menu-divider { height: 1px; background: var(--border); margin: 5px 4px; }
</style>
