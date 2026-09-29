# 诊断 chatgpt.com 页面：找输入框与发送按钮的真实状态
$ErrorActionPreference = 'Continue'
. "$env:USERPROFILE\.agents\skills\chatgpt-discuss\scripts\lib\common.ps1"
. "$env:USERPROFILE\.agents\skills\chatgpt-discuss\scripts\lib\wb.ps1"

$Daemon = Resolve-DaemonAddr
Write-Host "daemon: $Daemon"
$session = "spicehappy-mcp-design"

Write-Host "=== 1. 该 session 的标签 ==="
try {
  $tabs = Invoke-WB -Action "list_tabs" -WBArgs @{} -SessionName $session
  $tabs | ConvertTo-Json -Depth 6 | Write-Host
} catch {
  Write-Host "list_tabs 失败: $_"
}

Write-Host "`n=== 2. 页面 DOM 现状（composer / send 候选）==="
$js = @'
(() => {
  const vis = e => { try { const r = e.getBoundingClientRect(); return r.width>0 && r.height>0 } catch(_) { return false } };
  const out = { url: location.href, title: document.title };
  // composer 候选
  const cands = ['#prompt-textarea','div[contenteditable]#prompt-textarea','form .ProseMirror[contenteditable]','form [contenteditable="true"]','main [contenteditable="true"]','form textarea','textarea'];
  out.composers = cands.map(s => { const e=document.querySelector(s); return { sel:s, found: !!e, visible: e?vis(e):false }; });
  // 所有 button 概览（前 25 个）
  out.buttons = [...document.querySelectorAll('button')].slice(0,25).map((b,i) => ({
    i, label: (b.getAttribute('aria-label')||'').slice(0,40), testid: b.getAttribute('data-testid')||'',
    type: b.getAttribute('type')||'', vis: vis(b), disabled: b.disabled,
    text: (b.innerText||'').trim().slice(0,20)
  }));
  // 当前聚焦元素
  out.active = document.activeElement ? (document.activeElement.tagName + '#' + (document.activeElement.id||'') + '.' + (document.activeElement.className||'').slice(0,60)) : null;
  return out;
})()
'@
try {
  $r = Eval-JS -Code $js -SessionName $session
  $r | ConvertTo-Json -Depth 8 | Write-Host
} catch {
  Write-Host "evaluate 失败: $_"
}
