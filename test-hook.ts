import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import handlerFactory from "./hooks/pre/fabric-exec-guard.ts";
import { rewriteRoleModels } from "./src/index.ts";
import ompFabricPower from "./src/index.ts";
let failed = 0;

const handlers: [string, any][] = [];
await handlerFactory({ on: (e: string, h: any) => handlers.push([e, h]) } as any);
const h = handlers.find(([e]) => e === "tool_call")?.[1];
const onStart = handlers.find(([e]) => e === "before_agent_start")?.[1];
const onSessionStart = handlers.find(([e]) => e === "session_start")?.[1];
const mainCtx = {
  sessionManager: {
    getHeader: () => ({}),
    getEntries: () => [{ type: "custom", customType: "fabric-power-tools", data: { tools: ["fabric_exec", "read", "bash"] } }],
  },
};
const noFabricCtx = {
  sessionManager: {
    getHeader: () => ({}),
    getEntries: () => [{ type: "custom", customType: "fabric-power-tools", data: { tools: ["read", "bash"] } }],
  },
};
const subCtx = { sessionManager: { getHeader: () => ({ parentSession: "parent.jsonl" }) } };


const extHandlers: [string, any][] = [];
ompFabricPower({
  logger: { debug: () => {} },
  on: (e: string, h: any) => extHandlers.push([e, h]),
  registerCommand: () => {},
  getAllTools: () => [],
  getActiveTools: () => ["fabric_exec"],
  sendUserMessage: () => {},
  appendEntry: () => {},
} as any);
const extToolCall = extHandlers.find(([e]) => e === "tool_call")?.[1];
const extCtx = {
  agent: { kind: "main" },
  models: { resolve: (spec: string) => (spec === "@smol" ? { provider: "Unisound", id: "u2-flash" } : undefined) },
};
const extRes = await extToolCall?.(
  { toolName: "fabric_exec", input: { code: 'agents.spawn({ task: "x", model: "@smol" })' } },
  extCtx,
);
const extOk = extRes?.input?.code === 'agents.spawn({ task: "x", model: "Unisound/u2-flash" })';
if (!extOk) failed++;
console.log((extOk ? "ok  " : "FAIL") + " ext-tool-call => " + JSON.stringify(extRes?.input?.code ?? null));
const extPass = await extToolCall?.({ toolName: "read", input: { path: "x" } }, extCtx);
const extPassOk = extPass === undefined;
if (!extPassOk) failed++;
console.log((extPassOk ? "ok  " : "FAIL") + " ext-non-fabric => " + JSON.stringify(extPass));
const extBash = await extToolCall?.({ toolName: "bash", input: { command: "fabric_exec --code 'x'" } }, extCtx);
const extBashOk = extBash?.block === true && String(extBash?.reason ?? "").includes("fabric_exec");
if (!extBashOk) failed++;
console.log((extBashOk ? "ok  " : "FAIL") + " ext-bash-block => " + JSON.stringify(extBash?.reason ?? null));
const extBashSub = await extToolCall?.({ toolName: "bash", input: { command: "fabric_exec --code 'x'" } }, { ...extCtx, agent: { kind: "sub" } });
const extBashSubOk = extBashSub === undefined;
if (!extBashSubOk) failed++;
console.log((extBashSubOk ? "ok  " : "FAIL") + " ext-bash-subagent => " + JSON.stringify(extBashSub));
const extTask = await extToolCall?.({ toolName: "task", input: {} }, extCtx);
const extTaskOk = String(extTask?.additionalContext ?? "").includes("agents.spawn");
if (!extTaskOk) failed++;
console.log((extTaskOk ? "ok  " : "FAIL") + " ext-task-suggest => " + JSON.stringify(extTask?.additionalContext ?? null));
const extTaskSub = await extToolCall?.({ toolName: "task", input: {} }, { ...extCtx, agent: { kind: "sub" } });
const extTaskSubOk = extTaskSub === undefined;
if (!extTaskSubOk) failed++;
console.log((extTaskSubOk ? "ok  " : "FAIL") + " ext-task-subagent => " + JSON.stringify(extTaskSub));
// [name, code, expected] — expected "-" = no hit, otherwise a substring of the injected message.
const cases: [string, string, string][] = [
  ["forward", 'omp.bash({cmd: "npm test -- --grep ls"})', "-"],
  ["forward-cd", 'omp.bash({cmd: "npm run build -- --cd x && ls"})', "stdout and stderr"],
  ["plain", 'omp.bash({cmd: "cd /x && ls"})', "stdout and stderr"],
  ["read-output", 'const p = JSON.parse((await omp.read({ path: "x" })).output);', "omp.read"],
  ["read-ok", 'const p = JSON.parse(await omp.read({ path: "x" }));', "-"],
  ["py-json", 'omp.bash({cmd: "python tools/parse_log.py"})', "print JSON"],
  ["py-mod", 'omp.bash({cmd: "python -m pytest"})', "-"],
  ["js-cdp", 'omp.bash({cmd: "bun R:/agent_tmp/macro-check.mjs"})', "print JSON"],
  ["js-eval", 'omp.bash({cmd: "node -e process.exit(0)"})', "-"],
  ["sh-bash", 'omp.bash({cmd: "bash -c ls"})', "WSL"],
  ["sh-bash-quoted", `omp.bash({cmd: "jq.exe -r 'host .bash.'"})`, "-"],
  ["sh-null", 'omp.bash({cmd: "adb logcat 2>$null"})', "stdout and stderr"],
  ["sh-null-bare", 'omp.bash({cmd: "adb logcat $null"})', "$null"],
  ["sh-env", 'omp.bash({cmd: "echo $env:PATH"})', "$env"],
  ["sh-cmd", 'omp.bash({cmd: "echo %PATH%"})', "%X%"],
  ["sh-cmd-format", 'omp.bash({cmd: "date +%Y%m%d"})', "-"],
  ["sh-bash-word", 'omp.bash({cmd: "git bash-completion --list"})', "-"],
  ["bg-block", 'omp.bash({cmd: "bun run x & ls"})', "stdout and stderr"],
  ["cmd-space-block", 'omp.bash({ cmd : "cd /x && ls" })', "stdout and stderr"],
  ["sh-bslash", 'omp.bash({cmd: "ls C:\\\\Users\\\\unco"})', "backslash"],
  ["sh-fslash", 'omp.bash({cmd: "adb install C:/x/y.apk"})', "-"],
  ["sh-rel", 'omp.bash({cmd: "adb install app\\\\build\\\\outputs\\\\x.apk"})', "backslash"],
  ["sh-regex", 'omp.bash({cmd: "python -c foo\\\\b"})', "-"],
  ["svc-bad", 'omp.bash({ command: "bun run dev", name: "vite", ready: { port: 5173 } })', "supervised"],
  ["svc-ok", 'omp.bash({ command: "bun run dev", async: true })', "-"],
  ["edit-hashline", 'omp.edit({ input: "[a.ts#A1B2] PUT 1.=1: +hi" })', "replace mode"],
  ["edit-bare", 'omp.edit("[a.ts#A1B2] PUT")', "replace mode"],
  ["edit-replace", 'omp.edit({ path: "a.ts", old_string: "a", new_string: "b" })', "-"],
  ["mcp-shape", 'await mcp.pond.pond_search({ query: "x" })', "extensions.mcp__"],
  ["print-json", 'const r = await omp.read({ path: "a" }); print(JSON.stringify(r).slice(0, 100));', "double-encodes"],
  ["print-only", 'const r = await omp.read({ path: "a" }); print(r);', "only prints"],
  ["quoted-pipe", `omp.bash({cmd: "grep -rn 'X' --include=*.kt app/src | head -20; echo ---; sed -n '560,620p' f"})`, "stdout and stderr"],
  ["pipe-block", 'omp.bash({cmd: "ls | head -5"})', "stdout and stderr"],
  ["redirect-block", 'omp.bash({cmd: "bun run x > log.txt"})', "stdout and stderr"],
  ["subshell-block", 'omp.bash({cmd: "echo $(whoami)"})', "stdout and stderr"],
  ["quoted-pipe-ok", `omp.bash({cmd: "fd -e kt 'a|b'"})`, "-"],
  ["slice-head", 'return (await omp.read({ path: "x" })).slice(0, 2000);', "head"],
  ["slice-tail", 'const r = await omp.bash({ cmd: "x", settle: true }); return r.output.slice(-900);', "tail"],
  ["slice-span", 'const t = await omp.read({ path: "x" }); const i = t.indexOf("A"); return t.slice(i, i + 200);', "-"],
  ["read-match", 'const t = await omp.read({ path: "a" }); return (t.match(/@Test/g) ?? []).length;', ":raw"],
  ["read-raw-match", 'const t = await omp.read({ path: "a:raw" }); return (t.match(/@Test/g) ?? []).length;', "-"],
  ["output-dump", 'const r = await omp.bash({ cmd: "cat x", settle: true }); return { out: String(r.output ?? "") };', "derived"],
  ["output-verdict", 'const r = await omp.bash({ cmd: "x", settle: true }); return { ok: r.ok, output: r.ok ? "" : r.output };', "-"],
  ["block-output-mode", 'omp.grep({ pattern: "x", path: "y", output_mode: "files" })', "not an `omp.*` parameter"],
  ["ext-output-mode", 'extensions.tgrep_search_code({ pattern: "x", path: "y", output_mode: "files" })', "-"],
];

// Cases that must be hard-blocked, not merely nudged.
const BLOCKED = new Set(["mcp-shape", "read-match", "block-output-mode", "forward-cd", "plain", "quoted-pipe", "sh-null", "pipe-block", "redirect-block", "subshell-block", "bg-block", "cmd-space-block"]);

// Gates behind `WINDOWS_HOST` cannot fire elsewhere, so their cases would assert
// behavior this host can never produce. Skipped only where the rule is compiled out.
const WINDOWS_ONLY = new Set(["sh-bash", "sh-bslash", "sh-rel", "svc-bad"]);
const active = process.platform === "win32" ? cases : cases.filter(([name]) => !WINDOWS_ONLY.has(name));

for (const [name, code, expect] of active) {
  const res = await h({ toolName: "fabric_exec", input: { code } }, mainCtx);
  const msg: string = res?.additionalContext ?? res?.reason ?? "";
  const ok = (expect === "-" ? msg === "" : msg.includes(expect)) && (BLOCKED.has(name) === !!res?.block);
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name} => ${msg || "(no hit)"}`);
}

const hostCases: [string, string, string][] = [
  ["host-bash", "cd /x && ls && git status --short | head -30", "omp.read"],
];
for (const [name, command, expect] of hostCases) {
  const res = await h({ toolName: "bash", input: { command } }, mainCtx);
  const msg: string = res?.additionalContext ?? "";
  const ok = expect === "-" ? msg === "" : msg.includes(expect);
  if (!ok) failed++;
  console.log((ok ? "ok  " : "FAIL") + " " + name + " => " + (msg || "(no hit)"));
}

// streak: a fabric_exec resets the counter; the 3rd consecutive host call nudges.
await h({ toolName: "fabric_exec", input: { code: 'print("x")' } }, mainCtx);
const streak: any[] = [];
for (let i = 0; i < 3; i++) streak.push(await h({ toolName: "read", input: { path: "x" } }, mainCtx));
const streakOk = !streak[0] && !streak[1] && String(streak[2]?.additionalContext ?? "").includes("batch");
if (!streakOk) failed++;
console.log((streakOk ? "ok  " : "FAIL") + " host-streak => " + JSON.stringify(streak.map((r) => r?.additionalContext ?? null)));

// briefing: fires on the first before_agent_start of a session, then stays quiet.
const skillFixture = join(tmpdir(), "omp-fabric-skill-fixture.md");
writeFileSync(skillFixture, "---\nname: fabric-exec\n---\nFIXTURE_BODY_MARKER\n", "utf8");
process.env.OMP_FABRIC_SKILL = skillFixture;
await onSessionStart?.();
const b1 = await onStart?.({}, mainCtx);
const b2 = await onStart?.({}, mainCtx);
const briefOk =
  String(b1?.message?.content ?? "").includes("fabric_exec guide") &&
  String(b1?.message?.content ?? "").includes("FIXTURE_BODY_MARKER") &&
  b2 === undefined;
if (!briefOk) failed++;
console.log((briefOk ? "ok  " : "FAIL") + " briefing => " + (briefOk ? "skill inlined, once per session, hidden" : JSON.stringify([b1, b2])));

// A missing skill file falls back to the built-in briefing rather than injecting nothing.
process.env.OMP_FABRIC_SKILL = join(tmpdir(), "omp-fabric-skill-does-not-exist.md");
await onSessionStart?.();
const bFallback = await onStart?.({}, mainCtx);
const fallbackOk = String(bFallback?.message?.content ?? "").includes("fabric_exec briefing");
if (!fallbackOk) failed++;
console.log((fallbackOk ? "ok  " : "FAIL") + " briefing-fallback => " + (fallbackOk ? "built-in briefing" : JSON.stringify(bFallback)));
process.env.OMP_FABRIC_SKILL = skillFixture;
await onSessionStart?.();
const subBrief = await onStart?.({}, subCtx);
const subBriefOk = subBrief === undefined;
if (!subBriefOk) failed++;
console.log((subBriefOk ? "ok  " : "FAIL") + " briefing-subagent => " + JSON.stringify(subBrief));
await h({ toolName: "read", input: { path: "x" } }, subCtx);
const subStreak = await h({ toolName: "read", input: { path: "x" } }, mainCtx);
const subStreakOk = subStreak === undefined;
if (!subStreakOk) failed++;
console.log((subStreakOk ? "ok  " : "FAIL") + " host-streak-subagent-reset => " + JSON.stringify(subStreak?.additionalContext ?? null));

const roleResolve = (spec: string) =>
  spec === "@smol"
    ? { provider: "Unisound", id: "u2-flash" }
    : spec === "@slow"
      ? { provider: "longcat_cn", id: "LongCat-2.5-Preview" }
      : undefined;
const roleCases: [string, string, string][] = [
  ["role-smol", 'agents.spawn({ task: "x", model: "@smol" })', 'agents.spawn({ task: "x", model: "Unisound/u2-flash" })'],
  ["role-slow", 'agents.run({ task: "x", model: "@slow" })', 'agents.run({ task: "x", model: "longcat_cn/LongCat-2.5-Preview" })'],
  ["role-unknown", 'agents.run({ task: "x", model: "@nope" })', 'agents.run({ task: "x", model: "@nope" })'],
  ["concrete", 'agents.run({ task: "x", model: "Unisound/u2-flash" })', 'agents.run({ task: "x", model: "Unisound/u2-flash" })'],
  ["not-model", 'agents.run({ task: "use @smol" })', 'agents.run({ task: "use @smol" })'],
];
for (const [name, code, expected] of roleCases) {
  const out = rewriteRoleModels(code, roleResolve);
  const ok = out === expected;
  if (!ok) failed++;
  console.log((ok ? "ok  " : "FAIL") + " " + name + " => " + out);
}

// no-fabric session: briefing and host-tool nudges stay quiet.
await onSessionStart?.();
const bNoFabric = await onStart?.({}, noFabricCtx);
const bNoFabricOk = bNoFabric === undefined;
if (!bNoFabricOk) failed++;
console.log((bNoFabricOk ? "ok  " : "FAIL") + " briefing-no-fabric => " + JSON.stringify(bNoFabric));
const nudgeNoFabric = await h({ toolName: "bash", input: { command: "cd /x && ls" } }, noFabricCtx);
const nudgeNoFabricOk = nudgeNoFabric === undefined;
if (!nudgeNoFabricOk) failed++;
console.log((nudgeNoFabricOk ? "ok  " : "FAIL") + " nudge-no-fabric => " + JSON.stringify(nudgeNoFabric));

// compaction replaces the full guide with a one-line reminder.
await onSessionStart?.();
const bFull = await onStart?.({}, mainCtx);
const onCompact = handlers.find(([e]) => e === "session_compact")?.[1];
await onCompact?.();
const bReminder = await onStart?.({}, mainCtx);
const bReminderOk =
  String(bFull?.message?.content ?? "").includes("fabric_exec guide") &&
  String(bReminder?.message?.content ?? "").includes("fabric_exec reminder") &&
  String(bReminder?.message?.content ?? "").length < 400;
if (!bReminderOk) failed++;
console.log((bReminderOk ? "ok  " : "FAIL") + " briefing-reminder => " + (bReminderOk ? "short reminder after compact" : JSON.stringify(bReminder)));

// nudge budget: three host-tool nudges, then silence.
await onSessionStart?.();
const budget: any[] = [];
for (let i = 0; i < 4; i++) budget.push(await h({ toolName: "bash", input: { command: "cd /x && ls" } }, mainCtx));
const budgetOk =
  budget.slice(0, 3).every((r) => String(r?.additionalContext ?? "").includes("fabric_exec")) &&
  budget[3] === undefined;
if (!budgetOk) failed++;
console.log((budgetOk ? "ok  " : "FAIL") + " nudge-budget => " + JSON.stringify(budget.map((r) => r?.additionalContext ?? null)));

// task suggestion: once per session, and only with fabric_exec active.
const extSessionStart = extHandlers.find(([e]) => e === "session_start")?.[1];
await extSessionStart?.();
const t1 = await extToolCall?.({ toolName: "task", input: {} }, extCtx);
const t2 = await extToolCall?.({ toolName: "task", input: {} }, extCtx);
const taskOnceOk = String(t1?.additionalContext ?? "").includes("agents.spawn") && t2 === undefined;
if (!taskOnceOk) failed++;
console.log((taskOnceOk ? "ok  " : "FAIL") + " ext-task-once => " + JSON.stringify([t1?.additionalContext ?? null, t2]));

const extHandlers2: [string, any][] = [];
ompFabricPower({
  logger: { debug: () => {} },
  on: (e: string, h: any) => extHandlers2.push([e, h]),
  registerCommand: () => {},
  getAllTools: () => [],
  getActiveTools: () => [],
  sendUserMessage: () => {},
  appendEntry: () => {},
} as any);
const extToolCall2 = extHandlers2.find(([e]) => e === "tool_call")?.[1];
const tNoFabric = await extToolCall2?.({ toolName: "task", input: {} }, extCtx);
const tNoFabricOk = tNoFabric === undefined;
if (!tNoFabricOk) failed++;
console.log((tNoFabricOk ? "ok  " : "FAIL") + " ext-task-no-fabric => " + JSON.stringify(tNoFabric));

const total = active.length + hostCases.length + roleCases.length + 17;
if (failed > 0) {
  console.log("\n" + failed + "/" + total + " case(s) failed");
  process.exit(1);
}
console.log("\nall " + total + " cases passed");
