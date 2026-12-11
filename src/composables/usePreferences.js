import { reactive, watch } from 'vue'

const STORAGE_KEY = 'miao-typora:preferences'

// 所有偏好项的默认值
export const DEFAULT_PREFERENCES = {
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
  // 通用
  showLineNumbers: false,
  spellCheck: false
}

function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_PREFERENCES }
    return { ...DEFAULT_PREFERENCES, ...JSON.parse(raw) }
  } catch (_) {
    return { ...DEFAULT_PREFERENCES }
  }
}

// 模块级单例：所有组件共享同一份偏好状态
const prefs = reactive(load())

watch(
  prefs,
  (value) => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(value))
    } catch (_) { /* 忽略存储失败 */ }
  },
  { deep: true }
)

export function usePreferences() {
  function resetAll() {
    Object.assign(prefs, DEFAULT_PREFERENCES)
  }
  return { prefs, resetAll }
}
