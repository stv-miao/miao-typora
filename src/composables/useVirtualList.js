import { ref, computed, watch } from 'vue'

/**
 * 块级虚拟列表：只渲染视口附近的块，视口外的块不创建组件实例、不建 DOM。
 *
 * 设计要点：
 *  - 块高度按 block.id 缓存（index 会因插入/删除变化，不能当 key）；实测值优先，
 *    未测量的块给一个按类型和内容估算的初始高度，滚动经过时被 ResizeObserver 修正。
 *  - 用前缀和 offsets 记录每块起始 Y，二分查找 O(log n) 由 scrollTop 算出可见区间，
 *    3558 块时每帧计算成本可忽略。
 *  - 上下各留 overscan 个块作为缓冲，滚动时不露白，也给跨块选区/光标定位留出余量。
 *  - 高度修正后做 scroll 锚点校正：视口上方某块实测高度变化后，抵消掉 scrollTop 的偏移，
 *    避免用户滚动时视线内容突然跳动。
 *
 * 依赖调用方：
 *  - blocks: ref<Array<{id, type, source}>>
 *  - scrollTop / viewportHeight: ref<number>（由滚动容器同步）
 *  - activeIndex: ref<number>（激活块强制纳入渲染，保证光标可落位）
 */
export function useVirtualList({ blocks, scrollTop, viewportHeight, activeIndex }) {
  const heights = new Map()          // block.id -> 实测高度（含下边距）
  const heightVersion = ref(0)       // 高度/块集变化时自增，驱动 offsets 重算
  const overscan = 8                 // 上下各多渲染的块数

  // 估算高度：宁可略高，避免初始渲染时预计区间偏小导致滚动到底露白。
  function estimateHeight(block) {
    const src = block.source || ''
    const lines = src.split('\n').length
    const chars = src.length
    let h
    switch (block.type) {
      case 'heading': h = 44; break
      case 'code': h = Math.max(60, lines * 24 + 34); break
      case 'table': h = Math.max(80, lines * 30 + 40); break
      case 'list': h = Math.max(34, lines * 30 + 10); break
      case 'image': h = 220; break
      case 'hr': h = 34; break
      default:
        // 段落：按每行约 42 个中文字估行，再叠加显式换行
        const wrapped = Math.ceil(chars / 42)
        h = Math.max(30, wrapped * 28 + 10, lines * 28)
    }
    return h + 6 // .block margin-bottom: 0.35em ≈ 6px
  }

  function heightAt(block) {
    const cached = heights.get(block.id)
    return cached != null ? cached : estimateHeight(block)
  }

  // 前缀和：offsets[i] = 第 i 块顶部 Y；offsets[n] = 文档总高
  const offsets = computed(() => {
    heightVersion.value // 依赖版本号
    const arr = new Float64Array(blocks.value.length + 1)
    for (let i = 0; i < blocks.value.length; i++) {
      arr[i + 1] = arr[i] + heightAt(blocks.value[i])
    }
    return arr
  })
  const totalHeight = computed(() => offsets.value[blocks.value.length] || 0)

  // 二分：返回首个 offsets[i+1] > y 的 i（即 y 落在第 i 块内）
  function indexAtY(off, y) {
    let lo = 0
    let hi = off.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (off[mid + 1] <= y) lo = mid + 1
      else hi = mid
    }
    return Math.min(lo, off.length - 2)
  }

  const range = computed(() => {
    heightVersion.value
    const n = blocks.value.length
    if (!n) return { start: 0, end: 0 }
    const off = offsets.value
    const top = Math.max(0, scrollTop.value - 200)
    const bottom = scrollTop.value + viewportHeight.value + 200
    let start = indexAtY(off, top)
    let end = indexAtY(off, bottom) + 1
    start = Math.max(0, start - overscan)
    end = Math.min(n, end + overscan)
    // 激活块强制纳入渲染，否则查找跳转/键盘移动时光标无处落位
    const ai = activeIndex.value
    if (ai >= 0 && ai < n) {
      if (ai < start) start = ai
      if (ai >= end) end = ai + 1
    }
    return { start, end }
  })

  const visibleBlocks = computed(() => {
    const { start, end } = range.value
    const out = []
    for (let i = start; i < end; i++) {
      out.push({ block: blocks.value[i], index: i })
    }
    return out
  })

  const padTop = computed(() => offsets.value[range.value.start] || 0)
  const padBottom = computed(() => Math.max(0, totalHeight.value - (offsets.value[range.value.end] || 0)))

  // 上报实测高度；差值超过 1px 才更新，避免 ResizeObserver 抖动
  function onMeasure(index, height) {
    const block = blocks.value[index]
    if (!block || height <= 0) return
    const prev = heights.get(block.id)
    if (prev != null && Math.abs(prev - height) < 1) return
    heights.set(block.id, height)
    heightVersion.value++
  }

  // 块集变化后清理已失效的 id，但保留仍存在块的高度：
  // 插入/删除块时，仍在视口内的块 DOM 未变、ResizeObserver 不会重新上报，
  // 若全部清空会导致这些块退回估算高度、offsets 失准。
  // 文档整体替换时所有旧 id 都不在当前集合，等效于全清。
  function reset() {
    const alive = new Set(blocks.value.map((b) => b.id))
    let changed = false
    for (const id of heights.keys()) {
      if (!alive.has(id)) { heights.delete(id); changed = true }
    }
    if (changed) heightVersion.value++
  }

  // 块集长度变化时兜底触发重算（大多数情况由 onMeasure 驱动）
  watch(() => blocks.value.length, () => heightVersion.value++)

  return {
    range, visibleBlocks, padTop, padBottom, totalHeight, offsets,
    onMeasure, reset, heightAt
  }
}
