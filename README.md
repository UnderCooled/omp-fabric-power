# omp-fabric-power

An OMP plugin that corrects anti-pattern calls in the model's `fabric_exec`. Three mechanisms:

1. **Anti-pattern interception** — scan `fabric_exec` code, inject a correction on hit; shapes provably wrong from the code itself are `block`ed.
2. **Schema query** — return the official schema when the model asks about `omp.*` parameters.
3. **`@role` model bridge** — fabric does not know OMP model roles; rewrite them to the host-resolved `provider/id` before execution.

## Install

```sh
omp plugin install github:UnderCooled/omp-fabric-power
```

`omp plugin doctor` should pass and the log should show `omp-fabric-power loaded`. After editing `src/index.ts` or `hooks/pre/*.ts` you **must restart the session**: hooks are not hot-reloaded; the plugin dir is a symlink to the repo, but the modules are already in memory.

## Files

| File | Purpose |
| --- | --- |
| `package.json` | `omp.extensions: ["./src/index.ts"]`, `files: ["src", "hooks"]` |
| `src/index.ts` | Extension factory: schema query, `@role` bridge, host-bash interception, task suggestion, tool-roster record |
| `hooks/pre/fabric-exec-guard.ts` | P0 hook, shipped with the package |
| `test-hook.ts` | Guard + extension regression tests (`bun run test`) |
| `tsconfig.json` | Type check (noEmit) |

## Mechanism

The omp hook `tool_call` event (`toolName === "fabric_exec"`) fires before the tool runs and may return:

| Field | Purpose |
| --- | --- |
| `additionalContext` | Trusted instruction, sent to the model at system priority after the tool result |
| `input` | Rewritten code; the tool runs the rewrite |
| `block` + `reason` | Block; reason is returned as the error |

**Soft vs hard**: provably wrong from the code itself → `block`; merely poor style → `additionalContext`.

### Hard-blocked shapes

| Shape | Why hard-blocked |
| --- | --- |
| `omp.read` followed by `.match/.exec/.search` with no `:raw` | Source files return a summary view by default; counts silently under-report (measured 12944 → 2440 chars) |
| `output_mode` passed to `omp.*` | Not an `omp.*` parameter; silently ignored, default shape returned |
| `mcp.<server>.<tool>(...)` | Always throws `Unknown Fabric action` |
| `omp.bash` cmd with unquoted `\|` `&&` `;` `<` `>` `$(` backtick | `output` already merges stdout+stderr; pipes/redirects are pure overhead |

### Soft reminders (injected, not blocked)

`print`/`console.log` without return, `.slice(0,N)` truncation, `return r.output`, `omp.read(...).output`, scripts printing human text, `omp.edit` hashline form, shell keywords (`cd`/`ls`/`cat`/`grep`/`rg`/`find`/`awk`/`sed`/`echo`). The code may be legal; blocking it burns a round trip for nothing.

### Shell rule table (13 entries)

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
  sed: "edits -> `omp.edit`; not shell tools",
  echo: "no `echo` markers in cmd; return structured object, not text to parse",
};
```

**Extra rules**:

- `&&|\|\||;` → chaining: thunk array + `for` + `if(!r.ok) break`; `map` is eager (runs everything, no early stop); parallel: `Promise.all`; `||`: branch
- **Unquoted shell metacharacters** (`|` `&&` `;` `<` `>` `$(` backtick) → hard block. A `|` inside quotes (`rg -e 'a|b'`) is stripped first, so it is not a violation
- `return r.output` → return a verdict plus failure tail, not raw output
- `omp.read(...).output` → `omp.read` returns a string; `.output` belongs to `omp.bash`
- Script files (`.py/.js/.mjs/.cjs/.ts` + `python/node/bun/tsx/npx`) → print JSON, not human text
- Injected text is caveman-level English (short sentences, no filler); identifiers and backticked API names stay verbatim

### Platform gating

`WINDOWS_HOST = process.platform === "win32"`. Windows-only rules (`bash` keyword landing in WSL, backslash paths, supervised not resolving PATH/drive letters) fire only on Windows; `$null` / `$env:X` / `%X%` are cross-platform (none are bash syntax anywhere). The plugin is not tied to Windows.

## fabric vs host capability differences (verified)

| Capability | Host | fabric_exec |
| --- | --- | --- |
| `edit` mode | `hashline` (`[PATH#TAG]`, TAG from a runtime snapshot) | **`replace`** (`path`/`old_string`/`new_string`), hardcoded in `omp-tools-provider.ts:251` |
| supervised (`name`+`ready`) | Available (broker + external shell; this host resolves no PATH/drive letters) | **Unavailable** (`launch.enabled: false`, throws `Service launch is disabled in this session.`) |
| Direct process spawn | n/a | **Impossible** (QuickJS sandbox has no `require`/`process`/`child_process`) |

fabric uses replace because hashline's TAG is a runtime artifact the model cannot know while writing the program; the side effect is that fabric edit has no stale protection.

## Schema query

- Triggers: `/fabric-schema <tool>` command; `@fabric: schema <tool>` input interception (`handled: true`)
- Source: `pi.getAllTools()` (in-memory registry, synchronous, live) — no disk cache; a cache goes stale after installing or swapping plugins
- `ToolInfo.parameters` is an ArkType schema function → `toJsonSchema()`; MCP and some extension tools give a schema object directly
- Tool names are host names (`bash`); fabric writes `omp.bash` → the query strips the `omp.` prefix
- Injection: `pi.sendUserMessage(schema, { deliverAs: "followUp" })`

**Known gap / the `omp.ls` truth**: `omp.ls` is a real fabric core tool name, but the permission gate `ompCoreToolDenied` checks the host's active set, and oh-my-pi's `BUILTIN_TOOLS` has no `ls` → denied by default. Compatibility residue; `omp.read` (directory tree) / `omp.find` (flat list) cover it.

## @role model bridge

fabric's `agents.run/spawn/handoff/...` accept only `provider/id` or fabric `models.aliases`, not OMP model roles (`@smol`, etc.). `src/index.ts` rewrites `model: "@role"` to the host-resolved `provider/id` in the `tool_call` (`fabric_exec`) handler, via the `input` field, effective before execution. Resolution uses OMP internals `resolveRoleChain` + `roleCandidatePool` + `settings`, taking the first available model of the chain; the chain includes the `modelRoles` primary and `retry.fallbackChains`. On failure it falls back to `ctx.models.resolve`. Only the `model:` string value is rewritten; `@role:level` is not matched, and unknown roles pass through.

**Limitations**: covers only spawn-time selection; in-run retry stays with the child OMP session, fabric does not integrate it. It bridges the model only, not the omp agent role definition itself (systemPrompt/tools/thinking).

## Main-session briefing and nudges

- `before_agent_start`: one fabric briefing in the main session (`display: false`; subagents skip); after `session_compact` only a sub-400-char reminder is injected
- The briefing text prefers `skill://fabric-exec`'s SKILL.md (read on each injection, so editing the skill needs no restart); falls back to a built-in `BRIEFING`
- `tool_call` nudge: three host tool calls in a row → suggest one fabric program; budget of three per session, then silence
- Availability gate: `session_start` / `session_switch` write a `fabric-power-tools` custom entry; the hook reads it and skips the briefing and all nudges when `fabric_exec` is not in the active set
- Subagent sessions (`parentSession` present) stay fully silent

## fabric_exec inside host bash

Since 19.1.0 discoverable tools are mounted as bash commands, so the model may run `fabric_exec --code '...'` through `bash`, losing the code preview. `src/index.ts` blocks it when the bash command matches `fabric_exec` and `fabric_exec` is in the active set, and points to the `fabric_exec` tool. The condition keeps sessions where `fabric_exec` is not mounted working.

omp-fabric now defines `fabric_exec` with `loadMode: "essential"` (`fabric-exec-tool.ts`), so it stays top-level and is not deferred out of the model-facing set. This plugin has no host API to pin a top-level tool; the block is the guard rail.

## task suggestion

omp `task` children get exactly the tools in their agent definition; a plugin cannot inject one. A child whose definition lists `fabric_exec` can call it — verified: a `mechanic` child ran `fabric_exec({ code: "return 1+1" })` → `2`. A child that does not list it has no such tool, so demanding `fabric_exec` from it deadlocks. `src/index.ts` suggests fabric's `agents.spawn`/`agents.run` instead when the main session (`ctx.agent.kind === "main"`) calls `task`, once per session.

## Engineering

- `typescript` is a devDependency, so the type check is pinned and reproducible: `bun run typecheck` (`tsc --noEmit`)
- Key options: `moduleResolution: "bundler"`, `allowImportingTsExtensions: true`, `skipLibCheck: true`, `types: ["node"]`, `lib: ["ES2022","DOM"]`
- Verified: 0 errors; a probe `const probe: number = "x"` gives `error TS2322`, and a rerun after deleting it is clean

## Tests

```sh
bun install
bun run typecheck
bun run test
```

Covers guard rules (including negative controls, quoted commands, host bash), streak/budget, one-shot briefing and its built-in fallback, compaction reminder, subagent silence, no-fabric silence, `@role` bridge, host bash block, and the task suggestion: 68 assertions, of which the four Windows-only gates (`sh-bash`, `sh-bslash`, `sh-rel`, `svc-bad`) run only on `win32`, where the rules are compiled in.

The briefing reads `OMP_FABRIC_SKILL` when set, otherwise `~/.omp/agent/skills/fabric-exec/SKILL.md`, so the suite runs against a fixture instead of a machine-specific path.

`.github/workflows/ci.yml` runs typecheck and tests on `ubuntu-latest` and `windows-latest` for every push to `main` and every pull request.

## Dropped / not done

- **P2 template library: dropped**. QuickJS limits heap (256 MB) and output (50k chars), not code length. Complex flows are agentic loops plus subprocess compute; write repo-local scripts (`tools/*.py` / `*.mjs`) and let `fabric_exec` call them.
- **P3 escaping rewrite: not done**. `cd <path> && ...` is already extracted to `cwd` by omp. Quote/escape rewriting is context-dependent and risky; prefer P0 reminders.
- **session_start front-load injection: not done** (the handler has no result type).
