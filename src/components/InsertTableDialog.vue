<script setup>
/**
 * 插入表格对话框（Typora 风格）：点击「表格」/ Ctrl+T 后先让用户输入列数与行数，
 * 确定后再按数值插入对应大小的空表格。
 * 行数指表头下方的内容行（表头另占一行）；确认时会对输入做范围钳制，
 * 避免输入 0、负数、小数或异常大的数值导致空表格或渲染卡顿。
 */
import { ref, watch, nextTick } from 'vue'

const props = defineProps({
  visible: { type: Boolean, default: false },
  defaultRows: { type: Number, default: 3 },
  defaultCols: { type: Number, default: 3 }
})
const emit = defineEmits(['confirm', 'close'])

const MIN_COLS = 1
const MAX_COLS = 20
const MIN_ROWS = 1
const MAX_ROWS = 200

const rows = ref(props.defaultRows)
const cols = ref(props.defaultCols)
const colsInput = ref(null)

// 每次打开都恢复默认值，并自动聚焦「列」输入框、全选方便直接改写
watch(
  () => props.visible,
  async (visible) => {
    if (!visible) return
    rows.value = props.defaultRows
    cols.value = props.defaultCols
    await nextTick()
    colsInput.value?.focus()
    colsInput.value?.select()
  }
)

function clampInt(value, min, max, fallback) {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

function confirm() {
  emit('confirm', {
    rows: clampInt(rows.value, MIN_ROWS, MAX_ROWS, props.defaultRows),
    cols: clampInt(cols.value, MIN_COLS, MAX_COLS, props.defaultCols)
  })
  emit('close')
}

function onOverlayKeydown(event) {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    emit('close')
  }
}
</script>

<template>
  <div
    v-if="visible"
    class="table-dialog-overlay"
    @mousedown.self="emit('close')"
    @keydown="onOverlayKeydown"
  >
    <div class="table-dialog" role="dialog" aria-modal="true" aria-label="插入表格">
      <div class="table-dialog-title">插入表格</div>
      <div class="table-dialog-fields">
        <label class="table-field">
          <span class="table-field-label">列</span>
          <input
            ref="colsInput"
            v-model.number="cols"
            class="table-field-input"
            type="number"
            :min="MIN_COLS"
            :max="MAX_COLS"
            step="1"
            @keydown.enter.prevent="confirm"
          />
        </label>
        <label class="table-field">
          <span class="table-field-label">行</span>
          <input
            v-model.number="rows"
            class="table-field-input"
            type="number"
            :min="MIN_ROWS"
            :max="MAX_ROWS"
            step="1"
            @keydown.enter.prevent="confirm"
          />
        </label>
      </div>
      <div class="table-dialog-hint">行数不含表头行 · 列 {{ MIN_COLS }}–{{ MAX_COLS }}，行 {{ MIN_ROWS }}–{{ MAX_ROWS }}</div>
      <div class="table-dialog-actions">
        <button type="button" class="table-btn" @click="emit('close')">取消</button>
        <button type="button" class="table-btn primary" @click="confirm">确定</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.table-dialog-overlay {
  position: fixed;
  inset: 0;
  z-index: 3000;
  display: grid;
  place-items: center;
  background: rgba(0, 0, 0, 0.35);
}
.table-dialog {
  width: 440px;
  max-width: 92vw;
  padding: 22px 26px 18px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
  box-shadow: var(--shadow);
  color: var(--text);
}
.table-dialog-title {
  margin-bottom: 20px;
  font-size: 17px;
  font-weight: 600;
  letter-spacing: 0.2px;
}
.table-dialog-fields {
  display: flex;
  gap: 22px;
}
.table-field {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.table-field-label {
  flex-shrink: 0;
  color: var(--text-soft);
  font-size: 14px;
}
.table-field-input {
  flex: 1;
  width: 100%;
  min-width: 0;
  height: 34px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 4px;
  outline: 0;
  background: var(--bg);
  color: var(--text);
  font-size: 15px;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.table-field-input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}
.table-dialog-hint {
  margin-top: 10px;
  color: var(--text-soft);
  font-size: 12px;
}
.table-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 22px;
}
.table-btn {
  min-width: 78px;
  height: 32px;
  padding: 0 16px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-soft);
  color: var(--text);
  font-size: 14px;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s, color 0.15s;
}
.table-btn:hover {
  background: var(--bg-hover);
}
.table-btn.primary {
  border-color: var(--accent);
  background: var(--accent);
  color: #fff;
}
.table-btn.primary:hover {
  filter: brightness(1.05);
}
</style>
