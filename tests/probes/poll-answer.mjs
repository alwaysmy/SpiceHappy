#!/usr/bin/env node
/**
 * 轮询 GPT 回答并在完成后保存 Q&A 文档。
 * 走页面上下文的后端 API（带登录 cookie），避开 PS 编码问题。
 * 用法: node tests/probes/poll-answer.mjs <convUrlOrId> [timeoutSec]
 */
const convArg = process.argv[2];
const timeoutSec = Number(process.argv[3] ?? 600);
const convId = convArg.includes('/c/') ? convArg.split('/c/')[1] : convArg;
const DAEMON = 'http://127.0.0.1:10086';
const session = 'spicehappy-mcp-design';

async function wb(action, args) {
  const r = await fetch(`${DAEMON}/command`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, args, session }),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`webbridge ${action} error: ${JSON.stringify(j.error)}`);
  return j.data;
}

/** 在页面上下文里取会话数据（fetch 带 cookie），返回 {n, text, toolCount, done} */
async function getState() {
  const js = `(async () => {
    const r = await fetch('/backend-api/conversation/${convId}', { headers: { 'accept': 'application/json' } });
    if (!r.ok) return { error: 'HTTP ' + r.status };
    const j = await r.json();
    const msgs = (j.mapping ? Object.values(j.mapping) : []).map(m => m.message).filter(Boolean);
    const answers = msgs.filter(m => m.author && m.author.role === 'assistant'
      && m.content && m.content.content_type === 'text'
      && m.content.parts && m.content.parts.join('').trim().length > 0);
    answers.sort((a, b) => (a.create_time || 0) - (b.create_time || 0));
    const tools = msgs.filter(m => m.author && m.author.role === 'tool');
    const last = answers[answers.length - 1];
    return {
      n: answers.length,
      toolCount: tools.length,
      done: last ? !!last.end_turn : false,
      status: last ? (last.status || '') : '',
      text: last ? last.content.parts.join('') : '',
      title: j.title || '',
    };
  })()`;
  const r = await wb('evaluate', { code: js });
  return r.value ?? r;
}

const start = Date.now();
let delay = 3000;
let lastN = 0;
let stable = 0;
let prevLen = 0;

while ((Date.now() - start) / 1000 < timeoutSec) {
  let st;
  try { st = await getState(); } catch (e) { console.log('poll error:', e.message); await new Promise(r => setTimeout(r, 5000)); continue; }
  if (st.error) { console.log('api error:', st.error); await new Promise(r => setTimeout(r, 5000)); continue; }
  const el = Math.round((Date.now() - start) / 1000);
  const len = (st.text || '').length;
  console.log(`[${el}s] answers=${st.n} tools=${st.toolCount} done=${st.done} status=${st.status} len=${len} title=${JSON.stringify(st.title)}`);
  if (st.done && st.n > 0) {
    console.log('\n=== ANSWER COMPLETE ===');
    console.log(JSON.stringify({ convId, title: st.title, n: st.n, textLen: len }, null, 2));
    const fs = await import('node:fs');
    fs.writeFileSync(`tests/probes/gpt-answer-${convId}.txt`, st.text, 'utf8');
    console.log(`[saved] tests/probes/gpt-answer-${convId}.txt`);
    process.exit(0);
  }
  // 退避：3s → 6s → 12s → 24s → 上限 30s
  delay = Math.min(delay * 1.5, 30000);
  await new Promise(r => setTimeout(r, delay));
}
console.log('TIMEOUT — 未在时限内完成');
process.exit(1);
