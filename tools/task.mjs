#!/usr/bin/env node
/**
 * 命令行入口：把任务交给 MiniMax Code，拿回产出。
 *
 * 两种用法：
 *   node tools/task.mjs "整理这份文档的要点" --file D:/a.md
 *   echo '{"prompt":"...","files":["D:/a.md"],"timeoutMs":300000}' | node tools/task.mjs --stdin-json --json
 *
 * 插件层（lib/index.js）走的是第二种：子进程 + JSON over stdin/stdout。
 */

import { MinimaxBridge, DEFAULT_PORT, DEFAULT_HOME, DEFAULT_CHROME } from '../lib/bridge.mjs'

const HELP = `用法:
  node tools/task.mjs "<任务描述>" [选项]

选项:
  --file <路径>        随任务上传的文件，可多次
  --cdp <端口>         CDP 调试端口（默认 ${DEFAULT_PORT}）
  --exe <路径>         Chrome 主程序（默认 ${DEFAULT_CHROME}）
  --site <url>         站点地址（默认 ${DEFAULT_HOME}）
  --timeout <毫秒>     等待上限（默认 300000）
  --stdin-json         从 stdin 读 JSON 请求
  --json               输出 JSON
  -h, --help           显示本帮助
`

const opts = {
  prompt: '',
  files: [],
  cdp: DEFAULT_PORT,
  exe: DEFAULT_CHROME,
  site: DEFAULT_HOME,
  timeout: 300000,
  stdinJson: false,
  appMode: true,
  json: false,
}

const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  switch (a) {
    case '--file': opts.files.push(argv[++i]); break
    case '--cdp': opts.cdp = Number(argv[++i]) || DEFAULT_PORT; break
    case '--exe': opts.exe = argv[++i]; break
    case '--site': opts.site = argv[++i]; break
    case '--timeout': opts.timeout = Number(argv[++i]) || 300000; break
    case '--stdin-json': opts.stdinJson = true; break
    case '--json': opts.json = true; break
    case '-h': case '--help': console.log(HELP); process.exit(0); break
    default:
      if (a.startsWith('-')) { console.error(`未知参数: ${a}\n${HELP}`); process.exit(2) }
      if (!opts.prompt) opts.prompt = a
  }
}

const out = (obj) => {
  if (opts.json || opts.stdinJson) console.log(JSON.stringify(obj))
  else if (obj.ok) {
    console.log(obj.answer)
    console.log(`\n— ${Math.round(obj.ms / 1000)}s  ${obj.status || ''}  ${obj.url || ''}`)
  } else {
    console.error(`失败: ${obj.error}`)
  }
}

async function readStdin() {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

const bridge = new MinimaxBridge({ port: opts.cdp, chromeExe: opts.exe, siteUrl: opts.site, appMode: opts.appMode })

try {
  if (opts.stdinJson) {
    const raw = await readStdin()
    const j = raw.trim() ? JSON.parse(raw) : {}
    opts.prompt = String(j.prompt ?? opts.prompt)
    opts.files = Array.isArray(j.files) ? j.files.filter(Boolean) : opts.files
    if (Number(j.timeoutMs) > 0) opts.timeout = Number(j.timeoutMs)
    if (j.formatHint !== undefined) opts.formatHint = String(j.formatHint)
    if (j.sessionId !== undefined) opts.sessionId = String(j.sessionId)
    if (j.appMode !== undefined) opts.appMode = j.appMode !== false
    if (j.siteUrl) opts.site = String(j.siteUrl)
    if (j.action !== undefined) opts.action = String(j.action)
    if (j.wait !== undefined) opts.wait = j.wait !== false
  }

  // read 模式：只打开任务读最后一条回答，不提交任何东西
  if (opts.action === 'read') {
    const id = opts.sessionId || ''
    if (!id) throw new Error('read 需要 sessionId（上一次调用返回的 taskId）')
    const r = await bridge.readSessionAnswer(id, { timeoutMs: opts.timeout })
    out({ ok: true, answer: r.answer, status: r.status, taskId: r.taskId, pending: Boolean(r.pending), ms: 0 })
  } else {
    const r = await bridge.run({
      prompt: opts.prompt,
      files: opts.files,
      timeoutMs: opts.timeout,
      formatHint: opts.formatHint || '',
      sessionId: opts.sessionId || '',
      wait: opts.wait !== false,
    })
    out({ ok: true, ...r })
  }
} catch (e) {
  out({ ok: false, error: e?.message || String(e) })
  process.exitCode = 1
} finally {
  bridge.close()
}
