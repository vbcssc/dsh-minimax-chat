# dsh-minimax-chat

把 [MiniMax Code](https://agent.minimax.cn/) 接进 DeepSeek Harness：把整份文件交给它，只把结论拿回来。

MiniMax Code 是**任务式** agent（首页提交 prompt → `/mavis?id=<数字>` 任务页 → 它自己调工具跑完），
不是一问一答的聊天框。工具名仍然叫 `minimax_chat`，和另外几个 chat 工具保持一致——
「任务式还是问答式」是描述里讲的事，不该让调用方从名字去猜。它的语义是「交一个任务、等它跑完、取产出」，
也可以 `wait: false` 交完就走、`read: true` 稍后取。

## 为什么

主模型读代码要 `grep` / `sed` 一段段取，跨文件追一个功能往往要读十几个文件，几万 token 全落进上下文。
把完整文件交给 MiniMax 在那边读，主模型只收一份结论——上下文不涨，也不用来回取证。

## 安装

```bash
dsh plugin --profile desktop add "link:D:\docker_and_big_models\开源仓库-分析区\dsh-minimax-chat"
```

然后在 `~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles` 里加上 `"dsh-minimax-chat"`，重启 DSH。

## 窗口形态

拉起 Chrome 时用 `--app=<siteUrl>`，窗口没有地址栏、没有标签页，看起来就是一个
MiniMax 客户端。想换回普通浏览器窗口就把配置里的 `appMode` 设成 `false`。

冷启动时页面要几秒才渲染出侧边栏，插件会等它就绪再读任务列表。

## 首次使用：登录一次

插件会用一个**专用 Chrome profile**（默认 `%LOCALAPPDATA%\dsh\chrome-profile-minimax`）拉起 Chrome，
不碰你日常浏览器的数据。第一次调用时那个窗口会停在登录页——在里面扫码或手机号登录一次即可，
之后 cookie 长期复用。

用 `minimax_status` 可以确认状态：

| 返回 | 含义 |
|---|---|
| `cdpAlive: false` | Chrome 没启动 |
| `pageFound: false` | 端口通了但没有 `agent.minimax.cn` 的页面 |
| `loggedIn: false` | 还没登录 |
| `hasComposer: false` | 页面没加载完 |
| `lowBalance: true` | 页面提示「积分余额不足 1000」 |

## 用法

```js
minimax_chat({
  prompt: '这份文件里 SPI 驱动的 probe 流程分几步？每步的关键函数名和它解决的问题。',
  files: ['D:/proj/linux/drivers/spi/spi-rockchip.c'],
})
```

**文件必须走 `files`，不要把内容读出来贴进 `prompt`。** 贴进去的代价：内容先进主模型上下文再原样发出（付两遍）、
大文件会被 `read` 的 limit 截断（它看到残本）、几万字塞一次可能被拒收。

接着某个旧任务继续问：

```js
minimax_sessions({ limit: 10 })          // 拿到任务 id
minimax_chat({
  prompt: '刚才那个结论再展开一步',
  session: '472050109121056',            // 传 session 就在同一个任务里续跑
})
```

命令行等价：

```bash
node tools/task.mjs "概括这份文档" --file "D:/docs/a.md" --json
```

## 实测

| 场景 | 耗时 | 结果 |
|---|---|---|
| 纯问答（3+4） | 12.5s | 回答 `7`，状态「共执行 5 秒」 |
| 传 18KB Markdown 后概括 | 41.9s | `attached: 1`，状态「共执行 39 秒 思考 1 次, 查看 1 个文件」，概括准确 |
| 列出最近任务 | ~5s | 4 条，id 与任务页 `/mavis?id=` 一致 |
| 续跑同一任务 | 10.7s | `resumed: true`，返回新问题的答案而不是上一轮的 |

## 上下文用量（usage）

页面不显示用了多少，但 MiniMax 的 `/minimax-cloud/api/v1/session/<id>/message` 响应里带 `usage`（实测）：

```json
"usage": {"total_tokens": 19516, "context_window": 512000, "input_tokens": 57, "output_tokens": 3, "cache_read": 19456}
```

`total_tokens = input_tokens + output_tokens + cache_read`（57 + 3 + 19456 = 19516）。插件在页面里 hook 了 XHR / fetch，把最近一次带 `total_tokens` 的 usage 抄到 `window.__dshUsageHook`，随 `minimax_chat` 的返回值一起给：

```json
"usage": {
  "total_tokens": 19516,
  "input_tokens": 57,
  "output_tokens": 3,
  "cache_read": 19456,
  "context_window": 512000,
  "percent": 3.81171875,
  "progress": 0.0381171875
}
```

- `percent = total_tokens / context_window × 100`，分母直接用响应里的 `context_window`（实测 512000）。
- 每次 `run()` 发消息前清掉上一轮的记录（`resetUsage()`）；没抓到本轮响应时返回值里没有 `usage` 字段，不拿旧值冒充。
- 工具渲染的首行会显示「上下文已用 x.xx%」。

## 限制

- **额度**：MiniMax Code 是订阅制 + 每日免费积分。页面提示「积分余额不足 1000」时，复杂任务可能跑不动。
- **任务式，慢**：简单问答十几秒，带文件读一遍要几十秒，复杂 agent 任务可能几分钟。别拿它做「几秒能答完」的活。
- **单界面串行**：它驱动的是一个真实 Chrome 窗口，你正在手动用那个窗口时不要调用，会抢输入。
- **只吃本地绝对路径**：远程机器上的文件不在支持范围。
- **产出是 Markdown 文本**：它给不了可编辑的结果，要精确行号、要改代码时直接在主模型里做。

## 文件

| 文件 | 作用 |
|---|---|
| `lib/index.js` | 插件壳：注册 `minimax_chat` / `minimax_status`，参数校验，子进程调度 |
| `lib/bridge.mjs` | CDP 驱动层：启动/连接 Chrome、提交任务、等完成、提取产出、上传附件 |
| `lib/resolve-node.mjs` | 在 Electron 宿主里找到真正的 node 可执行文件 |
| `tools/task.mjs` | 命令行入口：提交任务（插件通过它跑子进程） |
| `tools/sessions.mjs` | 命令行入口：列出最近任务 |
| `cordis.patch.yml` | bundle patch：端口、Chrome 路径、超时等配置 |
| `tests/plugin.test.mjs` | 离线单测（不启动浏览器） |

## 选择器（改版时按这张表改）

| 元素 | 选择器 |
|---|---|
| 输入框 | `div.tiptap.ProseMirror` |
| 发送 | `[aria-label="发送消息"][role="button"]` |
| 附件按钮 | `button[aria-label="添加附件或技能"]` |
| 文件入口 | `input[type="file"]`（accept 为空，接受任意类型） |
| 任务页 | `/mavis?id=<数字>` |
| 产出 | `.matrix-markdown` |
| 执行状态 | `.mavis-turn-process-disclosure`（「共执行 X 秒」） |
| 任务列表分组 | `[data-sidebar-drop-id="recent-sessions"]`（项目分组是 `projects`） |
| 任务项 | `button[data-session-rename-trigger]`，属性值即任务 id |
