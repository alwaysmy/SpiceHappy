#!/usr/bin/env node
/** 原样执行 Resolve-SendTarget 的 JS，看它到底返回什么 */
const session = process.argv[2] ?? 'spicehappy-mcp-design';
const DAEMON = 'http://127.0.0.1:10086';

async function wb(action, args) {
  const r = await fetch(`${DAEMON}/command`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, args, session }),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(JSON.stringify(j.error));
  return j.data;
}

// === Resolve-SendTarget 的 JS 原文（逐字复制，含探测信息） ===
const js = `(()=>{
  const vis = e => { try { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 } catch(_) { return false } };
  document.querySelectorAll('[data-cc-send]').forEach(e => e.removeAttribute('data-cc-send'));
  const cands = [
    'button[data-testid="send-button"]',
    'button[aria-label*="Send"]',
    'button[aria-label*="发送"]',
    'form button[type="submit"]'
  ];
  const trace = [];
  let el = null;
  for (const c of cands) {
    try {
      const e = document.querySelector(c);
      trace.push({ sel: c, found: !!e, vis: e ? vis(e) : null, disabled: e ? e.disabled : null,
                   label: e ? (e.getAttribute('aria-label')||'') : null });
      if (e && vis(e) && !e.disabled) { el = e; break }
    } catch(err) { trace.push({ sel: c, error: String(err) }) }
  }
  if (!el) {
    const comp = document.querySelector('[data-cc-composer]') || document.querySelector('#prompt-textarea');
    const scope = comp ? (comp.closest('form') || comp.parentElement) : null;
    trace.push({ fallback: true, composerFound: !!comp, scopeFound: !!scope });
    if (scope) {
      const skip = /voice|dictat|microphone|attach|upload|tool|语音|话筒|附件|上传|工具/i;
      const btns = [...scope.querySelectorAll('button')].filter(b =>
        vis(b) && !b.disabled && !skip.test(b.getAttribute('aria-label') || ''));
      trace.push({ fallbackBtns: btns.map(b => (b.getAttribute('aria-label')||b.tagName).slice(0,30)) });
      el = btns.length ? btns[btns.length - 1] : null;
    }
  }
  if (!el) return { result: '', trace };
  el.setAttribute('data-cc-send', '1');
  return { result: (el.getAttribute('aria-label') || el.getAttribute('data-testid') || el.tagName.toLowerCase()), trace };
})()`;

try {
  const r = await wb('evaluate', { code: js });
  console.log(JSON.stringify(r.value ?? r, null, 2));
} catch (e) { console.error('failed:', e.message); process.exit(1); }
