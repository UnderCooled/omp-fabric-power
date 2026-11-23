# omp-fabric-power — 计划

## 状态

- **初始化：完成**（`package.json` + `src/index.ts`，已 `omp plugin link`，factory 加载已确认）
- **P0 反模式拦截：已完成并验证**（主模型 LongCat + smol deepseek-flash 均通过）
- **P1 schema 查询：已完成并验证**
- **工程化：tsconfig + 全局 tsc 类型检查，已完成并验证**
- **P2 模板库：已砍**（QuickJS 堆 256 MB / 输出 50k 上限，复杂流程应写仓库脚本；代码已删）
- **P3 input 改写：部分完成**（`@role` model 桥接已验证；escaping 改写待做）

## 初始化（✅ 完成）

package.json   # omp.extensions: ["./src/index.ts"]，files: src + hooks
src/index.ts   # 扩展 factory
hooks/pre/fabric-exec-guard.ts   # P0 hook，随包分发
test-hook.ts   # guard 回归测试：29 例断言（`bun run test-hook.ts`），含阴性对照、引号命令、宿主 bash
tsconfig.json   # 类型检查：noEmit，include src + hooks + test-hook.ts

- `omp plugin link .` → user 插件集 `~/.omp/plugins/node_modules/omp-fabric-power`
- `omp plugin doctor` ✔；日志确认 `omp-fabric-power loaded`
- 改 `src/index.ts` **或 `hooks/pre/*.ts`** 后需重启会话（实测 hook 也不热加载；插件目录是指向仓库的 symlink，但模块已加载进内存）

## 目标

拦截模型的 `fabric_exec` 意大利面，用三种手段纠正：
1. **反模式拦截**：扫代码，命中就回注纠正（或直接改写）。
2. **schema 查询**：模型不确定的 `omp` 工具参数，返回官方 schema。
3. **模板库**：按意图（test/build/lint/install）给可改的代码模板。

## 机制（已验证）

omp hook 的 `tool_call` 事件（`toolName === "fabric_exec"`）在工具执行前触发，返回：

| 字段 | 用途 | 状态 |
| --- | --- | --- |
| `additionalContext` | 可信指令，工具结果后以 system 优先级发给模型 | ✅ P0 用了 |
| `input` | **改写后的代码**，工具执行改版 | ⬜ P3 |
| `block` + `reason` | 拦下，reason 作为错误返回 | ✅ 用于「静默出错」的形状（见下） |

**软/硬的分界**：能证明从代码本身就是错的 → `block`；只是风格不好 → `additionalContext`。

| 形状 | 为什么硬拦 |
| --- | --- |
| `omp.read` 后接 `.match/.exec/.search` 且无 `:raw` | 源码文件默认返回摘要视图，计数静默偏小（实测 12944 → 2440 字符） |
| `output_mode` | 不是 `omp.*` 参数，被静默忽略，返回默认形状 |
| `mcp.<server>.<tool>(...)` | 必抛 `Unknown Fabric action`，拦住省一次往返 |
| `omp.bash` cmd 含未加引号的 `\|` `&&` `;` `<` `>` `$(` 反引号 | `output` 已合并 stdout+stderr，管道/重定向纯属多余；拦住逼出「程序里算」的写法 |

其余（`print`、`slice`、shell 工具）保持软提醒：代码本身可能合法，硬拦会白烧回合。`&&` 链 / `cd &&` / 管道 / 重定向已升级为硬拦（未加引号的 shell 元字符）。

加载：插件包 `hooks/pre/` 随包发现；也可 `--hook <file>` 单独加载。

## P0 — 反模式拦截（✅ 完成）

```
hooks/pre/fabric-exec-guard.ts   # 入口
```

**做法**：token 表 + 过滤层（比 regex 好维护）。

1. 从 `omp.bash("...")` / `cmd: "..."` 提取 shell 命令串
2. `split(/[\s|&;]+/)` 切 token
3. 过滤：flag（`-x`）跳过它和它的值；`--` 之后全跳（转发内层）；路径/带点 token 跳过
4. 查表 `SHELL_RULES`，命中就回注

**规则表（13 条）**：

```ts
const SHELL_RULES: Record<string, string> = {
  cd: "use `omp.bash({ cmd, cwd: dir })`, not `cd ... &&`",
  ls: "read dir/file: `omp.read({ path })` (dir gives tree)",
  cat: "read dir/file: `omp.read({ path })`",
  head: "read dir/file: `omp.read({ path })`",
  tail: "read dir/file: `omp.read({ path })`",
  grep: "search: `omp.grep({ pattern, path })` or `extensions.tgrep_search_code`",
  rg: "search: `omp.grep({ pattern, path })` or `extensions.tgrep_search_code`; not `ls | rg`",
  ag: "search: `omp.grep({ pattern, path })`",
  ack: "search: `omp.grep({ pattern, path })`",
  find: "list files: `omp.find({ pattern, path })`",
  awk: "do text work in program (TypeScript), not shell tools",
  sed: "do text work in program (TypeScript), not shell tools",
  echo: "no `echo` markers in cmd (`echo ---`); return structured object (`{step, ok, output}`), not text to parse",
};
```

**额外规则**：
- `&&|\|\||;` → "chain: thunk array + `for` + `if(!r.ok) break`; `map` is eager (runs all steps, no early stop); parallel: `Promise.all`; `||`: branch"
- **未加引号的 shell 元字符（`|` `&&` `;` `<` `>` `$(` 反引号）→ 硬拦**：`omp.bash` 的 `output` 已合并 stdout+stderr，管道/重定向是纯多余。引号内的 `|`（`rg -e 'a|b'`）先剥引号再判，不算违规。
- `return r.output` → "return verdict + failure tail (`r.ok ? '' : r.output.slice(-400)`), not raw output"
- `omp.read(...).output` → "`omp.read` returns a string, not { output }; `.output` is for `omp.bash` results"（A/B 实测：无模板时 smol 写出此 bug）
- 脚本文件（`.py/.js/.mjs/.cjs/.ts` + `python/node/bun/tsx/npx`）→ "script: print JSON, not human text; QuickJS parses JSON fast"
- **平台门控**：`WINDOWS_HOST = process.platform === "win32"`。Windows-only 规则只在 Windows 触发；`$null` / `$env:X` / `%X%` 全平台有效（各平台都不是 bash 语法）。**插件不绑死 Windows。**
- shell（Windows-only）：`bash` 关键字（WSL 陷阱）、盘符或多层相对路径含反斜杠 → 用 `/`（宽匹配 `\w\\\w` 会误伤 `foo\b`、`a\w` 正则，已收窄）、supervised（`name`+`ready`）→ broker 不解析 PATH / 盘符，用 plain `omp.bash` + `async:true`
- shell（全平台）：`$null` → `/dev/null`；`$env:X` → `$X`；`%X%` → `$X`
- `omp.edit` 的 hashline 写法（`{input:"...#TAG"}` 或裸串带 `#TAG`）→ "fabric `omp.edit` = replace mode (`path`/`old_string`/`new_string`); hashline `#TAG` needs a runtime read, cannot be embedded in a program"
- 回注文本用 caveman 级英文（短句、无废话）；标识符 / 反引号 API 名保持原样

**验证结果**：
- 主模型：`cd && ls | rg` → 被拦 → 改用 `omp.read` + JS 过滤 ✅
- smol：同上 ✅
- 零误报：`omp.grep` / `extensions.tgrep_search_code` / `omp.read` 均不触发 ✅

## P1 — schema 查询（✅ 完成并验证）

模型问 `omp.*` 参数时回注 schema。

- 数据源：`pi.getAllTools()`（内存注册表，同步、实时）—— **不做磁盘缓存**：缓存会在装/换插件后变质，`getAllTools()` 本身无开销
- `ToolInfo.parameters` 是 ArkType schema 函数 → `toJsonSchema()` 出 JSON；MCP / 部分 extension 工具直接是 schema 对象
- 工具名是宿主名（`bash`），fabric 里写 `omp.bash` → 查询时剥掉 `omp.` 前缀
- 触发：`/fabric-schema <tool>` 命令；`@fabric: schema <tool>` input 拦截（`handled: true`）
- 回注：`pi.sendUserMessage(schema, { deliverAs: "followUp" })`

**已知缺口 / `omp.ls` 真相**：
- `omp.ls` 是 fabric 真实 core 工具名（`omp-fabric/src/core/omp-tools.ts` 的 `OMP_CORE_TOOL_NAMES` 含 `ls`），fabric 也实现了它（`omp-tools-provider.ts:1056` → `createLsToolDefinition`）
- 权限门 `ompCoreToolDenied` 查 host 激活集：`hostToolForCore('ls')` = `ls`，而 oh-my-pi 的 `BUILTIN_TOOLS` 没有 `ls`（Pi 老工具有，oh-my-pi 删了，只在 legacy shim 留定义）→ 默认永远拒，报 `OMP tool ls is not permitted by OMP's active tool selection`
- 结论：**兼容残留，不是上游误伤**。名字为 pi/pi-fabric 生态保留，能力由 `omp.read`（目录树）/ `omp.find`（扁平列表）顶替
- 实测本会话 79 个工具全部有 schema（无 deferred 缺口）；`bash` schema 含 `cwd`

## 工程化 — tsconfig + 全局 tsc（✅ 完成）

```
tsconfig.json   # noEmit，include src + hooks + test-hook.ts
```

- **不加依赖**：项目无 `typescript` devDependency，用全局 `tsc`（本机 `D:\Scoop\shims\tsc.exe`，版本 7.0.2）
- 关键选项：`moduleResolution: "bundler"`、`allowImportingTsExtensions: true`（`test-hook.ts` 直接 import `.ts`）、`skipLibCheck: true`、`types: []` + `lib: ["ES2022","DOM"]`（无 `@types/node`，`console` 靠 DOM lib）
- 命令：`tsc -p tsconfig.json`
- 验证：0 error（282 files）；探针 `src/__probe.ts` 写 `const probe: number = "x"` → `error TS2322`，删后复跑干净 → 真在检查
- 跳过：没加 `typecheck` script（依赖全局 tsc，换机器就碎）；要加就 `bunx tsc`，但那会拉依赖

## fabric 与宿主的能力差异（✅ 已核）

| 能力 | 宿主 | fabric_exec |
| --- | --- | --- |
| `edit` 模式 | `hashline`（`[PATH#TAG]`，TAG 来自运行时 read/search/write 快照） | **`replace`**（`path`/`old_string`/`new_string`），硬编码于 `omp-tools-provider.ts:251` |
| supervised（`name`+`ready`） | 可用（broker + 外部 shell；本机不解析 PATH/盘符） | **不可用**（`launch.enabled: false`；schema 无 name/ready；类型检查拒绝；运行时抛 `Service launch is disabled in this session.`） |
| 直接 spawn 进程 | n/a | **不能**（QuickJS 全局 + node:vm sandbox 都没有 `require`/`process`/`child_process`） |

- **为什么 fabric 用 replace**：hashline 的 TAG 是**运行时**产物（由 read/search/write 记进 session 的 edit store，且会过期）。fabric 程序是**先写好后执行**的整块代码，模型写程序时不可能知道 TAG —— hashline 在 fabric 里结构上不可用。replace 自包含、不依赖前置 read。
- 副作用：fabric 的 edit **没有 stale 保护**（TAG 正是防「改到已被并发改过的文件」）。
- 另注：`omp-fabric/docs/agents.md:94` 示例写 `omp.edit({ path, edits: [{oldText, newText}] })`，与实际 schema 不符（那是 Cursor exec bridge 的内部 batch 形式）—— 文档疑似过时。

## P2 — 模板库 + 意图匹配（❌ 已砍）

**结论：砍掉。** fabric_exec 模板库对复杂流程没有意义。

- QuickJS 限制的是**堆内存**（默认 256 MB，WASM32 <4 GiB）与**输出**（`maxOutputChars` 50,000），不是代码长度 —— 长程序能跑，但大数据/大输出会撞墙。
- 真实复杂流程（rowme_android：gradle → adb 装真机 → 探针 → 模拟点击 → logcat → 改文件；yyr4ftw：CDP WebSocket 驱动 `.mjs`）本质是 **agentic loop + 子进程计算**，fabric_exec 套不进去。
- 正确形态：**agent 写仓库内脚本**（`tools/*.py` / `*.mjs`），fabric_exec 只负责调用。脚本在仓库里 → 可见、可编辑、可提交。
- A/B 中模板挡住的那个 bug（`omp.read(...).output`）已由 P0 规则覆盖 → 模板边际价值归零。
- 代码已删：`TEMPLATES` / `matchTemplates` / `requestTemplate` / `TEMPLATE_REQUEST` / `fabric-template` 命令；保留 `@fabric: schema` 路径。

**证据**：yyr4ftw 的 CDP 探针写在 `R:\agent_tmp\macro-check.mjs`（临时目录、用完即删），末尾已是 `console.log(JSON.stringify(report))` —— 「脚本 + JSON 输出」是自然形态，不需要模板层。

## P3 — input 直接改写（⬜ 待做）

用 hook 的 `input` 字段把代码改好再执行（而非仅回注）。

**范围（扩）**：除 `cd ${dir} && cmd` → `omp.bash({ cmd, cwd: dir })`，还要覆盖**调用真实 shell 的分隔符与 escaping**。

| 失败模式 | 证据（pond） |
| --- | --- |
| `bash` 在本机解析到 WSL Linux，不是 brush | yyr4ftw：「现在 bash 指向 wsl 了，所以 moli 你要从 brush 或者 pwsh 启动」；rowme_android：「`ready` 模式走了 bash(又是 WSL)」 |
| supervised（`name`+`ready`）不解析 PATH / 盘符 | yyr4ftw：`pwsh` / `pwsh.exe` / `D:/...` / `cmd.exe` 全 `command not found`；只能普通 bash + `timeout: 0` |
| brush heredoc 解析问题 | rowme_android：「brush 的 heredoc 解析问题，改用写文件再 `git commit -F`」 |
| 换 shell 引号规则就变（brush/cmd/nushell/pwsh） | yyr4ftw：靠 shell 试错成本高 |
| `/c/...` MSYS 路径交给原生程序即废 | 实测：Python/Node/cargo 全 `FileNotFoundError`；只有 `C:/...` 通用 |

**两条执行路径（关键）**：
| 路径 | 触发 | shell | PATH / 盘符 |
| --- | --- | --- | --- |
| 有限命令 | `omp.bash({ command })` | 内嵌 brush | 正常（`cd X && ...` 还会被自动提取成 `cwd`） |
| 常驻服务 | `omp.bash({ name, ready })` | broker + 外部 shell | **不解析**（`pwsh` / `cmd.exe` / `D:/...` 全 `command not found`） |

fabric_exec 的两个 runtime（QuickJS / node-process vm）都**不能**直接 spawn 进程 —— sandbox 只有 `__fabricHostCall` / `print` / `payloads` + `GUEST_SETUP` 注入的全局（`omp` / `tools` / `extensions` / `memory` / `state` / `schema` / `compact` / `codemap` / `judgment` / `image` / `judge` / `agents` / `mesh` / `mcp` / `workflow` / `console` / timers），没有 `require` / `process` / `node:child_process`。所以**所有命令都过 `omp.bash` → brush**；想跑 pwsh / cmd / python，只能在 brush 的命令串里调用它们。

- 现状：omp 已内置「提取首行 `cd <path> && ...` 到 `cwd`」→ P3 的原始例子等价完成。
- 风险：escaping 改写要谨慎 —— 引号/转义是上下文相关的，错了会把命令改坏。**优先 P0 回注指导，改写只做最确定的形态**。
- 未做：session 开始时的 front-load 注入（`session_start` handler 无 result 类型，不能返回 `additionalContext`；`tool_result` 可以，是备选）。

### @role model 桥接（✅ 完成）

fabric 的 `agents.run/spawn/handoff/...` 只认 `provider/id` 或 fabric `models.aliases`，不认 OMP 模型角色（`@smol` 等，`~/.omp/agent/agents/*.md` frontmatter 里写的 `model: "@smol"`）。实测 `agents.spawn({ model: "@smol" })` → `Model "@smol" is not available to this OMP session.`。

`src/index.ts` 在 `tool_call`（`fabric_exec`）里把 `model: "@role"` 改写成宿主解析出的 `provider/id`（`input` 字段，执行前生效）。解析用 OMP 内部 `resolveRoleChain` + `roleCandidatePool` + `settings`（`@oh-my-pi/pi-coding-agent/config/*`），取链首可用模型；链含 `modelRoles` 主模型与 `retry.fallbackChains`，所以 `@smol` 主模型不可用时选下一个 fallback。失败时回退 `ctx.models.resolve`。只改 `model:` 字符串值；`@role:level` 不在匹配内，未知 role 原样保留。

- 验证：真实会话探针 `resolveRoleChain("smol", …)` → `["Unisound/u2-flash","baipiao/big-pickle","baipiao/kimi-k3.1-pro"]`（即 `retry.fallbackChains.smol`）；真实 session_start 经 handler 把 `@smol` 改写为 `Unisound/u2-flash`；`tsc` 0 error；`bun run test-hook.ts` 49 例全过。
- 限制：只覆盖 spawn 时选择；运行中 retry 仍由子 OMP session 自己处理，fabric 不集成。只桥接模型，不桥接 omp agent 角色定义本身（systemPrompt/tools/thinking）。

### host bash 里的 fabric_exec（✅ 完成）

19.1.0 把 discoverable 工具挂成 bash 命令后，模型可能走 `bash` 工具执行 `fabric_exec --code '...'`：code 变成字符串，丢失 fabric 的 code preview/语法高亮。`src/index.ts` 的 `tool_call` 在 `bash` 命令匹配 `fabric_exec` 且 `pi.getActiveTools()` 含 `fabric_exec` 时 block，提示改用 `fabric_exec` 工具。条件判断保证在 `fabric_exec` 被挂载的会话（工具不在 active set）不拦，避免切断唯一入口。

- 根因修复仍是 omp-fabric 侧把 `fabric_exec` 定义 `loadMode: "essential"`；本插件没有 host API 钉顶层工具（`setActiveTools` 会被重新挂载，`ToolInfo` 不暴露 `loadMode`，扩展不能写 `tools.commands`）。
- 验证：`tsc -p tsconfig.json` 0 error；临时脚本断言 `blocked.block === true`、普通 bash 不拦、active set 无 `fabric_exec` 时不拦（脚本已删）。

### 主会话限定（✅ 完成）

omp `task` 子代理的工具集来自 agent 定义，插件无法注入；要求它 `fabric_exec` 容易卡死。`SessionHeader.parentSession` 在子代理 session 里指向父会话（实测 `AudioSystem.jsonl:2`），主会话没有。hook 用它把 fabric 简报与 `tool_call` nudge 限定在主会话；`src/index.ts` 的 bash block 与 `task` 建议用 `ctx.agent.kind === "main"` 限定。主会话调 `task` 时只建议改用 fabric 的 `agents.spawn`/`agents.run`，不强制。

- 验证：`tsc` 0 error；`bun run test-hook.ts` 56 例全过（新增 `ext-bash-subagent`、`ext-task-subagent`、`briefing-subagent`、`host-streak-subagent-reset`）。

### nudge 收敛（✅ 完成）

`before_agent_start` 的简报改为每会话一次；`session_compact` 只设短提醒（`fabric_exec reminder`，<400 字符），不再重注全文。`tool_call` 的宿主 nudge（bash 命中、3 连击）改为每会话 3 次预算，用完即静默；`fabric_exec` 用法纠正不设预算（只纠正已执行的调用）。

- 可用性门控：`src/index.ts` 在 `session_start` / `session_switch`（resume）写 `fabric-power-tools` custom entry（`pi.getActiveTools()`）；hook 读该 entry，若 `fabric_exec` 不在 active set 则跳过简报与全部 nudge。无 entry 时按旧行为放行。
- `task` 建议：`ctx.agent.kind === "main"` 且 `pi.getActiveTools()` 含 `fabric_exec`，每会话只建议一次。
- 与 `pi-deferred-context-engine` 的关系：`~/.omp/agent/deferred-tools.json` 把 `fabric_exec` 列入 `alwaysActive`/`neverDefer`，所以本配置下始终可用；DCE 不注入本插件的简报，重复提示来自 hook 的 compaction 重注。
- 引号剥离：`bash` / `$null` / `$env:` / `%X%` 规则先 `unquoted(cmd)`，避免命令参数里的 `bash`（如 jq 模式）误报。
- 验证：`tsc` 0 error；`bun run test-hook.ts` 63 例全过（含 `briefing-no-fabric`、`nudge-no-fabric`、`briefing-reminder`、`nudge-budget`、`ext-task-once`、`ext-task-no-fabric`、`sh-bash-quoted`）。

## 验收

- P0：反模式命中 → 模型下次改用 `cwd` / `omp.read` / `omp.grep` ✅；guard 回归测试 62 例全过（含阴性对照）✅；`output_mode` 规则收窄为仅 `omp.*` 调用，`extensions.tgrep_search_code` 的 `output_mode` 放行 ✅；`before_agent_start` 主会话注入一次 fabric brief（子代理跳过，`display: false`，压缩后仅短提醒），含实测返回形状（`omp.find` 等返回字符串，`omp.bash` 返回 `{ok,output}`，`extensions.*` 返回 `{content,text,isError}`）与「程序内归约后再 return」的示例 ✅；宿主 `bash` 同规则拦截；连续 3 次宿主调用提示合成一个 fabric 程序；`mcp.<server>.<tool>` 报 `Unknown Fabric action` → 指向 `extensions.mcp__<server>_<tool>`；`print(JSON.stringify)` / `.slice(0,N)` / 只 print 不 return 也会被纠正
- P1：模型问 `omp.bash` 参数 → 返回 schema（含 `cwd`） ✅
- 工程化：`tsc -p tsconfig.json` 0 error；探针错误能捕获 ✅
- P3：`cd && cmd` → cwd（omp 已内置）；`@role` model 桥接 ✅；escaping 改写待做
