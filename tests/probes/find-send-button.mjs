#!/usr/bin/env node
/** 精确定位发送按钮：全 DOM 搜索 + composer 容器内查找 */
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

const js = `(() => {
  const vis = e => { try { const r = e.getBoundingClientRect(); return r.width>0 && r.height>0 } catch(_) { return false } };
  const out = {};
  // 1. 全 DOM 里带 send 特征的按钮
  out.sendCandidates = [...document.querySelectorAll('button, [role="button"]')].map((b,i) => {
    const label = b.getAttribute('aria-label')||'';
    const testid = b.getAttribute('data-testid')||'';
    const dt = b.getAttribute('data-test-id')||'';
    if (/send|发送/i.test(label) || /send/i.test(testid) || /send/i.test(dt)) {
      return { i, label: label.slice(0,40), testid, dt, vis: vis(b), disabled: b.disabled, cls: (b.className||'').toString().slice(0,80) };
    }
    return null;
  }).filter(Boolean);
  // 2. composer 所在的 form 里所有按钮
  const composer = document.querySelector('#prompt-textarea') 
    || document.querySelector('form .ProseMirror[contenteditable]') 
    || document.querySelector('form [contenteditable="true"]')
    || document.querySelector('textarea');
  out.composerFound = !!composer;
  if (composer) {
    let form = composer.closest('form');
    out.formFound = !!form;
    const scope = form || composer.parentElement?.parentElement;
    out.formButtons = scope ? [...scope.querySelectorAll('button')].map((b,i) => ({
      i, label: (b.getAttribute('aria-label')||'').slice(0,40), testid: b.getAttribute('data-testid')||'',
      vis: vis(b), disabled: b.disabled, type: b.getAttribute('type')||'',
      svgPath: b.querySelector('svg') ? (b.querySelector('svg').getAttribute('class')||'').slice(0,50) : null,
      text: (b.innerText||'').trim().slice(0,15)
    })) : [];
    // 3. form 的完整按钮数（不截断）
    out.formButtonCount = scope ? scope.querySelectorAll('button').length : 0;
  }
  // 4. 页面上所有 data-testid 值（找规律）
  out.testids = [...new Set([...document.querySelectorAll('[data-testid]')].map(e => e.getAttribute('data-testid')))].slice(0, 40);
  return out;
})()`;

try {
  const r = await wb('evaluate', { code: js });
  console.log(JSON.stringify(r.value ?? r, null, 2));
} catch (e) { console.error('failed:', e.message); process.exit(1); }
