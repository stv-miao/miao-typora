<script setup>
/**
 * 智能助手悬浮入口与可拖拽对话面板。
 * 由 App.vue 在 prefs.aiEnabled 为真时挂载；模型调用状态来自 useAi()，
 * 编辑器上下文与写回分别通过 getContext / apply 回调注入，保持视图与编辑状态解耦。
 * 生成结果默认以渲染后的 Markdown 呈现，可切回源码查看；应用到文档始终使用原始 Markdown。
 */
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import { renderBlockSource } from '../composables/useBlocks.js'

const props = defineProps({
  ai: { type: Object, required: true },
  getContext: { type: Function, required: true },
  apply: { type: Function, required: true }
})

const emit = defineEmits(['applied'])

const {
  panelVisible, prompt, output, error, loading, target, position,
  attachments, activeModel, modelReady, addFiles, removeAttachment,
  clearAttachments, generate, clear
} = props.ai

const PANEL_WIDTH = 640
const panelEl = ref(null)
const showSource = ref(false)
const attachmentError = ref('')
let dragging = false
let offsetX = 0
let offsetY = 0

const renderedOutput = computed(() => {
  let src = output.value
  // 流式输出中若代码围栏尚未闭合，临时补齐，避免渲染闪烁
  if (loading.value && src) {
    const fences = src.match(/^\s*(`{3,}|~{3,})/gm) || []
    if (fences.length % 2 === 1) src += '\n```'
  }
  return renderBlockSource(src)
})

function clampPosition(x, y) {
  const w = Math.min(PANEL_WIDTH, window.innerWidth - 16)
  const h = panelEl.value?.offsetHeight || Math.min(620, window.innerHeight - 32)
  const maxX = Math.max(8, window.innerWidth - w - 8)
  const maxY = Math.max(8, window.innerHeight - h - 8)
  return {
    x: Math.min(maxX, Math.max(8, x)),
    y: Math.min(maxY, Math.max(8, y))
  }
}

watch(panelVisible, (open) => {
  if (open && !position.value.x) {
    position.value = clampPosition(window.innerWidth - PANEL_WIDTH - 16, 48)
  }
})

function onDragStart(event) {
  if (event.button !== 0 || event.target.closest('button')) return
  const rect = panelEl.value?.getBoundingClientRect()
  if (!rect) return
  dragging = true
  offsetX = event.clientX - rect.left
  offsetY = event.clientY - rect.top
  document.addEventListener('mousemove', onDragMove)
  document.addEventListener('mouseup', onDragEnd)
}

function onDragMove(event) {
  if (!dragging || !panelEl.value) return
  const w = panelEl.value.offsetWidth
  const h = panelEl.value.offsetHeight
  const maxX = Math.max(8, window.innerWidth - w - 8)
  const maxY = Math.max(8, window.innerHeight - h - 8)
  position.value = {
    x: Math.min(maxX, Math.max(8, event.clientX - offsetX)),
    y: Math.min(maxY, Math.max(8, event.clientY - offsetY))
  }
}

function onDragEnd() {
  dragging = false
  document.removeEventListener('mousemove', onDragMove)
  document.removeEventListener('mouseup', onDragEnd)
}

onBeforeUnmount(onDragEnd)

async function chooseFiles() {
  if (loading.value) return
  const picked = await openDialog({
    multiple: true,
    filters: [
      {
        name: '文档与图片',
        extensions: [
          'md', 'markdown', 'txt', 'json', 'csv', 'tsv', 'yaml', 'yml', 'xml', 'html',
          'css', 'scss', 'js', 'ts', 'tsx', 'vue', 'py', 'java', 'c', 'cpp', 'go',
          'rs', 'sql', 'sh', 'log', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'
        ]
      },
      { name: '所有文件', extensions: ['*'] }
    ]
  })
  if (!picked || !picked.length) return
  attachmentError.value = ''
  const notes = await addFiles(picked)
  if (notes.length) attachmentError.value = notes.join('；')
}

function formatSize(bytes) {
  if (!bytes) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

async function submit() {
  if (loading.value || !prompt.value.trim()) return
  const ctx = props.getContext(target.value)
  if (target.value === 'block' && !String(ctx || '').trim() && !attachments.value.length) {
    error.value = '请先在编辑区点击一个块，或上传参考文件 / 把「编辑范围」切换为整篇文档、追加到文末。'
    return
  }
  await generate(prompt.value, ctx)
}

function applyResult() {
  if (!output.value.trim() || loading.value || error.value) return
  if (props.apply(target.value, output.value)) {
    emit('applied')
    clear()
    clearAttachments()
    attachmentError.value = ''
  }
}

async function copyResult() {
  if (!output.value) return
  try {
    await navigator.clipboard.writeText(output.value)
  } catch (_) {
    // 非安全上下文下剪贴板可能不可用，忽略
  }
}
</script>

<template>
  <button
    v-if="!panelVisible"
    class="ai-fab"
    title="打开智能助手"
    @click="panelVisible = true"
  >
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path d="M8 1l1.5 4.5L14 7l-4.5 1.5L8 13l-1.5-4.5L2 7l4.5-1.5L8 1z" fill="currentColor" />
      <path d="M13 11l.6 1.8L15.5 13.4l-1.9.6L13 15.8l-.6-1.8-1.9-.6 1.9-.6L13 11z" fill="currentColor" />
    </svg>
  </button>

  <div
    v-else
    ref="panelEl"
    class="ai-panel"
    :style="{ left: position.x + 'px', top: position.y + 'px' }"
  >
    <div class="ai-panel-head" @mousedown="onDragStart">
      <span class="ai-panel-title">智能助手</span>
      <span class="ai-model-name" :title="activeModel?.modelId || '未配置模型'">
        {{ activeModel?.name || activeModel?.modelId || '未配置模型' }}
      </span>
      <button class="ai-panel-close" title="关闭" @click="panelVisible = false">×</button>
    </div>

    <div class="ai-panel-body">
      <div class="ai-scope-row">
        <label>编辑范围</label>
        <select v-model="target">
          <option value="block">当前块</option>
          <option value="document">整篇文档</option>
          <option value="append">追加到文末</option>
        </select>
      </div>

      <!-- 附件区固定一行高度：标题 + 带边框底色的上传/附件行 + 末尾清空图标，上传不撑高 -->
      <div class="ai-attachments">
        <span class="ai-attachments-label">分析文件</span>
        <div class="ai-attachments-box">
          <button class="ai-upload-btn" :disabled="loading" title="上传参考文件供 AI 分析" aria-label="上传文件" @click="chooseFiles">
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path d="M8 11V2.5M8 2.5L4.8 5.7M8 2.5l3.2 3.2M2.5 10.5v2.2c0 .5.4.8.8.8h9.4c.4 0 .8-.3.8-.8v-2.2"
                fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
          <div class="ai-attachment-inline">
            <span v-if="attachmentError" class="ai-attachment-error" :title="attachmentError">{{ attachmentError }}</span>
            <span
              v-for="a in attachments"
              :key="a.id"
              class="ai-attachment-chip"
              :title="(a.kind === 'image' ? '图片附件需模型支持视觉能力；' : '') + (a.note || a.name)"
            >
              <span class="ai-attachment-kind">{{ a.kind === 'image' ? 'IMG' : 'TXT' }}</span>
              <span class="ai-attachment-name">{{ a.name }}</span>
              <span class="ai-attachment-size">{{ formatSize(a.size) }}</span>
              <button class="ai-attachment-remove" title="移除" @click="removeAttachment(a.id)">×</button>
            </span>
          </div>
          <button
            class="ai-attachment-clear-btn"
            :disabled="!attachments.length || loading"
            title="清空附件"
            aria-label="清空附件"
            @click="clearAttachments(); attachmentError = ''"
          >
            <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
              <path d="M3 4.5h10M6.5 4.5V3.2c0-.4.3-.7.7-.7h1.6c.4 0 .7.3.7.7v1.3M4.5 4.5l.6 8.2c0 .5.4.8.9.8h3.9c.5 0 .9-.3.9-.8l.6-8.2M6.8 7v4M9.2 7v4"
                fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
        </div>
      </div>

      <textarea
        v-model="prompt"
        class="ai-prompt"
        rows="3"
        placeholder="用自然语言描述要怎么编辑，例如：结合上传的参考资料，把这段改得更简洁并补充示例…（Ctrl + Enter 发送）"
        :disabled="loading"
        @keydown.ctrl.enter.prevent="submit"
        @keydown.meta.enter.prevent="submit"
      ></textarea>

      <div class="ai-send-row">
        <button class="ai-send-btn" :disabled="loading || !modelReady || !prompt.trim()" @click="submit">
          {{ loading ? '生成中…' : '发送' }}
        </button>
        <button class="ai-text-btn" :disabled="loading && !output" @click="clear">清空输入</button>
      </div>

      <p v-if="!modelReady" class="ai-warn">请先在「偏好设置 → 智能助手」中添加并选用模型。</p>

      <div class="ai-result">
        <div class="ai-result-head">
          <span>{{ loading ? '正在生成…' : '生成结果' }}</span>
          <div class="ai-result-actions">
            <button v-if="output" class="ai-text-btn" @click="showSource = !showSource">
              {{ showSource ? '预览效果' : '查看原文' }}
            </button>
            <button v-if="output && !loading" class="ai-text-btn" @click="copyResult">复制</button>
          </div>
        </div>
        <div class="ai-result-box">
          <template v-if="output">
            <div v-if="!showSource" class="ai-result-render markdown-body" v-html="renderedOutput"></div>
            <pre v-else class="ai-result-source">{{ output }}</pre>
          </template>
          <p v-else-if="!error" class="ai-result-empty">{{ loading ? '正在生成…' : 'AI 输出内容将显示在这里' }}</p>
          <!-- 错误单独成条常显：流式中途失败时 output 可能已有半截内容，不能被 v-else-if 隐藏 -->
          <p v-if="error" class="ai-error">{{ error }}</p>
        </div>
      </div>
    </div>

    <div class="ai-panel-foot">
      <button class="ai-apply-btn" :disabled="!output || loading || !!error" @click="applyResult">应用到文档</button>
    </div>
  </div>
</template>

<style scoped>
.ai-fab {
  position: fixed;
  top: 42px;
  right: 16px;
  z-index: 1400;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  padding: 0;
  border: 1px solid var(--accent);
  border-radius: 50%;
  background: var(--accent);
  color: #fff;
  cursor: pointer;
  box-shadow: var(--shadow);
}
.ai-fab:hover { opacity: 0.92; }

.ai-panel {
  position: fixed;
  z-index: 1500;
  width: 640px;
  max-width: calc(100vw - 16px);
  height: min(620px, calc(100vh - 32px));
  display: flex;
  flex-direction: column;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: var(--shadow);
  overflow: hidden;
}
.ai-panel-head {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 38px;
  padding: 0 12px;
  background: var(--bg-soft);
  border-bottom: 1px solid var(--border);
  cursor: move;
  user-select: none;
}
.ai-panel-title { font-size: 13px; font-weight: 600; color: var(--text); }
.ai-model-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  color: var(--text-soft);
}
.ai-panel-close {
  border: 0;
  background: transparent;
  color: var(--text-soft);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  padding: 0 2px;
}
.ai-panel-close:hover { color: var(--text); }

.ai-panel-body { flex: 1; min-height: 0; padding: 12px; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; }
.ai-scope-row { display: flex; align-items: center; gap: 10px; font-size: 12px; color: var(--text); }
.ai-scope-row select {
  flex: 1;
  padding: 5px 8px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
  outline: none;
}
.ai-scope-row select:focus { border-color: var(--accent); }
.ai-upload-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 28px;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg);
  color: var(--text);
  cursor: pointer;
}
.ai-upload-btn:not(:disabled):hover { border-color: var(--accent); color: var(--accent); }
.ai-upload-btn:disabled { opacity: 0.5; cursor: not-allowed; }

.ai-attachments {
  flex: 0 0 30px;
  height: 30px;
  display: flex;
  align-items: center;
  gap: 8px;
}
.ai-attachments-label { flex: 0 0 auto; font-size: 12px; color: var(--text); white-space: nowrap; }
.ai-attachments-box {
  flex: 1;
  min-width: 0;
  height: 30px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 2px 0 3px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-soft);
}
.ai-upload-btn { flex: 0 0 24px; width: 24px; height: 24px; }
.ai-attachment-clear-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 24px;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg);
  color: var(--text-soft);
  cursor: pointer;
}
.ai-attachment-clear-btn:not(:disabled):hover { border-color: var(--status-danger, var(--accent)); color: var(--status-danger, var(--accent)); }
.ai-attachment-clear-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.ai-attachment-inline {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  overflow-y: hidden;
  white-space: nowrap;
}
.ai-attachment-error {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 11px;
  color: var(--status-danger, var(--accent));
}
.ai-attachment-chip {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 6px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg);
  font-size: 11px;
  color: var(--text);
}
.ai-attachment-kind {
  padding: 1px 4px;
  border-radius: 3px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 9px;
  font-weight: 600;
}
.ai-attachment-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 120px; }
.ai-attachment-size { color: var(--text-soft); font-size: 10px; }
.ai-attachment-remove {
  border: 0;
  background: transparent;
  color: var(--text-soft);
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  padding: 0 1px;
}
.ai-attachment-remove:hover { color: var(--status-danger, var(--accent)); }

.ai-prompt {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  min-height: 72px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  color: var(--text);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.6;
  outline: none;
}
.ai-prompt:focus { border-color: var(--accent); }
.ai-send-row { display: flex; align-items: center; gap: 8px; }
.ai-send-btn {
  padding: 6px 14px;
  border: 1px solid var(--accent);
  border-radius: 5px;
  background: var(--accent);
  color: #fff;
  font-size: 12px;
  cursor: pointer;
}
.ai-send-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.ai-text-btn {
  border: 0;
  background: transparent;
  color: var(--text-soft);
  font-size: 12px;
  cursor: pointer;
  padding: 4px 6px;
}
.ai-text-btn:hover { color: var(--accent); }
.ai-warn { margin: 0; font-size: 12px; color: var(--text-soft); }

.ai-result {
  flex: 1 0 220px;
  min-height: 220px;
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--border);
  padding-top: 10px;
}
.ai-result-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: var(--text-soft);
  margin-bottom: 6px;
}
.ai-result-actions { display: inline-flex; align-items: center; gap: 4px; }
.ai-result-box {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-soft);
  color: var(--text);
}
.ai-result-render { font-size: 13px; line-height: 1.7; }
.ai-result-source {
  margin: 0;
  font-family: inherit;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}
.ai-result-empty {
  margin: 0;
  font-size: 12px;
  color: var(--text-soft);
  opacity: 0.7;
  text-align: center;
  padding-top: 40px;
}
.ai-error { margin: 0; font-size: 12px; color: var(--status-danger, var(--accent)); line-height: 1.6; }
/* 流式中途出错时半截结果与错误提示同时显示，用分隔线区分 */
.ai-result-box > .ai-error:not(:first-child) {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed var(--border);
}

.ai-panel-foot { padding: 10px 12px; border-top: 1px solid var(--border); background: var(--bg-soft); }
.ai-apply-btn {
  width: 100%;
  padding: 7px 12px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
}
.ai-apply-btn:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.ai-apply-btn:disabled { opacity: 0.5; cursor: not-allowed; }
</style>
