<script setup>
/**
 * 导出进度遮罩（纯展示）：用于 PDF 等耗时较长的导出任务。
 * 由父级传入响应式 progress 对象（visible / percent / text），
 * 遮罩覆盖整个窗口并拦截点击，避免导出途中重复触发其它操作。
 */
defineProps({
  progress: {
    type: Object,
    default: () => ({ visible: false, percent: 0, text: '' })
  }
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="progress.visible"
      class="export-progress-overlay"
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <div class="export-progress-card">
        <div class="export-progress-head">
          <span class="export-progress-text">{{ progress.text || '正在导出…' }}</span>
          <span class="export-progress-percent">{{ progress.percent }}%</span>
        </div>
        <div class="export-progress-track">
          <div
            class="export-progress-fill"
            :style="{ width: progress.percent + '%' }"
          ></div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.export-progress-overlay {
  position: fixed;
  inset: 0;
  z-index: 3000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.18);
  cursor: progress;
  user-select: none;
}
.export-progress-card {
  width: 320px;
  max-width: calc(100vw - 48px);
  padding: 16px 18px;
  border-radius: 10px;
  background: var(--bg);
  border: 1px solid var(--border);
  box-shadow: var(--shadow);
  color: var(--text);
}
.export-progress-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
  font-size: 13px;
}
.export-progress-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.export-progress-percent {
  flex: 0 0 auto;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--text-soft);
}
.export-progress-track {
  height: 6px;
  border-radius: 3px;
  background: var(--bg-hover);
  overflow: hidden;
}
.export-progress-fill {
  height: 100%;
  border-radius: 3px;
  background: var(--accent);
  transition: width 0.2s ease;
}
</style>
