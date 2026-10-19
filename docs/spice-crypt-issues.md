# spice-crypt 问题清单（批量解密视角）

> 本仓库内置的 `spice-crypt`（vendored 源码，版本 **v3.0.3**，见 `spice-crypt/pyproject.toml`）
> 在批量解密真实厂商库时暴露的问题、本地处置与上游同步建议。TINA 侧见 [tina-issues.md](tina-issues.md)。

**最后更新**：2026-10-20

## SC-1　`_split_block` 行末判定不完整 → 相邻行被拼接（已修复）

| 项 | 内容 |
|---|---|
| 现象 | 解密后部分行尾缺换行、下一行被拼接到同一行（如 `…VTHRESH=1.75 X22 Gnd 75 …`），拼接处可见空格/Tab 或哨兵残片（`$j`、`$+`） |
| 影响 | 解密文本损坏；**最坏情况静默**——语句间依赖边被漏掉，下游拆分产物可能缺依赖且不报错。外部厂商库实测 **161/1884 个文件**命中 |
| 位置 | `spice-crypt/spice_crypt/pspice/decrypt.py` → `_split_block()` |
| 根因 | 编码端 ` $jbs$` 哨兵紧跟内容书写、可被 62 字节边界截断，且**字节 63 恒为 `\x00`**（规范 §2.3）；内容较长时哨兵前缀会被填充覆盖，甚至整段落到字节 62 之后（payload 内无任何哨兵字节）。原判定要求"payload 尾部前缀 + 字节 62 恰为下一哨兵字节"，上述形态一律误判为溢出块 → 与下一块内容拼接 |
| 修复 | 判定顺序改为：**字节 62–63 为 `$+` 的才必为溢出块** → 从 payload 尾部裁剪最长的哨兵前缀（n=5…1；n≥2 时要求字节 62 恰为该前缀的下一哨兵字节，避免误裁恰好以 ` $`/` $j` 结尾的 62 字节行）→ 无前缀时按字节 62/63 区分 62/63/64 字节内容行（见 SC-3）。依据 `spice-crypt/SPECIFICATIONS/pspice.md` §2.2–§2.4 |
| 验证 | ① `spice-crypt/tests` **67 项全过**（53 项原有 + 14 项新增边界/端到端，见 `tests/test_pspice_split_block.py`）；② 已知明文对照：`LP5907_3P0_TRANS` 解密结果与库内明文逐行一致；③ 全量重解 1,882 件（原 1,884 件中 2 件原件已移走）：**161 修复 / 1,721 逐字节不变 / 无内容级收缩（non-whitespace 字节流一致）**；④ 修复后重拆 + 闸门：**0 dangling、380/380 通过**（修复前为 16 dangling、3 未通过）；⑤ 边界用例表：v3.0.3 通过 7/14、仅修 f=61/62 的中间版通过 10/14、本修复 **14/14** |
| 状态 | 已合入本仓库；上游对照见文末 |

修复要点（`_split_block` 末尾分支）：

```python
    # Overflow block: bytes 62-63 hold the ``$+`` marker and the line
    # continues in the next block.
    if block[62:64] == _OVERFLOW_MARKER:
        return payload.rstrip(b"\x00"), False

    # Final block (no ``$+`` marker).  A clipped sentinel prefix sits at the
    # tail of the payload; trim the longest such prefix (the sentinel characters
    # never occur naturally at a line end).
    for n in range(len(_PAD_SENTINEL) - 1, 0, -1):
        # n=1 is the single padding space at byte 61; for longer prefixes the
        # next sentinel byte in byte 62 confirms real padding (avoids trimming
        # genuine content that merely ends with '$'/' $j'/... at a 62-byte line).
        if payload.endswith(_PAD_SENTINEL[:n]) and (n == 1 or block[62] == _PAD_SENTINEL[n]):
            return payload[:-n].rstrip(b"\x00"), True

    # No sentinel prefix survived in the payload at all.  This happens either
    # when padding starts at byte 62 (sentinel first byte ``\x20`` there), or
    # when an LF-only source line of exactly 63/64 bytes fills the block with
    # content and no padding (content byte(s) in 62/63, byte 63 null for f=63).
    if block[63] != 0x00:
        return block.rstrip(b"\x00"), True
    if block[62] not in (0x00, 0x20):
        return block.rstrip(b"\x00"), True
    return payload.rstrip(b"\x00"), True
```

复现与证据（外部库样本，未随仓库分发）：
`D:\MyProjects\AI\hash-batch-confirm\TEST_RESULTS\spice-scan\`
（`redecrypt-fixed2-*`、`fix2-restage-*`、`merge-decrypted-to-G-*` 日志；
验证脚本 `TEST_SCRIPTS\validate_fix2_20261001.py`）。

## SC-2　格式自动检测只扫前 50 行 → 晚出现标记的文件误判（已变通）

| 项 | 内容 |
|---|---|
| 现象 | `$CDNENCSTART` 出现在第 50 行之后的 PSpice 加密文件，`decrypt_stream` 自动路由失败：报 `Invalid hex data: …`（被当作 LTspice hex 解析） |
| 影响 | 外部厂商库实测 **14/1884 个**（TI `_TRANS` 多段加密文件，首个加密段在文件后部） |
| 位置 | `spice-crypt/spice_crypt/decrypt.py`（PSpice 检测窗口注释"Scans up to 50 lines"，约 40–50 行处） |
| 变通 | 捕获异常后强制走 `PSpiceFileParser`（Python API 绕过自动检测）；脚本 `D:\MyProjects\AI\hash-batch-confirm\TEST_SCRIPTS\retry14_forced_pspice_20261001.py` |
| 上游建议 | 检测失败时回退尝试 PSpice 解析器；或按扩展名白名单/全文件扫描标记 |

## SC-3　`_split_block` 仍丢 f=63/f=64 行尾 1–2 字节（已修复）

| 项 | 内容 |
|---|---|
| 现象 | LF-only 源行内容恰好 63/64 字节时（无 CR、无哨兵、无 `$+`），仅修 SC-1 前两版的判定并不正确：v3.0.3 把块当溢出块拼接下一块；仅修 f=61/62 的中间版则把该行**截短 1–2 字节**，后续内容照常输出——两种都静默丢内容 |
| 影响 | 1,882 件逐块扫描（615k+ 块）：f=63 **109 块**、f=64 **79 块**，合计 **92 个文件 / 267 字节**；其中 11 个文件的块位于 `$CDNENCFINISH` 前，挂起行在 FINISH 处 flush，新旧输出相同、更难发现。实例：`LM22671-5.0_TRANS.LIB` 的 63 字符行 `X9 … VTHRESH=1.75` 被截成 `…VTHRESH=1.7`；`TPS63806_TRANS.lib` 丢 E 源增益值 `GND_0 1`（4 处） |
| 位置 | 同 SC-1 |
| 根因 | 规范 §2.3：LF-only 源行的内容 f=63/64 时字节 62–63 是内容、无任何填充；只有 f≤62 才可能出现 ` $jbs$` 哨兵（含被截断的前缀）或字节 62 的哨兵首字节。旧判定的"无前缀即溢出"与中间版的"无前缀即 62 字节内容"都无法表达 63/64 字节内容 |
| 修复 | 无哨兵前缀且字节 62–63 非 `$+` 时按字节 63/62 判定：字节 63 非 `\x00` → **64 字节内容行**（返回整 64B，去尾部 NUL）；否则字节 62 非 `\x00`/`\x20` → **63 字节内容行**（返回整块，去尾部 NUL）；否则才是 62 字节内容行（哨兵首字节在字节 62 或填充从字节 62 开始） |
| 验证 | ① 边界用例 14/14，含 f=63（内容到 byte 62）、f=64（内容占满 62–63）与"内容以 ` $`/` $j` 结尾"的误裁负例；② 相对仅修 f=61/62 的版本，161 文件可测集上额外恢复 **231 字节 / 81 个文件**（另 3 个文件因 SC-2 检测失败不在自动路径，含 30 字节 f=63/64 内容）；③ 结构不变量：v3.0.3 有 98/158 个文件出现 >124 字符的非法超宽行（202 行，最大 315），本修复后仅 4 个文件（版权前言 + 3 个合法 125 字 `+` 续行） |
| 状态 | 已合入（与 SC-1 同批）；上游对照见文末 |

## 残留与限制

- 13 个未归类 final 块（<0.002%）的填充形态待确认，可能是其他 PSpiceEnc 版本变体；
- f=62 时 n=1 的行尾单空格与填充空格不可区分，只会丢行尾空格，无电气语义影响；
- 全量重解是**同一实现自证**（161/1,721 为与 v3.0.3 的逐字节对比），不等于地面真值；"源行 ≥125 字节会被编码端拆行、正确输出不应有 >124 字符行"的结构不变量是独立旁证；
- 上游仓库 `github.com/jtsylve/spice-crypt` 于 2026-10-01 访问返回 404（未公开/改名），本次仍无法直接对照。

## 本仓库改动（维护参考）

- `spice-crypt/spice_crypt/pspice/decrypt.py` —— SC-1/SC-3 修复（本文件）
- `spice-crypt/tests/test_pspice_split_block.py` —— f=61/62/63/64、CR@62/63、`$+` overflow、误裁负例与含 63/64 字节行的端到端 fixture
- `tools/tina-decrypt/tina_worker.py` —— TINA 侧 Frida 兜底路径的捕获校验（`.SUBCKT` 结构门 + 候选文本性校验；见 [tina-issues.md](tina-issues.md) #17）

## 上游同步

- 上游仓库 `github.com/jtsylve/spice-crypt` 于 2026-10-01 访问返回 404（未公开/改名），本次无法直接对照。
- 维护时若上游可见：先检查其 `_split_block` 是否已含同类判定；若已含则以升级上游为准，避免长期分叉。
- SC-2 属独立小缺陷，可直接向上游提 issue。
