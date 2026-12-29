/**
 * 块模型与 Markdown 渲染核心。
 *
 * 整个编辑器的数据模型只有一种结构：Block = { id, type, source }。
 * 一篇文档 = Block[]，通过 serializeBlocks 落成 Markdown 文本，再通过 parseBlocks 还原。
 * 本模块负责三类事情：
 *   1. 文本 <-> 块 的双向转换（parseBlocks / serializeBlocks）；
 *   2. Markdown -> HTML 的渲染（markdown-it + highlight.js），含下载/导出两种变体；
 *   3. 「可见文本」与「Markdown 源文本」之间的偏移换算，供光标定位与跨块选区使用。
 *
 * 之所以不直接用 contenteditable 整篇编辑，是因为块模型能让每个段落/代码块/表格
 * 各自维护编辑态，避免整篇 DOM 重排导致的光标跳动，同时保留 Markdown 纯文本可移植性。
 */
import MarkdownIt from 'markdown-it'
// 【内存优化】不用 highlight.js/lib/common —— 它会在启动时把约 37 种语言的
// grammar 全部注册进 JS 堆常驻，而本编辑器只用 CODE_LANGUAGES 白名单里的那一批。
// 改为 core + 按需注册：常驻对象更少，主 chunk 更小，首屏解析峰值更低。
import hljs from 'highlight.js/lib/core'
import plaintext from 'highlight.js/lib/languages/plaintext'
import css from 'highlight.js/lib/languages/css'
import scss from 'highlight.js/lib/languages/scss'
import less from 'highlight.js/lib/languages/less'
import xml from 'highlight.js/lib/languages/xml'
import json from 'highlight.js/lib/languages/json'
import javascript from 'highlight.js/lib/languages/javascript'
import typescript from 'highlight.js/lib/languages/typescript'
import python from 'highlight.js/lib/languages/python'
import java from 'highlight.js/lib/languages/java'
import c from 'highlight.js/lib/languages/c'
import cpp from 'highlight.js/lib/languages/cpp'
import csharp from 'highlight.js/lib/languages/csharp'
import go from 'highlight.js/lib/languages/go'
import rust from 'highlight.js/lib/languages/rust'
import php from 'highlight.js/lib/languages/php'
import ruby from 'highlight.js/lib/languages/ruby'
import swift from 'highlight.js/lib/languages/swift'
import kotlin from 'highlight.js/lib/languages/kotlin'
import sql from 'highlight.js/lib/languages/sql'
import bash from 'highlight.js/lib/languages/bash'
import yaml from 'highlight.js/lib/languages/yaml'
import ini from 'highlight.js/lib/languages/ini'
import markdown from 'highlight.js/lib/languages/markdown'
import diff from 'highlight.js/lib/languages/diff'
import lua from 'highlight.js/lib/languages/lua'
import perl from 'highlight.js/lib/languages/perl'
import makefile from 'highlight.js/lib/languages/makefile'

// 只注册白名单语言。别名由各 language 自带的 aliases 提供：
// xml→html/xhtml、bash→shell、plaintext→text/txt 等，无需重复注册。
const HLJS_LANGUAGES = {
  plaintext, css, scss, less, xml, json, javascript, typescript, python,
  java, c, cpp, csharp, go, rust, php, ruby, swift, kotlin, sql, bash,
  yaml, ini, markdown, diff, lua, perl, makefile
}
for (const [name, grammar] of Object.entries(HLJS_LANGUAGES)) {
  hljs.registerLanguage(name, grammar)
}
// bash 的单语言包别名只有 sh；common 包里的 shell 别名在此补回，
// 保证白名单中的 'shell' 围栏仍能高亮（否则会回退成纯文本转义）。
hljs.registerAliases('shell', { languageName: 'bash' })

// 自增 id：Vue 的 v-for :key 依赖它。用递增序号而非随机数，保证同一会话内稳定且可预测。
let seq = 0
export function nextId() {
  return `b${++seq}`
}

/** 工厂函数：创建一个块。type 决定 BlockEditor 用哪种编辑/渲染分支。 */
export function makeBlock(type, source) {
  return { id: nextId(), type, source }
}

/**
 * markdown-it 单例。
 *  html:false  —— 关闭原生 HTML，防止文档里的 <script> 等被渲染（安全 + 下划线规则自主可控）；
 *  linkify     —— 裸 URL 自动转链接；typographer —— 智能标点；
 *  breaks:false—— 单换行不强制成 <br>，更贴近 Typora（软换行在段内折叠）。
 *  highlight 钩子把围栏代码块交给 highlight.js，并包上 hljs class 以复用其主题配色。
 */
const md = new MarkdownIt({
  html: false,
  linkify: true,
  typographer: true,
  breaks: false,
  highlight(code, lang) {
    return `<pre class="hljs"><code>${highlightCode(code, lang)}</code></pre>`
  }
})

// Typora 用 <u>...</u> 表示下划线。项目关闭了原生 HTML，
// 因此单独注册一个行内规则，只放行这一对标签，避免放开其他 HTML。
function underlineRule(state, silent) {
  const start = state.pos
  if (state.src.slice(start, start + 3) !== '<u>') return false
  const close = state.src.indexOf('</u>', start + 3)
  if (close < 0) return false
  const content = state.src.slice(start + 3, close)
  if (!content) return false
  if (!silent) {
    state.push('underline_open', 'u', 1)
    const token = state.push('text', '', 0)
    token.content = content
    state.push('underline_close', 'u', -1)
  }
  state.pos = close + 4
  return true
}
md.inline.ruler.before('text', 'underline', underlineRule)
md.renderer.rules.underline_open = () => '<u>'
md.renderer.rules.underline_close = () => '</u>'

/**
 * 任务列表（GitHub 风格 "- [ ] / - [x]"）。
 * markdown-it 默认不识别，导出 HTML / PDF 时会退化成带字面 "[x]" 的圆点列表。
 * 在 inline 解析后扫描「列表项的首个段落」：开头是 [ ] / [x] / [X] 就摘掉前缀，
 * 换成自绘的复选框 span（不用原生 <input>：跨主题样式不可控，html2canvas 对
 * 原生表单控件也渲染不稳定）。同时给 li / 所属列表打上类名供 CSS 去掉圆点。
 */
function taskListRule(state) {
  const tokens = state.tokens
  const stack = []
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (t.type === 'bullet_list_open' || t.type === 'ordered_list_open') {
      stack.push(t)
      continue
    }
    if (t.type === 'bullet_list_close' || t.type === 'ordered_list_close') {
      stack.pop()
      continue
    }
    if (t.type !== 'inline' || stack.length === 0) continue
    // 仅处理列表项的第一个段落：list_item_open → paragraph_open → inline
    const pOpen = tokens[i - 1]
    const liOpen = tokens[i - 2]
    if (!pOpen || pOpen.type !== 'paragraph_open' || !liOpen || liOpen.type !== 'list_item_open') continue
    const first = t.children && t.children[0]
    if (!first || first.type !== 'text') continue
    const m = /^[ \t]*\[([ xX])\](?:[ \t]+|$)/.exec(first.content)
    if (!m) continue
    const rest = first.content.slice(m[0].length)
    if (rest) first.content = rest
    else t.children.shift()
    const checked = m[1].toLowerCase() === 'x'
    const box = new state.Token('task_list_checkbox', 'span', 0)
    box.content = `<span class="task-list-checkbox${checked ? ' checked' : ''}">${checked ? '✓' : ''}</span>`
    t.children.unshift(box)
    liOpen.attrJoin('class', 'task-list-item')
    const listToken = stack[stack.length - 1]
    if (!/\bcontains-task-list\b/.test(listToken.attrGet('class') || '')) {
      listToken.attrJoin('class', 'contains-task-list')
    }
  }
}
md.core.ruler.after('inline', 'task_lists', taskListRule)
md.renderer.rules.task_list_checkbox = (tokens, idx) => tokens[idx].content

/** 代码块语言下拉框的候选列表（value 即写进围栏首行的语言标识）。 */
export const CODE_LANGUAGES = [
  'text', 'css', 'scss', 'less', 'html', 'xml', 'javascript', 'typescript',
  'json', 'vue', 'react', 'python', 'java', 'c', 'cpp', 'csharp', 'go',
  'rust', 'php', 'ruby', 'swift', 'kotlin', 'sql', 'bash', 'shell', 'yaml',
  'ini', 'markdown', 'diff', 'lua', 'perl', 'makefile', 'plaintext'
]

/**
 * 识别「围栏代码块起始行」：用户在段落里输入 ```java / ```rust / ~~~py 后回车时，
 * 用它判断是否应把当前段落就地转成代码块。
 * 仅当整段文本（去掉首尾空白）只有一个围栏标记时命中，返回 { fence, lang }；
 * 其中 lang 会按常见别名归一化到 CODE_LANGUAGES 的写法（如 js→javascript、py→python），
 * 未收录的语言保留小写原样，交给 markdown 围栏原样记录。
 */
const CODE_LANG_ALIASES = {
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', tsx: 'typescript',
  py: 'python', rb: 'ruby', rs: 'rust', kt: 'kotlin', kts: 'kotlin',
  sh: 'bash', zsh: 'bash', cs: 'csharp', 'c#': 'csharp', 'c++': 'cpp',
  yml: 'yaml', md: 'markdown', toml: 'ini', txt: 'text', golang: 'go', patch: 'diff'
}

/** 语言标识归一化：常见别名转成 CODE_LANGUAGES 的正式写法，其余保留小写。 */
export function normalizeCodeLang(lang) {
  const raw = String(lang || '').trim().toLowerCase()
  return CODE_LANG_ALIASES[raw] || raw
}

export function parseFenceStart(text) {
  const match = (text || '').trim().match(/^(`{3,}|~{3,})\s*([A-Za-z0-9_+#.-]*)$/)
  if (!match) return null
  return { fence: match[1], lang: normalizeCodeLang(match[2]) }
}

/**
 * 语言自动补全候选：段落里输入 ```ja 时弹出 Typora 风格的候选列表。
 * 排序：完全匹配 > 别名完全匹配 > 前缀匹配 > 包含匹配；别名（js/py/c++ 等）命中时
 * 映射到正式语言名并去重。空查询返回空数组（只敲 ``` 时不急着弹大列表）。
 */
export function suggestCodeLanguages(query) {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return []
  const entries = []
  for (const lang of CODE_LANGUAGES) entries.push({ lang, key: lang })
  for (const [alias, lang] of Object.entries(CODE_LANG_ALIASES)) entries.push({ lang, key: alias })
  // 排序权重：0 完全匹配（含别名命中） > 1 前缀匹配 > 2 包含匹配（仅查询 ≥2 字符时启用，避免单字符时列表过长）
  const ranked = []
  for (const { lang, key } of entries) {
    let rank = -1
    if (key === q) rank = 0
    else if (key.startsWith(q)) rank = 1
    else if (q.length >= 2 && key.includes(q)) rank = 2
    if (rank >= 0) ranked.push({ lang, rank })
  }
  ranked.sort((a, b) => a.rank - b.rank || a.lang.length - b.lang.length || a.lang.localeCompare(b.lang))
  const result = []
  for (const { lang } of ranked) {
    if (!result.includes(lang)) result.push(lang)
  }
  return result
}

/**
 * 拆解代码块的 source（形如 "```js\ncode\n```"）为 { fence, lang, code }。
 * fence 保留原始反引号/波浪线长度；结尾围栏按 fence[0] 判断并剥离，
 * 这样编辑态 textarea 里只呈现纯代码，输入后再原样拼回。
 */
export function parseCodeSource(source) {
  const lines = (source || '').replace(/\r\n/g, '\n').split('\n')
  const match = (lines[0] || '').match(/^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/)
  const fence = match ? match[1] : '```'
  const lang = match && match[2] ? match[2] : ''
  let body = lines.slice(1)
  if (body.length && body[body.length - 1].trimStart().startsWith(fence[0])) body = body.slice(0, -1)
  return { fence, lang, code: body.join('\n') }
}

/**
 * 语法高亮：命中语言则交给 hljs，否则 HTML 转义后原样输出（避免 XSS）。
 * ignoreIllegals 容忍代码里的不完整片段，编辑中途也能高亮而不抛错。
 */
export function highlightCode(code, lang) {
  let out
  if (lang && hljs.getLanguage(lang)) {
    try {
      out = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value
    } catch (_) {
      out = md.utils.escapeHtml(code)
    }
  } else {
    out = md.utils.escapeHtml(code)
  }
  // highlight.js 的 CSS 语法不给属性值着色，这里补上 Typora 风格的紫色值
  if (lang === 'css' || lang === 'scss' || lang === 'less') {
    out = out.replace(/(:\s*)(#[0-9a-fA-F]{3,8}|\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|s|ms)?|[a-zA-Z-]+)(\s*;)/g,
      '$1<span class="hljs-attr-value">$2</span>$3')
  }
  return out
}

// 把 Markdown 图片地址解析为 webview 可加载的 URL。
// 本地相对路径需要基于当前文档目录拼成绝对路径，再交给 Tauri asset 协议。
let imageResolver = null
export function setImageResolver(fn) {
  imageResolver = fn
}

function rewriteImages(html) {
  if (!imageResolver) return html
  return html.replace(/<img\b([^>]*?)src="([^"]*)"([^>]*)>/gi, (full, before, src, after) => {
    const resolved = imageResolver(src)
    return resolved && resolved !== src
      ? `<img${before}src="${resolved}"${after}>`
      : full
  })
}

// <br> 的各种写法（含 </br>、大小写、空白）统一成一个占位实体。
// markdown-it 配置为 html:false，会转义真实 <br> 标签；表格单元格内换行
// 又不能写成 markdown 硬换行（那会被当成新表格行）。用占位符渲染后还原，
// 可以在 inline 和 block 两种渲染里都安全地得到真正的 <br>。
const BR_TOKEN = 'MI_AO_TYPO_BR_7X9_TOKEN'
function protectBr(text) {
  return (text || '').replace(/<\s*\/?\s*br\s*\/?\s*>/gi, BR_TOKEN)
}
function restoreBr(html) {
  return html.split(BR_TOKEN).join('<br>')
}

export function renderBlockSource(source) {
  const src = protectBr(hardenQuotes(source || ''))
  return restoreBr(rewriteImages(md.render(src)))
}

// 引用块内每行源码在 breaks:false 下会被 markdown-it 折叠成一行，空引用行（"> " / ">"）
// 还会被当成段落分隔符，导致编辑器里逐行回车的内容在渲染/导出时挤成一段或行距异常。
// 这里统一给每个引用行补行尾两个空格变成硬换行，空引用行用零宽空格占位，
// 让它精确渲染成一个真实空行 —— 每个源码行对应一个视觉行，与编辑态一致。
// 导出 HTML / PDF、AI 结果预览、块渲染态共用这一套处理。
// 围栏代码块（含引用内嵌套的围栏）跳过，避免给代码正文补上两个空格。
const ZWSP = '\u200B'
function hardenQuotes(markdown) {
  let fence = null // 处于围栏代码块中：{ ch, len }
  return (markdown || '').split('\n').map((line) => {
    const quoted = /^\s*>/.test(line)
    const inner = quoted ? line.replace(/^\s*>\s?/, '') : line
    const fm = /^\s*(`{3,}|~{3,})(.*)$/.exec(inner)
    if (fence) {
      if (fm && fm[1][0] === fence.ch && fm[1].length >= fence.len && !fm[2].trim()) {
        fence = null
      }
      return line
    }
    if (fm) {
      fence = { ch: fm[1][0], len: fm[1].length }
      return line
    }
    if (!quoted) return line
    if (/^\s*>\s*$/.test(line)) return `> ${ZWSP}  `
    return line + '  '
  }).join('\n')
}

/**
 * 渲染一段行内 Markdown（列表行、表格单元格用），返回 HTML 片段。
 * 不做整段渲染，只处理行内标记（粗体/斜体/链接/行内代码等），保持所在行的 DOM 结构。
 */
export function renderInlineText(text) {
  return restoreBr(rewriteImages(md.renderInline(protectBr(text))))
}

// 渲染整篇 Markdown 为 HTML（导出用）。不注入 imageResolver 的 asset 地址，
// 保留原文的图片路径，使导出的文件可在任意环境按相对路径定位图片。
// 引用块同样走 hardenQuotes：否则导出后多行引用会被 markdown-it 折叠成一行。
export function renderDocumentHtml(markdown) {
  return restoreBr(md.render(protectBr(hardenQuotes(markdown || ''))))
}

/**
 * 剥离 Markdown 标记得到「可见文本」，专供字数统计使用。
 * 纯字符串正则处理，不经 markdown-it 渲染也不建 DOM —— 字数统计是 computed，
 * 依赖 content，每次按键都会重算；若走全量 render + DOMParser，长文档下每次
 * 输入都是一次整篇解析，GC 峰值明显。这里用近似正则保持 Typora「数可见文字」
 * 的口径（标记符、链接 URL 不计入），换来 O(n) 的轻量开销。
 */
export function stripMarkdownText(markdown) {
  return (markdown || '')
    .replace(/^\s*(```+|~~~+)[^\n]*$/gm, '')            // 代码围栏行
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')              // 图片整段（渲染后无文字）
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')            // 链接保留锚文本
    .replace(/<\/?u>/g, '')                            // 下划线标签
    .replace(/^\s*#{1,6}\s+/gm, '')                    // 标题 #
    .replace(/^\s*(?:>\s?|[-*+]\s+|\d+\.\s+)/gm, '')  // 引用 / 列表符号
    .replace(/^\s*(-{3,}|\*{3,}|_{3,})\s*$/gm, '')      // 分隔线
    .replace(/\|/g, ' ')                              // 表格竖线
    .replace(/(\*\*|__|~~|\*|_|`)/g, '')               // 强调 / 删除线 / 行内代码
    .replace(/\\(.)/g, '$1')                           // 转义反斜杠
}

// 判断一段 Markdown 是否为「独立图片块」：整行只有一个 ![alt](url)
export function parseImageSource(source) {
  const text = (source || '').trim()
  const m = text.match(/^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/)
  return m ? { alt: m[1], url: m[2] } : null
}

// 把 contenteditable 里的 HTML 反向序列化为 Markdown，保留加粗/斜体/删除线/行内代码/链接
export function htmlToMarkdown(node) {
  const serialize = (n) => {
    if (n.nodeType === 3) return n.nodeValue || ''
    if (n.nodeType !== 1) return ''
    const tag = n.tagName.toLowerCase()
    if (tag === 'br') return '\n'
    if (tag === 'img') return `![${n.getAttribute('alt') || ''}](${n.getAttribute('src') || ''})`
    const inner = Array.from(n.childNodes).map(serialize).join('')
    if (tag === 'strong' || tag === 'b') return `**${inner}**`
    if (tag === 'em' || tag === 'i') return `*${inner}*`
    if (tag === 's' || tag === 'del' || tag === 'strike') return `~~${inner}~~`
    if (tag === 'u') return `<u>${inner}</u>`
    if (tag === 'code') return `\`${inner}\``
    if (tag === 'a') return `[${inner}](${n.getAttribute('href') || ''})`
    return inner
  }
  return Array.from(node.childNodes).map(serialize).join('')
}

/**
 * 根据首行内容推断块类型。顺序不可随意调整：
 *  - 任务列表 "- [ ]" 必须由 list 正则统一匹配（其前缀含 "- "）；
 *  - 分隔线 "---" 要在列表前判断，否则会被当成无序列表；
 *  - 独立图片整行匹配，作为单独 image 块展示可点击编辑条。
 * 判定只取第一行，因此「一段以标题开头后跟普通文本」会被当作 heading，
 * 这与 parseBlocks 的分块粒度保持一致。
 */
export function detectBlockType(source) {
  const first = (source || '').split('\n')[0] || ''
  if (/^\s*(```+|~~~+)/.test(first)) return 'code'
  if (/^#{1,6}\s+/.test(first)) return 'heading'
  if (/^\s*>\s?/.test(first)) return 'quote'
  if (/^\s*([-*+]|\d+\.)\s+/.test(first)) return 'list'
  if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(first)) return 'hr'
  if (/^\s*\|/.test(first)) return 'table'
  if (/^!\[[^\]]*\]\([^)\s]+(?:\s+"[^"]*")?\)\s*$/.test(first)) return 'image'
  return 'paragraph'
}

function isSpecialStart(line) {
  return (
    /^\s*(```|~~~)/.test(line) ||
    /^#{1,6}\s/.test(line) ||
    /^\s*>/.test(line) ||
    /^\s*([-*+]|\d+\.)\s+/.test(line) ||
    /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line) ||
    /^\s*\|/.test(line) ||
    /^!\[[^\]]*\]\([^)\s]+(?:\s+"[^"]*")?\)\s*$/.test(line)
  )
}

/**
 * 把整篇 Markdown 文本切成块数组 —— 编辑器的「加载」入口。
 *
 * 算法：逐行扫描，遇到特殊起始行（围栏/标题/引用/列表/表格/分隔线/图片）就
 * 持续吞并后续同类型行形成一个块，否则累积为 paragraph 直到遇到下一个特殊行。
 * 关键细节见下方空行处理：需要在「保留用户手写的空段落」与「块间分隔符」之间区分，
 * 这是本函数最容易出 bug 的地方。
 */
export function parseBlocks(markdown) {
  const lines = (markdown || '').replace(/\r\n/g, '\n').split('\n')
  const blocks = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      // serializeBlocks 用 '\n\n' 连接块：m 个连续空段落块会被编码成 2m+1 个连续空行，
      // Typora 手写的空段落则是 2m 个空行。两种写法统一用 ceil((L-1)/2) 还原为 m 个空
      // 段落块；单个空行(L=1)只是正常的块间分隔，不产生空块。此前一律丢弃，导致用户
      // 手动留的空行保存后重开、或从 Typora 打开时就消失。
      let blankCount = 0
      while (i < lines.length && !lines[i].trim()) { blankCount++; i++ }
      const emptyBlocks = Math.ceil((blankCount - 1) / 2)
      for (let k = 0; k < emptyBlocks; k++) blocks.push(makeBlock('paragraph', ''))
      continue
    }

    const fence = line.match(/^\s*(```+|~~~+)/)
    if (fence) {
      const marker = fence[1].slice(0, 3)
      const buf = [line]
      i++
      while (i < lines.length && !lines[i].trimStart().startsWith(marker)) {
        buf.push(lines[i])
        i++
      }
      if (i < lines.length) {
        buf.push(lines[i])
        i++
      }
      blocks.push(makeBlock('code', buf.join('\n')))
      continue
    }

    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push(makeBlock('hr', line))
      i++
      continue
    }

    if (/^#{1,6}\s+/.test(line)) {
      blocks.push(makeBlock('heading', line))
      i++
      continue
    }

    if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|/.test(lines[i + 1])) {
      const buf = []
      while (i < lines.length && /^\s*\|/.test(lines[i])) {
        buf.push(lines[i])
        i++
      }
      blocks.push(makeBlock('table', buf.join('\n')))
      continue
    }

    if (/^\s*>\s?/.test(line)) {
      const buf = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(lines[i])
        i++
      }
      blocks.push(makeBlock('quote', buf.join('\n')))
      continue
    }

    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const buf = []
      while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
        buf.push(lines[i])
        i++
      }
      blocks.push(makeBlock('list', buf.join('\n')))
      continue
    }

    if (/^!\[[^\]]*\]\([^)\s]+(?:\s+"[^"]*")?\)\s*$/.test(line)) {
      blocks.push(makeBlock('image', line))
      i++
      continue
    }

    const buf = [line]
    i++
    while (i < lines.length && lines[i].trim() && !isSpecialStart(lines[i])) {
      buf.push(lines[i])
      i++
    }
    blocks.push(makeBlock('paragraph', buf.join('\n')))
  }

  if (!blocks.length) blocks.push(makeBlock('paragraph', ''))
  return blocks
}

/**
 * parseBlocks 的逆运算：块数组 -> Markdown 文本，用于持久化与导出。
 * 块之间统一用空行分隔；写回前去掉尾随空白，唯一例外是空列表项要补回
 * 标记后的空格，避免重载时被 detectBlockType 误判为段落而丢失列表语法。
 */
export function serializeBlocks(blocks) {
  return blocks.map((block) => {
    let src = block.source.replace(/\s+$/, '')
    if (block.type === 'list') {
      // 空列表项（标记后无内容）被 trim 掉尾随空格后会变成 "1." / "-" / "- [ ]"，
      // 重新加载时 detectBlockType/parseBlocks 的列表正则要求标记后有空格，
      // 会误判为段落导致标记丢失。给这类空项补回一个空格以维持列表结构。
      src = src.split('\n').map((line) =>
        /^\s*(?:[-*+]\s*\[[ x]\]|[-*+]|\d+\.)$/.test(line) ? line + ' ' : line
      ).join('\n')
    }
    return src
  }).join('\n\n') + '\n'
}

const LIST_PREFIX = /^\s*(?:[-*+]\s+\[[ x]\]\s+|[-*+]\s+|\d+\.\s+)/

/**
 * 取块的「可编辑文本」：剥离前缀标记，让 textarea 里只显示正文。
 * 标题去掉 #、引用去掉 >、列表去掉列表标记并保留内容，其余类型原样返回。
 * 与 fromEditableText 成对使用，共同保证「用户看到的」和「存储的 Markdown」分离。
 */
export function toEditableText(block) {
  const src = block.source || ''
  if (block.type === 'heading') return src.replace(/^\s*#{1,6}\s+/, '')
  if (block.type === 'quote') return src.split('\n').map((l) => l.replace(/^\s*>\s?/, '')).join('\n')
  if (block.type === 'list') return src.split('\n').map((l) => l.replace(LIST_PREFIX, '')).join('\n')
  return src
}

/**
 * toEditableText 的逆运算：把编辑后的正文套回块前缀，还原为 Markdown source。
 * 列表会逐行处理：有序列表按行序号重编号，并沿用原行的任务/无序标记类型。
 */
export function fromEditableText(block, text) {
  const src = block.source || ''
  if (block.type === 'heading') {
    const match = src.match(/^\s*#{1,6}\s+/)
    const prefix = match ? match[0] : '# '
    return prefix + text
  }
  if (block.type === 'quote') return text.split('\n').map((l) => `> ${l}`).join('\n')
  if (block.type === 'list') {
    const originals = src.split('\n')
    const lines = text.split('\n')
    return lines.map((line, i) => {
      const orig = originals[i] || originals[originals.length - 1] || '- '
      const match = orig.match(LIST_PREFIX)
      let prefix = match ? match[0] : '- '
      if (/^\s*\d+\./.test(prefix)) prefix = prefix.replace(/\d+\./, `${i + 1}.`)
      return prefix + line
    }).join('\n')
  }
  return text
}

// 把「可见文本」中的偏移映射回 Markdown 源文本偏移。
// 渲染态（HTML）里 **粗体**、*斜体*、`代码`、[链接](url) 等标记不可见，
// 而编辑态 textarea 里这些标记是真实字符，所以需要换算，
// 才能让「第一次点击」就落在正确的位置，而不是文本末尾。
export function visibleOffsetToSource(text, visibleOffset) {
  const src = text || ''
  if (visibleOffset == null) return src.length
  if (visibleOffset <= 0) return 0

  // 找到 [text](url) 整体结束位置（')' 之后一位）
  const findLinkEnd = (start) => {
    let depth = 0
    for (let j = start; j < src.length; j++) {
      if (src[j] === '[') depth++
      else if (src[j] === ']') {
        depth--
        if (depth === 0 && src[j + 1] === '(') {
          let k = j + 2
          while (k < src.length && src[k] !== ')') k++
          return k < src.length ? k + 1 : src.length
        }
      }
    }
    return -1
  }
  const isTwoCharMark = (ch, next) =>
    (ch === '*' && next === '*') || (ch === '_' && next === '_') || (ch === '~' && next === '~')

  let visible = 0
  let i = 0
  while (i < src.length && visible < visibleOffset) {
    const ch = src[i]
    const next = src[i + 1]

    // 转义字符：反斜杠不可见，后面的字符可见
    if (ch === '\\' && i + 1 < src.length) { i += 2; continue }

    // 下划线标签不可见
    if (ch === '<' && src.startsWith('<u>', i)) { i += 3; continue }
    if (ch === '<' && src.startsWith('</u>', i)) { i += 4; continue }

    // 图片 ![alt](url) 整段不可见
    if (ch === '!' && next === '[') {
      const end = findLinkEnd(i + 1)
      if (end > i) { i = end; continue }
    }

    // 链接 [text](url)：文字可见，url 不可见
    if (ch === '[') {
      const end = findLinkEnd(i)
      if (end > i) {
        i++
        let depth = 1
        while (i < end && visible < visibleOffset) {
          const c = src[i]
          if (c === '[') depth++
          else if (c === ']') {
            depth--
            if (depth === 0) break
          }
          if (c === '\\' && i + 1 < src.length) { i += 2; continue }
          if (isTwoCharMark(c, src[i + 1])) { i += 2; continue }
          if (c === '`') { i++; continue }
          visible++
          i++
        }
        // 目标偏移落在链接文字内部：直接返回文字中的位置，不能跳到整个链接之后
        if (visible >= visibleOffset) return i
        i = end
        continue
      }
    }

    // 两字符标记与单字符标记都不可见
    if (isTwoCharMark(ch, next)) { i += 2; continue }
    if (ch === '`' || ch === '*' || ch === '_') { i++; continue }

    visible++
    i++
  }
  return i
}

export function getHeadingLevel(block) {
  const match = (block.source || '').match(/^\s*(#{1,6})\s+/)
  return match ? match[1].length : 1
}

export function getListMarkers(block) {
  const src = block.source || ''
  let ordered = 0
  return src.split('\n').map((line) => {
    const match = line.match(LIST_PREFIX)
    if (!match) return '•'
    const prefix = match[0].trim()
    if (/\[[ x]\]/.test(prefix)) return /\[x\]/.test(prefix) ? '☑' : '☐'
    if (/^\d+\./.test(prefix)) return `${++ordered}.`
    return '•'
  })
}

// 列表按行拆分，保留每行的缩进层级与前缀，供行级编辑使用
export function parseListLines(source) {
  const src = source || ''
  return src.split('\n').filter((line) => line.trim()).map((line) => {
    const match = line.match(LIST_PREFIX)
    const prefix = match ? match[0] : '- '
    const indent = (line.match(/^\s*/) || [''])[0]
    const ordered = /^\s*\d+\./.test(prefix)
    let marker = '•'
    if (/\[[ x]\]/.test(prefix)) marker = /\[x\]/.test(prefix) ? '☑' : '☐'
    return { indent, prefix, ordered, marker, text: line.slice(prefix.length) }
  })
}

export function serializeListLines(lines) {
  return lines.map((line) => line.prefix + line.text).join('\n')
}

// 列表标记按层级区分，与 markdown-it 渲染态一致：
// 无序 • ○ ▪，有序同级连续编号，任务 ☑☐
export function listMarkerAt(lines, li) {
  const line = lines[li]
  if (!line) return '•'
  if (/\[[ x]\]/.test(line.prefix)) return /\[x\]/.test(line.prefix) ? '☑' : '☐'
  const level = Math.floor(line.indent.length / 2)
  if (line.ordered) {
    // 找到本行所属「同级连续有序段」的起点：
    //   更浅缩进(父级) / 同级无序项 → 段结束；更深缩进(子项) → 跳过；同级有序 → 属于同一段。
    let start = li
    for (let i = li - 1; i >= 0; i--) {
      const prev = lines[i]
      if (prev.indent.length < line.indent.length) break
      if (prev.indent.length === line.indent.length) {
        if (!prev.ordered) break
        start = i
      }
    }
    // 段起点沿用源码里的编号：Typora 的 loose list（列表项之间夹空行）会被
    // parseBlocks 拆成多个独立块，每块只有一行，此时源码里的数字是唯一正确的
    // 编号来源。段内后续项仍按同级有序项递增，保证连续列表、插入/删行自动重排。
    const m = lines[start].prefix.match(/(\d+)\./)
    let n = m ? parseInt(m[1], 10) : 1
    for (let i = start + 1; i <= li; i++) {
      const cur = lines[i]
      if (cur.indent.length < line.indent.length) break
      if (cur.indent.length === line.indent.length && cur.ordered) n++
    }
    return `${n}.`
  }
  return ['•', '○', '▪', '◦'][Math.min(level, 3)]
}

function splitTableRow(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'))
}

/**
 * 把表格源码里的字符偏移换算为「单元格坐标 + 格内偏移」，供查找跳转聚焦使用。
 * 返回 { ri, ci, offset }：ri=-1 表示表头，ci 为列下标（从 0 开始）；
 * 命中分隔行时归到表头首格，避免把光标放到没有可编辑单元格的虚线行上。
 */
export function tableCellFromOffset(source, offset) {
  const text = String(source || '')
  const pos = Math.max(0, Math.min(Number(offset) || 0, text.length))
  const lineStart = text.lastIndexOf('\n', pos - 1) + 1
  const lineNo = text.slice(0, lineStart).split('\n').length - 1
  if (lineNo === 1) return { ri: -1, ci: 0, offset: 0 }
  const lineBefore = text.slice(lineStart, pos)
  const pipesBefore = (lineBefore.match(/(?<!\\)\|/g) || []).length
  const lineTrimmed = text.slice(lineStart).trimStart()
  const ci = Math.max(0, pipesBefore - (lineTrimmed.startsWith('|') ? 1 : 0))
  const lastPipe = lineBefore.lastIndexOf('|')
  const cellOffset = lineBefore.slice(lastPipe + 1).replace(/^\s+/, '').length
  return { ri: lineNo === 0 ? -1 : lineNo - 2, ci, offset: cellOffset }
}

/**
 * 解析表格 source 为结构化数据 { header, aligns, widths, rows }。
 * 列宽权重取自分隔行 '-' 的个数（最少 3），这是一种「隐藏在合法 Markdown 里」的
 * 持久化技巧：既不影响标准渲染，又能让拖拽后的列宽在重载后保持。
 */
export function parseTable(source) {
  const lines = (source || '').replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim())
  if (lines.length < 2) return { header: ['列1', '列2'], aligns: ['left', 'left'], widths: [6, 6], rows: [['', '']] }
  const header = splitTableRow(lines[0])
  const sepCells = splitTableRow(lines[1])
  const aligns = sepCells.map((cell) => {
    const s = cell.trim()
    if (/^:?-+:?$/.test(s) && s.startsWith(':') && s.endsWith(':')) return 'center'
    if (s.endsWith(':')) return 'right'
    return 'left'
  })
  // 分隔行每段 '-' 的个数即列宽权重（最少 3），以此持久化列宽，
  // 仍是合法 markdown 表格且不影响对齐解析。
  const widths = sepCells.map((cell) => {
    const dashes = (cell.match(/-+/) || ['---'])[0].length
    return Math.max(3, dashes)
  })
  while (aligns.length < header.length) aligns.push('left')
  while (widths.length < header.length) widths.push(6)
  const rows = lines.slice(2).map(splitTableRow)
  return {
    header,
    aligns: aligns.slice(0, header.length),
    widths: widths.slice(0, header.length),
    rows
  }
}

/**
 * 生成用于插入空表格的 Markdown 源码：cols 列 × rows 行内容（表头另占一行）。
 * 单元格全部留空（与 Typora「插入表格」一致，可直接 Tab 进入逐格填写）；
 * 列/行数由调用方保证已钳制到安全范围。
 */
export function createTableSource(rows, cols) {
  const line = (cells) => `| ${cells.join(' | ')} |`
  const emptyLine = () => line(Array.from({ length: cols }, () => ''))
  return [
    emptyLine(),
    line(Array.from({ length: cols }, () => '---')),
    ...Array.from({ length: rows }, emptyLine)
  ].join('\n')
}

/** parseTable 的逆运算：结构化表格 -> Markdown，单元格里的 | 转义为 \| 防止破坏列结构。 */
export function serializeTable(table) {
  const { header, aligns, rows, widths } = table
  const sep = header.map((_, i) => {
    const align = aligns[i] || 'left'
    const n = Math.max(3, Math.round(widths?.[i] ?? 6))
    const dashes = '-'.repeat(n)
    if (align === 'center') return `:${dashes}:`
    if (align === 'right') return `${dashes}:`
    return dashes
  })
  const line = (cells) => `| ${cells.map((c) => String(c ?? '').replace(/\|/g, '\\|')).join(' | ')} |`
  return [line(header), line(sep), ...rows.map(line)].join('\n')
}

/**
 * 把剪贴板里的表格文本解析为二维数组（第一行视为表头）。
 * 支持常见来源：从本应用表格 / Excel 复制的制表符分隔文本（TSV）、
 * 富文本复制附带的 Markdown 表格（| a | b |），以及用连续空格对齐的纯文本表格。
 * 解析失败返回 null，调用方按普通文本粘贴，避免误伤普通段落。
 */
export function parseTableText(text) {
  const raw = String(text ?? '').replace(/\r\n?/g, '\n')
  const lines = raw.split('\n').filter((l) => l.trim()).map((l) => l.replace(/\s+$/, ''))
  if (!lines.length) return null

  const padRows = (rows) => {
    const cols = Math.max(...rows.map((r) => r.length))
    if (cols < 2) return null
    return rows.map((r) => {
      const next = r.slice()
      while (next.length < cols) next.push('')
      return next
    })
  }

  // 1) Markdown 表格文本：去掉 | --- | 分隔行后按管道符切分
  if (lines.every((l) => /^\s*\|.*\|\s*$/.test(l))) {
    const rows = lines
      .map((l) => l.trim().slice(1, -1).split(/(?<!\\)\|/).map((c) =>
        c.replace(/\\\|/g, '|').replace(/<br\s*\/?>/gi, '\n').trim()))
      .filter((r) => !r.every((c) => /^:?-{1,}:?$/.test(c)))
    return padRows(rows)
  }

  // 2) TSV：浏览器/Excel 复制表格单元格时的标准纯文本格式
  if (lines.some((l) => l.includes('\t'))) {
    return padRows(lines.map((l) => l.split('\t').map((c) => c.trim())))
  }

  // 3) 连续空格对齐的文本表格：要求至少两行且每行列数一致，避免把普通多行文本误判成表格
  if (lines.length >= 2) {
    const rows = lines.map((l) => l.trim().split(/\s{2,}/).map((c) => c.trim()))
    const cols = rows[0].length
    if (cols >= 2 && rows.every((r) => r.length === cols)) return padRows(rows)
  }
  return null
}

/**
 * 用二维数组生成 Markdown 表格源码（第一行作表头，列数按最长行补齐）。
 * 单元格里的换行写成 <br>（与表格编辑器保持一致），竖线由 serializeTable 转义。
 * 列宽权重按内容长度估算，避免粘贴后每列被平均分配得很窄。
 */
export function tableSourceFromData(rows) {
  if (!Array.isArray(rows) || !rows.length) return ''
  const safeRows = rows.slice(0, 2000).map((r) => (Array.isArray(r) ? r.slice(0, 50) : [r]))
  const cols = Math.max(...safeRows.map((r) => r.length))
  if (!cols) return ''
  const norm = safeRows.map((r) => Array.from({ length: cols }, (_, i) => {
    const cell = String(r[i] ?? '').replace(/\r\n?/g, '\n').trim()
    return cell.replace(/\n/g, '<br>')
  }))
  const header = norm[0]
  const body = norm.slice(1)
  const widths = Array.from({ length: cols }, (_, i) => {
    const longest = Math.max(header[i].length, ...body.map((r) => r[i].length), 3)
    return Math.max(3, Math.min(24, longest + 2))
  })
  return serializeTable({
    header,
    aligns: Array.from({ length: cols }, () => 'left'),
    widths,
    rows: body
  })
}
