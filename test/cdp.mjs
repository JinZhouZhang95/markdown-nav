// 最小 CDP 客户端：启动 Edge（临时 profile）、连到页面目标、导航、执行脚本。
// 调试端口：环境变量 MDN_PORT（多个 worktree 同时跑端到端时各用一个端口），未设置时为各脚本的默认值
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const withTimeout = (promise, ms, what) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error(`timeout ${ms}ms: ${what}`)), ms)
  promise.then((v) => { clearTimeout(t); res(v) }, (e) => { clearTimeout(t); rej(e) })
})

export async function launch({ port = Number(process.env.MDN_PORT) || 9333, headless = true, loadExtension, extraArgs = [] } = {}) {
  // 调试端口已被别的浏览器占用时直接报错：否则 connect 会连到那个浏览器，两次运行互相搅乱
  if (await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok, () => false)) throw new Error(`DevTools port ${port} is already in use`)
  const profileDir = mkdtempSync(join(tmpdir(), 'mdnav-profile-'))
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run', '--no-default-browser-check', '--disable-sync',
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    '--window-size=1400,900',
    ...(headless ? ['--headless=new'] : []),
    ...(loadExtension ? [`--load-extension=${loadExtension}`] : []),
    ...extraArgs,
    'about:blank',
  ]
  const proc = spawn(EDGE, args, { stdio: 'ignore' })
  proc.on('error', (e) => console.error('msedge spawn error:', e.message))
  const base = `http://127.0.0.1:${port}`
  let up = false
  for (let i = 0; i < 100 && !up; i++) {
    try { up = (await fetch(`${base}/json/version`)).ok } catch {}
    if (!up) await sleep(100)
  }
  if (!up) throw new Error('DevTools port did not come up')
  const close = async () => {
    try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
    await sleep(500)
    try { rmSync(profileDir, { recursive: true, force: true }) } catch {}
  }
  return { proc, base, profileDir, close }
}

export async function openWS(url) {
  const ws = new WebSocket(url)
  await withTimeout(new Promise((res, rej) => { ws.onopen = res; ws.onerror = (e) => rej(new Error('ws error')); ws.onclose = () => rej(new Error('ws closed')) }), 10000, `ws open ${url}`)
  let id = 0
  const pending = new Map()
  const events = []
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data)
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
    else if (msg.method) events.push(msg)
  }
  const send = (method, params = {}, sessionId) => withTimeout(new Promise((res, rej) => {
    const myId = ++id
    pending.set(myId, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result)))
    ws.send(JSON.stringify({ id: myId, method, params, ...(sessionId ? { sessionId } : {}) }))
  }), 30000, method)
  return { ws, send, events }
}

export async function connect(base) {
  let target
  for (let i = 0; i < 100 && !target; i++) {
    const list = await (await fetch(`${base}/json/list`)).json()
    target = list.find((t) => t.type === 'page')
    if (!target) await sleep(100)
  }
  if (!target) throw new Error('no page target')
  const { ws, send, events } = await openWS(target.webSocketDebuggerUrl)
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error('evaluate: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text))
    return r.result.value
  }
  const navigate = async (url) => {
    // 丢掉旧的 load 事件，再导航
    for (let i = events.length - 1; i >= 0; i--) if (events[i].method === 'Page.loadEventFired') events.splice(i, 1)
    await send('Page.navigate', { url })
    for (let i = 0; i < 400; i++) {
      const idx = events.findIndex((m) => m.method === 'Page.loadEventFired')
      if (idx >= 0) { events.splice(idx, 1); return }
      await sleep(50)
    }
    throw new Error(`timeout waiting load: ${url}`)
  }
  // 轮询直到表达式为真
  const waitFor = async (expression, ms = 15000) => {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      try { if (await evaluate(expression)) return true } catch {}
      await sleep(100)
    }
    return false
  }
  // 等待某个 CDP 事件出现（返回参数或 null）
  const waitForEvent = async (method, ms = 5000) => {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      const i = events.findIndex((m) => m.method === method)
      if (i >= 0) return events.splice(i, 1)[0].params
      await sleep(50)
    }
    return null
  }
  // 在扩展内容脚本的隔离世界里执行：按 Runtime.executionContextCreated 找主框架里 name 等于扩展 ID 的隔离上下文（最新的优先，已销毁的会报错则跳过）
  const { frameTree } = await send('Page.getFrameTree')
  const topFrameId = frameTree.frame.id
  const evaluateInIsolated = async (worldName, expression) => {
    const ctxs = events.filter((m) => m.method === 'Runtime.executionContextCreated').map((m) => m.params.context)
      .filter((c) => c.auxData?.type === 'isolated' && c.auxData.frameId === topFrameId && (c.name === worldName || c.origin === `chrome-extension://${worldName}`))
    let lastErr
    for (const c of ctxs.reverse()) {
      try {
        const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, contextId: c.id })
        if (r.exceptionDetails) { lastErr = new Error('evaluate: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); continue }
        return r.result.value
      } catch (e) { lastErr = e }
    }
    throw lastErr || new Error('no isolated context for ' + worldName)
  }
  await send('Page.enable')
  await send('Runtime.enable')
  return { send, evaluate, evaluateInIsolated, navigate, waitFor, waitForEvent, events, close: () => ws.close() }}

// 连到扩展的 Service Worker 目标（按 URL 前缀找）
export async function connectSW(base, urlPart) {
  let sw
  for (let i = 0; i < 50 && !sw; i++) {
    const list = await (await fetch(`${base}/json/list`)).json()
    sw = list.find((t) => t.type === 'service_worker' && t.url.includes(urlPart))
    if (!sw) await sleep(200)
  }
  if (!sw) throw new Error('no service worker target ' + urlPart)
  const { ws, send } = await openWS(sw.webSocketDebuggerUrl)
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error('evaluate: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text))
    return r.result.value
  }
  return { evaluate, close: () => ws.close() }
}

// 通过浏览器级连接附着到 Service Worker（flatten 会话），可读 SW 的 console/异常并执行脚本
export async function attachSW(base, urlPart) {
  const { webSocketDebuggerUrl } = await (await fetch(`${base}/json/version`)).json()
  const { ws, send, events } = await openWS(webSocketDebuggerUrl)
  let targetId
  for (let i = 0; i < 50 && !targetId; i++) {
    const { targetInfos } = await send('Target.getTargets')
    targetId = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(urlPart))?.targetId
    if (!targetId) await sleep(200)
  }
  if (!targetId) throw new Error('no service worker ' + urlPart)
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const ssend = (method, params = {}) => send(method, params, sessionId)
  await ssend('Runtime.enable')
  const evaluate = async (expression) => {
    const r = await ssend('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error('evaluate: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text))
    return r.result.value
  }
  const logs = () => events.filter((m) => m.sessionId === sessionId && (m.method === 'Runtime.consoleAPICalled' || m.method === 'Runtime.exceptionThrown'))
    .map((m) => m.method === 'Runtime.exceptionThrown' ? 'EXC ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text) : m.params.type.toUpperCase() + ' ' + m.params.args.map((a) => a.value ?? a.description).join(' ').slice(0, 400))
  return { evaluate, logs, close: () => ws.close() }
}
