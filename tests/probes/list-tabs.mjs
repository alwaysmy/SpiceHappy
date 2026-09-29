#!/usr/bin/env node
/** 列出 session 的标签 + 每个标签的 URL（node 侧调 webbridge，避开 PS 编码问题） */
const session = process.argv[2] ?? 'spicehappy-mcp-design';
const DAEMON = 'http://127.0.0.1:10086';

const r = await fetch(`${DAEMON}/command`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ action: 'list_tabs', args: {}, session }),
});
const j = await r.json();
if (!j.ok) { console.error('error:', JSON.stringify(j.error)); process.exit(1); }
console.log(JSON.stringify(j.data, null, 2));
