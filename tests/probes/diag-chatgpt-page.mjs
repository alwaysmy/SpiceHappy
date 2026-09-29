#!/usr/bin/env node
/**
 * 诊断 chatgpt.com 页面：找输入框与发送按钮的真实状态。
 * 用 node 直接调 webbridge（避开 PowerShell 管道的 UTF-8 解码问题）。
 * 用法: node tests/probes/diag-chatgpt-page.mjs [session]
 */
const session = process.argv[2] ?? 'spicehappy-mcp-design';
const DAEMON = 'http://127.0.0.1:10086';

async function wb(action, args) {
  const r = await fetch(`${DAEMON}/command`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, args, session }),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`webbridge error: ${JSON.stringify(j.error)}`);
  return j.data;
}

const js = `(() => {
  const vis = e => { try { const r = e.getBoundingClientRect(); return r.width>0 && r.height>0 } catch(_) { return false } };
  const out = { url: location.href, title: document.title };
  const cands = ['#prompt-textarea','div[contenteditable]#prompt-textarea','form .ProseMirror[contenteditable]','form [contenteditable="true"]','main [contenteditable="true"]','form textarea','textarea'];
  out.composers = cands.map(s => { const e=document.querySelector(s); return { sel:s, found: !!e, visible: e?vis(e):false }; });
  out.buttons = [...document.querySelectorAll('button')].slice(0,30).map((b,i) => ({
    i, label: (b.getAttribute('aria-label')||'').slice(0,40), testid: b.getAttribute('data-testid')||'',
    type: b.getAttribute('type')||'', vis: vis(b), disabled: b.disabled,
    text: (b.innerText||'').trim().slice(0,20)
  }));
  const c = document.querySelector('#prompt-textarea') || document.querySelector('form [contenteditable="true"]') || document.querySelector('textarea');
  out.composerText = c ? (c.innerText ?? c.value ?? '').slice(0, 120) : null;
  out.active = document.activeElement ? (document.activeElement.tagName + '.' + (document.activeElement.className||'').slice(0,50)) : null;
  return out;
})()`;

try {
  const r = await wb('evaluate', { code: js });
  console.log(JSON.stringify(r.value ?? r, null, 2));
} catch (e) {
  console.error('diagnose failed:', e.message);
  process.exit(1);
}
