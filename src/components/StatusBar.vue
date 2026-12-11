<script setup>
defineProps({
  wordCount: { type: Number, default: 0 },
  lineCount: { type: Number, default: 0 },
  cursor: { type: Object, default: () => ({ line: 1, column: 1 }) },
  isDirty: { type: Boolean, default: false },
  currentPath: { type: String, default: '' },
  blockCount: { type: Number, default: 0 },
  activeIndex: { type: Number, default: -1 }
})
</script>

<template>
  <footer class="statusbar">
    <div class="left">
      <span class="dot" :class="{ dirty: isDirty }"></span>
      <span>{{ isDirty ? '未保存' : '已保存' }}</span>
      <span v-if="currentPath" class="path" :title="currentPath">{{ currentPath }}</span>
      <span v-else class="path">本地草稿（浏览器存储）</span>
    </div>
    <div class="right">
      <span>行 {{ cursor.line }}，列 {{ cursor.column }}</span>
      <span class="sep">|</span>
      <span>{{ lineCount }} 行</span>
      <span class="sep">|</span>
      <span>{{ wordCount }} 字</span>
      <span class="sep">|</span>
      <span>块 {{ activeIndex >= 0 ? activeIndex + 1 : '-' }}/{{ blockCount }}</span>
    </div>
  </footer>
</template>

<style scoped>
.statusbar {
  height: 26px;
  flex: 0 0 26px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 12px;
  background: var(--bg-soft);
  border-top: 1px solid var(--border);
  color: var(--text-soft);
  font-size: 11px;
  user-select: none;
}
.left, .right { display: flex; align-items: center; gap: 8px; min-width: 0; }
.path {
  max-width: 420px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding-left: 8px;
  border-left: 1px solid var(--border);
}
.dot { width: 6px; height: 6px; border-radius: 50%; background: #52c41a; }
.dot.dirty { background: #faad14; }
.sep { opacity: 0.5; }
</style>
