#!/usr/bin/env node
/** 一次性检查会话状态（带 Bearer token，照抄技能做法） */
const convId = process.argv[2];
const DAEMON = 'http://127.0.0.1:10086';
const session = 'spicehappy-mcp-design';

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
    return {
      title: j.title || '',
      userCount: users.length,
      finishedAnswers: fin.length,
      hasTok: !!window.__ccTok,
      answerLen: last ? (last.content.parts||[]).join('').length : 0,
      head: last ? (last.content.parts||[]).join('').slice(0, 150) : null,
      tail: last ? (last.content.parts||[]).join('').slice(-150) : null,
    };
  } catch(e) { return { error: String(e) }; }
})()`;

const r = await fetch(`${DAEMON}/command`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ action: 'evaluate', args: { code: js }, session }),
});
const j = await r.json();
if (!j.ok) { console.error('error:', JSON.stringify(j.error)); process.exit(1); }
console.log(JSON.stringify(j.data.value ?? j.data, null, 2));
