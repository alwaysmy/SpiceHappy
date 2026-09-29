#!/usr/bin/env node
/**
 * 发送已填入的问题（脚本 click 失败的替代路径）。
 * 用法: node tests/probes/send-question.mjs [session]
 * 步骤: 1) 校验输入框有内容 2) 确保发送键已标记 3) webbridge click
 */
const session = process.argv[2] ?? 'spicehappy-mcp-design';
const DAEMON = 'http://127.0.0.1:10086';

async function wb(action, args) {
  const r = await fetch(`${DAEMON}/command`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, args, session }),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`webbridge ${action} error: ${JSON.stringify(j.error)}`);
  return j.data;
}

const step = process.argv[3] ?? 'check';

if (step === 'check') {
  const r = await wb('evaluate', {
    code: `(()=>{
      const c = document.querySelector('#prompt-textarea') || document.querySelector('form [contenteditable="true"]');
      const b = document.querySelector('form button[type=submit]');
      return {
        url: location.href,
        composerLen: c ? (c.innerText||'').length : -1,
        composerHead: c ? (c.innerText||'').slice(0,60) : null,
        sendLabel: b ? (b.getAttribute('aria-label')||'') : null,
        sendDisabled: b ? b.disabled : null,
        marked: !!document.querySelector('[data-cc-send="1"]')
      };
    })()`,
  });
  console.log(JSON.stringify(r.value ?? r, null, 2));
} else if (step === 'send') {
  const r = await wb('click', { selector: '[data-cc-send="1"]' });
  console.log('click result:', JSON.stringify(r));
  await new Promise((res) => setTimeout(res, 3000));
  const after = await wb('evaluate', { code: 'location.href' });
  console.log('url after 3s:', after.value ?? after);
}
