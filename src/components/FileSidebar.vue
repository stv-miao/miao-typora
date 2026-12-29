<script setup>
/**
 * 左侧边栏：两个 Tab —— 文件树与文档大纲。
 * 大纲部分把扁平的 headings 按 level 构建成树，再按 collapsed 集合展开成可见节点，
 * 并支持「折叠全部/展开全部」。当当前标题被折叠的祖先隐藏时，高亮会自动上移到
 * 最近一个仍可见的祖先（visibleActiveIndex），避免高亮消失。
 * 本组件纯展示 + 转发事件，文件加载与标题跳转都由父组件 useEditor 处理。
 */
import { ref, computed, watch } from 'vue'

const props = defineProps({
  mode: { type: String, default: 'files' },
  files: { type: Array, default: () => [] },
  headings: { type: Array, default: () => [] },
  activeHeadingIndex: { type: Number, default: -1 },
  currentPath: { type: String, default: '' },
  folderPath: { type: String, default: '' },
  searchQuery: { type: String, default: '' },
  docKey: { type: String, default: '' },
  outlineCollapsible: { type: Boolean, default: true }
})

const emit = defineEmits([
  'update:mode', 'select-file', 'jump-heading',
  'open-folder', 'refresh', 'update:searchQuery'
])

// 折叠的标题（存块索引）
const collapsed = ref(new Set())

// 按标题层级构建树
const outlineTree = computed(() => {
  const roots = []
  const stack = []
  for (const h of props.headings) {
    while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop()
    const node = { ...h, children: [], parentIndex: stack.length ? stack[stack.length - 1].index : null }
    if (stack.length) stack[stack.length - 1].children.push(node)
    else roots.push(node)
    stack.push(node)
  }
  return roots
})

// 展开后的可见节点（折叠节点的后代不显示）
const visibleItems = computed(() => {
  const out = []
  const walk = (nodes) => {
    for (const node of nodes) {
      out.push(node)
      if (node.children.length && (!props.outlineCollapsible || !collapsed.value.has(node.index))) walk(node.children)
    }
  }
  walk(outlineTree.value)
  return out
})

// 当前标题若被折叠的祖先隐藏，则高亮最上层仍可见的祖先节点
const parentByIndex = computed(() => {
  const map = new Map()
  const walk = (nodes) => nodes.forEach((node) => {
    if (node.parentIndex !== null) map.set(node.index, node.parentIndex)
    walk(node.children)
  })
  walk(outlineTree.value)
  return map
})

const visibleActiveIndex = computed(() => {
  let index = props.activeHeadingIndex
  if (!props.outlineCollapsible) return index
  let parent = parentByIndex.value.get(index)
  while (parent !== undefined && collapsed.value.has(parent)) {
    index = parent
    parent = parentByIndex.value.get(index)
  }
  return index
})

const hasAnyChildren = computed(() => outlineTree.value.some((n) => n.children.length))
const allCollapsed = computed(
  () => hasAnyChildren.value && outlineTree.value.every((n) => !n.children.length || collapsed.value.has(n.index))
)

function toggleCollapse(node) {
  const next = new Set(collapsed.value)
  if (next.has(node.index)) next.delete(node.index)
  else next.add(node.index)
  collapsed.value = next
}

// 把所有含子节点的标题收进折叠集合
function collapseAllNodes() {
  const next = new Set()
  const collect = (nodes) => nodes.forEach((n) => {
    if (n.children.length) next.add(n.index)
    collect(n.children)
  })
  collect(outlineTree.value)
  collapsed.value = next
}

// 默认折叠：首次出现大纲、切换文档时，把所有含子节点的标题收起（用户仍可手动展开/折叠）
watch(
  () => props.docKey,
  () => collapseAllNodes(),
  { immediate: true }
)
watch(
  () => props.headings.length,
  (len, prev) => {
    if (len > 0 && !prev) collapseAllNodes()
  }
)

function toggleAll() {
  if (allCollapsed.value) {
    collapsed.value = new Set()
    return
  }
  collapseAllNodes()
}
</script>

<template>
  <aside class="sidebar">
    <div class="tabs">
      <button :class="{ active: mode === 'files' }" @click="emit('update:mode', 'files')">文件</button>
      <button :class="{ active: mode === 'outline' }" @click="emit('update:mode', 'outline')">大纲</button>
    </div>

    <template v-if="mode === 'files'">
      <div class="folder-bar">
        <span class="folder-path" :title="folderPath || '未打开文件夹'">{{ folderPath || '未打开文件夹' }}</span>
        <button title="打开文件夹" @click="emit('open-folder')">···</button>
        <button title="刷新文件列表" @click="emit('refresh')">↻</button>
      </div>
      <div class="search">
        <input
          :value="searchQuery"
          type="text"
          placeholder="搜索 Markdown 文件"
          @input="emit('update:searchQuery', $event.target.value)"
        />
      </div>
      <div class="list">
        <div v-if="!files.length" class="empty">
          <template v-if="!folderPath">
            <p>尚未打开文件夹</p>
            <span>点击上方 ··· 选择包含 Markdown 文件的目录，或直接打开一个 Markdown 文件</span>
          </template>
          <template v-else-if="searchQuery.trim()">
            <p>没有匹配的 Markdown 文件</p>
            <span>换个关键词试试，或清空搜索框</span>
          </template>
          <template v-else>
            <p>目录下没有 Markdown 文件</p>
            <span>点击上方 ··· 选择其他目录</span>
          </template>
        </div>
        <button
          v-for="file in files"
          :key="file.path"
          class="file-item"
          :class="{ active: file.path === currentPath }"
          :title="file.path"
          @click="emit('select-file', file.path)"
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M3 1.5h6l3.5 3.5V14a.5.5 0 0 1-.5.5H3a.5.5 0 0 1-.5-.5V2a.5.5 0 0 1 .5-.5z"/><path d="M9 1.5V5h3.5"/></svg>
          <span>{{ file.relativePath }}</span>
        </button>
      </div>
    </template>

    <template v-else>
      <div class="outline-heading">
        <span>文档大纲 · {{ headings.length }} 个标题</span>
        <button v-if="hasAnyChildren && outlineCollapsible" class="collapse-all" :title="allCollapsed ? '展开全部' : '折叠全部'" @click="toggleAll">
          {{ allCollapsed ? '展开全部' : '折叠全部' }}
        </button>
      </div>
      <div class="list">
        <div v-if="!headings.length" class="empty">
          <p>没有标题</p>
          <span>使用 # 符号创建标题</span>
        </div>
        <div
          v-for="node in visibleItems"
          :key="node.index"
          class="outline-item"
          :class="{ 'is-current': node.index === visibleActiveIndex }"
          :style="{ paddingLeft: 10 + (node.level - 1) * 14 + 'px' }"
          :title="node.text"
          @click="emit('jump-heading', { index: node.index })"
        >
          <span
            v-if="node.children.length && outlineCollapsible"
            class="outline-toggle"
            :class="{ collapsed: collapsed.has(node.index) }"
            :title="collapsed.has(node.index) ? '展开' : '折叠'"
            @click.stop="toggleCollapse(node)"
          >
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 6l4 4 4-4"/></svg>
          </span>
          <span v-else class="outline-toggle placeholder"></span>
          <span class="text">{{ node.text }}</span>
        </div>
      </div>
    </template>
  </aside>
</template>

<style scoped>
.sidebar {
  width: 246px;
  flex: 0 0 246px;
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--bg-soft);
  border-right: 1px solid var(--border);
}
.tabs {
  display: flex;
  height: 40px;
  flex: 0 0 40px;
  padding: 0 10px;
  gap: 28px;
  border-bottom: 1px solid var(--border);
}
.tabs button {
  position: relative;
  border: 0;
  background: transparent;
  color: var(--text-soft);
  font-size: 13px;
  cursor: pointer;
  padding: 0 2px;
}
.tabs button.active { color: var(--text); font-weight: 600; }
.tabs button.active::after {
  content: '';
  position: absolute;
  left: 0; right: 0; bottom: -1px;
  height: 2px;
  background: var(--accent);
  border-radius: 2px;
}
.folder-bar {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 8px 10px 4px;
}
.folder-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  color: var(--text-soft);
}
.folder-bar button {
  border: 0; background: transparent; color: var(--text-soft);
  cursor: pointer; font-size: 14px; padding: 2px 4px; border-radius: 4px;
}
.folder-bar button:hover { background: var(--bg-hover); color: var(--text); }
.search { padding: 6px 10px 10px; }
.search input {
  width: 100%;
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
  outline: none;
}
.search input:focus { border-color: var(--accent); }
.search input::placeholder { color: var(--text-soft); }
.list { flex: 1; overflow-y: auto; padding: 0 6px 12px; }
.file-item, .outline-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 7px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--text);
  padding: 7px 8px;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.file-item svg { width: 14px; height: 14px; flex: 0 0 14px; color: var(--text-soft); }
.file-item span, .outline-item .text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-item:hover, .outline-item:hover { background: var(--bg-hover); }
.file-item.active { background: var(--bg-active); color: var(--accent); }
.outline-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 12px 8px;
  font-size: 11px;
  color: var(--text-soft);
}
.collapse-all {
  border: 0;
  background: transparent;
  color: var(--text-soft);
  font-size: 11px;
  cursor: pointer;
  padding: 2px 4px;
  border-radius: 4px;
}
.collapse-all:hover { background: var(--bg-hover); color: var(--accent); }
.outline-item { gap: 6px; padding-top: 5px; padding-bottom: 5px; }
.outline-item.is-current { color: var(--accent); font-weight: 650; }
.outline-toggle {
  flex: 0 0 14px;
  width: 14px;
  height: 14px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-soft);
  border-radius: 3px;
  transition: transform 0.12s ease;
}
.outline-toggle svg { width: 12px; height: 12px; }
.outline-toggle:not(.placeholder):hover { background: var(--bg-active); color: var(--text); }
.outline-toggle.collapsed { transform: rotate(-90deg); }
.outline-toggle.placeholder { cursor: default; }
.outline-item .text { flex: 1; }
.empty { padding: 32px 16px; text-align: center; color: var(--text-soft); }
.empty p { margin: 0 0 6px; font-size: 13px; color: var(--text); }
.empty span { font-size: 11px; line-height: 1.6; }
</style>
