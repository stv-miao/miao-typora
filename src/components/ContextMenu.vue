<script setup>
/**
 * Typora 风格右键菜单：宫格展示行内格式 + 列表展示插入项。
 * 位置在 computed 里做「贴边翻转」，避免菜单在窗口边缘溢出。
 * 外部点击 / Esc / 页面滚动都会关闭菜单；菜单项的 mousedown.prevent 同样是为了
 * 保住 textarea 选区，让「右键加粗选中文字」可用。
 */
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'

const props = defineProps({
  visible: { type: Boolean, default: false },
  x: { type: Number, default: 0 },
  y: { type: Number, default: 0 }
})
const emit = defineEmits(['command', 'close'])

const rootRef = ref(null)
const MENU_W = 264
const MENU_H = 352

// 贴边翻转，避免菜单超出窗口
const position = computed(() => ({
  left: `${Math.max(4, Math.min(props.x, window.innerWidth - MENU_W - 4))}px`,
  top: `${Math.max(4, Math.min(props.y, window.innerHeight - MENU_H - 4))}px`
}))

const formats = [
  { cmd: 'bold', label: '加粗', icon: 'B', cls: 'b', hint: 'Ctrl+B' },
  { cmd: 'italic', label: '斜体', icon: 'I', cls: 'i', hint: 'Ctrl+I' },
  { cmd: 'underline', label: '下划线', icon: 'U', cls: 'u', hint: 'Ctrl+U' },
  { cmd: 'inline-code', label: '代码', icon: '</>', cls: 'code', hint: 'Ctrl+Shift+`' },
  { cmd: 'link', label: '超链接', icon: 'link', cls: 'link', hint: 'Ctrl+K' },
  { cmd: 'quote', label: '引用', icon: '❝', cls: 'quote', hint: 'Ctrl+Shift+Q' },
  { cmd: 'ol', label: '有序列表', icon: '1.', cls: 'num', hint: '' },
  { cmd: 'ul', label: '无序列表', icon: '•', cls: 'dot', hint: '' },
  { cmd: 'task', label: '任务列表', icon: '☑', cls: 'task', hint: '' }
]

const inserts = [
  { cmd: 'table', label: '表格', icon: '▦', cls: 'table', hint: '' },
  { cmd: 'code-block', label: '代码块', icon: '{ }', cls: 'code', hint: '' },
  { cmd: 'hr', label: '水平分割线', icon: '―', cls: 'hr', hint: '' }
]

function run(cmd) {
  emit('command', cmd)
  emit('close')
}

function onDocMousedown(event) {
  if (!props.visible) return
  if (rootRef.value && rootRef.value.contains(event.target)) return
  emit('close')
}

function onKeydown(event) {
  if (!props.visible || event.key !== 'Escape') return
  event.preventDefault()
  event.stopPropagation()
  emit('close')
}

function onScroll() {
  if (props.visible) emit('close')
}

onMounted(() => {
  document.addEventListener('mousedown', onDocMousedown, true)
  document.addEventListener('keydown', onKeydown, true)
  document.addEventListener('scroll', onScroll, true)
})
onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocMousedown, true)
  document.removeEventListener('keydown', onKeydown, true)
  document.removeEventListener('scroll', onScroll, true)
})
</script>

<template>
  <div
    v-if="visible"
    ref="rootRef"
    class="context-menu"
    :style="position"
    @contextmenu.prevent
  >
    <div class="group-title">格式</div>
    <div class="format-grid">
      <button
        v-for="item in formats"
        :key="item.cmd"
        class="format-item"
        :title="item.label + (item.hint ? ' (' + item.hint + ')' : '')"
        @mousedown.prevent
        @click="run(item.cmd)"
      >
        <span class="icon" :class="item.cls">
          <svg v-if="item.icon === 'link'" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6">
            <path d="M8 12a3.5 3.5 0 0 0 5 0l2.5-2.5a3.5 3.5 0 0 0-5-5L10 5" />
            <path d="M12 8a3.5 3.5 0 0 0-5 0L4.5 10.5a3.5 3.5 0 0 0 5 5L10 15" />
          </svg>
          <template v-else>{{ item.icon }}</template>
        </span>
        <span class="label">{{ item.label }}</span>
      </button>
    </div>

    <div class="menu-divider"></div>

    <div class="group-title">插入</div>
    <div class="insert-list">
      <button
        v-for="item in inserts"
        :key="item.cmd"
        class="insert-item"
        :title="item.label"
        @mousedown.prevent
        @click="run(item.cmd)"
      >
        <span class="icon" :class="item.cls">{{ item.icon }}</span>
        <span class="label">{{ item.label }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.context-menu {
  position: fixed;
  z-index: 4000;
  width: 264px;
  padding: 6px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: var(--shadow);
  user-select: none;
}
.group-title {
  padding: 4px 8px 6px;
  font-size: 11px;
  color: var(--text-soft);
  letter-spacing: 0.3px;
}
.format-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 2px;
}
.format-item {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.format-item:hover,
.insert-item:hover {
  background: var(--accent-soft);
  color: var(--accent);
}
.icon {
  flex: 0 0 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  font-size: 13px;
  color: var(--text-soft);
  border-radius: 4px;
  background: var(--bg-soft);
}
.icon svg { width: 15px; height: 15px; }
.format-item:hover .icon,
.insert-item:hover .icon { color: var(--accent); background: var(--bg); }
.icon.b { font-weight: 800; }
.icon.i { font-family: Georgia, serif; font-style: italic; font-weight: 600; }
.icon.u { text-decoration: underline; }
.icon.code { font-size: 11px; font-family: Consolas, monospace; }
.icon.link { color: var(--accent); }
.icon.quote { font-size: 16px; line-height: 1; }
.icon.num { font-size: 11px; font-family: Consolas, monospace; }
.icon.dot { font-size: 17px; line-height: 1; }
.icon.task { font-size: 13px; }
.icon.table { font-size: 14px; }
.icon.hr { font-size: 16px; line-height: 1; }

.menu-divider {
  height: 1px;
  background: var(--border);
  margin: 6px 4px;
}
.insert-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.insert-item {
  display: flex;
  align-items: center;
  gap: 9px;
  height: 32px;
  padding: 0 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.label { flex: 1; }
</style>
