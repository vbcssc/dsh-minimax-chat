import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, resolveConfig, mapUsage, DEFAULTS } from '../lib/index.js'
import { MinimaxBridge } from '../lib/bridge.mjs'

/** 收集 apply 注册的工具。 */
function collect(config = {}) {
  const tools = []
  const ctx = { tools: { register: (t) => { tools.push(t); return () => {} } } }
  apply(ctx, config)
  return tools
}

test('apply 注册 minimax_chat / minimax_sessions / minimax_status', () => {
  const tools = collect({})
  assert.deepEqual(tools.map((t) => t.name).sort(), ['minimax_chat', 'minimax_sessions', 'minimax_status'])
})

test('enabled=false 时一个工具都不注册', () => {
  const tools = collect({ enabled: false })
  assert.equal(tools.length, 0)
})

test('minimax_chat 的 files 是字符串数组，支持异步提交与只读取结果', () => {
  const task = collect({}).find((t) => t.name === 'minimax_chat')
  // prompt 不再是硬必需：read: true 只读任务、不提交任何东西
  assert.deepEqual(task.parameters.required ?? [], [])
  assert.equal(task.parameters.properties.files.type, 'array')
  assert.equal(task.parameters.properties.files.items.type, 'string')
  assert.equal(task.parameters.properties.wait.type, 'boolean')
  assert.equal(task.parameters.properties.read.type, 'boolean')
  assert.equal(task.parameters.additionalProperties, false)
})

test('minimax_status 不接受任何参数', () => {
  const status = collect({}).find((t) => t.name === 'minimax_status')
  assert.deepEqual(status.parameters.properties, {})
  assert.equal(status.parameters.additionalProperties, false)
})

test('resolveConfig 用默认值兜底', () => {
  const c = resolveConfig({})
  assert.equal(c.cdpPort, DEFAULTS.cdpPort)
  assert.equal(c.timeoutMs, DEFAULTS.timeoutMs)
  assert.equal(c.siteUrl, DEFAULTS.siteUrl)
  assert.equal(c.enabled, true)
})

test('resolveConfig 拒绝非法数值', () => {
  const c = resolveConfig({ cdpPort: 'abc', timeoutMs: -5 })
  assert.equal(c.cdpPort, DEFAULTS.cdpPort)
  assert.equal(c.timeoutMs, DEFAULTS.timeoutMs)
})

test('minimax_sessions 只接受可选 limit', () => {
  const sessions = collect({}).find((t) => t.name === 'minimax_sessions')
  assert.deepEqual(Object.keys(sessions.parameters.properties), ['limit'])
  assert.equal(sessions.parameters.additionalProperties, false)
})

test('minimax_sessions render 区分找不到分组与空列表', () => {
  const sessions = collect({}).find((t) => t.name === 'minimax_sessions')
  assert.match(sessions.output.render({}, { found: false, items: [], total: 0 }), /没有「最近任务」/)
  assert.match(sessions.output.render({}, { found: true, items: [], total: 0 }), /没有历史任务/)
  assert.match(sessions.output.render({}, { found: true, items: [{ id: '1', title: 'a' }], total: 5 }), /共 5 条/)
})

test('minimax_chat 支持 session 续跑参数', () => {
  const task = collect({}).find((t) => t.name === 'minimax_chat')
  assert.equal(task.parameters.properties.session.type, 'string')
})

test('minimax_chat render 带耗时、状态、附件与链接', () => {
  const task = collect({}).find((t) => t.name === 'minimax_chat')
  const r = task.output.render({}, {
    text: 'x', seconds: 12.3, status: '共执行 12 秒', task_id: '123', url: 'https://agent.minimax.cn/mavis?id=123', attached: 2, truncated: false,
  })
  assert.match(r, /12\.3s/)
  assert.match(r, /共执行 12 秒/)
  assert.match(r, /2 个附件/)
  assert.match(r, /mavis\?id=123/)
})

test('minimax_chat render 在截断时说明', () => {
  const task = collect({}).find((t) => t.name === 'minimax_chat')
  const r = task.output.render({}, { text: 'x', seconds: 1, status: '', task_id: '1', url: '', attached: 0, truncated: true })
  assert.match(r, /超时截断/)
})

test('minimax_status render 区分未启动与未登录', () => {
  const status = collect({}).find((t) => t.name === 'minimax_status')
  assert.match(status.output.render({}, { cdpAlive: false, port: 9335 }), /没在监听/)
  assert.match(status.output.render({}, { cdpAlive: true, pageFound: false, port: 9335 }), /没有 agent\.minimax\.cn/)
  assert.match(status.output.render({}, { cdpAlive: true, pageFound: true, loggedIn: false }), /未登录/)
  assert.match(status.output.render({}, { cdpAlive: true, pageFound: true, loggedIn: true, hasComposer: true, lowBalance: true }), /积分余额不足/)
})

test('minimax_chat 拒绝空 prompt', async () => {
  const task = collect({}).find((t) => t.name === 'minimax_chat')
  await assert.rejects(() => task.execute({ prompt: '   ' }, {}), /prompt 不能为空/)
})

test('mapUsage 把 bridge 的 usage 转成 snake_case，缺的字段不写', () => {
  const u = mapUsage({
    totalTokens: 19515, inputTokens: 56, outputTokens: 3, cacheRead: 19456,
    contextWindow: 512000, progress: 0.038115234375, percent: 3.8115234375, capturedAt: 1797318462498,
  })
  assert.equal(u.total_tokens, 19515)
  assert.equal(u.input_tokens, 56)
  assert.equal(u.output_tokens, 3)
  assert.equal(u.cache_read, 19456)
  assert.equal(u.context_window, 512000)
  assert.equal(u.percent, 3.8115234375)
  assert.equal(u.progress, 0.038115234375)
  assert.equal(u.capturedAt, undefined)
  assert.equal(u.captured_at, undefined)
  assert.equal(mapUsage(null), undefined)
  assert.equal(mapUsage({ contextWindow: null, percent: undefined }), undefined)
})

test('minimax_chat 的输出 schema 声明 usage 对象', () => {
  const task = collect({}).find((t) => t.name === 'minimax_chat')
  const u = task.output.schema.properties.usage
  assert.equal(u.type, 'object')
  assert.equal(u.additionalProperties, false)
  assert.deepEqual(Object.keys(u.properties).sort(), [
    'cache_read', 'context_window', 'input_tokens', 'output_tokens', 'percent', 'progress', 'total_tokens',
  ])
})

test('render 在拿到 usage 时显示上下文百分比，没拿到时不显示', () => {
  const task = collect({}).find((t) => t.name === 'minimax_chat')
  const base = { seconds: 7.6, status: '共执行 2 秒', task_id: 't', url: 'u', attached: 0, resumed: false, truncated: false, pending: false }
  const withUsage = task.output.render({}, { ...base, usage: { percent: 3.8115 } })
  assert.match(withUsage, /上下文已用 3\.81%/)
  const without = task.output.render({}, base)
  assert.doesNotMatch(without, /上下文已用/)
})

test('readUsage 解析 MiniMax 的 usage 并算出百分比', async () => {
  const b = new MinimaxBridge({ port: 65533 })
  b.session = {
    evaluate: async () => JSON.stringify({
      last: { total_tokens: 19515, context_window: 512000, input_tokens: 56, output_tokens: 3, cache_read: 19456 },
      capturedAt: 123,
    }),
  }
  const u = await b.readUsage()
  assert.equal(u.totalTokens, 19515)
  assert.equal(u.inputTokens, 56)
  assert.equal(u.outputTokens, 3)
  assert.equal(u.cacheRead, 19456)
  assert.equal(u.contextWindow, 512000)
  assert.ok(Math.abs(u.percent - 3.8115) < 0.001)
  // 还没抓到
  b.session = { evaluate: async () => JSON.stringify({ last: null, capturedAt: 0 }) }
  assert.equal(await b.readUsage(), null)
  // 没有探针
  b.session = { evaluate: async () => 'null' }
  assert.equal(await b.readUsage(), null)
})

test('MinimaxBridge 带有用量探针方法', () => {
  assert.equal(typeof MinimaxBridge.prototype.installUsageHook, 'function')
  assert.equal(typeof MinimaxBridge.prototype.resetUsage, 'function')
  assert.equal(typeof MinimaxBridge.prototype.readUsage, 'function')
})
