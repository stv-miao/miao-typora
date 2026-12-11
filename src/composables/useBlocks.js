import MarkdownIt from 'markdown-it'
import hljs from 'highlight.js/lib/common'

let seq = 0
export function nextId() {
  return `b${++seq}`
}

export function makeBlock(type, source) {
  return { id: nextId(), type, source }
}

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

export const CODE_LANGUAGES = [
  'text', 'css', 'scss', 'less', 'html', 'xml', 'javascript', 'typescript',
  'json', 'vue', 'react', 'python', 'java', 'c', 'cpp', 'csharp', 'go',
  'rust', 'php', 'ruby', 'swift', 'kotlin', 'sql', 'bash', 'shell', 'yaml',
  'ini', 'markdown', 'diff', 'lua', 'perl', 'makefile', 'plaintext'
]

export function parseCodeSource(source) {
  const lines = (source || '').replace(/\r\n/g, '\n').split('\n')
  const match = (lines[0] || '').match(/^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/)
  const fence = match ? match[1] : '```'
  const lang = match && match[2] ? match[2] : ''
  let body = lines.slice(1)
  if (body.length && body[body.length - 1].trimStart().startsWith(fence[0])) body = body.slice(0, -1)
  return { fence, lang, code: body.join('\n') }
}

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
  const src = protectBr(source || '')
  // 引用块：每行一个「> 」的软换行在 breaks:false 下会被 markdown-it 折叠成一行，
  // 导致退出编辑后引用「压缩」成一行、点进去又变回多行。这里把连续引用行之间
  // 的换行补成 markdown 硬换行（行尾两个空格），渲染出的 <br> 与编辑态多行高度一致。
  const rendered = isQuoteSource(src) ? md.render(quoteHardBreaks(src)) : md.render(src)
  return restoreBr(rewriteImages(rendered))
}

// 判断是否为纯引用块：至少一行以 > 开头，且所有非空行都以 > 开头
function isQuoteSource(src) {
  const lines = src.split('\n').filter((l) => l.trim())
  return lines.length > 0 && lines.every((l) => /^\s*>/.test(l))
}

// 把引用块内相邻引用行之间的软换行转成硬换行（行尾补两个空格）。
// 空引用行（"> " / ">"）在 markdown-it 里是「段落分隔符」，会被折叠成 <p> 间距
// 甚至直接丢弃，导致编辑态里的回车空行在渲染态消失/压缩。用零宽空格占位并补硬
// 换行，让它渲染成一个真实空行 —— 每个源码行精确对应一个视觉行，与编辑态一致。
const ZWSP = '\u200B'
function quoteHardBreaks(src) {
  return src.split('\n').map((line) => {
    if (/^\s*>\s*$/.test(line)) return `> ${ZWSP}  `
    if (/^\s*>/.test(line)) return line + '  '
    return line
  }).join('\n')
}

export function renderInlineText(text) {
  return restoreBr(rewriteImages(md.renderInline(protectBr(text))))
}

// 渲染整篇 Markdown 为 HTML（导出用）。不注入 imageResolver 的 asset 地址，
// 保留原文的图片路径，使导出的文件可在任意环境按相对路径定位图片。
export function renderDocumentHtml(markdown) {
  return restoreBr(md.render(protectBr(markdown || '')))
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

export function toEditableText(block) {
  const src = block.source || ''
  if (block.type === 'heading') return src.replace(/^\s*#{1,6}\s+/, '')
  if (block.type === 'quote') return src.split('\n').map((l) => l.replace(/^\s*>\s?/, '')).join('\n')
  if (block.type === 'list') return src.split('\n').map((l) => l.replace(LIST_PREFIX, '')).join('\n')
  return src
}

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
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
}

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
