# 与 GPT 讨论 MCP 工具面设计（第 1 轮）
# 问题正文从独立 UTF-8 文件读取，避免脚本编码问题（pwsh 7 默认 UTF-8）
$ErrorActionPreference = 'Continue'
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
