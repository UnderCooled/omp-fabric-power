// probe-model.ts — run one headless omp session and print its reasoning and tool calls.
// Usage: bun run probe-model.ts <model> <cwd> "<prompt>"
// The JSON event stream is the only place the model's thinking appears; tool results alone
// hide why it took a wrong turn (e.g. "Path 'N' not found" from iterating a string).
const [model, cwd, prompt] = process.argv.slice(2);
if (!model || !cwd || !prompt) {
  console.error('usage: bun run probe-model.ts <model> <cwd> "<prompt>"');
  process.exit(2);
}
const RESULT_CAP = 1500;
const p = Bun.spawn({
  cmd: ['omp', '-p', prompt, '--model', model, '--cwd', cwd, '--mode', 'json',
        '--auto-approve', '--no-title', '--no-lsp', '--max-time', '150s'],
  cwd,
  stdin: 'ignore',
  stdout: 'pipe',
  stderr: 'pipe',
});
const text = await new Response(p.stdout).text();
const err = await new Response(p.stderr).text();
await p.exited;

const show = (v: unknown) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > RESULT_CAP ? s.slice(0, RESULT_CAP) + ` … +${s.length - RESULT_CAP} chars` : s;
};

for (const line of text.split('\n')) {
  let ev: any;
  try { ev = JSON.parse(line); } catch { continue; }
  if (ev.type === 'session') console.log(`[session] ${ev.id} cwd=${ev.cwd}`);
  if (ev.type !== 'message_end') continue;
  const m = ev.message;
  if (!m?.content) continue;
  for (const b of m.content) {
    if (b.type === 'thinking' && b.thinking?.trim()) console.log(`\n[thinking]\n${b.thinking.trim()}`);
    else if (b.type === 'text' && b.text?.trim()) console.log(`\n[${m.role}]\n${b.text.trim()}`);
    else if (b.type === 'toolCall') console.log(`\n[tool] ${b.name}\n${show(b.arguments ?? b.params ?? {})}`);
    else if (m.role === 'tool') console.log(`\n[result]\n${show(b.text ?? b.result ?? b)}`);
  }
}
if (err.trim()) console.log(`\n[stderr]\n${err.trim()}`);
console.log(`\n[exit] ${p.exitCode}`);
