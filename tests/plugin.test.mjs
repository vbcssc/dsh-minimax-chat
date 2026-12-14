import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, resolveConfig, DEFAULTS } from '../lib/index.js'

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
