/**
 * dsh-minimax-chat —— 把 MiniMax Code（agent.minimax.cn）接进 DeepSeek Harness。
 *
 * 架构：插件是薄壳，真正干活的是 tools/task.mjs（独立 node 子进程）。
 * 子进程用 CDP 驱动一个专用 Chrome：提交任务、等 agent 跑完、把产出原文交给模型。
 *
 * 为什么走子进程：CDP 那套逻辑需要长时间轮询（任务可能跑几分钟），放在插件进程里
 * 会和 DSH 的事件循环互相拖累；子进程还便于单独跑 `node tools/task.mjs` 排查。
 */

import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolveRuntime } from './resolve-node.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TASK_MJS = path.join(HERE, '..', 'tools', 'task.mjs')
const SESSIONS_MJS = path.join(HERE, '..', 'tools', 'sessions.mjs')

export const name = 'dsh-minimax-chat'
export const inject = ['tools']

const DEFAULTS = {
  enabled: true,
  cdpPort: 9335,
  chromeExe: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  profileDir: '',
  siteUrl: 'https://agent.minimax.cn/',
  timeoutMs: 300000,
  appMode: true,
  newTaskPerCall: true,
  formatHint: '',
}

const DEFAULT_FORMAT_HINT = ''

function num(v, fallback) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function resolveConfig(raw = {}) {
  const c = raw || {}
  return {
    enabled: c.enabled !== false,
    cdpPort: num(c.cdpPort, DEFAULTS.cdpPort),
    chromeExe: typeof c.chromeExe === 'string' && c.chromeExe ? c.chromeExe : DEFAULTS.chromeExe,
    profileDir: typeof c.profileDir === 'string' ? c.profileDir : DEFAULTS.profileDir,
    siteUrl: typeof c.siteUrl === 'string' && c.siteUrl ? c.siteUrl : DEFAULTS.siteUrl,
    timeoutMs: num(c.timeoutMs, DEFAULTS.timeoutMs),
    appMode: c.appMode !== false,
    newTaskPerCall: c.newTaskPerCall !== false,
    formatHint: typeof c.formatHint === 'string' ? c.formatHint : DEFAULTS.formatHint,
  }
}

/** 跑一次 tools/task.mjs，解析它打印的 JSON。 */
function runScript(runtime, payload, opts = {}) {
  const { script = TASK_MJS, signal, timeoutMs = 600000, timeoutMessage = 'MiniMax 任务超时', failLabel = 'MiniMax 调用失败' } = opts
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(runtime.file, [script, '--stdin-json', '--json'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...(runtime.env || {}) },
      })
    } catch (e) {
      reject(new Error(`启动子进程失败: ${e.message}`))
      return
    }

    let out = ''
    let err = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* ignore */ }
      reject(new Error(`${timeoutMessage}（>${Math.round(timeoutMs / 1000)}s）`))
    }, timeoutMs)

    const onAbort = () => { try { child.kill() } catch { /* ignore */ } }
    signal?.addEventListener?.('abort', onAbort, { once: true })

    child.stdout.on('data', (d) => { out += d.toString() })
    child.stderr.on('data', (d) => { err += d.toString() })
    child.on('error', (e) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      reject(new Error(`${failLabel}: ${e.message}`))
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      const line = out.trim().split('\n').filter(Boolean).pop()
      if (!line) {
        reject(new Error(`${failLabel}（退出码 ${code}）: ${err.trim().slice(-400) || '无输出'}`))
        return
      }
      try { resolve(JSON.parse(line)) }
      catch { reject(new Error(`${failLabel}：子进程输出不是 JSON: ${line.slice(0, 300)}`)) }
    })

    try { child.stdin.end(JSON.stringify(payload)) }
    catch (e) { reject(new Error(`${failLabel}: 写入 stdin 失败 ${e.message}`)) }
  })
}

const TASK_DESCRIPTION = [
  '把任务交给本机「MiniMax Code」（agent.minimax.cn）执行，返回它的产出正文。',
  '',
  '何时使用：',
  '- 要一份长文档、研究报告、代码分析或方案整理，且不想让主模型读完整材料。',
  '- 手上有本地文件（PDF/Word/Excel/PPT/MD/代码），想让 MiniMax 读完再回答。',
  '- 任务需要多步执行（MiniMax Code 是 agent，会自己调工具），而你只想要结果。',
  '',
  '何时不用：',
  '- 几秒就能答完的小问题：MiniMax 要开任务、跑 agent，通常几十秒到几分钟。',
  '- 要生成图片：它这里只回文本产出。',
  '- 用户正在手动操作 MiniMax 窗口时不要调用：会抢同一个界面。',
  '',
  '用法：',
  '- 一次只交一个任务；`prompt` 写清要什么，不要贴文件内容。',
  '- 有本地文件就放进 `files`（绝对路径，可多个）。**不要**先 read 出来再拼进 `prompt`——那样内容会先进主模型上下文，大文件还会被截断。',
  '- 任务是异步的：返回里有 `task_id` 和 `url`，可以打开链接看执行过程。',
  '- 首次使用前需要在插件拉起的那个 Chrome 窗口里登录一次 MiniMax 账号。',
  '',
  '返回 `text` 是产出正文；`truncated` 为 true 表示等到超时只拿到已生成部分；',
  '`status` 是页面上的执行状态（例如「共执行 12 秒」）。',
  '',
  '上下文用量：每次回答的返回值里带 usage，是本轮 message 响应里的真实统计——',
  'total_tokens 是这轮的上下文 tokens 总量（含 cache_read），context_window 是模型窗口（实测 512000），',
  'usage.percent = total_tokens / context_window × 100。要判断任务还剩多少空间，看 usage.percent。',
].join('\n')

const TASK_PARAMETERS = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      description: '任务描述，写清要它做什么。不要在这里贴文件内容——那是 files 的活儿，'
        + '贴进来既占你的上下文，也受输入框长度限制。',
    },
    files: {
      type: 'array',
      items: { type: 'string' },
      description: '随任务上传的本地文件绝对路径。支持 PDF/Word/Excel/PPT/MD/TXT/代码/图片等。'
        + '读的是全文而不是摘要（实测 17KB 文档的中间和末尾标记都能答对）；'
        + '实测 19 个文件全部可见，20 个时最后一个出现过传达异常，建议不超过 19 个。',
    },
    timeout_ms: { type: 'number', description: '等待上限，毫秒。默认 300000；复杂任务可调大。' },
    wait: {
      type: 'boolean',
      description: '默认 true：提交后等结果再返回。设成 false 就是异步提交——提交完立刻返回 task_id，'
        + '不等执行。适合长任务：拿到 id 后过一段时间用 read: true 回来取结果。',
    },
    read: {
      type: 'boolean',
      description: '只读不提交：打开 session 指定的任务，读出它最后一条回答。配合 wait: false 取结果。'
        + '设成 true 时不需要 prompt。',
    },
    session: {
      type: 'string',
      description: '接着某个已有任务继续问（任务 id，来自 minimax_sessions）。不传就新开一个任务。',
    },
  },
  required: [],
  additionalProperties: false,
}

/**
 * 把 bridge 的 usage 转成工具输出的 snake_case 字段。
 * 只带上确实拿到的数字（null / undefined 不写，免得 schema 校验失败）。
 */
export function mapUsage(u) {
  if (!u || typeof u !== 'object') return undefined
  const num = (v) => (v === null || v === undefined || v === '' ? undefined : (Number.isFinite(Number(v)) ? Number(v) : undefined))
  const out = {}
  for (const [from, to] of [
    ['totalTokens', 'total_tokens'], ['inputTokens', 'input_tokens'], ['outputTokens', 'output_tokens'],
    ['cacheRead', 'cache_read'], ['contextWindow', 'context_window'], ['percent', 'percent'], ['progress', 'progress'],
  ]) {
    const v = num(u[from])
    if (v !== undefined) out[to] = v
  }
  return Object.keys(out).length ? out : undefined
}

const TASK_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'MiniMax 的产出正文' },
      status: { type: 'string', description: '页面上的执行状态，例如「共执行 12 秒」' },
      seconds: { type: 'number', description: '耗时（秒）' },
      task_id: { type: 'string', description: '任务 id，可据此打开任务页' },
      url: { type: 'string', description: '可直接打开的任务页地址' },
      attached: { type: 'number', description: '实际挂上的附件数' },
      truncated: { type: 'boolean', description: '是否因超时只拿到部分产出' },
      resumed: { type: 'boolean', description: '是否在已有任务上续跑（而不是新开任务）' },
      pending: { type: 'boolean', description: 'true 表示这次只提交了任务，结果还没取回' },
      usage: {
        type: 'object',
        description: '本次回答的上下文用量，来自 MiniMax 的 message 响应：'
          + 'total_tokens 是这轮消耗的上下文 tokens（含 cache_read），context_window 是窗口大小（实测 512000），'
          + 'percent = total_tokens / context_window × 100。只反映最近一次回答时的状态；没抓到响应时不出现。',
        properties: {
          total_tokens: { type: 'number', description: '本轮上下文 tokens 总量（= input + output + cache_read）' },
          input_tokens: { type: 'number', description: '本轮新输入的 tokens' },
          output_tokens: { type: 'number', description: '本轮输出的 tokens' },
          cache_read: { type: 'number', description: '命中缓存的输入 tokens' },
          context_window: { type: 'number', description: '模型的上下文窗口大小' },
          percent: { type: 'number', description: '已用百分比，0~100' },
          progress: { type: 'number', description: '已用比例，0~1，等于 percent/100' },
        },
        additionalProperties: false,
      },
    },
    required: ['text'],
    additionalProperties: false,
  },
  render: (_args, value) => {
    const bits = [`${value.seconds.toFixed(1)}s`]
    if (value.status) bits.push(value.status)
    if (value.attached) bits.push(`${value.attached} 个附件`)
    if (value.truncated) bits.push('超时截断，仅为已生成部分')
    if (value.usage && Number.isFinite(Number(value.usage.percent))) bits.push(`上下文已用 ${Number(value.usage.percent).toFixed(2)}%`)
    bits.push(value.url || `任务 ${value.task_id}`)
    return bits.join(' · ')
  },
}

const SESSIONS_DESCRIPTION = [
  '列出 MiniMax Code 侧边栏里的最近任务（标题 + 任务 id）。',
  '',
  '何时使用：',
  '- 想接着某个旧任务继续问，但只记得标题：拿到 id 后传给 minimax_chat 的 session。',
  '- 想确认刚才那次调用建出了哪个任务。',
  '',
  '返回按侧边栏顺序，最近的在前。total 是总数，超过 limit 时只返回前 limit 条。',
].join('\n')

const SESSIONS_PARAMETERS = {
  type: 'object',
  properties: {
    limit: { type: 'number', description: '最多返回几条，默认 50。' },
  },
  additionalProperties: false,
}

const SESSIONS_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '任务 id，可传给 minimax_chat 的 session' },
            title: { type: 'string', description: '任务标题（MiniMax 用首条消息摘要）' },
          },
          required: ['id', 'title'],
          additionalProperties: false,
        },
      },
      total: { type: 'number', description: '总条数' },
      found: { type: 'boolean', description: '侧边栏里是否找到「最近任务」分组' },
    },
    required: ['items'],
    additionalProperties: false,
  },
  render: (_args, v) => {
    if (!v.found) return '侧边栏里没有「最近任务」（可能还没登录或页面没加载完）'
    if (!v.items?.length) return '（没有历史任务）'
    return `${v.items.length} 条${v.total > v.items.length ? `（共 ${v.total} 条）` : ''}`
  },
}

const STATUS_DESCRIPTION = [
  '检查 MiniMax Code 是否可被驱动：调试端口是否在监听、页面是否打开、是否已登录。',
  '',
  '何时使用：',
  '- `minimax_chat` 报连接失败、找不到页面、要求登录时，先用它定位是哪一环断了。',
  '- 用户问「MiniMax 插件能用吗」「要不要登录」时。',
  '',
  '返回 `cdpAlive`、`pageFound`、`loggedIn`、`hasComposer`、`lowBalance`，',
  '分别对应「Chrome 没起来」「页面没开」「没登录」「页面没加载完」「积分余额不足」五类故障。',
].join('\n')

const STATUS_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      cdpAlive: { type: 'boolean', description: '调试端口是否在监听' },
      pageFound: { type: 'boolean', description: '是否找到 MiniMax 页面' },
      loggedIn: { type: 'boolean', description: '是否已登录' },
      hasComposer: { type: 'boolean', description: '输入框是否已渲染' },
      lowBalance: { type: 'boolean', description: '页面是否提示积分余额不足' },
      url: { type: 'string', description: '当前页面地址' },
      port: { type: 'number', description: '使用的调试端口' },
      error: { type: 'string', description: '探测过程中的错误' },
    },
    additionalProperties: true,
  },
  render: (_args, v) => {
    if (!v.cdpAlive) return `调试端口 ${v.port} 没在监听：MiniMax 的 Chrome 没启动`
    if (!v.pageFound) return '端口通了，但没有 agent.minimax.cn 的页面'
    if (v.error) return `页面探测出错：${v.error}`
    const bits = [v.loggedIn ? '已登录' : '未登录（需要在插件拉起的 Chrome 里登录一次）']
    if (!v.hasComposer) bits.push('输入框未渲染')
    if (v.lowBalance) bits.push('积分余额不足 1000')
    return bits.join(' · ')
  },
}

/**
 * 插件入口。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} rawConfig
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) return

  const runtime = resolveRuntime()
  const basePayload = {
    cdpPort: config.cdpPort,
    chromeExe: config.chromeExe,
    profileDir: config.profileDir,
    siteUrl: config.siteUrl,
    appMode: config.appMode,
    newTaskPerCall: config.newTaskPerCall,
    formatHint: config.formatHint,
  }

  ctx.tools.register({
    name: 'minimax_chat',
    description: TASK_DESCRIPTION,
    parameters: TASK_PARAMETERS,
    output: TASK_OUTPUT,
    async execute(args, exec) {
      const readOnly = args.read === true
      const sessionId = String(args.session ?? '').trim()
      const timeoutMs = num(args.timeout_ms, config.timeoutMs)
      if (readOnly) {
        if (!sessionId) throw new Error('read: true 需要同时给 session（上一次调用返回的 task_id）')
        const r = await runScript(runtime, {
          action: 'read',
          sessionId,
          timeoutMs,
        }, {
          signal: exec.signal,
          timeoutMs: timeoutMs + 60000,
          failLabel: '读取 MiniMax 回答失败',
        })
        if (!r?.ok) throw new Error(r?.error || '读取 MiniMax 回答失败（无返回）')
        return {
          text: String(r.answer ?? ''),
          status: String(r.status ?? ''),
          seconds: 0,
          task_id: String(r.taskId ?? sessionId),
          url: '',
          attached: 0,
          resumed: true,
          truncated: false,
          pending: Boolean(r.pending),
        }
      }
      const prompt = String(args.prompt ?? '').trim()
      if (!prompt) throw new Error('prompt 不能为空')
      const files = Array.isArray(args.files) ? args.files.map((p) => String(p ?? '').trim()).filter(Boolean) : []
      for (const p of files) {
        if (!path.isAbsolute(p)) throw new Error('files 必须是绝对路径：' + p)
      }

      const r = await runScript(runtime, {
        prompt,
        files,
        timeoutMs,
        formatHint: config.formatHint,
        sessionId,
        wait: args.wait !== false,
      }, {
        signal: exec.signal,
        timeoutMs: timeoutMs + 60000,
        timeoutMessage: `MiniMax 任务超时（>${Math.round(timeoutMs / 1000)}s）`,
        failLabel: 'MiniMax 任务失败',
      })

      if (!r?.ok) throw new Error(r?.error || 'MiniMax 任务失败（无返回）')
      return {
        text: String(r.answer ?? ''),
        status: String(r.status ?? ''),
        seconds: Number(r.ms ?? 0) / 1000,
        task_id: String(r.taskId ?? ''),
        url: String(r.url ?? ''),
        attached: Number(r.attached ?? 0),
        resumed: Boolean(r.resumed),
        truncated: Boolean(r.truncated),
        pending: Boolean(r.pending),
        ...(mapUsage(r.usage) ? { usage: mapUsage(r.usage) } : {}),
      }
    },
  })

  ctx.tools.register({
    name: 'minimax_sessions',
    description: SESSIONS_DESCRIPTION,
    parameters: SESSIONS_PARAMETERS,
    output: SESSIONS_OUTPUT,
    async execute(args, exec) {
      const limit = num(args.limit, 50)
      const r = await runScript(runtime, { limit }, {
        script: SESSIONS_MJS,
        signal: exec.signal,
        timeoutMs: 120000,
        timeoutMessage: '列出 MiniMax 任务超时（>120s）',
        failLabel: 'MiniMax 会话列表失败',
      })
      if (!r?.ok) throw new Error(r?.error || 'MiniMax 会话列表失败（无返回）')
      return {
        items: Array.isArray(r.items)
          ? r.items.map((x) => ({ id: String(x?.id ?? ''), title: String(x?.title ?? '') })).filter((x) => x.id)
          : [],
        total: Number(r.total ?? 0),
        found: Boolean(r.found),
      }
    },
  })

  ctx.tools.register({
    name: 'minimax_status',
    description: STATUS_DESCRIPTION,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: STATUS_OUTPUT,
    async execute() {
      const { MinimaxBridge } = await import('./bridge.mjs')
      const bridge = new MinimaxBridge({
        port: config.cdpPort,
        chromeExe: config.chromeExe,
        profileDir: config.profileDir,
        siteUrl: config.siteUrl,
        appMode: config.appMode,
        autoLaunch: false,
      })
      try {
        return await bridge.status()
      } finally {
        bridge.close()
      }
    },
  })
}

export { resolveConfig, runScript, DEFAULTS, DEFAULT_FORMAT_HINT }
