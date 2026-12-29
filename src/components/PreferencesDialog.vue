<script setup>
/**
 * 偏好设置弹窗。左侧导航 + 右侧分节表单，通过 v-model 直接修改父级传入的 prefs 对象
 * （该对象是 usePreferences 的单例 reactive，改动会被 watch 自动持久化，无需「保存」按钮）。
 * 目前「常规/文件/编辑器/图像/智能助手/导出」有实际内容；其余占位分类已在 sections 中注释掉。
 */
import { ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'

const props = defineProps({
  visible: { type: Boolean, default: false },
  prefs: { type: Object, required: true }
})

const emit = defineEmits(['close', 'reset', 'clear-drafts', 'clear-history'])

const sections = [
  { key: 'general', label: '常规' },
  { key: 'file', label: '文件' },
  { key: 'editor', label: '编辑器' },
  { key: 'image', label: '图像' },
  { key: 'assistant', label: '智能助手' },
  { key: 'export', label: '导出' }
  // 以下为尚未实现的占位分类，暂时注释掉，待实现后再恢复：
  // { key: 'markdown', label: 'Markdown' },
  // { key: 'appearance', label: '外观' },
  // { key: 'general-advanced', label: '通用' }
]

const active = ref('file')

// 导出分类：左侧选导出类型，右侧显示对应设置
const exportType = ref('pdf')
const pdfPageSizeOptions = [
  { value: 'a4', label: 'A4（210 × 297 mm）' },
  { value: 'a3', label: 'A3（297 × 420 mm）' },
  { value: 'letter', label: 'Letter（8.5 × 11 in）' }
]
const pdfMarginOptions = [
  { value: 24, label: '窄（24 pt）' },
  { value: 36, label: '标准（36 pt）' },
  { value: 48, label: '宽（48 pt）' }
]
const pdfScaleOptions = [
  { value: 1, label: '标准（1×，约 72 DPI，体积最小）' },
  { value: 1.5, label: '推荐（1.5×，约 108 DPI）' },
  { value: 2, label: '高清（2×，约 144 DPI，体积最大）' }
]
const pdfQualityOptions = [
  { value: 0.75, label: '较小（0.75，体积更小）' },
  { value: 0.85, label: '标准（0.85）' },
  { value: 0.92, label: '较高（0.92，画质更好）' }
]
const htmlFontSizeOptions = [
  { value: 14, label: '小（14px）' },
  { value: 16, label: '标准（16px）' },
  { value: 18, label: '大（18px）' }
]

const startupOptions = [
  { value: 'open-restore', label: '打开并恢复' },
  { value: 'open-blank', label: '打开空白窗口' }
]
const fileTypeOptions = [
  { value: 'Markdown (.md)', label: 'Markdown (.md)' },
  { value: 'Markdown (.markdown)', label: 'Markdown (.markdown)' },
  { value: 'Text (.txt)', label: 'Text (.txt)' }
]
const insertOptions = [
  { value: 'open-typora', label: 'Typora 中打开' },
  { value: 'copy-path', label: '复制文件路径' },
  { value: 'write-file', label: '写入文件' }
]
const dropOptions = [
  { value: 'write-file', label: '写入文件' },
  { value: 'open-typora', label: 'Typora 中打开' },
  { value: 'ignore', label: '忽略' }
]
const imageInsertOptions = [
  { value: 'copy-to-path', label: '复制到指定路径' },
  { value: 'no-copy', label: '不复制，使用原路径' }
]
const uploadServiceOptions = [
  { value: 'none', label: '无' }
]
// 帮助提示（对应截图中的 ? 图标）
const imageHints = {
  relative: '生成的图片链接使用相对于当前文档的路径，便于文档整体迁移。',
  slash: '在相对路径前添加 /，使其相对于仓库或站点根目录解析。',
  escape: '自动把图片 URL 中的空格、中文等特殊字符转义为百分号编码。'
}

async function chooseImageFolder() {
  try {
    // 文件夹选择已收口到后端：选中目录会登记进授权表，刷新后仍可写入图片
    const picked = await invoke('pick_folder', { title: '选择图片保存目录' })
    if (picked) props.prefs.imagePath = picked
  } catch (_) {
    // 浏览器预览模式无法选择文件夹，忽略
  }
}

const showKeyIds = ref(new Set())

function choose(section) {
  active.value = section
}

function toggleKeyVisibility(id) {
  const next = new Set(showKeyIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  showKeyIds.value = next
}

function addAiModel() {
  const id = 'ai-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  props.prefs.aiModels.push({ id, name: '', baseUrl: '', modelId: '', apiKey: '' })
  if (!props.prefs.aiActiveModelId) props.prefs.aiActiveModelId = id
}

function removeAiModel(id) {
  const list = props.prefs.aiModels
  const idx = list.findIndex((m) => m.id === id)
  if (idx < 0) return
  list.splice(idx, 1)
  if (props.prefs.aiActiveModelId === id) {
    props.prefs.aiActiveModelId = list[0]?.id || ''
  }
  const next = new Set(showKeyIds.value)
  next.delete(id)
  showKeyIds.value = next
}

function selectAiModel(id) {
  props.prefs.aiActiveModelId = id
}
</script>

<template>
  <div v-if="visible" class="pref-overlay" @click.self="emit('close')">
    <div class="pref-dialog">
      <div class="pref-head">
        <span class="pref-title">偏好设置</span>
        <button class="pref-close" title="关闭" @click="emit('close')">×</button>
      </div>

      <div class="pref-body">
        <nav class="pref-nav">
          <button
            v-for="s in sections"
            :key="s.key"
            :class="{ active: active === s.key }"
            @click="choose(s.key)"
          >{{ s.label }}</button>
        </nav>

        <div class="pref-content">
          <!-- 文件页（完整还原截图） -->
          <section v-if="active === 'file'" class="pref-section">
            <h2>文件</h2>

            <div class="pref-row">
              <label class="pref-label">启动桌面</label>
              <div class="pref-control">
                <select v-model="prefs.startupDesktop">
                  <option v-for="o in startupOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                </select>
              </div>
            </div>

            <div class="pref-row">
              <label class="pref-label">大纲</label>
              <div class="pref-control">
                <label class="pref-check">
                  <input type="checkbox" v-model="prefs.outlineCollapsible" />
                  <span>允许折叠标题并展示相应的大纲视图</span>
                </label>
              </div>
            </div>

            <div class="pref-row">
              <label class="pref-label">默认文件类型 / 扩展名</label>
              <div class="pref-control">
                <select v-model="prefs.defaultFileType">
                  <option v-for="o in fileTypeOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                </select>
              </div>
            </div>

            <div class="pref-group">
              <h3>保存 &amp; 恢复</h3>
              <div class="pref-row indent">
                <div class="pref-control full">
                  <label class="pref-check">
                    <input type="checkbox" v-model="prefs.autoSave" />
                    <span>自动保存</span>
                  </label>
                  <label class="pref-check">
                    <input type="checkbox" v-model="prefs.autoSaveOnSwitch" />
                    <span>切换文件时自动保存对上个文件的更改</span>
                  </label>
                  <button class="pref-btn" @click="emit('clear-drafts')">清空未保存的草稿</button>
                </div>
              </div>
            </div>

            <div class="pref-group">
              <h3>最近使用的目录</h3>
              <div class="pref-row indent">
                <div class="pref-control full">
                  <label class="pref-check">
                    <input type="checkbox" v-model="prefs.rememberHistory" />
                    <span>记住历史文件和文件夹</span>
                  </label>
                  <button class="pref-btn" @click="emit('clear-history')">清除历史文件记录</button>
                </div>
              </div>
            </div>

            <div class="pref-group">
              <h3>当插入文件/文件夹类型 - Typora 窗口</h3>
              <div class="pref-row indent">
                <label class="pref-label">当插入文件时</label>
                <div class="pref-control">
                  <select v-model="prefs.insertFileAction">
                    <option v-for="o in insertOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                  </select>
                </div>
              </div>
              <div class="pref-row indent">
                <label class="pref-label">当插入 Markdown 文件时</label>
                <div class="pref-control">
                  <select v-model="prefs.insertMdAction">
                    <option v-for="o in insertOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                  </select>
                </div>
              </div>
              <div class="pref-row indent">
                <label class="pref-label">当拖入其他类型的文件</label>
                <div class="pref-control">
                  <select v-model="prefs.dropFileAction">
                    <option v-for="o in dropOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                  </select>
                </div>
              </div>
            </div>
          </section>

          <!-- 常规 -->
          <section v-else-if="active === 'general'" class="pref-section">
            <h2>常规</h2>
            <div class="pref-row">
              <label class="pref-label">启动桌面</label>
              <div class="pref-control">
                <select v-model="prefs.startupDesktop">
                  <option v-for="o in startupOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                </select>
              </div>
            </div>
            <div class="pref-row">
              <label class="pref-label">标签页模式</label>
              <div class="pref-control">
                <label class="pref-check">
                  <input type="checkbox" v-model="prefs.tabMode" />
                  <span>在同一个窗口内以标签页打开多个文件</span>
                </label>
              </div>
            </div>
            <p class="pref-hint">设置你的启动方式与常规编辑习惯。</p>
          </section>

          <!-- 编辑器 -->
          <section v-else-if="active === 'editor'" class="pref-section">
            <h2>编辑器</h2>
            <div class="pref-row">
              <label class="pref-label">显示行号</label>
              <div class="pref-control">
                <label class="pref-check"><input type="checkbox" v-model="prefs.showLineNumbers" /><span>在源码模式下显示行号</span></label>
              </div>
            </div>
            <div class="pref-row">
              <label class="pref-label">拼写检查</label>
              <div class="pref-control">
                <label class="pref-check"><input type="checkbox" v-model="prefs.spellCheck" /><span>启用拼写检查</span></label>
              </div>
            </div>
          </section>

          <!-- 图像 -->
          <section v-else-if="active === 'image'" class="pref-section">
            <h2>图像</h2>

            <div class="pref-group image-group">
              <h3>
                插入图片时...
                <a class="pref-more" href="javascript:void(0)" title="了解更多关于图片插入">了解更多...</a>
              </h3>
              <div class="pref-row">
                <div class="pref-control full">
                  <select v-model="prefs.imageInsertAction" class="image-action-select">
                    <option v-for="o in imageInsertOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                  </select>
                  <div class="image-path-row">
                    <input
                      v-model="prefs.imagePath"
                      class="image-path-input"
                      type="text"
                      placeholder="/image"
                      :disabled="prefs.imageInsertAction !== 'copy-to-path'"
                    />
                    <button class="pref-icon-btn" title="选择文件夹" @click="chooseImageFolder">📁</button>
                    <button class="pref-icon-btn" title="刷新" @click="chooseImageFolder">⟳</button>
                  </div>
                  <p class="pref-hint inline">请输入相对路径（以 '/' 或 '.' 开头）或绝对路径。（其中 '${filename}' 表示当前文件名）</p>
                  <div class="pref-checks">
                    <label class="pref-check">
                      <input type="checkbox" v-model="prefs.imageApplyLocal" />
                      <span>对本地位置的图片应用上述规则</span>
                    </label>
                    <label class="pref-check">
                      <input type="checkbox" v-model="prefs.imageApplyRemote" />
                      <span>对网络位置的图片应用上述规则</span>
                    </label>
                    <label class="pref-check">
                      <input type="checkbox" v-model="prefs.imageYamlUpload" />
                      <span>允许根据 YAML 设置自动上传图片</span>
                    </label>
                  </div>
                </div>
              </div>
            </div>

            <div class="pref-group image-group">
              <h3>
                图片语法偏好
                <a class="pref-more" href="javascript:void(0)" title="了解更多关于图片语法">了解更多...</a>
              </h3>
              <div class="pref-checks with-help">
                <div class="pref-check-line">
                  <label class="pref-check"><input type="checkbox" v-model="prefs.imagePreferRelative" /><span>优先使用相对路径</span></label>
                  <span class="pref-help" :title="imageHints.relative">?</span>
                </div>
                <div class="pref-check-line">
                  <label class="pref-check"><input type="checkbox" v-model="prefs.imagePrefixSlash" /><span>为相对路径添加 /</span></label>
                  <span class="pref-help" :title="imageHints.slash">?</span>
                </div>
                <div class="pref-check-line">
                  <label class="pref-check"><input type="checkbox" v-model="prefs.imageEscapeUrl" /><span>插入时自动转义图片 URL</span></label>
                  <span class="pref-help" :title="imageHints.escape">?</span>
                </div>
              </div>
            </div>

            <div class="pref-group image-group">
              <h3>
                上传服务设定
                <a class="pref-more" href="javascript:void(0)" title="了解更多关于图片上传">了解更多...</a>
              </h3>
              <div class="pref-row">
                <label class="pref-label">上传服务</label>
                <div class="pref-control">
                  <select v-model="prefs.imageUploadService">
                    <option v-for="o in uploadServiceOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                  </select>
                </div>
              </div>
            </div>
          </section>

          <!-- 智能助手 -->
          <section v-else-if="active === 'assistant'" class="pref-section">
            <h2>智能助手</h2>

            <div class="pref-row">
              <div class="pref-control full">
                <label class="pref-check">
                  <input type="checkbox" v-model="prefs.aiEnabled" />
                  <span>启用智能助手</span>
                </label>
              </div>
            </div>

            <div class="pref-group ai-group">
              <h3>AI 模型</h3>
              <p class="ai-hint">
                点击「选用」设为当前模型（单选）。接口地址填 OpenAI 兼容的 base URL，例如 DeepSeek 为
                https://api.deepseek.com/v1；本地 Ollama 可填 http://localhost:11434/v1。
              </p>

              <div class="ai-table-wrap">
                <table class="ai-table">
                  <colgroup>
                    <col style="width: 52px" />
                    <col style="width: 20%" />
                    <col style="width: 30%" />
                    <col style="width: 18%" />
                    <col style="width: 22%" />
                    <col style="width: 56px" />
                  </colgroup>
                  <thead>
                    <tr>
                      <th>选用</th>
                      <th>名称</th>
                      <th>接口地址 (base URL)</th>
                      <th>模型 ID</th>
                      <th>API Key</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="m in prefs.aiModels" :key="m.id" :class="{ 'ai-selected': prefs.aiActiveModelId === m.id }">
                      <td class="ai-center">
                        <input
                          type="radio"
                          name="ai-active-model"
                          :checked="prefs.aiActiveModelId === m.id"
                          title="选用此模型"
                          @change="selectAiModel(m.id)"
                        />
                      </td>
                      <td><input v-model="m.name" class="ai-cell-input" type="text" placeholder="例如 DeepSeek" /></td>
                      <td><input v-model="m.baseUrl" class="ai-cell-input" type="text" placeholder="https://api.deepseek.com/v1" /></td>
                      <td><input v-model="m.modelId" class="ai-cell-input" type="text" placeholder="deepseek-chat" /></td>
                      <td>
                        <div class="ai-key-cell">
                          <input
                            v-model="m.apiKey"
                            class="ai-cell-input"
                            :type="showKeyIds.has(m.id) ? 'text' : 'password'"
                            placeholder="本地模型可留空"
                            autocomplete="off"
                          />
                          <button
                            class="ai-key-toggle"
                            type="button"
                            :title="showKeyIds.has(m.id) ? '隐藏' : '显示'"
                            @click="toggleKeyVisibility(m.id)"
                          >{{ showKeyIds.has(m.id) ? '隐' : '显' }}</button>
                        </div>
                      </td>
                      <td class="ai-center">
                        <button class="ai-del-btn" type="button" title="删除模型" @click="removeAiModel(m.id)">×</button>
                      </td>
                    </tr>
                    <tr v-if="!prefs.aiModels.length">
                      <td colspan="6" class="ai-empty">还没有 AI 模型，点击下方「添加模型」开始。</td>
                    </tr>
                  </tbody>
                </table>
              </div>

              <div class="ai-actions">
                <button class="pref-btn ai-add-btn" type="button" @click="addAiModel">+ 添加模型</button>
                <span class="ai-count">共 {{ prefs.aiModels.length }} 个</span>
              </div>
              <p class="pref-hint inline">API Key 保存在本机偏好设置中；后续接入模型调用时建议改由系统钥匙串保管。</p>
            </div>
          </section>

          <!-- 导出 -->
          <section v-else-if="active === 'export'" class="pref-section">
            <h2>导出</h2>
            <div class="export-layout">
              <aside class="export-types">
                <div class="export-types-title">导出类型</div>
                <button
                  type="button"
                  class="export-type-btn"
                  :class="{ active: exportType === 'pdf' }"
                  @click="exportType = 'pdf'"
                >PDF</button>
                <button
                  type="button"
                  class="export-type-btn"
                  :class="{ active: exportType === 'html' }"
                  @click="exportType = 'html'"
                >HTML</button>
              </aside>

              <div class="export-panel">
                <template v-if="exportType === 'pdf'">
                  <h3>PDF 设置</h3>
                  <div class="pref-row">
                    <label class="pref-label">页面大小</label>
                    <div class="pref-control">
                      <select v-model="prefs.pdfPageSize">
                        <option v-for="o in pdfPageSizeOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                      </select>
                    </div>
                  </div>
                  <div class="pref-row">
                    <label class="pref-label">页边距</label>
                    <div class="pref-control">
                      <select v-model="prefs.pdfMargin">
                        <option v-for="o in pdfMarginOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                      </select>
                    </div>
                  </div>
                  <div class="pref-row">
                    <label class="pref-label">生成方式</label>
                    <div class="pref-control">
                      <label class="pref-check">
                        <input type="checkbox" v-model="prefs.pdfUseBrowserPrint" />
                        <span>使用浏览器打印（矢量 PDF，体积小、文字可选中）</span>
                      </label>
                    </div>
                  </div>
                  <div class="pref-row">
                    <label class="pref-label">清晰度</label>
                    <div class="pref-control">
                      <select v-model="prefs.pdfScale" :disabled="prefs.pdfUseBrowserPrint">
                        <option v-for="o in pdfScaleOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                      </select>
                    </div>
                  </div>
                  <div class="pref-row">
                    <label class="pref-label">图片质量</label>
                    <div class="pref-control">
                      <select v-model="prefs.pdfJpegQuality" :disabled="prefs.pdfUseBrowserPrint">
                        <option v-for="o in pdfQualityOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                      </select>
                    </div>
                  </div>
                  <p v-if="prefs.pdfUseBrowserPrint" class="pref-hint inline">「使用浏览器打印」由 WebView2 原生打印生成矢量 PDF：文字可选中、可搜索，文件体积通常远小于位图方式；页面大小与页边距仍然生效，清晰度与图片质量不适用。更改在下次导出 PDF 时生效。</p>
                  <p v-else class="pref-hint inline">清晰度与图片质量越高，PDF 越清晰，文件体积和导出时的内存占用也越大；更改在下次导出 PDF 时生效。</p>
                </template>

                <template v-else>
                  <h3>HTML 设置</h3>
                  <div class="pref-row">
                    <label class="pref-label">样式</label>
                    <div class="pref-control">
                      <label class="pref-check">
                        <input type="checkbox" v-model="prefs.htmlSelfContained" />
                        <span>内嵌样式（导出自包含的 HTML，可脱离应用直接查看）</span>
                      </label>
                    </div>
                  </div>
                  <div class="pref-row">
                    <label class="pref-label">正文字号</label>
                    <div class="pref-control">
                      <select v-model="prefs.htmlFontSize" :disabled="!prefs.htmlSelfContained">
                        <option v-for="o in htmlFontSizeOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                      </select>
                    </div>
                  </div>
                  <div class="pref-row">
                    <label class="pref-label">文档标题</label>
                    <div class="pref-control">
                      <label class="pref-check">
                        <input type="checkbox" v-model="prefs.htmlIncludeTitle" />
                        <span>在正文顶部插入当前文档标题</span>
                      </label>
                    </div>
                  </div>
                  <p class="pref-hint inline">关闭「内嵌样式」后只导出正文的 HTML 片段，适合粘贴到已有样式的网页或内容管理系统；更改在下次导出 HTML 时生效。</p>
                </template>
              </div>
            </div>
          </section>

          <!-- 其他占位分类 -->
          <section v-else class="pref-section">
            <h2>{{ sections.find(s => s.key === active)?.label }}</h2>
            <p class="pref-hint">此分类的设置项即将推出。</p>
          </section>

          <div class="pref-footer">
            <button class="pref-btn subtle" @click="emit('reset')">恢复默认设置</button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pref-overlay {
  position: fixed;
  inset: 0;
  z-index: 3000;
  display: grid;
  place-items: center;
  background: rgba(0, 0, 0, 0.35);
}
.pref-dialog {
  width: 900px;
  max-width: 94vw;
  height: 620px;
  max-height: 92vh;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: var(--shadow);
  overflow: hidden;
}
.pref-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 44px;
  padding: 0 18px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.pref-title { font-size: 14px; font-weight: 600; }
.pref-close {
  border: 0;
  background: transparent;
  color: var(--text-soft);
  font-size: 20px;
  cursor: pointer;
  line-height: 1;
}
.pref-close:hover { color: var(--text); }

.pref-body { flex: 1; display: flex; min-height: 0; }
.pref-nav {
  width: 150px;
  flex-shrink: 0;
  background: var(--bg-soft);
  border-right: 1px solid var(--border);
  padding: 12px 0;
  overflow-y: auto;
}
.pref-nav button {
  display: block;
  width: calc(100% - 20px);
  margin: 2px 10px;
  padding: 8px 12px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--text-soft);
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.pref-nav button:hover { background: var(--accent-soft); }
.pref-nav button.active { background: var(--accent); color: #fff; }

.pref-content { flex: 1; padding: 24px 36px; overflow-y: auto; }
.pref-section h2 { margin: 0 0 24px; font-size: 20px; font-weight: 600; }
.pref-group { margin-top: 28px; }
.pref-group h3 { margin: 0 0 14px; font-size: 13px; font-weight: 600; color: var(--text); }

.pref-row {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-bottom: 16px;
  font-size: 13px;
}
.pref-row.indent { margin-bottom: 12px; }
.pref-label { width: 180px; flex-shrink: 0; color: var(--text); }
.pref-control { flex: 1; display: flex; align-items: center; gap: 8px; }
.pref-control.full { flex-direction: column; align-items: flex-start; gap: 10px; }

.pref-control select {
  min-width: 220px;
  max-width: 320px;
  padding: 6px 10px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  outline: none;
}
.pref-control select:focus { border-color: var(--accent); }

.pref-check { display: inline-flex; align-items: center; gap: 7px; cursor: pointer; color: var(--text); }
.pref-check input { accent-color: var(--accent); cursor: pointer; }

.pref-btn {
  padding: 6px 12px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg-soft);
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
}
.pref-btn:hover { border-color: var(--accent); color: var(--accent); }
.pref-btn.subtle { background: transparent; }

.pref-hint { margin-top: 20px; font-size: 13px; color: var(--text-soft); }
.pref-hint.inline { margin: 0; font-size: 12px; color: var(--text-soft); line-height: 1.6; }
.pref-footer { margin-top: 32px; padding-top: 16px; border-top: 1px solid var(--border); }

/* 图像页 */
.image-group h3 { display: flex; align-items: center; gap: 12px; }
.pref-more { font-size: 12px; font-weight: 400; color: var(--accent); text-decoration: underline; cursor: pointer; }
.image-action-select { margin-bottom: 10px; }
.image-path-row { display: flex; align-items: center; gap: 6px; width: 100%; max-width: 460px; margin-bottom: 8px; }
.image-path-input {
  flex: 1;
  min-width: 0;
  padding: 6px 10px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  outline: none;
}
.image-path-input:focus { border-color: var(--accent); }
.image-path-input:disabled { opacity: 0.55; cursor: not-allowed; }
.pref-icon-btn {
  flex-shrink: 0;
  width: 30px;
  height: 30px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg-soft);
  color: var(--text);
  font-size: 14px;
  cursor: pointer;
}
.pref-icon-btn:hover { border-color: var(--accent); }
.pref-checks { display: flex; flex-direction: column; align-items: flex-start; gap: 10px; margin-top: 12px; }
.pref-checks.with-help { margin-top: 0; }
.pref-check-line { display: flex; align-items: center; gap: 12px; }
.pref-help {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border: 1px solid var(--text-soft);
  border-radius: 50%;
  font-size: 11px;
  color: var(--text-soft);
  cursor: help;
}

/* 导出页：左侧导出类型 + 右侧具体设置 */
.export-layout { display: flex; align-items: flex-start; gap: 20px; }
.export-types {
  width: 150px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-soft);
}
.export-types-title { margin-bottom: 2px; font-size: 13px; font-weight: 600; color: var(--text); }
.export-type-btn {
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  text-align: center;
  cursor: pointer;
}
.export-type-btn:hover { border-color: var(--accent); color: var(--accent); }
.export-type-btn.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
.export-panel {
  flex: 1;
  min-width: 0;
  min-height: 320px;
  padding: 16px 18px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
}
.export-panel h3 { margin: 0 0 16px; font-size: 14px; font-weight: 600; }
.export-panel .pref-row { gap: 12px; margin-bottom: 14px; }
.export-panel .pref-label { width: 96px; }
.export-panel .pref-control select { min-width: 0; width: 100%; max-width: 320px; }
.export-panel .pref-control select:disabled { opacity: 0.55; cursor: not-allowed; }

/* 智能助手 */
.ai-group h3 { margin-bottom: 8px; }
.ai-hint { margin: 0 0 14px; font-size: 12px; color: var(--text-soft); line-height: 1.7; }
.ai-table-wrap { border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
.ai-table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 12px; }
.ai-table th, .ai-table td {
  padding: 6px 8px;
  border-bottom: 1px solid var(--border);
  text-align: left;
  vertical-align: middle;
  overflow: hidden;
}
.ai-table thead th { background: var(--bg-soft); color: var(--text-soft); font-weight: 500; }
.ai-table tbody tr:last-child td { border-bottom: 0; }
.ai-table tbody tr.ai-selected { background: var(--accent-soft); }
.ai-center { text-align: center !important; }
.ai-center input[type='radio'] { accent-color: var(--accent); cursor: pointer; }
.ai-cell-input {
  width: 100%;
  min-width: 0;
  padding: 4px 6px;
  border: 1px solid transparent;
  border-radius: 4px;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  outline: none;
}
.ai-cell-input:hover { border-color: var(--border); }
.ai-cell-input:focus { border-color: var(--accent); background: var(--bg); }
.ai-cell-input::placeholder { color: var(--text-soft); opacity: 0.7; }
.ai-key-cell { display: flex; align-items: center; gap: 2px; }
.ai-key-toggle {
  flex-shrink: 0;
  border: 0;
  background: transparent;
  color: var(--text-soft);
  font-size: 11px;
  cursor: pointer;
  padding: 2px;
}
.ai-key-toggle:hover { color: var(--accent); }
.ai-del-btn {
  border: 0;
  background: transparent;
  color: var(--text-soft);
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  padding: 2px 6px;
}
.ai-del-btn:hover { color: var(--status-danger, var(--accent)); }
.ai-empty { padding: 26px 8px !important; text-align: center !important; color: var(--text-soft); }
.ai-actions { display: flex; align-items: center; gap: 12px; margin-top: 14px; }
.ai-add-btn { color: var(--accent); border-color: var(--accent); background: var(--accent-soft); }
.ai-count { font-size: 12px; color: var(--text-soft); }
</style>
