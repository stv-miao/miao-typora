/**
 * 偏好设置模块（全局单例）。
 *
 * 设计要点：
 *  - prefs 定义在模块作用域，因此无论多少个组件调用 usePreferences()，
 *    拿到的都是同一个 reactive 对象，实现跨组件共享。
 *  - 采用「默认值 + localStorage 覆盖」的合并策略加载：既兼容旧版本新增的配置项，
 *    也能容忍损坏的本地数据（解析失败时整体回退到默认值）。
 *  - 通过 deep watch 把任意层级的修改自动持久化，调用方无需手动保存。
 */
import { reactive, watch } from 'vue'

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
  spellCheck: false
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

// deep watch：偏好是扁平对象，但未来若嵌套也能覆盖；每次改动即写回磁盘。
// 用 Object.assign 原地赋值而非重新赋值 prefs，是为了不破坏已持有该对象引用的组件。
watch(
  prefs,
  (value) => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(value))
    } catch (_) { /* 忽略存储失败（配额已满 / 隐私模式） */ }
  },
  { deep: true }
)

export function usePreferences() {
  // 恢复默认：原地写回默认值对象，触发上面的 watch 自动持久化。
  // 深拷贝一份，避免列表项（如 aiModels）被原地增删时污染 DEFAULT_PREFERENCES。
  function resetAll() {
    Object.assign(prefs, JSON.parse(JSON.stringify(DEFAULT_PREFERENCES)))
  }
  return { prefs, resetAll }
}
