/**
 * 智能助手状态与模型调用。
 *
 * 通过 Tauri 的 ai_chat 命令调用 OpenAI 兼容接口，Rust 侧解析 SSE 流并用
 * Channel 把增量文本回传，避免前端直连带来的 CORS 与密钥暴露问题。
 * 上传的附件经 read_ai_attachments 解析：文本注入对话上下文，图片按
 * OpenAI 多模态 parts 发送（需模型支持视觉能力）。
 * 生成结果只放在面板里预览，用户点击「应用到文档」后才调用 useEditor.applyAiEdit，
 * 从而保证一次 AI 编辑对应一条可撤销的历史快照。
 */
import { ref, computed, watch } from 'vue'
import { invoke, Channel } from '@tauri-apps/api/core'
import { usePreferences, whenKeysReady } from './usePreferences.js'

const SYSTEM_PROMPT = `你是 Markdown 文档编辑助手。用户会用自然语言提出文档编辑要求，并可能上传参考文件供你分析。
请只输出需要写入文档的 Markdown 正文（按用户指定的范围，可能是替换整篇，也可能是另起一行追加的新内容）：不要解释、不要寒暄、不要包裹在代码块中。
保持原有 Markdown 语法与排版风格；如果要求无法完成，只输出简短说明。`

let attachmentSeq = 0
let requestSeq = 0

export function useAi() {
  const { prefs } = usePreferences()

  const panelVisible = ref(false)
  const prompt = ref('')
  const output = ref('')
  const error = ref('')
  const loading = ref(false)
  const target = ref('block')
  const position = ref({ x: 0, y: 0 })
  const attachments = ref([])
  let activeRequestId = ''
  let cancelRequested = false

  const activeModel = computed(() =>
    prefs.aiModels.find((m) => m.id === prefs.aiActiveModelId) || null
  )
  const modelReady = computed(() =>
    !!activeModel.value && !!activeModel.value.baseUrl?.trim() && !!activeModel.value.modelId?.trim()
  )
  const textAttachments = computed(() => attachments.value.filter((a) => a.kind === 'text'))
  const imageAttachments = computed(() => attachments.value.filter((a) => a.kind === 'image'))

  /** 读取用户选择的文件并追加为附件。返回 skipped 条目的提示文本，供界面展示。 */
  async function addFiles(paths) {
    if (!paths || !paths.length) return []
    try {
      const parsed = await invoke('read_ai_attachments', { paths })
      const notes = []
      for (const item of parsed || []) {
        if (item.kind === 'skipped') {
          if (item.note) notes.push(`${item.name}：${item.note}`)
          continue
        }
        attachments.value.push({ ...item, id: `att-${++attachmentSeq}` })
      }
      return notes
    } catch (e) {
      error.value = `读取附件失败：${String(e)}`
      return []
    }
  }

  function removeAttachment(id) {
    attachments.value = attachments.value.filter((a) => a.id !== id)
  }

  function clearAttachments() {
    attachments.value = []
  }

  async function generate(instruction, contextText = '') {
    const model = activeModel.value
    if (!modelReady.value) {
      error.value = '请先在偏好设置 → 智能助手中添加并选用一个 AI 模型。'
      return false
    }
    const text = String(instruction || '').trim()
    if (!text) return false

    // 启动时的密钥迁移/恢复可能尚未结束：等它就绪，避免拿空 apiKey 去请求
    await whenKeysReady()
    if (!modelReady.value) return false

    loading.value = true
    error.value = ''
    output.value = ''
    cancelRequested = false
    activeRequestId = `ai-${Date.now().toString(36)}-${++requestSeq}`

    const scopeLabel = target.value === 'document'
      ? '整篇文档'
      : target.value === 'append'
        ? '追加到文末的新内容'
        : '当前块之后的新增内容'
    const fileSection = textAttachments.value.length
      ? '【参考文件】\n' + textAttachments.value
          .map((a) => `--- ${a.name} ---\n${a.text}` + (a.note ? `\n（${a.note}）` : ''))
          .join('\n\n') + '\n\n'
      : ''
    let userContent
    if (target.value === 'block') {
      userContent = fileSection +
        (contextText
          ? `【当前块内容】\n${contextText}\n\n【要求】\n${text}\n\n请只输出要追加在当前块之后的新 Markdown 内容，不要重复输出当前块已有内容。`
          : `【要求】\n${text}\n\n请直接输出要追加的新 Markdown 内容。`)
    } else {
      userContent = fileSection +
        (contextText
          ? `【编辑范围：${scopeLabel}】\n${contextText}\n\n【要求】\n${text}\n\n请直接输出${scopeLabel}的 Markdown 正文。`
          : `【要求】\n${text}\n\n请直接输出 Markdown 正文。`)
    }

    // 有图片附件时改用 OpenAI 多模态 content 数组；纯文本仍用字符串，兼容性最好。
    let content = userContent
    if (imageAttachments.value.length) {
      content = [
        { type: 'text', text: userContent },
        ...imageAttachments.value.map((a) => ({
          type: 'image_url',
          image_url: { url: `data:${a.mime || 'image/png'};base64,${a.data}` }
        }))
      ]
    }

    try {
      const onEvent = new Channel((event) => {
        if (!event) return
        // 后端只推送 delta / done；错误统一走 invoke 的 reject（catch 分支）
        if (event.kind === 'delta') output.value += event.text || ''
      })
      const result = await invoke('ai_chat', {
        requestId: activeRequestId,
        baseUrl: model.baseUrl,
        modelId: model.modelId,
        apiKey: model.apiKey || '',
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content }
        ],
        onEvent
      })
      if (result && !output.value) output.value = result
      return !!output.value && !error.value
    } catch (e) {
      if (cancelRequested) {
        error.value = '已取消生成'
      } else {
        error.value = String(e)
        if (imageAttachments.value.length) {
          error.value += '（提示：图片附件需要模型支持视觉能力，可移除图片后重试）'
        }
      }
      return false
    } finally {
      loading.value = false
      activeRequestId = ''
      cancelRequested = false
    }
  }

  /** 取消当前生成任务：通知后端中断 SSE 读取，并保留已生成的半截内容。 */
  async function cancel() {
    if (!loading.value || !activeRequestId) return
    cancelRequested = true
    try {
      await invoke('ai_cancel', { requestId: activeRequestId })
    } catch (_) { /* 浏览器预览或请求已结束：忽略 */ }
  }

  // 面板关闭时若仍在生成，自动取消后台请求，避免继续占用连接与流量
  watch(panelVisible, (visible) => {
    if (!visible && loading.value) cancel()
  })

  function clear() {
    prompt.value = ''
    output.value = ''
    error.value = ''
  }

  return {
    panelVisible,
    prompt,
    output,
    error,
    loading,
    target,
    position,
    attachments,
    activeModel,
    modelReady,
    addFiles,
    removeAttachment,
    clearAttachments,
    generate,
    cancel,
    clear
  }
}
