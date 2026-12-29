<script setup>
/**
 * 帮助弹窗：两个 Tab —— 快捷键速查表与「关于」页。
 * 数据（groups / features）全部静态声明，组件本身无状态逻辑。
 * 关于页里的版本号由 scripts/sync-version.mjs 在构建时自动同步 package.json 的版本，
 * 手动改版本时不要直接编辑这里。
 */
defineProps({
  visible: { type: Boolean, default: false },
  tab: { type: String, default: 'shortcuts' }
})

import appIcon from '../assets/logo-icon.svg'

const emit = defineEmits(['close'])

const groups = [
  {
    title: '文件',
    items: [
      ['新建文档', 'Ctrl + N'],
      ['打开文件', 'Ctrl + O'],
      ['保存', 'Ctrl + S'],
      ['另存为', 'Ctrl + Shift + S'],
      ['偏好设置', 'Ctrl + ,'],
      ['关闭窗口', 'Ctrl + W']
    ]
  },
  {
    title: '编辑',
    items: [
      ['撤销 / 重做', 'Ctrl + Z / Ctrl + Y'],
      ['剪切 / 复制 / 粘贴', 'Ctrl + X / C / V'],
      ['复制为 Markdown', 'Ctrl + Shift + C'],
      ['粘贴为纯文本', 'Ctrl + Shift + V'],
      ['全选', 'Ctrl + A'],
      ['选择当前行', 'Ctrl + L'],
      ['选择单词', 'Ctrl + D'],
      ['删除单词', 'Ctrl + Shift + D'],
      ['删除当前行', 'Ctrl + Shift + Backspace'],
      ['跳到文档开头 / 末尾', 'Ctrl + Home / End'],
      ['新段落 / 新行', 'Enter / Shift + Enter'],
      ['查找', 'Ctrl + F'],
      ['查找下一个', 'F3 / Enter'],
      ['查找上一个', 'Shift + F3 / Shift + Enter'],
      ['替换', 'Ctrl + H']
    ]
  },
  {
    title: '段落',
    items: [
      ['正文段落', 'Ctrl + 0'],
      ['一 ~ 六级标题（同级再按取消）', 'Ctrl + 1 ~ 6'],
      ['提升 / 降低标题级别', 'Ctrl + = / Ctrl + -'],
      ['无序列表', 'Ctrl + Shift + ]'],
      ['有序列表', 'Ctrl + Shift + ['],
      ['引用', 'Ctrl + Shift + Q'],
      ['代码块', 'Ctrl + Shift + K'],
      ['表格', 'Ctrl + T'],
      ['列表缩进 / 减少缩进', 'Ctrl + [ / Ctrl + ]']
    ]
  },
  {
    title: '行内格式',
    items: [
      ['加粗 / 斜体', 'Ctrl + B / Ctrl + I'],
      ['下划线', 'Ctrl + U'],
      ['删除线', 'Alt + Shift + 5'],
      ['行内代码', 'Ctrl + Shift + `'],
      ['链接', 'Ctrl + K'],
      ['图片', 'Ctrl + Shift + I'],
      ['清除格式', 'Ctrl + \\']
    ]
  },
  {
    title: '视图',
    items: [
      ['切换侧边栏', 'Ctrl + Shift + L'],
      ['大纲', 'Ctrl + Shift + 1'],
      ['文件树', 'Ctrl + Shift + 3'],
      ['源码模式', 'Ctrl + /'],
      ['专注模式', 'F8 / Ctrl + Shift + 2'],
      ['打字机模式', 'F9'],
      ['全屏', 'F11'],
      ['实际大小', 'Ctrl + Shift + 0'],
      ['放大 / 缩小', 'Ctrl + Shift + = / Ctrl + Shift + -']
    ]
  }
]

const features = [
  '块级所见即所得编辑：标题、列表、代码块、表格与任务列表均可直接编辑。',
  '大纲与正文联动：滚动时高亮当前标题，折叠父级自动回退到可见祖先。',
  '查找替换：即时定位到命中行，长代码块也能精确对齐。',
  '跨段落连续选择：支持复制、剪切与删除选中的多块内容。',
  '完整对齐 Typora 风格快捷键，并提供亮色 / 暗色主题。',
  '基于 Tauri 的本地文件系统访问，文档保存在本机，无需云端。'
]
</script>

<template>
  <div v-if="visible" class="overlay" @click.self="emit('close')">
    <div class="dialog" :class="{ 'dialog-about': tab === 'about' }">
      <div class="dialog-head">
        <h2 class="dialog-title">{{ tab === 'about' ? '关于 miaoTypora' : '快捷键' }}</h2>
        <button class="close" title="关闭" @click="emit('close')">×</button>
      </div>

      <div v-if="tab === 'shortcuts'" class="content">
        <section v-for="group in groups" :key="group.title" class="group">
          <h3>{{ group.title }}</h3>
          <div v-for="(item, index) in group.items" :key="index" class="row">
            <span>{{ item[0] }}</span>
            <kbd>{{ item[1] }}</kbd>
          </div>
        </section>
      </div>

      <div v-else class="content about">
        <div class="about-hero">
          <img :src="appIcon" alt="miaoTypora" class="about-logo" />
          <div>
            <h2 class="about-name">miaoTypora</h2>
            <p class="about-tagline">轻量、专注的本地 Markdown 写作工具</p>
          </div>
        </div>
        <p class="about-desc">
          miaoTypora 基于 Tauri 2 与 Vue 3 构建，采用单栏块级所见即所得编辑模型，在保留 Markdown
          纯文本可移植性的同时，提供接近 Typora 的流畅写作体验。所有文档均保存在本地，不依赖云端服务。
        </p>
        <h3 class="about-section-title">主要功能</h3>
        <ul class="feature-list">
          <li v-for="(feature, index) in features" :key="index">{{ feature }}</li>
        </ul>
        <div class="about-meta">
          <span>起舞弄清影，何似在人间</span>
          <span>版本 2.4.0</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: grid;
  place-items: center;
  background: rgba(0, 0, 0, 0.4);
}
.dialog {
  width: 560px;
  max-width: 90vw;
  max-height: 80vh;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 10px;
  box-shadow: var(--shadow);
  overflow: hidden;
}
.dialog-about { width: 480px; }
.dialog-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 18px;
  border-bottom: 1px solid var(--border);
}
.dialog-title { margin: 0; font-size: 15px; font-weight: 600; }
.close {
  border: 0;
  background: transparent;
  color: var(--text-soft);
  font-size: 20px;
  cursor: pointer;
  padding: 0 5px;
}
.close:hover { color: var(--text); }
.content { padding: 10px 20px 24px; overflow-y: auto; }
.group { margin-top: 16px; }
.group h3 {
  margin: 0 0 8px;
  font-size: 12px;
  color: var(--accent);
  text-transform: uppercase;
  letter-spacing: 0.5px;
}
.row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 6px 0;
  border-bottom: 1px solid var(--border);
  font-size: 13px;
}
.row kbd {
  padding: 2px 7px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-soft);
  color: var(--text-soft);
  font-family: inherit;
  font-size: 11px;
}
.about { padding: 26px 28px 28px; }
.about-hero { display: flex; align-items: center; gap: 14px; }
.about-logo {
  width: 48px;
  height: 48px;
  flex: 0 0 48px;
  display: block;
  object-fit: cover;
  border-radius: 11px;
  border: 1px solid var(--border);
}
.about-name { margin: 0; font-size: 20px; }
.about-tagline { margin: 4px 0 0; font-size: 12px; color: var(--text-soft); }
.about-desc { margin: 20px 0 0; font-size: 13px; line-height: 1.9; color: var(--text-soft); }
.about-section-title {
  margin: 22px 0 10px;
  font-size: 12px;
  color: var(--accent);
  text-transform: uppercase;
  letter-spacing: 0.5px;
}
.feature-list { margin: 0; padding-left: 18px; }
.feature-list li { margin: 6px 0; font-size: 13px; line-height: 1.7; color: var(--text-soft); }
.about-meta {
  display: flex;
  justify-content: space-between;
  margin-top: 24px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
  font-size: 11px;
  opacity: 0.7;
}
</style>
