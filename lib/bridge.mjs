/**
 * MiniMax Code（agent.minimax.cn）的 CDP 驱动层。
 *
 * 形态是「任务式」：首页输入 prompt → 提交 → 跳转 /mavis?id=<数字> → agent 执行
 * → 产出渲染在 .matrix-markdown 里。所以对外只有一个 run()：提交、等完、取文本。
 *
 * 驱动方式与 dsh-qwen-chat 相同：专用 Chrome + CDP。MiniMax 没有可用的桌面客户端
 * （官网的桌面端另说），网页端登录一次后 cookie 长期有效。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

export const DEFAULT_PORT = 9335
export const DEFAULT_HOME = 'https://agent.minimax.cn/'
export const DEFAULT_CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

const EDITOR_SEL = 'div.tiptap.ProseMirror'
const SEND_SEL = '[aria-label="发送消息"][role="button"]'
const ATTACH_SEL = '[aria-label="添加附件或技能"]'
const ANSWER_SEL = '.matrix-markdown'
const STATUS_SEL = '.mavis-turn-process-disclosure'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 打开一个 WebSocket（带超时）。 */
function openWebSocket(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket === 'undefined') {
      reject(new Error('当前 Node 没有全局 WebSocket（需要 Node ≥ 22），无法连 CDP'))
      return
    }
    const ws = new WebSocket(url)
    const timer = setTimeout(() => {
      try { ws.close() } catch { /* ignore */ }
      reject(new Error('连接 CDP 超时: ' + url))
    }, timeoutMs)
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(ws) })
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('连接 CDP 失败: ' + url)) })
  })
}

/** 调试端口是否在监听。 */
export async function isCdpAlive(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2500) })
    return r.ok
  } catch { return false }
}

/** 调试端口下的全部 target。 */
export async function listTargets(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(3000) })
    return await r.json()
  } catch { return [] }
}

/** 等调试端口起来。 */
export async function waitForCdp(port, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isCdpAlive(port)) return true
    await sleep(500)
  }
  return false
}

/**
 * 用调试端口拉起专用 Chrome。
 *
 * appMode 用 --app=<url> 启动：窗口没有地址栏、没有标签页，看起来就是一个
 * MiniMax 客户端。关掉它的代价是没法在同一个窗口里开别的网址。
 */
function launchChrome({ exe, profileDir, port, url, appMode = true }) {
  const child = spawn(exe, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--restore-last-session',
    // 屏幕锁定或窗口被遮挡时 Chrome 会节流/冻结后台渲染：定时器停走、DOM 停止更新，
    // 读产出只能拿到空串。这几个开关关掉这类节流。
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    appMode ? `--app=${url}` : url,
  ], { detached: true, stdio: 'ignore', windowsHide: false })
  child.unref()
}

/** 一条 CDP 连接。 */
export class CdpSession {
  constructor(ws, target) {
    this.ws = ws
    this.target = target
    this._id = 0
    this._pending = new Map()
    this._listeners = new Map()
    this._closed = false
    ws.addEventListener('message', (ev) => {
      let msg
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '') } catch { return }
      if (msg.id === undefined) {
        const hs = this._listeners.get(msg.method)
        if (hs) for (const h of hs) { try { h(msg.params || {}) } catch { /* 监听器异常不能拖垮会话 */ } }
        return
      }
      const p = this._pending.get(msg.id)
      if (!p) return
      this._pending.delete(msg.id)
      msg.error
        ? p.reject(new Error(`CDP ${p.method}: ${msg.error.message || JSON.stringify(msg.error)}`))
        : p.resolve(msg.result)
    })
    ws.addEventListener('close', () => {
      this._closed = true
      for (const [, p] of this._pending) p.reject(new Error('CDP socket closed'))
      this._pending.clear()
    })
    ws.addEventListener('error', () => { /* close 会兜底 */ })
  }

  send(method, params = {}, timeoutMs = 20000) {
    if (this._closed) return Promise.reject(new Error('CDP socket closed'))
    const id = ++this._id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id)
        reject(new Error(`CDP ${method} 超时（${timeoutMs}ms）`))
      }, timeoutMs)
      this._pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
        method,
      })
      try { this.ws.send(JSON.stringify({ id, method, params })) }
      catch (e) { clearTimeout(timer); this._pending.delete(id); reject(e) }
    })
  }

  on(method, handler) {
    if (!this._listeners.has(method)) this._listeners.set(method, new Set())
    this._listeners.get(method).add(handler)
    return () => { this._listeners.get(method)?.delete(handler) }
  }

  async evaluate(expression, timeoutMs = 30000) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    }, timeoutMs)
    if (r.exceptionDetails) {
      const d = r.exceptionDetails
      throw new Error('页面脚本异常: ' + (d.exception?.description || d.text || JSON.stringify(d)).slice(0, 500))
    }
    return r.result?.value
  }

  close() {
    try { this.ws.close() } catch { /* ignore */ }
  }
}

/**
 * 注入页面的用量探针。
 *
 * MiniMax 在 `/minimax-cloud/api/v1/session/<id>/message` 的响应里给每条消息带
 * `usage`：`{ total_tokens, context_window, input_tokens, output_tokens, cache_read }`。
 * 表单里实测一条：total_tokens 19516 = input 57 + output 3 + cache_read 19456，
 * context_window 512000。它不是 DOM 内容，所以 hook XHR / fetch 把最近一次
 * 带 total_tokens 的 usage 抄到 `window.__dshUsageHook.last`。
 */
const USAGE_HOOK_SOURCE = String.raw`(() => {
  if (window.__dshUsageHook) return
  const st = { last: null, capturedAt: 0, url: '' }
  window.__dshUsageHook = st
  const grab = (text) => {
    if (!text || typeof text !== 'string') return
    if (text.indexOf('"usage"') < 0 || text.indexOf('total_tokens') < 0) return
    let last = null
    const re = /"usage"\s*:\s*(\{[^{}]*\})/g
    let m
    while ((m = re.exec(text))) {
      try {
        const u = JSON.parse(m[1])
        if (u && typeof u.total_tokens === 'number') last = u
      } catch (e) {}
    }
    if (!last) return
    st.last = last
    st.capturedAt = Date.now()
    st.url = location.href
  }
  const P = XMLHttpRequest.prototype
  if (!P.__dshUsageWrapped) {
    const origOpen = P.open
    const origSend = P.send
    P.open = function (method, url) { try { this.__dshUrl = String(url || '') } catch (e) {} return origOpen.apply(this, arguments) }
    P.send = function () {
      try {
        if (/\/session\/[^/]+\/message/.test(this.__dshUrl || '')) {
          const xhr = this
          xhr.addEventListener('load', () => { try { grab(xhr.responseText) } catch (e) {} })
        }
      } catch (e) {}
      return origSend.apply(this, arguments)
    }
    P.__dshUsageWrapped = true
  }
  try {
    const origFetch = window.fetch
    if (origFetch && !origFetch.__dshUsageWrapped) {
      const wrapped = function () {
        const req = arguments[0]
        const url = typeof req === 'string' ? req : (req && req.url) || ''
        const p = origFetch.apply(this, arguments)
        if (/\/session\/[^/]+\/message/.test(url)) {
          try {
            p.then((resp) => { try { resp.clone().text().then((t) => { try { grab(t) } catch (e) {} }).catch(() => {}) } catch (e) {} }).catch(() => {})
          } catch (e) {}
        }
        return p
      }
      wrapped.__dshUsageWrapped = true
      window.fetch = wrapped
    }
  } catch (e) {}
})()`

export class MinimaxBridge {
  constructor(options = {}) {
    this.port = options.port ?? DEFAULT_PORT
    this.chromeExe = options.chromeExe ?? DEFAULT_CHROME
    this.profileDir = options.profileDir ?? ''
    this.homeUrl = options.siteUrl ?? DEFAULT_HOME
    this.autoLaunch = options.autoLaunch !== false
    /** true = 用 --app 起成独立应用窗口（像客户端），false = 普通浏览器窗口 */
    this.appMode = options.appMode !== false
    this.session = null
    /** 用量探针是否已经通过 addScriptToEvaluateOnNewDocument 挂上 */
    this._usageHookAdded = false
  }

  /** 专用 profile 目录（未配置时落到 %LOCALAPPDATA%\dsh\chrome-profile-minimax）。 */
  static defaultProfileDir() {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    return path.join(base, 'dsh', 'chrome-profile-minimax')
  }

  /** 确保有带调试端口的 MiniMax 页面，并连上它。 */
  async connect({ launchTimeoutMs = 60000 } = {}) {
    if (!this.profileDir) this.profileDir = MinimaxBridge.defaultProfileDir()

    if (!(await isCdpAlive(this.port))) {
      if (!this.autoLaunch) {
        throw new Error(
          `专用 Chrome 没有在运行（127.0.0.1:${this.port} 无响应）。\n` +
          `请手动启动：\n  "${this.chromeExe}" --user-data-dir="${this.profileDir}" --remote-debugging-port=${this.port}\n` +
          '或在插件配置里打开 autoLaunch。'
        )
      }
      if (!this.chromeExe || !fs.existsSync(this.chromeExe)) {
        throw new Error(`找不到 Chrome 主程序：${this.chromeExe || '(未配置 chromeExe)'}，请在插件配置里改成实际路径`)
      }
      fs.mkdirSync(this.profileDir, { recursive: true })
      launchChrome({ exe: this.chromeExe, profileDir: this.profileDir, port: this.port, url: this.homeUrl, appMode: this.appMode })
      if (!(await waitForCdp(this.port, launchTimeoutMs))) {
        throw new Error(`启动 Chrome 后 ${Math.round(launchTimeoutMs / 1000)}s 内调试端口仍不可用（端口 ${this.port}）`)
      }
    }

    const targets = await listTargets(this.port)
    const page = MinimaxBridge.pickTarget(targets)
    if (page) {
      const ws = await openWebSocket(page.webSocketDebuggerUrl)
      this.session = new CdpSession(ws, page)
    } else {
      // 没有 MiniMax 页面：挑一个普通页面导航过去。
      // 不能导航后靠重新 pickTarget 判断——页面还在加载时 /json 里仍是旧 URL，
      // 会被误判成「找不到」。所以直接在这个 session 上轮询 location.href。
      const any = targets.find((t) => t.type === 'page')
      if (!any) throw new Error('连上了调试端口，但没有任何页面可以导航到 MiniMax')
      const ws = await openWebSocket(any.webSocketDebuggerUrl)
      this.session = new CdpSession(ws, any)
      await this.session.send('Page.enable').catch(() => {})
      await this.session.send('Page.navigate', { url: this.homeUrl }).catch(() => {})
      let arrived = false
      for (let i = 0; i < 40 && !arrived; i++) {
        await sleep(500)
        const url = await this.session.evaluate('location.href').catch(() => '')
        arrived = /^https?:\/\/[^/]*minimax\.cn/.test(url)
      }
      if (!arrived) throw new Error('导航到 MiniMax 后页面没有就绪，请确认 Chrome 窗口里能打开 agent.minimax.cn')
    }

    await this.session.send('Runtime.enable').catch(() => {})
    await this.session.send('Page.enable').catch(() => {})
    await this.session.send('Page.bringToFront').catch(() => {})
    // 装用量探针：hook 页面的 XHR / fetch，把 /session/<id>/message 响应里的 usage 留下来
    await this.installUsageHook().catch(() => {})
    return this.session
  }

  /**
   * 装上用量探针（幂等）。
   * 对当前页面立刻执行一次；再用 Page.addScriptToEvaluateOnNewDocument 让之后
   * 每次导航产生的新文档也自动装上。
   */
  async installUsageHook() {
    if (!this.session) return false
    if (!this._usageHookAdded) {
      await this.session.send('Page.addScriptToEvaluateOnNewDocument', { source: USAGE_HOOK_SOURCE }).catch(() => {})
      this._usageHookAdded = true
    }
    await this.session.evaluate(USAGE_HOOK_SOURCE).catch(() => {})
    return true
  }

  /** 清空上一次任务留下的用量，免得把它当成本轮的结果。 */
  async resetUsage() {
    await this.session.evaluate(`(() => {
      const h = window.__dshUsageHook
      if (h) { h.last = null; h.capturedAt = 0; h.url = '' }
      return true
    })()`).catch(() => {})
  }

  /**
   * 最近一次回答的上下文用量。
   *
   * 来源是 /session/<id>/message 响应里的 usage：
   * total_tokens（= input_tokens + output_tokens + cache_read）、context_window
   * （实测 512000）、input_tokens、output_tokens、cache_read。
   * percent = total_tokens / context_window × 100。
   * 还没抓到（新页面、刚清空）时返回 null。
   */
  async readUsage() {
    if (!this.session) return null
    const raw = await this.session.evaluate(`JSON.stringify(window.__dshUsageHook || null)`).catch(() => null)
    if (!raw) return null
    let st
    try { st = JSON.parse(raw) } catch { return null }
    if (!st || !st.last || !st.capturedAt) return null
    const u = st.last
    const total = Number(u.total_tokens)
    const win = Number(u.context_window)
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null)
    return {
      totalTokens: num(u.total_tokens),
      inputTokens: num(u.input_tokens),
      outputTokens: num(u.output_tokens),
      cacheRead: num(u.cache_read),
      contextWindow: num(u.context_window),
      progress: Number.isFinite(total) && Number.isFinite(win) && win > 0 ? total / win : null,
      percent: Number.isFinite(total) && Number.isFinite(win) && win > 0 ? (total / win) * 100 : null,
      capturedAt: st.capturedAt || null,
    }
  }

  static pickTarget(targets) {
    const pages = (targets || []).filter((t) => /^https?:\/\//.test(t.url || ''))
    const mm = pages.filter((t) => /(^|\.)minimax\.cn$/.test(new URL(t.url).hostname))
    if (!mm.length) return null
    // 优先任务页，其次首页
    return mm.find((t) => /\/mavis/.test(t.url)) || mm[0]
  }

  /** 输入框是否已渲染。 */
  async hasComposer() {
    return await this.session.evaluate(`(() => {
      const el = document.querySelector('${EDITOR_SEL}')
      return !!(el && el.getBoundingClientRect().width > 0)
    })()`).catch(() => false)
  }

  /** 当前是否停在登录页。 */
  async isLoginWall() {
    return await this.session.evaluate(`/unified-login|\\/login/.test(location.href)`).catch(() => false)
  }

  /** 回到首页准备新建任务。 */
  async newTask() {
    await this.session.send('Page.navigate', { url: this.homeUrl }).catch(() => {})
    for (let i = 0; i < 60; i++) {
      await sleep(400)
      if (await this.isLoginWall()) {
        throw new Error('MiniMax 要求登录。请在插件拉起的那个 Chrome 窗口里登录一次（微信扫码/手机号），之后 cookie 会复用。')
      }
      if (await this.hasComposer()) return true
    }
    return false
  }

  /** 点进输入框并输入文本。 */
  async type(text) {
    const focused = await this.session.evaluate(`(() => {
      const el = document.querySelector('${EDITOR_SEL}')
      if (!el) return false
      const r = el.getBoundingClientRect()
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: r.x + 20, clientY: r.y + r.height / 2 }))
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: r.x + 20, clientY: r.y + r.height / 2 }))
      el.focus()
      return !!document.activeElement
    })()`).catch(() => false)
    if (!focused) throw new Error('点不进 MiniMax 输入框，页面可能还没加载完')
    await this.session.send('Input.insertText', { text })
    await sleep(400)
  }

  /** 点发送，返回是否确实提交（URL 变成 /mavis?id=）。 */
  async submit() {
    const clicked = await this.session.evaluate(`(() => {
      const b = document.querySelector('${SEND_SEL}')
      if (!b) return 'no-button'
      if (b.getAttribute('aria-disabled') === 'true') return 'disabled'
      b.click()
      return 'clicked'
    })()`)
    if (clicked !== 'clicked') {
      throw new Error(clicked === 'no-button'
        ? '找不到发送按钮（MiniMax 界面可能改版了）'
        : '发送按钮不可用：输入框可能是空的，或当前额度不足')
    }
    for (let i = 0; i < 40; i++) {
      await sleep(500)
      const id = await this.taskId()
      if (id) return id
    }
    return null
  }

  /** 当前任务 id（从 /mavis?id= 取）。 */
  async taskId() {
    return await this.session.evaluate(`(() => {
      const m = location.href.match(/mavis\\?id=(\\d+)/)
      return m ? m[1] : null
    })()`).catch(() => null)
  }

  /**
   * 侧边栏「最近任务」列表。
   *
   * 每一项是一个 button[data-session-rename-trigger]，属性值就是任务 id
   * （改名的那个 id 和 /mavis?id= 是同一个）。分组容器是
   * [data-sidebar-drop-id="recent-sessions"]，项目分组是 "projects"，别取错。
   */
  async sessions({ limit = 50 } = {}) {
    // --app 冷启动时页面要几秒才渲染出侧边栏，直接读会拿到空列表。
    for (let i = 0; i < 24; i++) {
      const ready = await this.session
        .evaluate(`!!document.querySelector('[data-sidebar-drop-id="recent-sessions"]')`)
        .catch(() => false)
      if (ready) break
      await sleep(500)
    }
    const raw = await this.session.evaluate(`(() => {
      const drop = document.querySelector('[data-sidebar-drop-id="recent-sessions"]')
      if (!drop) return JSON.stringify({ items: [], found: false })
      const items = [...drop.querySelectorAll('button[data-session-rename-trigger]')].map((b) => ({
        id: b.getAttribute('data-session-rename-trigger'),
        title: (b.innerText || '').trim().replace(/\\s+/g, ' '),
      })).filter((x) => x.id)
      return JSON.stringify({ items, found: true })
    })()`).catch(() => null)
    if (!raw) return { items: [], found: false, total: 0 }
    const v = JSON.parse(raw)
    return { items: v.items.slice(0, limit), found: v.found, total: v.items.length }
  }

  /** 打开某个已有任务页（用于续跑/查看）。 */
  async openTask(taskId) {
    const url = `${this.homeUrl.replace(/\/+$/, '')}/mavis?id=${encodeURIComponent(taskId)}`
    await this.session.send('Page.navigate', { url }).catch(() => {})
    for (let i = 0; i < 40; i++) {
      await sleep(400)
      const now = await this.taskId()
      if (now === String(taskId)) {
        // 等产出渲染出来
        for (let j = 0; j < 20; j++) {
          await sleep(300)
          const st = await this.readAnswer()
          if (st?.text) return true
        }
        return true
      }
    }
    return false
  }

  /** 读最后一条产出。 */
  async readAnswer() {
    const raw = await this.session.evaluate(`(() => {
      const blocks = [...document.querySelectorAll('${ANSWER_SEL}')]
      if (!blocks.length) return JSON.stringify({ count: 0, text: '', status: '' })
      const last = blocks[blocks.length - 1]
      const text = (last.innerText || '').trim()
      const st = document.querySelector('${STATUS_SEL}')
      const status = st ? (st.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60) : ''
      return JSON.stringify({ count: blocks.length, text, status })
    })()`).catch(() => null)
    return raw ? JSON.parse(raw) : null
  }

  /**
   * 等任务跑完。
   *
   * 判据：有产出文本 + 状态里出现「共执行」（MiniMax 用它标记一轮结束）
   * + 文本连续 quietMs 不再变化。只靠「文本不变」会在 agent 长时间思考时误判，
   * 所以「共执行」是主判据、静默是补充。
   */
  async waitTask({ taskId, timeoutMs = 300000, quietMs = 2500, baseline = null } = {}) {
    const started = Date.now()
    let lastText = ''
    let stableSince = 0
    while (Date.now() - started < timeoutMs) {
      await sleep(900)
      const now = await this.taskId()
      if (taskId && now && now !== taskId) {
        throw new Error(`任务页跳到了别的会话（期望 ${taskId}，当前 ${now}），已中止以免读错产出`)
      }
      const st = await this.readAnswer()
      if (!st || !st.text) { lastText = ''; stableSince = 0; continue }
      // 续跑时页面上还挂着上一轮的回答。它一直静默、状态也一直写着「共执行」，
      // 不先确认「新的一轮出现了」就会立刻返回旧答案。
      if (baseline && st.count <= baseline.count && st.text === baseline.text) {
        lastText = ''
        stableSince = 0
        continue
      }
      if (st.text !== lastText) { lastText = st.text; stableSince = Date.now(); continue }
      const finished = /共执行|已完成|完成/.test(st.status || '')
      if (finished && Date.now() - stableSince >= quietMs) {
        return { text: st.text, status: st.status, seconds: (Date.now() - started) / 1000, truncated: false }
      }
    }
    const st = await this.readAnswer()
    if (st?.text) {
      return { text: st.text, status: st.status, seconds: (Date.now() - started) / 1000, truncated: true }
    }
    throw new Error(`等了 ${Math.round(timeoutMs / 1000)}s 任务没有产出（可能卡住，或额度不足）`)
  }

  /** 输入框里已挂上的文件数。 */
  async countAttachments() {
    return await this.session.evaluate(`(() => {
      const items = [...document.querySelectorAll('[class*="attachment"], [class*="file-item"], [class*="fileItem"], [class*="upload-item"]')]
      return items.filter((el) => el.getBoundingClientRect().width > 0).length
    })()`).catch(() => 0)
  }

  /**
   * 把本地文件挂到输入框。
   *
   * MiniMax 的附件按钮是个下拉（「添加文件或图片 / 从资料空间添加文件 / 技能 …」），
   * 页面里常驻着 accept 为空的 input[type=file]。直接对 input 注入文件即可，
   * 不需要点菜单——这样也避开了 Ant Design 下拉的动画时序。
   *
   * @param {string[]} filePaths
   * @returns {Promise<number>} 实际挂上的数量
   */
  async attachFiles(filePaths) {
    if (!filePaths?.length) return 0
    for (const p of filePaths) {
      if (!fs.existsSync(p)) throw new Error('文件不存在: ' + p)
    }
    const before = await this.countAttachments()

    const doc = await this.session.send('DOM.getDocument', { depth: -1 })
    const q = await this.session.send('DOM.querySelectorAll', {
      nodeId: doc.root.nodeId,
      selector: 'input[type="file"]',
    })
    if (!q.nodeIds?.length) {
      throw new Error('没找到 MiniMax 的文件上传入口（页面结构可能变了）')
    }
    // accept 为空的那个才是通用文件入口
    await this.session.send('DOM.setFileInputFiles', { nodeId: q.nodeIds[0], files: filePaths })

    const want = before + filePaths.length
    for (let i = 0; i < 60; i++) {
      await sleep(500)
      if (await this.countAttachments() >= want) break
    }
    return Math.max(0, (await this.countAttachments()) - before)
  }

  /**
   * 跑一次任务。
   * @param {{prompt: string, files?: string[], timeoutMs?: number, formatHint?: string}} req
   */
  async run(req) {
    const { prompt, files = [], timeoutMs = 300000, formatHint = '', sessionId = '', wait = true } = req
    if (!prompt || !String(prompt).trim()) throw new Error('prompt 不能为空')

    if (!this.session) await this.connect()

    // sessionId 给了就在已有任务页里接着问；否则新开一个任务。
    // 续跑时 taskId 立刻已知，提交后 URL 不会变，所以 submit() 会直接返回它。
    const startedAt = Date.now()
    const resumed = Boolean(sessionId)
    if (resumed) {
      const ok = await this.openTask(sessionId)
      if (!ok) throw new Error(`打不开任务 ${sessionId}（可能已删除，或 id 不对）`)
    } else if (!(await this.newTask())) {
      throw new Error('没能回到 MiniMax 首页（可能卡在登录页或页面改版了）')
    }

    const attached = files.length ? await this.attachFiles(files) : 0
    if (files.length && !attached) {
      throw new Error(`文件没能挂到输入框：${files.join(', ')}\n可能格式不支持或上传超时。`)
    }

    const body = String(formatHint || '').trim()
    await this.type(body ? `${body}\n\n${prompt}` : prompt)

    const baseline = resumed ? await this.readAnswer() : null

    await this.resetUsage()
    const taskId = await this.submit()
    if (!taskId) throw new Error('点了发送但页面没有跳到任务页（/mavis?id=），消息可能没发出去')

    // 不等结果：把 taskId 交回去，调用方稍后用 readSessionAnswer 取
    if (!wait) {
      return {
        answer: '',
        pending: true,
        status: '',
        taskId,
        url: `${this.homeUrl.replace(/\/+$/, '')}/mavis?id=${taskId}`,
        attached,
        resumed,
        ms: Date.now() - startedAt,
      }
    }

    const done = await this.waitTask({ taskId, timeoutMs, baseline })
    // 本轮 /session/<id>/message 响应里的 token 统计（页面 hook 抄下来的）
    const usage = await this.readUsage().catch(() => null)
    return {
      answer: done.text,
      status: done.status,
      taskId,
      url: `${this.homeUrl.replace(/\/+$/, '')}/mavis?id=${taskId}`,
      attached,
      resumed,
      truncated: done.truncated,
      ms: Date.now() - startedAt,
      ...(usage ? { usage } : {}),
    }
  }

  /**
   * 打开指定任务，读出它最后一条回答。
   *
   * 配合 run 的 wait: false 使用：先放手提交，过一会儿用 taskId 回来取。
   * @param {string} taskId 任务 id（run 返回的 taskId）
   * @param {{timeoutMs?: number}} [opts] 最多等多久
   */
  async readSessionAnswer(taskId, { timeoutMs = 300000 } = {}) {
    if (!taskId) throw new Error('读回答需要任务 id（上一次调用返回的 taskId）')
    if (!this.session) await this.connect()
    if (!(await this.openTask(taskId))) {
      throw new Error(`打不开任务 ${taskId}（可能已删除，或 id 不对）`)
    }
    const done = await this.waitTask({ taskId, timeoutMs, baseline: null })
    return { answer: done.text, status: done.status, taskId, pending: !done.text }
  }

  /** 登录状态与页面可达性。 */
  async status() {
    if (!(await isCdpAlive(this.port))) {
      return { cdpAlive: false, port: this.port, chromeExeExists: Boolean(this.chromeExe && fs.existsSync(this.chromeExe)) }
    }
    const targets = await listTargets(this.port)
    const page = MinimaxBridge.pickTarget(targets)
    if (!page) return { cdpAlive: true, pageFound: false, port: this.port }
    try {
      const ws = await openWebSocket(page.webSocketDebuggerUrl)
      const s = new CdpSession(ws, page)
      await s.send('Runtime.enable').catch(() => {})
      const url = await s.evaluate('location.href')
      const loggedIn = !/unified-login|\/login/.test(url)
      const hasComposer = await s.evaluate(`!!document.querySelector('${EDITOR_SEL}')`)
      const lowBalance = await s.evaluate(`/积分余额不足/.test(document.body.innerText || '')`)
      s.close()
      return { cdpAlive: true, pageFound: true, url, loggedIn, hasComposer, lowBalance, port: this.port }
    } catch (e) {
      return { cdpAlive: true, pageFound: true, error: e.message, port: this.port }
    }
  }

  close() {
    try { this.session?.close() } catch { /* ignore */ }
    this.session = null
  }
}
