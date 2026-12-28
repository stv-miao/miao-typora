<script setup>
/**
 * 文档标签栏（仅「标签页模式」开启时显示）。
 * 纯展示组件：只渲染标签与未保存圆点，交互通过 select / close / new 事件交给 useEditor。
 */
const props = defineProps({
  tabs: { type: Array, default: () => [] },
  activeId: { type: String, default: '' }
})

const emit = defineEmits(['select', 'close', 'new'])

function label(tab) {
  if (tab.path) return tab.path.split(/[\\/]/).pop()
  return '未命名.md'
}

function onClose(event, id) {
  event.stopPropagation()
  emit('close', id)
}
</script>

<template>
  <div class="tab-bar">
    <div
      v-for="tab in tabs"
      :key="tab.id"
      class="tab"
      :class="{ active: tab.id === activeId }"
      :title="tab.path || label(tab)"
      @click="emit('select', tab.id)"
      @auxclick.middle.prevent="emit('close', tab.id)"
    >
      <span class="tab-name">{{ label(tab) }}</span>
      <span
        class="tab-dot"
        :class="tab.dirty ? 'state-dirty' : 'state-clean'"
        :title="tab.dirty ? '有未保存的修改' : '已保存'"
      ></span>
      <button class="tab-close" title="关闭标签页" @click="onClose($event, tab.id)">×</button>
    </div>
    <button class="tab-new" title="新建标签页" @click="emit('new')">+</button>
  </div>
</template>

<style scoped>
.tab-bar {
  display: flex;
  align-items: flex-end;
  gap: 2px;
  height: 36px;
  flex: 0 0 36px;
  padding: 0 8px;
  background: var(--bg-soft);
  border-bottom: 1px solid var(--border);
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
}
.tab-bar::-webkit-scrollbar { display: none; }
.tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 31px;
  padding: 0 6px 0 14px;
  min-width: 96px;
  max-width: 220px;
  border: 1px solid transparent;
  border-bottom: 0;
  border-radius: 6px 6px 0 0;
  color: var(--text-soft);
  font-size: 13px;
  cursor: pointer;
  user-select: none;
  white-space: nowrap;
  flex-shrink: 0;
}
.tab:hover { background: var(--bg-hover); color: var(--text); }
.tab.active {
  background: var(--bg);
  color: var(--text);
  font-weight: 600;
  border-color: var(--border);
  box-shadow: inset 0 2px 0 var(--accent);
}
.tab-name { overflow: hidden; text-overflow: ellipsis; }
.tab-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
  box-shadow: 0 0 0 2px var(--bg);
}
/* 已保存 / 未修改：绿色 */
.tab-dot.state-clean { background: #3fb950; }
/* 有未保存修改：警告橙色 */
.tab-dot.state-dirty { background: #f59e0b; }
.tab-close {
  border: 0;
  background: transparent;
  color: var(--text-soft);
  font-size: 15px;
  line-height: 1;
  padding: 1px 4px;
  border-radius: 4px;
  cursor: pointer;
  flex-shrink: 0;
}
.tab-close:hover { background: var(--bg-hover); color: var(--text); }
.tab-new {
  align-self: center;
  border: 0;
  background: transparent;
  color: var(--text-soft);
  font-size: 18px;
  line-height: 1;
  padding: 3px 10px;
  border-radius: 5px;
  cursor: pointer;
  flex-shrink: 0;
}
.tab-new:hover { background: var(--bg-hover); color: var(--text); }
</style>
