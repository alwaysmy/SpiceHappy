# 噪声比较 golden fixtures

`ltspice_rc_noise.raw` / `ngspice_rc_noise.raw` 是对同目录 `rc_noise.net`
（1kΩ 电阻热噪声，输入归算 ~4.07 nV/√Hz）分别用 LTspice 与 ngspice 实跑
产生的噪声分析 raw，作为跨求解器噪声比较的最小 golden。

体积很小（2–5KB，点数少但语义完整），因此按 `.gitignore` 白名单直接入库，
保证干净克隆测试全绿（此前依赖开发者机器上的未跟踪文件，见 2026-10-03
外部审计的"缺失 fixture"发现）。

## 再生成

```bash
npm run spicehappy -- run tests/fixtures/noise/rc_noise.net -s ltspice --json
npm run spicehappy -- run tests/fixtures/noise/rc_noise.net -s ngspice --json
# 取输出中的 raw 路径，复制为本目录下 ltspice_rc_noise.raw / ngspice_rc_noise.raw
```

再生成后跑 `npm test` 确认 `cross-validate.test.ts` 的噪声组仍绿
（理论锚点：densityAt1k ∈ [3.9, 4.2] nV/√Hz）。
