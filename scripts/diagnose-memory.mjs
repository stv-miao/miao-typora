/**
 * Tauri 应用内存诊断脚本
 *
 * 背景：Windows 任务管理器「内存」列显示的是「工作集 (Working Set)」，
 *       它把每个进程映射的共享 Chromium DLL 都算作该进程的占用。
 *       WebView2 是多进程架构（browser/renderer/gpu/utility/crashpad），
 *       同一份 DLL 被 5~6 个进程重复计数，导致加总严重虚高。
 *
 * 本脚本做三件任务管理器做不到的事：
 *   1. 三重归属判定，精确圈定属于本应用的进程族：
 *      a) --webview-exe-name=miaoTypora.exe（WebView2 启动参数自带宿主名，最可靠）
 *      b) 沿 ParentProcessId 父子链
 *      c) --user-data-dir 一致性
 *      （机器上可能有其他软件的 WebView2，如小米电脑管家，不能简单全加）
 *   2. 同时输出「工作集合计」（任务管理器口径）与「私有字节合计」（真实独占）
 *   3. 通过 ExecutablePath 区分 dev (target\debug) 与 build (target\release) 实例
 *
 * 用法：
 *   node scripts/diagnose-memory.mjs              # 单次快照
 *   node scripts/diagnose-memory.mjs --watch 5    # 每 5 秒刷新，观察稳定态
 *
 * 注意：需先启动应用再运行。建议分别启动 dev 与 build 实例做对比。
 */
import { execFileSync } from 'node:child_process'

const WATCH_INDEX = process.argv.indexOf('--watch')
const WATCH_SECONDS = WATCH_INDEX >= 0 ? Number(process.argv[WATCH_INDEX + 1]) || 3 : 0

/**
 * 用 PowerShell 的 CIM 接口一次性抓取全部进程快照。
 * 关键字段：
 *  - WorkingSet64：工作集，任务管理器「内存」列的数据源（含共享 DLL）
 *  - PrivateMemorySize64：私有字节 = 提交大小，进程独占的真实内存
 *  - CommandLine：含 --user-data-dir，用于交叉验证 WebView2 归属
 *
 * 注意：不用 CIM 的 WorkingSetSize/PageFileBytes —— 部分 Windows 版本上
 *       PageFileBytes 恒为 0（实测无效），改用 Get-Process 的对应属性。
 *       CIM 只负责提供 ParentProcessId 与 CommandLine。
 */
const PS_SCRIPT = `
$cim = Get-CimInstance Win32_Process | Where-Object {
  $_.Name -eq 'miaoTypora.exe' -or
  $_.Name -eq 'msedgewebview2.exe' -or
  $_.Name -eq 'miao-typora.exe' -or
  $_.Name -eq 'cargo.exe' -or
  $_.Name -eq 'rustc.exe'
}
$all = foreach ($p in $cim) {
  $gp = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
  [pscustomobject]@{
    ProcessId       = $p.ProcessId
    ParentProcessId = $p.ParentProcessId
    Name            = $p.Name
    ExecutablePath  = $p.ExecutablePath
    CommandLine     = $p.CommandLine
    WorkingSetSize  = if ($gp) { $gp.WorkingSet64 } else { $p.WorkingSetSize }
    PrivateBytes    = if ($gp) { $gp.PrivateMemorySize64 } else { 0 }
  }
}
@($all) | ConvertTo-Json -Compress -Depth 4
`

function snapshot() {
  const raw = execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT
  ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  const parsed = JSON.parse(raw.trim())
  return Array.isArray(parsed) ? parsed : (parsed ? [parsed] : [])
}

const MB = 1024 * 1024
const mb = (bytes) => (Number(bytes || 0) / MB).toFixed(1).padStart(7)
const shortPath = (p) => {
  if (!p) return '(unknown)'
  const m = p.match(/target[\\/](debug|release)[\\/]/i)
  return m ? `...\\target\\${m[1].toLowerCase()}\\...` : p.length > 52 ? '...' + p.slice(-49) : p
}

/**
 * 从根进程出发收集整个进程族：
 *  1) BFS 沿父子链收集所有后代（renderer/gpu/utility/crashpad 都是 browser 的子进程）
 *  2) 用 --webview-exe-name=miaoTypora.exe 反查（宿主进程名，不受父子链断裂影响）
 *  3) 从收集到的 WebView2 命令行提取 --user-data-dir，反查同 data-dir 的进程
 *
 * 【关键】 miaoTypora 进程名可能带 release/debug 后缀差异，而 WebView2 的宿主名
 *         始终是 exe 文件名。三重判定取并集，确保不漏算、不误算小米管家等其他应用。
 */
function collectFamily(root, all) {
  const byParent = new Map()
  for (const p of all) {
    const key = Number(p.ParentProcessId)
    if (!byParent.has(key)) byParent.set(key, [])
    byParent.get(key).push(p)
  }

  const family = [root]
  const seen = new Set([Number(root.ProcessId)])
  const queue = [Number(root.ProcessId)]

  while (queue.length) {
    const pid = queue.shift()
    for (const child of byParent.get(pid) || []) {
      const cid = Number(child.ProcessId)
      if (seen.has(cid)) continue
      seen.add(cid)
      family.push(child)
      queue.push(cid)
    }
  }

  // 判定 2 + 3：宿主名匹配 或 data-dir 匹配，取并集
  const dataDirs = new Set()
  for (const p of family) {
    const m = (p.CommandLine || '').match(/--user-data-dir="?([^"\s]+)"?/i)
    if (m) dataDirs.add(m[1].replace(/"/g, '').toLowerCase())
  }
  for (const p of all) {
    if (seen.has(Number(p.ProcessId))) continue
    if (!/msedgewebview2/i.test(p.Name || '')) continue
    const cmd = (p.CommandLine || '').toLowerCase()
    // 宿主名必须是 miaoTypora，直接排除小米管家等（它们的宿主名是 XiaomiPcManager）
    const hostMatch = /--webview-exe-name=([^\s]+)/i.exec(p.CommandLine || '')
    const isOurs = hostMatch && /^"?miaoTypora\.exe"?$/i.test(hostMatch[1])
    const dirMatch = [...dataDirs].some((d) => cmd.includes(d))
    if (isOurs || dirMatch) {
      seen.add(Number(p.ProcessId))
      family.push(p)
    }
  }
  return family
}

function role(p, isRoot) {
  if (isRoot) return '主进程'
  const cmd = p.CommandLine || ''
  const m = cmd.match(/--type=([^\s]+)/i)
  if (m) return `WebView2 ${m[1]}`
  return 'WebView2 browser'
}

function render() {
  const all = snapshot()
  const roots = all.filter((p) => /^miao-?typora\.exe$/i.test(p.Name || ''))

  const now = new Date().toLocaleTimeString('zh-CN', { hour12: false })
  console.log(`\n[${now}] 进程快照  候选主进程: ${roots.length}  全部相关进程: ${all.length}`)

  if (!roots.length) {
    console.log('  未发现运行中的 miaoTypora.exe。请先启动应用（开发版或打包版）后重试。')
    console.log('  开发版: pnpm tauri dev    打包版: 双击 src-tauri/target/release/miaoTypora.exe')
    return
  }

  for (const root of roots) {
    const isDev = /[\\/]debug[\\/]/i.test(root.ExecutablePath || '')
    const mode = isDev ? 'DEV 开发版' : 'BUILD 打包版'
    const family = collectFamily(root, all)

    console.log(`\n=== ${mode}  PID ${root.ProcessId}  ${shortPath(root.ExecutablePath)} ===`)
    console.log('  角色                           PID      工作集MB    私有MB')
    console.log('  ' + '-'.repeat(64))
    for (const p of family) {
      console.log(
        `  ${role(p, p.ProcessId === root.ProcessId).padEnd(29)} ` +
        `${String(p.ProcessId).padStart(6)}  ${mb(p.WorkingSetSize)}  ${mb(p.PrivateBytes)}`
      )
    }
    const ws = family.reduce((s, p) => s + Number(p.WorkingSetSize || 0), 0)
    const pv = family.reduce((s, p) => s + Number(p.PrivateBytes || 0), 0)
    console.log('  ' + '-'.repeat(64))
    console.log(`  合计 ${family.length} 个进程:  工作集 ${mb(ws)} MB  |  私有字节 ${mb(pv)} MB  |  虚高 ${mb(ws - pv)} MB`)
  }

  if (roots.length >= 2) {
    const dev = roots.filter((r) => /[\\/]debug[\\/]/i.test(r.ExecutablePath || ''))
    const build = roots.filter((r) => /[\\/]release[\\/]/i.test(r.ExecutablePath || ''))
    if (dev.length && build.length) {
      const sum = (rs, key) => rs.reduce((s, r) => s + collectFamily(r, all).reduce((t, p) => t + Number(p[key] || 0), 0), 0)
      const dw = sum(dev, 'WorkingSetSize'), bw = sum(build, 'WorkingSetSize')
      const dp = sum(dev, 'PrivateBytes'), bp = sum(build, 'PrivateBytes')
      console.log(`\n>>> 双实例对比: 工作集 DEV ${mb(dw)} vs BUILD ${mb(bw)} | 私有字节 DEV ${mb(dp)} vs BUILD ${mb(bp)}`)
    }
  }
  console.log('\n提示: 任务管理器「内存」= 工作集（含共享 DLL 重复计数）；私有字节才是进程真实独占内存。')
  console.log('      冷启动后请等待 20~30 秒再读稳定态；用 --watch 5 可持续观察。\n')
}

render()
if (WATCH_SECONDS > 0) {
  const timer = setInterval(render, WATCH_SECONDS * 1000)
  process.on('SIGINT', () => { clearInterval(timer); process.exit(0) })
}
