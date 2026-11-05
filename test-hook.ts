import handlerFactory from "./hooks/pre/fabric-exec-guard.ts";
const handlers: [string, any][] = [];
await handlerFactory({ on: (e: string, h: any) => handlers.push([e, h]) } as any);
const h = handlers.find(([e]) => e === "tool_call")?.[1];
const cases: [string, string][] = [
  ["forward", 'omp.bash({cmd: "npm test -- --grep ls"})'],
  ["forward-cd", 'omp.bash({cmd: "npm run build -- --cd x && ls"})'],
  ["plain", 'omp.bash({cmd: "cd /x && ls"})'],
  ["read-output", 'const p = JSON.parse((await omp.read({ path: "x" })).output);'],
  ["read-ok", 'const p = JSON.parse(await omp.read({ path: "x" }));'],
  ["py-json", 'omp.bash({cmd: "python tools/parse_log.py"})'],
  ["py-mod", 'omp.bash({cmd: "python -m pytest"})'],
  ["js-cdp", 'omp.bash({cmd: "bun R:/agent_tmp/macro-check.mjs"})'],
  ["js-eval", 'omp.bash({cmd: "node -e process.exit(0)"})'],
  ["sh-bash", 'omp.bash({cmd: "bash -c ls"})'],
  ["sh-null", 'omp.bash({cmd: "adb logcat 2>$null"})'],
  ["sh-env", 'omp.bash({cmd: "echo $env:PATH"})'],
  ["sh-cmd", 'omp.bash({cmd: "echo %PATH%"})'],
  ["sh-bslash", 'omp.bash({cmd: "ls C:\\Users\\unco"})'],
  ["sh-fslash", 'omp.bash({cmd: "ls C:/Users/unco"})'],
  ["sh-rel", 'omp.bash({cmd: "adb install app\\build\\outputs\\x.apk"})'],
  ["sh-regex", 'omp.bash({cmd: "python -c foo\\b"})'],
  ["svc-bad", 'omp.bash({ command: "bun run dev", name: "vite", ready: { port: 5173 } })'],
  ["svc-ok", 'omp.bash({ command: "bun run dev", async: true })'],
  ["edit-hashline", 'omp.edit({ input: "[a.ts#A1B2] PUT 1.=1: +hi" })'],
  ["edit-bare", 'omp.edit("[a.ts#A1B2] PUT")'],
  ["edit-replace", 'omp.edit({ path: "a.ts", old_string: "a", new_string: "b" })'],
];
for (const [name, code] of cases) {
  const res = await h({ toolName: "fabric_exec", input: { code } });
  console.log(name, "=>", res ? JSON.stringify(res.additionalContext) : "(no hit)");
}
