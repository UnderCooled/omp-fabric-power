import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HookAPI, HookContext } from "@oh-my-pi/pi-coding-agent/extensibility/hooks";

// Windows-only shell traps: `bash` lands in WSL, backslash paths, supervised PATH resolution.
const WINDOWS_HOST = process.platform === "win32";

// shell cmd token -> fix. On hit, inject as trusted instruction, send after tool result.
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
  sed: "`sed -n 'a,bp'` -> `omp.read({ path: 'file:a-b' })`; edits -> `omp.edit`; not shell tools",
  echo: "no `echo` markers in cmd (`echo ---`); return structured object (`{step, ok, output}`), not text to parse",
};

const readQuoted = (s: string, start: number): { v: string; end: number } => {
  const q = s[start];
  let out = "";
  for (let i = start + 1; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") { out += s[i + 1] ?? ""; i++; continue; }
    if (c === q) return { v: out, end: i + 1 };
    out += c;
  }
  return { v: out, end: s.length };
};

const cmdStrings = (code: string): string[] => {
  const out: string[] = [];
  // `cmd :` with a space before the colon is the same call; without `\s*` it escaped every gate.
  const re = /(?:cmd\s*:\s*|omp\.bash\s*\(\s*)(['"`])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const { v, end } = readQuoted(code, m.index + m[0].length - 1);
    out.push(v);
    re.lastIndex = end;
  }
  return out;
};

// `output_mode` is a valid extensions.tgrep_search_code parameter but is ignored by
// omp.* calls; only flag it when the nearest preceding call token is `omp.`.
const hasOmpParam = (code: string, param: string): boolean => {
  const re = new RegExp(`\\b${param}\\s*:`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (code.lastIndexOf("omp.", m.index) > code.lastIndexOf("extensions.", m.index)) return true;
  }
  return false;
};

// A new command starts after `||`, `&&`, `|`, `;` or a newline.
const SEGMENT_SPLIT = /\|\||&&|[|;\n]/;

// Quoted spans are stripped before metacharacter tests: `rg -e 'a|b'` is not a pipe.
const unquoted = (cmd: string): string => cmd.replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/gs, "");

// First violating tool in one command segment; scanning stops at the first hit.
// Quotes are stripped first (keyword match only); `--` forwards the rest; flags / env / paths are skipped.
const hitOf = (segment: string): string | undefined => {
  for (const t of segment.replace(/['"`]/g, "").trim().split(/\s+/)) {
    if (t === "") continue;
    if (t === "--") return undefined;
    if (t.startsWith("-")) continue;
    if (/^[A-Za-z_]\w*=/.test(t)) continue;
    if (/[/\\]/.test(t) || t.includes(".")) continue;
    const msg = SHELL_RULES[t];
    if (msg) return msg;
  }
  return undefined;
};

const hitsFor = (cmds: string[], code: string): string[] => {
  const hits = new Set<string>();
  for (const cmd of cmds) {
    // Quoted spans are stripped once per command; five rules below test the same text.
    const uq = unquoted(cmd);
    if (/&&|\|\||;/.test(uq)) hits.add("chain: thunk array + `for` + `if(!r.ok) break`; `map` is eager (runs all steps, no early stop); parallel: `Promise.all`; `||`: branch");

    if (/\b(?:python3?|py|node|bun|tsx|npx)\s+[^&|;]*\.(?:py|js|mjs|cjs|ts)\b/.test(cmd)) {
      hits.add("script: print JSON, not human text; QuickJS parses JSON fast");
    }

    // Windows-only: brush 就是 bash，`bash` 关键字会落到 WSL Linux。
    // `(?![\w.-])` keeps `bash-completion` / `bash.rc` from reading as an invocation.
    if (WINDOWS_HOST && /\bbash(?:\.exe)?(?![\w.-])/.test(uq)) {
      hits.add("`bash` resolves to WSL Linux here, not brush — brush already is bash; drop the `bash -c` wrapper");
    }
    // PowerShell / cmd 专有语法（各平台都不算 bash）。
    if (/\$null\b/.test(uq)) hits.add("`$null` is PowerShell, not bash — use `/dev/null`");
    if (/\$env:/.test(uq)) hits.add("`$env:X` is PowerShell, not bash — use `$X`");
    // Needs both `%` delimiters and no neighbour on either side: `date +%Y%m%d` is bash.
    if (/(?<![+%\w])%[A-Za-z][A-Za-z0-9_]*%(?![\w%])/.test(uq)) hits.add("`%X%` is cmd.exe, not bash — use `$X`");
    // Windows-only: 路径里的反斜杠在 bash 里是转义符。只认盘符绝对路径或多层相对路径 ——
    // 宽匹配（\w\\\w）会误伤正则（foo\b、a\w），已收窄。
    if (WINDOWS_HOST && (/[A-Za-z]:\\/.test(cmd) || /(?:^|[\s"'=])\w+(?:\\\w+){2,}/.test(cmd))) {
      hits.add("backslash path separator: use `/` (`C:/Users/...`); bash treats backslash as escape");
    }
    for (const seg of cmd.split(SEGMENT_SPLIT)) {
      const hit = hitOf(seg);
      if (hit) hits.add(hit);
    }
  }
  if (/return\s+r\.output\b/.test(code)) hits.add("return a verdict, not raw output: `{ ok: r.ok, output: r.ok ? '' : r.output }`");
  if (/String\s*\(\s*\w+\.output\b/.test(code) && /return\b/.test(code)) {
    hits.add("return what you derived (counts, ids, verdict), not `String(r.output)` — the caller cannot act on a dump");
  }

  // omp.read returns a display view: long files are elided, so any parse or count silently
  // under-reports (11 @Test read as 0 on a 20 KB file). Parsing needs the :raw selector.
  if (/omp\.read\s*\(/.test(code) && /\.(?:match|exec|search)\s*\(/.test(code) && !/:raw/.test(code)) {
    hits.add("\`omp.read\` returns an ELIDED display view — long files lose their middle, so counts come out low; use \`{ path: \"file:raw\" }\` (or \`\"file:a-b:raw\"\`) when you parse");
  }

  // OMP-loaded MCP tools are captured tools; the `mcp.<server>.<tool>` proxy only answers for
  // servers Fabric itself pools, so the guessed shape throws `Unknown Fabric action`.
  if (/\bmcp\.\w+\.\w+\s*\(/.test(code)) {
    hits.add("MCP call shape: OMP-loaded tools are `extensions.mcp__<server>_<tool>(args)`; `mcp.<server>.<tool>(...)` throws `Unknown Fabric action` (only Fabric-pooled servers answer there — check `mcp.servers()`)");
  }

  // The return value is the tool result; printing it instead loses structure and tail.
  if (/(?:print|console\.log)\s*\(\s*JSON\.stringify\s*\(/.test(code)) {
    hits.add("`print(JSON.stringify(x))` double-encodes: `return x`, fabric serializes the return value");
  }
  if (/\.slice\(\s*(?:0\s*,\s*\d+|-\d+)\s*\)/.test(code)) {
    hits.add("`.slice(0, N)` is `head` and `.slice(-N)` is `tail`: extract the span you need — `indexOf`/`match` for a needle, `split` + `filter` for structure — or `return` the whole value (large output spills to `artifact://`)");
  }
  if (/\b(?:print|console\.log)\s*\(/.test(code) && !/\breturn\b/.test(code) && /\b(?:omp|extensions|mcp)\.\w+/.test(code)) {
    hits.add("program only prints: `return` the value — printed text is not a result to build on");
  }

  // omp.read returns a string; `.output` belongs to omp.bash results.
  if (/\bomp\.read\b[^;]{0,120}\)\s*\.output\b/.test(code)) {
    hits.add("`omp.read` returns a string, not { output }; `.output` is for `omp.bash` results");
  }

  // fabric `omp.edit` is replace mode; hashline's TAG comes from a runtime read.
  if (/omp\.edit\(\s*\{[\s\S]{0,200}?\binput\s*:/.test(code) || /omp\.edit\(\s*['"`][^'"`]*#[0-9a-fA-F]{4}/.test(code)) {
    hits.add("fabric `omp.edit` = replace mode (`path` / `old_string` / `new_string`); hashline `#TAG` needs a runtime read, cannot be embedded in a program");
  }

  // Windows-only: supervised (name+ready) 走 broker + 外部 shell，不解析 PATH / 盘符。
  if (WINDOWS_HOST && /\bname\s*:/.test(code) && /\bready\s*:/.test(code)) {
    hits.add("supervised (name+ready) uses the broker's external shell — it resolves neither PATH nor drive letters (pwsh / cmd.exe / D:/... all fail); use plain omp.bash with async:true for long-running services");
  }
  return [...hits];
};


// Shapes that do NOT fail: the call runs and returns wrong data. A nudge can be ignored (I
// ignored one), and nothing in the result tells the model it was short-changed, so these are
// blocked outright. Block only what is provably wrong from the code itself.
const blockingFor = (code: string): string[] => {
  const out: string[] = [];
  // omp.bash merges stdout and stderr into `output`, so pipes and redirects are pure
  // overhead - the program can split/filter/match instead. Quoted spans are stripped
  // first so `rg -e 'a|b'` is not a false positive.
  for (const cmd of cmdStrings(code)) {
    if (/[|&;<>`]|\$\(|\n/.test(unquoted(cmd))) {
      out.push("shell metacharacter in `omp.bash` cmd - `output` already merges stdout and stderr, so pipes/redirects are redundant (filter/parse in the program, or `omp.read`/`omp.grep`/`omp.find`); `&&`/`;` are separate steps: separate `omp.bash` calls or a thunk array with early stop");
      break;
    }
  }
  if (/omp\.read\s*\(/.test(code) && /\.(?:match|exec|search)\s*\(/.test(code) && !/:raw/.test(code)) {
    out.push("`omp.read` returns a summary view for source files (a 2.4 KB .kt came back as 2440 of 12944 chars; a 20 KB test file lost its middle), so parsing without `:raw` silently under-counts. Use `{ path: \"file:raw\" }`.");
  }
  if (hasOmpParam(code, "output_mode")) {
    out.push("`output_mode` is not an `omp.*` parameter - it is ignored, so the call quietly returns the default shape. Use `omp.grep({ pattern, path })` and parse the returned string.");
  }
  if (/\bmcp\.\w+\.\w+\s*\(/.test(code)) {
    out.push("OMP-loaded MCP tools are `extensions.mcp__<server>_<tool>(args)`; `mcp.<server>.<tool>(...)` throws `Unknown Fabric action`.");
  }
  return out;
};

// The extension records the session's live tool roster on session_start; the hook
// reads it to stay quiet in sessions where fabric_exec is not reachable.
const fabricAvailable = (ctx: HookContext): boolean => {
  const entries = ctx.sessionManager.getEntries();
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.type === "custom" && e.customType === "fabric-power-tools") {
      const data: unknown = e.data;
      if (data && typeof data === "object" && "tools" in data) {
        const tools: unknown = data.tools;
        return Array.isArray(tools) && tools.includes("fabric_exec");
      }
      return false;
    }
  }
  return true;
};

// Host tools one fabric program could have batched; a streak this long gets a nudge.
const HOST_TOOLS = new Set(["read", "grep", "find", "glob", "bash", "write", "edit"]);
const HOST_STREAK_NUDGE = 3;

// Injected once per session so a model that never read the fabric docs still writes
// fabric-shaped programs before its first tool call. Compaction injects a short reminder.
const BRIEFING = [
  "fabric_exec briefing (mandatory for this session)",
  "",
  "OMP core tools exist ONLY inside `fabric_exec`, as `omp.*`. A direct `read` / `grep` / `bash` / `edit` call is a rejected call shape, not a missing capability: reissue the same work as `omp.read` / `omp.grep` / `omp.bash` / `omp.edit` inside one program.",
  "",
  "- `omp.bash({ cmd, cwd })` — never `cd ... &&`.",
  "- Chain: thunk array + `for` + `if (!r.ok) break`. Parallel: `Promise.all`. `||`: branch.",
  "- `settle: true` — a nonzero exit is evidence, not an exception.",
  "- Exact signatures. Other keys are ignored or error — do not guess `command`, `stdout`, or `output_mode`:",
  "    omp.read({ path })                                 -> string  (dir = tree, \"file:12-40\" = range)",
  "    omp.grep({ pattern, path, context?, ignoreCase? }) -> string",
  "    omp.find({ pattern, path, limit? })                -> string",
  "    omp.bash({ cmd, cwd?, settle?, async?, timeout? }) -> { ok, output }",
  "    omp.edit({ path, old_string, new_string })         -> { ok, output }",
  "    omp.write({ path, text })                          -> { ok, output }",
  "    extensions.mcp__<server>_<tool>(args)              -> { content, text, isError }",
  "- `omp.read` / `omp.grep` / `omp.find` return ONE STRING. `for (const f of result)` iterates characters — split first: `result.split(\"\\n\")`.",
  "- Shell tools map to core tools: `ls`/`cat` -> `omp.read`, `grep` -> `omp.grep`, `find` -> `omp.find`, `sed`/`awk` -> compute in the program.",
  "- `mcp.<server>.<tool>(...)` throws `Unknown Fabric action` — MCP tools live under `extensions.`.",
  "- Investigate before reading: `omp.grep` the symbol or `omp.read` the dir tree first, then read only the files those hits point at.",
  "- Consume the result inside the program — index it, filter it, count it, pick the fields you need — then `return` that small derived object. That is the whole point of fabric.",
  "- `JSON.stringify` only to ship a value as text, `JSON.parse` only on a string. Never stringify a result you already hold.",
  "- Reduce, never truncate. `.slice(0, N)` is `head` and `.slice(-N)` is `tail`: extract the span you need — `indexOf`/`match` for a needle, `split` + `filter`/`map` for structure, a `Map` for counts — or `return` the whole value (large output spills to `artifact://`).",
  "- One program does the whole job: several related calls in one `fabric_exec` beat several round trips, and a single call wrapped in `print` gains nothing.",
  "",
  "Example:",
  'const f = await omp.find({ pattern: "*.kt", path: "src" });',
  'const lines = f.split("\\n");',
  'return { total: lines.length, tests: lines.filter((l) => l.includes("Test")).length };',
].join("\n");

const REMINDER =
  "fabric_exec reminder: `fabric_exec` runs TypeScript with `omp.*` (read/grep/bash/edit/write); the full guide is in skill://fabric-exec.";

// The skill file is the single source of truth: it is inlined into the first prompt of a
// session so a model that never loaded it still starts with the full guide. Read per
// injection, so editing the skill needs no restart.
// Resolved per injection from the host environment, so no machine-specific path is baked in.
const skillPath = (): string =>
  process.env.OMP_FABRIC_SKILL ?? join(homedir(), ".omp", "agent", "skills", "fabric-exec", "SKILL.md");
const briefing = (): string => {
  try {
    const raw = readFileSync(skillPath(), "utf8");
    const end = raw.indexOf("\n---", 4);
    const body = (end < 0 ? raw : raw.slice(end + 4)).trim();
    return body ? `fabric_exec guide (read once; applies to every fabric_exec call in this session)\n\n${body}` : BRIEFING;
  } catch {
    return BRIEFING;
  }
};

export default function (pi: HookAPI) {
  let hostStreak = 0;
  let needsBriefing = true;
  let needsReminder = false;
  let nudgeBudget = 3;
  pi.on("session_start", () => {
    hostStreak = 0;
    needsBriefing = true;
    needsReminder = false;
    nudgeBudget = 3;
  });
  pi.on("session_compact", () => {
    needsReminder = true;
  });
  pi.on("before_agent_start", (_event, ctx) => {
    // `parentSession` is set on every spawned child (task tool, /tan, ...). Those
    // agents have their own tool roster; the fabric briefing is main-session only.
    if (ctx.sessionManager.getHeader()?.parentSession) return;
    if (!fabricAvailable(ctx)) return;
    if (needsBriefing) {
      needsBriefing = false;
      needsReminder = false;
      return { message: { customType: "fabric-power-briefing", content: briefing(), display: false } };
    }
    if (needsReminder) {
      needsReminder = false;
      return { message: { customType: "fabric-power-briefing", content: REMINDER, display: false } };
    }
  });

  pi.on("tool_call", async (event, ctx) => {
    if (ctx.sessionManager.getHeader()?.parentSession) return;
    if (!fabricAvailable(ctx)) return;
    const input = event.input as Record<string, unknown>;
    if (event.toolName === "fabric_exec") {
      hostStreak = 0;
      const code = String(input.code ?? "");
      if (!code) return;
      const blocks = blockingFor(code);
      if (blocks.length > 0) return { block: true, reason: "fabric_exec blocked - " + blocks.join(" ") };
      const hits = hitsFor(cmdStrings(code), code);
      if (hits.length === 0) return;
      return { additionalContext: "fabric_exec usage fix: " + hits.join("; ") };
    }
    if (!HOST_TOOLS.has(event.toolName)) return;
    hostStreak++;
    if (event.toolName === "bash") {
      const command = String(input.command ?? input.cmd ?? "");
      const hits = command ? hitsFor([command], "") : [];
      if (hits.length > 0) {
        if (nudgeBudget <= 0) return;
        nudgeBudget--;
        return { additionalContext: "host `bash` — do it in `fabric_exec`: " + hits.join("; ") };
      }
    }
    if (hostStreak < HOST_STREAK_NUDGE) return;
    hostStreak = 0;
    if (nudgeBudget <= 0) return;
    nudgeBudget--;
    return { additionalContext: "3 host tool calls in a row — batch related work into one `fabric_exec` program (`omp.read` / `omp.grep` / `omp.bash`); one program beats three round trips." };
  });
}
