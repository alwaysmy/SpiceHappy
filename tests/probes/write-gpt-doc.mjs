#!/usr/bin/env node
/**
 * 补录 GPT 讨论文档与 state（技能的手工兜底路径，格式照抄脚本约定）。
 * 背景：ask-gpt.ps1 在本环境（Git Bash 启动的 pwsh）无法完成发送，
 * 问题由手工 webbridge 调用发出，回答读取后按技能约定格式补录。
 */
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const convId = '6abb9ff1-4f44-83ea-96d2-d1f9ffd7bddd';
const convUrl = `https://chatgpt.com/c/${convId}`;
const session = 'spicehappy-mcp-design';
const title = 'SpiceHappy MCP 工具面设计';
const groupTitle = 'GPT讨论：SpiceHappy MCP 工具面设计';
const docPath = 'D:\\WorkDesigns\\3_WorkTools\\SpiceHappy\\docs\\gpt_qa\\spicehappy-mcp-design.md';
const ROOT = 'D:\\WorkDesigns\\3_WorkTools\\SpiceHappy';
const DAEMON = 'http://127.0.0.1:10086';

const js = `(async () => {
  try {
    if(!window.__ccTok){ try{ const s=await (await fetch('/api/auth/session')).json(); window.__ccTok=s&&s.accessToken; }catch(e){} }
    const h=window.__ccTok?{Authorization:'Bearer '+window.__ccTok}:{};
    const r=await fetch('/backend-api/conversation/${convId}',{headers:h,credentials:'include'});
    if(!r.ok) return {error:'HTTP '+r.status};
    const j=await r.json();
    const all=Object.values(j.mapping||{}).map(n=>n&&n.message).filter(m=>m&&m.author&&m.content);
    const byTime=all.slice().sort((a,b)=>(a.create_time||0)-(b.create_time||0));
    const isText=m=>m.content.content_type==='text';
    const fin=byTime.filter(m=>m.author.role==='assistant' && m.end_turn===true && isText(m) && m.status==='finished_successfully');
    const last=fin[fin.length-1];
    const users=byTime.filter(m=>m.author.role==='user' && isText(m));
    const u=users[users.length-1];
    const fmt = t => { const d=new Date(t*1000); const p=n=>String(n).padStart(2,'0');
      return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes()); };
    return {
      title: j.title||'', 
      question: u ? (u.content.parts||[]).join('') : '',
      answer: last ? (last.content.parts||[]).join('') : '',
      qTime: u ? fmt(u.create_time) : '',
    };
  } catch(e) { return { error: String(e) }; }
})()`;

const r = await fetch(`${DAEMON}/command`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ action: 'evaluate', args: { code: js }, session }),
});
const j = await r.json();
if (!j.ok) { console.error('webbridge error:', JSON.stringify(j.error)); process.exit(1); }
const d = j.data.value ?? j.data;
if (d.error) { console.error('fetch error:', d.error); process.exit(1); }
if (!d.answer) { console.error('no answer yet'); process.exit(1); }

const now = new Date();
const p = (n) => String(n).padStart(2, '0');
const ts = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}T${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}`;

const doc = `# GPT 讨论：${title}（${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}）

<!-- chatgpt-discuss: session=${session} conv=${convUrl} updated=${ts} rounds=1 -->
- 会话: ${session} | 链接: ${convUrl}

## Q1 ${d.qTime || ts}
**Q:** ${d.question.trim()}

**A:**
${d.answer.trim()}
`;

mkdirSync(path.dirname(docPath), { recursive: true });
writeFileSync(docPath, doc, 'utf8');
console.log(`[doc] ${docPath} (${doc.length} 字符)`);

// state 文件（格式照抄其它 session）
const statePath = path.join(process.env.LOCALAPPDATA, 'chatgpt-discuss', 'state', `${session}.json`);
mkdirSync(path.dirname(statePath), { recursive: true });
const state = {
  session,
  docPath,
  createdAt: ts,
  title,
  rounds: 1,
  convHistory: [],
  convUrl,
  groupTitle,
  intensityAck: null,
  updatedAt: ts,
};
writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
console.log(`[state] ${statePath}`);
