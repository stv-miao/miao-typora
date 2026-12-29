import { describe, it, expect } from 'vitest'
import {
  parseBlocks, serializeBlocks, detectBlockType, makeBlock,
  toEditableText, fromEditableText, parseCodeSource, parseFenceStart,
  suggestCodeLanguages, visibleOffsetToSource, stripMarkdownText,
  parseTable, serializeTable, createTableSource, parseTableText,
  tableSourceFromData, tableCellFromOffset, renderDocumentHtml, renderInlineText
} from '../src/composables/useBlocks.js'

describe('parseBlocks / serializeBlocks', () => {
  it('识别常见块类型', () => {
    const md = [
      '# 标题', '', '第一段', '第二行', '', '- 项一', '- 项二', '',
      '> 引用一', '> 引用二', '', '---', '',
      '| 名称 | 值 |', '| --- | --- |', '| a | 1 |', '',
      '```js', 'const a = 1', '```', ''
    ].join('\n')
    const types = parseBlocks(md).map((b) => b.type)
    expect(types).toEqual(['heading', 'paragraph', 'list', 'quote', 'hr', 'table', 'code'])
  })

  it('序列化后再解析保持稳定（幂等）', () => {
    const samples = [
      '# 标题\n\n第一段\n第二行\n\n- 项一\n- 项二\n',
      '> 引用一\n> 引用二\n',
      '- [ ] 待办\n- [x] 完成\n',
      '| 名称 | 值 |\n| --- | --- |\n| a | 1 |\n',
      '```ts\nconst x: number = 1\n```\n',
      '---\n',
      '段落一\n\n段落二\n'
    ]
    for (const md of samples) {
      const once = serializeBlocks(parseBlocks(md))
      const twice = serializeBlocks(parseBlocks(once))
      expect(twice).toBe(once)
    }
  })

  it('空文档至少返回一个空段落块', () => {
    const blocks = parseBlocks('')
    expect(blocks).toHaveLength(1)
    expect(blocks[0].type).toBe('paragraph')
    expect(blocks[0].source).toBe('')
  })

  it('空列表项序列化后仍保留列表标记', () => {
    const out = serializeBlocks([makeBlock('list', '- '), makeBlock('list', '- [ ]')])
    expect(out).toBe('- \n\n- [ ] \n')
  })
})

describe('detectBlockType', () => {
  it.each([
    ['```js\ncode\n```', 'code'],
    ['## 标题', 'heading'],
    ['> quote', 'quote'],
    ['- item', 'list'],
    ['1. item', 'list'],
    ['---', 'hr'],
    ['| a | b |\n| --- | --- |', 'table'],
    ['![alt](a.png)', 'image'],
    ['普通段落', 'paragraph']
  ])('%s -> %s', (source, type) => {
    expect(detectBlockType(source)).toBe(type)
  })
})

describe('toEditableText / fromEditableText', () => {
  it('标题剥离与还原前缀', () => {
    const block = makeBlock('heading', '## 标题')
    expect(toEditableText(block)).toBe('标题')
    expect(fromEditableText(block, '新标题')).toBe('## 新标题')
  })

  it('引用逐行剥离与还原', () => {
    const block = makeBlock('quote', '> q1\n> q2')
    expect(toEditableText(block)).toBe('q1\nq2')
    expect(fromEditableText(block, 'a\nb')).toBe('> a\n> b')
  })

  it('列表逐行还原并保持有序编号连续', () => {
    const block = makeBlock('list', '- a\n- b')
    expect(toEditableText(block)).toBe('a\nb')
    expect(fromEditableText(block, 'x\ny')).toBe('- x\n- y')

    const ordered = makeBlock('list', '1. a\n2. b')
    expect(fromEditableText(ordered, 'x\ny')).toBe('1. x\n2. y')
  })
})

describe('visibleOffsetToSource', () => {
  it('纯文本偏移原样返回', () => {
    expect(visibleOffsetToSource('hello world', 5)).toBe(5)
    expect(visibleOffsetToSource('hello', null)).toBe(5)
  })

  it('跳过粗体与行内代码标记', () => {
    expect(visibleOffsetToSource('**bold**', 4)).toBe(6)
    expect(visibleOffsetToSource('`code` rest', 4)).toBe(5)
  })

  it('跳过图片整段与链接 URL', () => {
    const src = '![alt](img.png) tail'
    expect(visibleOffsetToSource(src, 2)).toBeGreaterThan('![alt](img.png)'.length)
    expect(visibleOffsetToSource('[abc](http://x) end', 2)).toBe(3)
  })
})

describe('代码围栏', () => {
  it('解析已闭合与未闭合围栏', () => {
    expect(parseCodeSource('```js\nlet a = 1\n```')).toEqual({
      fence: '```', lang: 'js', code: 'let a = 1'
    })
    expect(parseCodeSource('```py\nx')).toEqual({
      fence: '```', lang: 'py', code: 'x'
    })
  })

  it('识别围栏起始行并归一化语言别名', () => {
    expect(parseFenceStart('```js')).toEqual({ fence: '```', lang: 'javascript' })
    expect(parseFenceStart('~~~py')).toEqual({ fence: '~~~', lang: 'python' })
    expect(parseFenceStart('普通文本')).toBeNull()
  })

  it('语言候选包含正式名与别名命中且无重复', () => {
    const list = suggestCodeLanguages('ja')
    expect(list).toContain('java')
    expect(list).toContain('javascript')
    expect(new Set(list).size).toBe(list.length)
    expect(suggestCodeLanguages('')).toEqual([])
  })
})

describe('表格', () => {
  it('parseTable / serializeTable 往返保持对齐与列宽', () => {
    const src = '| 名称 | 值 | 备注 |\n| :--- | ---: | :---: |\n| a | 1 | c |'
    const table = parseTable(src)
    expect(table.header).toEqual(['名称', '值', '备注'])
    expect(table.aligns).toEqual(['left', 'right', 'center'])
    expect(table.rows).toEqual([['a', '1', 'c']])
    const parsedAgain = parseTable(serializeTable(table))
    expect(parsedAgain.header).toEqual(table.header)
    expect(parsedAgain.aligns).toEqual(table.aligns)
    expect(parsedAgain.widths).toEqual(table.widths)
    expect(parsedAgain.rows).toEqual(table.rows)
  })

  it('单元格内转义的竖线往返不破坏列结构', () => {
    const table = {
      header: ['A', 'B'],
      aligns: ['left', 'right'],
      widths: [3, 3],
      rows: [['x|y', '2']]
    }
    const text = serializeTable(table)
    expect(text).toContain('x\\|y')
    const parsed = parseTable(text)
    expect(parsed.header).toEqual(['A', 'B'])
    expect(parsed.rows).toEqual([['x|y', '2']])
  })

  it('createTableSource 生成指定行列且可被解析', () => {
    const parsed = parseTable(createTableSource(2, 3))
    expect(parsed.header).toHaveLength(3)
    expect(parsed.rows).toHaveLength(2)
    expect(parsed.rows.every((r) => r.length === 3 && r.every((c) => c === ''))).toBe(true)
  })

  it('tableSourceFromData 首行作表头并把换行转成 <br>', () => {
    const parsed = parseTable(tableSourceFromData([['h1', 'h2'], ['a\nb', 'c']]))
    expect(parsed.header).toEqual(['h1', 'h2'])
    expect(parsed.rows).toEqual([['a<br>b', 'c']])
    expect(tableSourceFromData([])).toBe('')
  })

  it('parseTableText 支持 TSV、Markdown 表格与空格对齐表格', () => {
    expect(parseTableText('a\tb\n1\t2')).toEqual([['a', 'b'], ['1', '2']])
    expect(parseTableText('| a | b |\n| --- | --- |\n| 1 | 2 |')).toEqual([
      ['a', 'b'], ['1', '2']
    ])
    expect(parseTableText('a    b\nc    d')).toEqual([['a', 'b'], ['c', 'd']])
    expect(parseTableText('普通段落\n没有表格')).toBeNull()
  })

  it('tableCellFromOffset 把源码偏移换算成单元格坐标', () => {
    const src = '| A | B |\n| --- | --- |\n| 1 | 2 |'
    // 表头 A / B
    expect(tableCellFromOffset(src, src.indexOf('A'))).toEqual({ ri: -1, ci: 0, offset: 0 })
    expect(tableCellFromOffset(src, src.indexOf('B'))).toEqual({ ri: -1, ci: 1, offset: 0 })
    // 分隔行归到表头首格
    expect(tableCellFromOffset(src, src.indexOf('---'))).toEqual({ ri: -1, ci: 0, offset: 0 })
    // 数据行第 0 行第 0/1 列
    expect(tableCellFromOffset(src, src.lastIndexOf('1'))).toEqual({ ri: 0, ci: 0, offset: 0 })
    expect(tableCellFromOffset(src, src.lastIndexOf('2'))).toEqual({ ri: 0, ci: 1, offset: 0 })
    // 单元格内偏移
    const long = '| hello | world |\n| --- | --- |\n| foo bar | baz |'
    expect(tableCellFromOffset(long, long.indexOf('bar'))).toEqual({ ri: 0, ci: 0, offset: 4 })
  })
})

describe('stripMarkdownText', () => {
  it('去掉标记符与链接 URL，保留可见文字', () => {
    expect(stripMarkdownText('# 标题\n**粗体** [链接](http://x)')).toBe('标题\n粗体 链接')
  })
})

describe('renderDocumentHtml 任务列表', () => {
  it('把 [ ] / [x] 渲染成复选框而不是字面文本', () => {
    const html = renderDocumentHtml('- [ ] 待办\n- [x] 完成\n- [X] 大写')
    expect(html).toContain('class="contains-task-list"')
    expect((html.match(/class="task-list-item"/g) || []).length).toBe(3)
    expect(html).toContain('<span class="task-list-checkbox"></span>')
    expect((html.match(/task-list-checkbox checked/g) || []).length).toBe(2)
    expect(html).not.toContain('[ ]')
    expect(html).not.toContain('[x]')
    expect(html).not.toContain('[X]')
    expect(html).toContain('待办')
    expect(html).toContain('完成')
  })

  it('普通列表与行中字面 [x] 不受影响', () => {
    const plain = renderDocumentHtml('- 普通项\n- 另一项')
    expect(plain).not.toContain('contains-task-list')
    expect(plain).not.toContain('task-list-checkbox')
    const inline = renderDocumentHtml('- 说明 [x] 只是文字')
    expect(inline).not.toContain('task-list-checkbox')
    expect(inline).toContain('[x] 只是文字')
  })

  it('只处理列表项首段，第二段开头的 [x] 不转换', () => {
    const html = renderDocumentHtml('- 第一段\n\n  [x] 第二段')
    expect(html).not.toContain('task-list-checkbox')
    expect(html).toContain('[x] 第二段')
  })

  it('支持有序任务列表与嵌套任务列表', () => {
    const ordered = renderDocumentHtml('1. [x] 第一步\n2. [ ] 第二步')
    expect(ordered).toContain('class="contains-task-list"')
    expect(ordered).toContain('task-list-checkbox checked')
    const nested = renderDocumentHtml('- [ ] 父项\n  - [x] 子项')
    expect((nested.match(/class="contains-task-list"/g) || []).length).toBe(2)
    expect((nested.match(/task-list-checkbox/g) || []).length).toBe(2)
  })
})

describe('renderDocumentHtml 引用块', () => {
  it('多行引用逐行渲染为硬换行，不再折叠成一行', () => {
    const html = renderDocumentHtml('> 第一行\n> 第二行\n> 第三行')
    expect(html).toContain('<blockquote>')
    expect(html).toContain('第一行<br>')
    expect(html).toContain('第二行<br>')
    expect(html).toContain('第三行')
  })

  it('空引用行保留为空行占位，不产生多个段落', () => {
    const html = renderDocumentHtml('> 上\n>\n> 下')
    expect((html.match(/<p>/g) || []).length).toBe(1)
    expect(html).toContain('上<br>')
    expect(html).toContain('\u200B')
    expect(html).toContain('下')
  })

  it('围栏代码块里的 > 行不被修改', () => {
    const html = renderDocumentHtml('```txt\n> a\n> b\n```')
    expect(html).toContain('&gt; a\n&gt; b')
    expect(html).not.toContain('&gt; a  ')
  })

  it('引用块与前后普通内容共存', () => {
    const html = renderDocumentHtml('前言\n\n> 甲\n> 乙\n\n后记')
    expect(html).toContain('<p>前言</p>')
    expect(html).toContain('甲<br>')
    expect(html).toContain('<p>后记</p>')
  })
})

describe('斜体渲染', () => {
  it('中文与英文的 *斜体* 都渲染为 <em>', () => {
    expect(renderInlineText('*斜体文字*')).toBe('<em>斜体文字</em>')
    expect(renderInlineText('这是*斜体*文字')).toContain('<em>斜体</em>')
    expect(renderDocumentHtml('*italic* 文本')).toContain('<p><em>italic</em> 文本</p>')
  })
})
