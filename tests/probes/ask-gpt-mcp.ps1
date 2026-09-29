# 与 GPT 讨论 MCP 工具面设计（第 1 轮）
# 关键：必须先设 UTF-8 控制台编码 —— 从 Git Bash 启动的 pwsh 默认是 gb2312，
# 会把 curl.exe 返回的 UTF-8 中文解坏，导致 Eval-JS 的 JSON 解析失败
# （现象：发送按钮"定位不到" exit 8，实为读回中文时解码错误）
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Continue'

# 问题正文从独立 UTF-8 文件读取，避免脚本编码问题（pwsh 7 默认 UTF-8）
$q = Get-Content -Raw -Encoding utf8 "D:\WorkDesigns\3_WorkTools\SpiceHappy\tests\probes\gpt-question.txt"
Write-Host "[ask-gpt] 问题长度: $($q.Length) 字符"

& "$env:USERPROFILE\.agents\skills\chatgpt-discuss\scripts\ask-gpt.ps1" `
  -Question $q `
  -Session "spicehappy-mcp-design" `
  -Title "SpiceHappy MCP 工具面设计" `
  -New `
  -DocPath "D:\WorkDesigns\3_WorkTools\SpiceHappy\docs\gpt_qa\spicehappy-mcp-design.md" `
  -TimeoutSec 600

Write-Host "[ask-gpt] 退出码: $LASTEXITCODE"
