# 验证编码假设：设置 UTF-8 控制台编码后，Eval-JS 能否正确读回中文
$ErrorActionPreference = 'Continue'
. "$env:USERPROFILE\.agents\skills\chatgpt-discuss\scripts\lib\common.ps1"
. "$env:USERPROFILE\.agents\skills\chatgpt-discuss\scripts\lib\wb.ps1"
$Daemon = Resolve-DaemonAddr
$session = "spicehappy-mcp-design"

$probe = '(()=>{const b=document.querySelector("form button[type=submit]");return b?b.getAttribute("aria-label"):"(no submit btn)"})()'

Write-Host "=== A. 当前编码（不设置）==="
Write-Host "Console.OutputEncoding = $([Console]::OutputEncoding.WebName)"
try { $v = Eval-JS $probe $session; Write-Host "结果: [$v]" } catch { Write-Host "失败: $_" }

Write-Host ""
Write-Host "=== B. 设置 UTF-8 后重试 ==="
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
try { $v = Eval-JS $probe $session; Write-Host "结果: [$v]" } catch { Write-Host "失败: $_" }
