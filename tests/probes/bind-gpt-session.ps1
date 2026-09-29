# 绑定已存在的 GPT 会话到 spicehappy-mcp-design 讨论
# （问题已手工发送，会话 URL: https://chatgpt.com/c/6abb9ff1-4f44-83ea-96d2-d1f9ffd7bddd）
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Continue'

& "$env:USERPROFILE\.agents\skills\chatgpt-discuss\scripts\ask-gpt.ps1" `
  -Attach "https://chatgpt.com/c/6abb9ff1-4f44-83ea-96d2-d1f9ffd7bddd" `
  -Session "spicehappy-mcp-design" `
  -DocPath "D:\WorkDesigns\3_WorkTools\SpiceHappy\docs\gpt_qa\spicehappy-mcp-design.md"

Write-Host "[attach] 退出码: $LASTEXITCODE"
