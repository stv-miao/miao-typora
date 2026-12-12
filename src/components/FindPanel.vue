<script setup>
/**
 * 查找/替换浮层面板。纯受控组件：查询串、匹配数、当前匹配序号全部由父级传入，
 * 自身只负责输入框与按钮，并通过事件把操作交回 useEditor。
 * 打开时自动聚焦查找框，Enter=下一个 / Shift+Enter=上一个 / Esc=关闭。
 */
import { ref, watch, nextTick } from 'vue'
import { ArrowUpBold, ArrowDownBold } from '@element-plus/icons-vue'

const props = defineProps({
  visible: { type: Boolean, default: false },
  findQuery: { type: String, default: '' },
  replaceQuery: { type: String, default: '' },
  matchCount: { type: Number, default: 0 },
  currentMatch: { type: Number, default: -1 }
})

const emit = defineEmits([
  'update:findQuery', 'update:replaceQuery',
  'find-prev', 'find-next', 'replace', 'replace-all', 'close'
])

const findInput = ref(null)

function onFindEnter(event) {
  if (event.shiftKey) emit('find-prev')
  else emit('find-next')
}

watch(
  () => props.visible,
  (visible) => {
    if (visible) nextTick(() => findInput.value?.focus())
  }
)
</script>

<template>
  <div v-if="visible" class="find-panel">
    <input
      ref="findInput"
      :value="findQuery"
      type="text"
      placeholder="查找..."
      @input="emit('update:findQuery', $event.target.value)"
      @keydown.enter.prevent="onFindEnter"
      @keydown.esc.prevent="emit('close')"
    />
    <input
      :value="replaceQuery"
      type="text"
      placeholder="替换为..."
      @input="emit('update:replaceQuery', $event.target.value)"
      @keydown.enter.prevent="emit('replace')"
      @keydown.esc.prevent="emit('close')"
    />
    <span class="count">{{ currentMatch >= 0 && matchCount ? `${currentMatch + 1}/${matchCount}` : `${matchCount} 处匹配` }}</span>
    <button class="icon-btn" title="上一个 (Shift+Enter / Shift+F3)" @click="emit('find-prev')"><ArrowUpBold /></button>
    <button class="icon-btn" title="下一个 (Enter / F3)" @click="emit('find-next')"><ArrowDownBold /></button>
    <button title="替换 (Enter)" @click="emit('replace')">替换</button>
    <button title="全部替换" @click="emit('replace-all')">全部</button>
    <button class="close" title="关闭 (Esc)" @click="emit('close')">×</button>
  </div>
</template>

<style scoped>
.find-panel {
  position: absolute;
  top: 8px;
  right: 18px;
  z-index: 900;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 9px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: var(--shadow);
}
.find-panel input {
  width: 150px;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg-soft);
  color: var(--text);
  font-size: 12px;
  outline: none;
}
.find-panel input:focus { border-color: var(--accent); }
.count { font-size: 11px; color: var(--text-soft); white-space: nowrap; min-width: 52px; }
.find-panel button {
  height: 28px;
  padding: 0 8px;
  border: 0;
  border-radius: 5px;
  background: var(--bg-hover);
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}
.find-panel button:hover { background: var(--accent-soft); color: var(--accent); }
.find-panel button.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  padding: 0;
}
.find-panel button.icon-btn svg { width: 15px; height: 15px; }
.find-panel .close { font-size: 16px; padding: 0 7px; }
</style>
