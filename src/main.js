/**
 * 应用入口：创建 Vue 实例并挂载到 index.html 的 #app 节点。
 *
 * 依赖装入顺序说明：
 *  1. 不注册 Element Plus 全量插件：项目只用到命令式的 ElMessage / ElMessageBox
 *     （在 useEditor.js 中显式按需引入），模板中没有 <el-*> 组件。
 *     全量引入会让主包多出约 1MB，因此这里只引入这两个组件及其依赖的样式。
 *  2. 先加载 Element Plus 的基础 CSS 变量（base），再加载 dark/css-vars.css：
 *     后者只定义暗色变量，真正的暗色切换由根元素上的 .dark 类驱动
 *     （见 useEditor.js 中 watch(theme)），因此两个样式文件都要引入。
 *  3. 最后加载项目自定义样式 main.css，保证其对第三方组件外观的覆盖优先级最高。
 */
import { createApp } from 'vue'
import 'element-plus/theme-chalk/base.css'
import 'element-plus/es/components/message/style/css'
import 'element-plus/es/components/message-box/style/css'
import 'element-plus/theme-chalk/dark/css-vars.css'
import './styles/main.css'
import App from './App.vue'

// 整个应用只有一个根组件 App，所有全局状态由 App 内的 useEditor() / usePreferences() 提供
const app = createApp(App)

app.mount('#app')
