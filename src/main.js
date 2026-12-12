/**
 * 应用入口：创建 Vue 实例并挂载到 index.html 的 #app 节点。
 *
 * 依赖装入顺序说明：
 *  1. element-plus 全局注册：项目内大量使用 ElMessage / ElMessageBox 的命令式 API，
 *     同时 unplugin-vue-components 会在编译期按需引入组件，二者并不冲突。
 *  2. 先加载 Element Plus 的亮色基础样式，再加载 dark/css-vars.css：
 *     后者只定义 CSS 变量（--el-color-* 等），真正的暗色切换由根元素上的
 *     .dark 类驱动（见 useEditor.js 中 watch(theme)），因此两个样式文件都要引入。
 *  3. 最后加载项目自定义样式 main.css，保证其对第三方组件外观的覆盖优先级最高。
 */
import { createApp } from 'vue'
import ElementPlus from 'element-plus'
import 'element-plus/dist/index.css'
import 'element-plus/theme-chalk/dark/css-vars.css'
import './styles/main.css'
import App from './App.vue'

// 整个应用只有一个根组件 App，所有全局状态由 App 内的 useEditor() / usePreferences() 提供
const app = createApp(App)

app.use(ElementPlus)
app.mount('#app')
