/**
 * 偏好设置模块（全局单例）。
 *
 * 设计要点：
 *  - prefs 定义在模块作用域，因此无论多少个组件调用 usePreferences()，
 *    拿到的都是同一个 reactive 对象，实现跨组件共享。
 *  - 采用「默认值 + localStorage 覆盖」的合并策略加载：既兼容旧版本新增的配置项，
 *    也能容忍损坏的本地数据（解析失败时整体回退到默认值）。
 *  - 通过 deep watch 把任意层级的修改自动持久化，调用方无需手动保存。
 *  - AI 模型的 apiKey 不写入 localStorage（渲染层存储会明文落盘），
 *    而是通过后端命令存入系统凭据库（Windows 凭据管理器等）；
 *    内存中的 prefs.aiModels[].apiKey 仍照常读写，调用方无感知。
 */
import { reactive, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'

const STORAGE_KEY = 'miao-typora:preferences'

// 所有偏好项的默认值
export const DEFAULT_PREFERENCES = {
  // 通用 / 常规
  tabMode: false,                    // 标签页模式：同窗口内用标签页打开多个文件
  // 文件
  startupDesktop: 'open-restore',   // 启动桌面：打开并恢复 / 打开空白窗口
  outlineCollapsible: true,          // 允许折叠标题并展示相应的大纲视图
  defaultFileType: 'Markdown (.md)', // 默认文件类型 / 扩展名
  autoSave: false,                   // 自动保存
  autoSaveOnSwitch: false,           // 切换文件时自动保存对上个文件的更改
  rememberHistory: true,             // 记住历史文件和文件夹
  insertFileAction: 'open-typora',   // 当插入文件时
  insertMdAction: 'open-typora',     // 当插入 Markdown 文件时
  dropFileAction: 'write-file',      // 当拖入其他类型的文件
  // 图像
  imageInsertAction: 'copy-to-path', // 插入图片时：copy-to-path / no-copy / upload
  imagePath: '/image',               // 图片保存目标路径
  imageApplyLocal: true,             // 对本地位置的图片应用上述规则
  imageApplyRemote: false,           // 对网络位置的图片应用上述规则
  imageYamlUpload: false,            // 允许根据 YAML 设置自动上传图片
  imagePreferRelative: false,        // 优先使用相对路径
  imagePrefixSlash: false,           // 为相对路径添加 /
  imageEscapeUrl: false,             // 插入时自动转义图片 URL
  imageUploadService: 'none',        // 上传服务
  // 智能助手
  aiEnabled: false,                  // 启用智能助手
  aiModels: [],                      // AI 模型列表：[{ id, name, baseUrl, modelId, apiKey }]
  aiActiveModelId: '',               // 当前选用的模型 id（单选）
  // 通用
  showLineNumbers: false,
  spellCheck: false,
  // 导出 - PDF
  pdfPageSize: 'a4',                 // 纸张：a4 / a3 / letter
  pdfMargin: 36,                     // 页边距（pt）
  pdfUseBrowserPrint: false,         // 使用浏览器打印：开启后走 WebView2 原生矢量 PDF（体积小、文字可选中）
  pdfScale: 1.5,                     // 渲染倍率（约 108 DPI）
  pdfJpegQuality: 0.85,              // 每页 JPEG 质量（0-1）
  // 导出 - HTML
  htmlSelfContained: true,           // 内嵌样式（自包含 HTML）
  htmlIncludeTitle: false,           // 正文顶部插入文档标题
  htmlFontSize: 16                   // 正文字号（px）
}

function hasTauri() {
  return typeof window !== 'undefined' && !!window.__TAURI_INTERNALS__
}

function invokeSecret(cmd, args) {
  return invoke(cmd, args)
}

/** 序列化偏好用于 localStorage：剔除 apiKey，密钥只进系统凭据库。 */
function serializePrefs(value) {
  return JSON.stringify({
    ...value,
    aiModels: (value.aiModels || []).map(({ apiKey, ...rest }) => rest)
  })
}

/**
 * 从 localStorage 读取偏好并与默认值合并。
 * 展开顺序很关键：DEFAULT 在前、存储值在后，确保新增的默认项存在且用户已改过的值优先。
 */
function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_PREFERENCES }
    const merged = { ...DEFAULT_PREFERENCES, ...JSON.parse(raw) }
    if (!Array.isArray(merged.aiModels)) merged.aiModels = []
    return merged
  } catch (_) {
    // JSON 损坏 / 隐私模式禁用存储时静默回退，避免整个应用启动失败
    return { ...DEFAULT_PREFERENCES, aiModels: [] }
  }
}

// 模块级单例：所有组件共享同一份偏好状态
const prefs = reactive(load())

// 已与凭据库同步过的密钥快照：modelId -> apiKey，用来跳过无变化的写入
const syncedKeys = new Map()
// 启动时从凭据库读取失败的模型：其凭据库现状未知，空 Key 时不贸然删除已有凭据
const unknownKeyIds = new Set()
let keySyncTimer = null
// 启动密钥初始化（迁移 + 恢复）的 Promise：同步与生成都要等它完成，
// 避免内存中的 apiKey 还是空串时被当成「用户清空」而误删凭据库里的 Key。
let keysReady = Promise.resolve()
// 重置偏好时若要求保留凭据库内容，下一次 syncKeys 跳过对已移除模型凭据的删除
let keepOrphanSecrets = false

/** 把当前 prefs.aiModels 中的 apiKey 增量同步到系统凭据库（防抖，避免每个按键都 invoke）。 */
function scheduleKeySync() {
  if (!hasTauri()) return
  if (keySyncTimer) clearTimeout(keySyncTimer)
  keySyncTimer = setTimeout(() => {
    keySyncTimer = null
    void syncKeys()
  }, 400)
}

async function syncKeys() {
  await keysReady
  const models = prefs.aiModels || []
  const skipOrphans = keepOrphanSecrets
  keepOrphanSecrets = false
  // 删除已被移除模型的凭据
  for (const id of [...syncedKeys.keys()]) {
    if (!models.some((m) => m.id === id)) {
      syncedKeys.delete(id)
      unknownKeyIds.delete(id)
      if (skipOrphans) continue
      try {
        await invokeSecret('secret_delete', { account: id })
      } catch (_) { /* 凭据库不可用时忽略 */ }
    }
  }
  for (const model of models) {
    const key = model.apiKey || ''
    if (syncedKeys.has(model.id) && syncedKeys.get(model.id) === key) continue
    // 启动时未能确认凭据库现状的模型：空 Key 不能当作「删除」，跳过等待下次读取
    if (!key && unknownKeyIds.has(model.id)) continue
    try {
      if (key) await invokeSecret('secret_set', { account: model.id, value: key })
      else await invokeSecret('secret_delete', { account: model.id })
      syncedKeys.set(model.id, key)
      unknownKeyIds.delete(model.id)
    } catch (error) {
      // 凭据库不可用（或浏览器预览模式）：密钥只保留在当前会话内存，不回退明文存储
      console.warn('[preferences] 同步 API Key 到系统凭据库失败:', error)
    }
  }
}

/**
 * 启动时初始化密钥：
 *  1. 旧版本把 apiKey 明文存在 localStorage，这里迁移到系统凭据库；
 *  2. 从凭据库恢复当前会话需要的 apiKey；
 *  3. 重写 localStorage，抹掉历史残留的明文密钥。
 */
async function initKeys() {
  let rewrite = false
  // 1) 迁移旧版 localStorage 中残留的明文 apiKey
  for (const model of prefs.aiModels) {
    if (!model.apiKey) continue
    const key = model.apiKey
    rewrite = true
    try {
      await invokeSecret('secret_set', { account: model.id, value: key })
      syncedKeys.set(model.id, key)
    } catch (error) {
      // 凭据库不可用：保留内存值，但仍从 localStorage 抹除
      unknownKeyIds.add(model.id)
      console.warn('[preferences] 迁移 API Key 到系统凭据库失败:', error)
    }
  }
  // 2) 恢复未在内存中的密钥
  for (const model of prefs.aiModels) {
    if (model.apiKey) continue
    try {
      const value = await invokeSecret('secret_get', { account: model.id })
      if (value) {
        model.apiKey = value
        syncedKeys.set(model.id, value)
      } else {
        syncedKeys.set(model.id, '')
      }
    } catch (error) {
      unknownKeyIds.add(model.id)
      console.warn('[preferences] 从系统凭据库读取 API Key 失败:', error)
    }
  }
  // 3) 重写 localStorage（不含 apiKey）
  if (rewrite || prefs.aiModels.length) {
    try {
      localStorage.setItem(STORAGE_KEY, serializePrefs(prefs))
    } catch (_) { /* 忽略存储失败 */ }
  }
}

// deep watch：偏好是扁平对象，但未来若嵌套也能覆盖；每次改动即写回磁盘。
// 用 Object.assign 原地赋值而非重新赋值 prefs，是为了不破坏已持有该对象引用的组件。
watch(
  prefs,
  (value) => {
    try {
      localStorage.setItem(STORAGE_KEY, serializePrefs(value))
    } catch (_) { /* 忽略存储失败（配额已满 / 隐私模式） */ }
    scheduleKeySync()
  },
  { deep: true }
)

if (hasTauri()) {
  keysReady = initKeys().catch((error) => {
    console.warn('[preferences] 初始化 API Key 失败:', error)
  })
}

/** 供 AI 调用前等待：确保启动时的密钥迁移/恢复已完成，避免发送空 Key。 */
export function whenKeysReady() {
  return keysReady
}

export function usePreferences() {
  /**
   * 恢复默认：原地写回默认值对象，触发上面的 watch 自动持久化。
   * 深拷贝一份，避免列表项（如 aiModels）被原地增删时污染 DEFAULT_PREFERENCES。
   * 默认保留系统凭据库中的 API Key（删除后不可恢复），只有调用方在用户明确确认后
   * 才传 clearSecrets: true 一并清理。
   */
  async function resetAll({ clearSecrets = false } = {}) {
    await keysReady
    if (!clearSecrets) keepOrphanSecrets = true
    Object.assign(prefs, JSON.parse(JSON.stringify(DEFAULT_PREFERENCES)))
    if (clearSecrets) {
      if (keySyncTimer) {
        clearTimeout(keySyncTimer)
        keySyncTimer = null
      }
      await syncKeys()
    }
  }
  return { prefs, resetAll }
}
