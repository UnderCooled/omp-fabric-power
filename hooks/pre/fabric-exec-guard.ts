import type { HookAPI } from "@oh-my-pi/pi-coding-agent/extensibility/hooks";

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
  sed: "do text work in program (TypeScript), not shell tools",
  echo: "no `echo` markers in cmd (`echo ---`); return structured object (`{step, ok, output}`), not text to parse",
};

const cmdStrings = (code: string): string[] => {
  const out: string[] = [];
  for (const m of code.matchAll(/omp\.bash\(\s*['"`]([^'"`]*)['"`]/g)) out.push(m[1]);
  for (const m of code.matchAll(/cmd:\s*['"`]([^'"`]*)['"`]/g)) out.push(m[1]);
  return out;
};

// flag (-x) skip it + value; after `--` skip all (forward inner cmd); path / dotted token skip; rest look up table.
const hitsFor = (code: string): string[] => {
  const hits = new Set<string>();
  for (const cmd of cmdStrings(code)) {
      if (/&&|\|\||;/.test(cmd)) hits.add("chain: thunk array + `for` + `if(!r.ok) break`; `map` is eager (runs all steps, no early stop); parallel: `Promise.all`; `||`: branch");

    if (/\b(?:python3?|py|node|bun|tsx|npx)\s+[^&|;]*\.(?:py|js|mjs|cjs|ts)\b/.test(cmd)) {
      hits.add("script: print JSON, not human text; QuickJS parses JSON fast");
    }

    // Windows-only: brush 就是 bash，`bash` 关键字会落到 WSL Linux。
    if (WINDOWS_HOST && /\bbash(?:\.exe)?\b/.test(cmd)) {
      hits.add("`bash` resolves to WSL Linux here, not brush — brush already is bash; drop the `bash -c` wrapper");
    }
    // PowerShell / cmd 专有语法（各平台都不算 bash）。
    if (/\$null\b/.test(cmd)) hits.add("`$null` is PowerShell, not bash — use `/dev/null`");
    if (/\$env:/.test(cmd)) hits.add("`$env:X` is PowerShell, not bash — use `$X`");
    if (/%[A-Za-z][A-Za-z0-9_]*%/.test(cmd)) hits.add("`%X%` is cmd.exe, not bash — use `$X`");
    // Windows-only: 路径里的反斜杠在 bash 里是转义符。只认盘符绝对路径或多层相对路径 ——
    // 宽匹配（\w\\\w）会误伤正则（foo\b、a\w），已收窄。
    if (WINDOWS_HOST && (/[A-Za-z]:\\/.test(cmd) || /(?:^|[\s"'=])\w+(?:\\\w+){2,}/.test(cmd))) {
      hits.add("backslash path separator: use `/` (`C:/Users/...`); bash treats backslash as escape");
    }
    const tokens = cmd.split(/[\s|&;]+/);
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === "--") break;
      if (t.startsWith("-")) { i++; continue; }
      if (t === "" || /[/\\]/.test(t) || t.includes(".")) continue;
      const msg = SHELL_RULES[t];
      if (msg) hits.add(msg);
    }
  }
  if (/return\s+r\.output\b/.test(code)) hits.add("return verdict + failure tail (`r.ok ? '' : r.output.slice(-400)`), not raw output");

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

export default function (pi: HookAPI) {
  pi.on("tool_call", async (event) => {
    if (event.toolName !== "fabric_exec") return;
    const code = (event.input as { code?: string }).code;
    if (!code) return;
    const hits = hitsFor(code);
    if (hits.length === 0) return;
    return { additionalContext: "fabric_exec usage fix: " + hits.join("; ") };
  });
}
