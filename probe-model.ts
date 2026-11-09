// probe-model.ts — run one headless omp session and print its reasoning and tool calls.
// Usage: bun run probe-model.ts <model> <cwd> "<prompt>"
// Events are printed as they arrive, so this can run in the background (async) and the
// output read while the model is still working. The --mode json stream is the only place
// the model's thinking appears; tool results alone hide why it took a wrong turn.
// Two modes:
//   bun run probe-model.ts <model> <cwd> "<prompt>"   run a new session
//   bun run probe-model.ts --file <session.jsonl>     render an existing trace
const args = process.argv.slice(2);
const fileIdx = args.indexOf('--file');
const [model, cwd, prompt, maxTime = '150s'] = args;
const RESULT_CAP = 1500;
const show = (v: unknown) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > RESULT_CAP ? s.slice(0, RESULT_CAP) + ` … +${s.length - RESULT_CAP} chars` : s;
};
const render = (line: string) => {
  let ev: any;
  try { ev = JSON.parse(line); } catch { return; }
  if (ev.type === 'session') { console.log(`[session] ${ev.id} cwd=${ev.cwd}`); return; }
  // The live --mode json stream uses message_end; a saved session file uses message.
  if (ev.type !== 'message_end' && ev.type !== 'message') return;
  const m = ev.message;
  if (!m?.content) return;
  for (const b of m.content) {
    if (b.type === 'thinking' && b.thinking?.trim()) console.log(`\n[thinking]\n${b.thinking.trim()}`);
    else if (b.type === 'text' && b.text?.trim()) console.log(`\n[${m.role}]\n${b.text.trim()}`);
    else if (b.type === 'toolCall') console.log(`\n[tool] ${b.name}\n${show(b.arguments ?? b.params ?? {})}`);
    else if (m.role === 'tool') console.log(`\n[result]\n${show(b.text ?? b.result ?? b)}`);
  }
};

if (fileIdx >= 0) {
  const target = args[fileIdx + 1];
  if (!target) {
    console.error('usage: bun run probe-model.ts --file <session.jsonl>');
    process.exit(2);
  }
  for (const line of (await Bun.file(target).text()).split('\n')) render(line);
  process.exit(0);
}
if (!model || !cwd || !prompt) {
  console.error('usage: bun run probe-model.ts <model> <cwd> "<prompt>"  |  --file <session.jsonl>');
  process.exit(2);
}

const p = Bun.spawn({
  cmd: ['omp', '-p', prompt, '--model', model, '--cwd', cwd, '--mode', 'json',
        '--auto-approve', '--no-title', '--no-lsp', '--max-time', maxTime],
  cwd,
  stdin: 'ignore',
  stdout: 'pipe',
  stderr: 'pipe',
});

const dec = new TextDecoder();
let buf = '';
for await (const chunk of p.stdout) {
  buf += dec.decode(chunk as Uint8Array, { stream: true });
  const lines = buf.split('\n');
  buf = lines.pop() ?? '';
  for (const line of lines) render(line);
}
if (buf) render(buf);
const err = await new Response(p.stderr).text();
await p.exited;
if (err.trim()) console.log(`\n[stderr]\n${err.trim()}`);
console.log(`\n[exit] ${p.exitCode}`);
