#!/usr/bin/env node
/**
 * 列出 MiniMax Code 侧边栏里的最近任务。
 *
 *   node tools/sessions.mjs --json
 *   node tools/sessions.mjs --json --limit 10
 *
 * 插件层（lib/index.js）走的是 JSON over stdout：{ ok, items, total }。
 */

import { MinimaxBridge, DEFAULT_PORT, DEFAULT_CHROME, DEFAULT_HOME } from '../lib/bridge.mjs'

const HELP = `用法:
  node tools/sessions.mjs [选项]

选项:
  --limit <n>          最多返回几条（默认 50）
  --stdin-json         从 stdin 读 JSON 请求
  --cdp <端口>         CDP 调试端口（默认 ${DEFAULT_PORT}）
  --exe <路径>         Chrome 主程序（默认 ${DEFAULT_CHROME}）
  --site <url>         站点地址（默认 ${DEFAULT_HOME}）
  --json               输出 JSON
  -h, --help           显示本帮助
`

const opts = {
  limit: 50,
  cdp: DEFAULT_PORT,
  exe: DEFAULT_CHROME,
  site: DEFAULT_HOME,
  json: false,
  stdinJson: false,
  appMode: true,
}

const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  switch (a) {
    case '--limit': opts.limit = Number(argv[++i]) || 50; break
    case '--cdp': opts.cdp = Number(argv[++i]) || DEFAULT_PORT; break
    case '--exe': opts.exe = argv[++i]; break
    case '--site': opts.site = argv[++i]; break
    case '--json': opts.json = true; break
    case '--stdin-json': opts.stdinJson = true; break
    case '-h': case '--help': console.log(HELP); process.exit(0); break
    default:
      if (a.startsWith('-')) { console.error(`未知参数: ${a}\n${HELP}`); process.exit(2) }
  }
}

const out = (obj) => {
  if (opts.json || opts.stdinJson) { console.log(JSON.stringify(obj)); return }
  if (!obj.ok) { console.error(`失败: ${obj.error}`); return }
  if (!obj.items.length) { console.log('（没有历史任务）'); return }
  for (const it of obj.items) console.log(`${it.id}  ${it.title}`)
  if (obj.total > obj.items.length) console.log(`… 共 ${obj.total} 条，只显示前 ${obj.items.length} 条`)
}

const bridge = new MinimaxBridge({ port: opts.cdp, chromeExe: opts.exe, siteUrl: opts.site, appMode: opts.appMode })

async function readStdin() {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

try {
  if (opts.stdinJson) {
    const raw = await readStdin()
    const j = raw.trim() ? JSON.parse(raw) : {}
    if (Number(j.limit) > 0) opts.limit = Number(j.limit)
    if (j.appMode !== undefined) opts.appMode = j.appMode !== false
  }
  await bridge.connect()
  const r = await bridge.sessions({ limit: opts.limit })
  out({ ok: true, items: r.items, total: r.total, found: r.found })
} catch (e) {
  out({ ok: false, error: e?.message || String(e) })
  process.exitCode = 1
} finally {
  bridge.close()
}
