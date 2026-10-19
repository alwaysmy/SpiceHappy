/**
 * TINA 加密模型库的纯静态解密（无 TINA 运行时 / Frida / 窗口）。
 *
 * 算法（TINA-RE 仓库 2026-10-17 Ghidra 静态分析 + 地面真值验证，
 * 详见 TINA-RE docs/findings.md §13/§18.1）：
 *
 *   文件 = b"<Encrypted Library>\n\r"（21B 头） + 密文
 *   key  = RIPEMD-256(镜像内 40B 常量串 @ RVA 0x58FAD0)
 *   IV   = 864d93cd4b27e92d（常量字节串）
 *   整块区（n//8 块）：标准 Blowfish-CBC 解密 pt_b = D(ct_b) ^ ct_{b-1}
 *   尾部不满 8B：DEC 引擎 CFB8 字节流收尾 P* = C* ^ E(上一密文块)[0:len]
 *
 * 常量来源：脱壳镜像 `tina_unpacked_static.exe`（跨 4 次独立运行提取一致）。
 * 388/388 加密库解密经 SPICELIB 全量验证 + 运行时捕获明文对账。
 */
import { Blowfish } from './blowfish.js';
import { ripemd256 } from './ripemd256.js';

/** `<Encrypted Library>\n\r`（21 字节文件头） */
export const TINA_ENCRYPTED_HEADER = Uint8Array.from(
  '<Encrypted Library>\n\r',
  (ch) => ch.charCodeAt(0),
);

/** 镜像内 40B 密钥常量串（RVA 0x58FAD0；跨运行确定） */
const KEY_BLOB = Uint8Array.from(
  '78372f6a3f242b34283a3c4076372131525e397e6b256738363d6c5c30223c2a3e31235e54267b5d'
    .match(/../g)!
    .map((x) => parseInt(x, 16)),
);

/** CBC 初始向量（常量字节串） */
const CBC_IV = Uint8Array.from(
  '864d93cd4b27e92d'.match(/../g)!.map((x) => parseInt(x, 16)),
);

export function isTinaEncrypted(data: Uint8Array): boolean {
  if (data.length < TINA_ENCRYPTED_HEADER.length) return false;
  for (let i = 0; i < TINA_ENCRYPTED_HEADER.length; i++) {
    if (data[i] !== TINA_ENCRYPTED_HEADER[i]) return false;
  }
  return true;
}

function xorInto(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i]! ^ b[i % b.length]!;
  return out;
}

/**
 * 解密 TINA 加密库（含 21B 头的完整文件字节）→ 明文字节。
 * 非加密文件（头不匹配）原样返回。
 */
export function decryptTinaLib(raw: Uint8Array): Uint8Array {
  if (!isTinaEncrypted(raw)) return raw;
  const ct = new Uint8Array(raw.subarray(TINA_ENCRYPTED_HEADER.length));
  const bf = new Blowfish(ripemd256(KEY_BLOB));
  const out = new Uint8Array(ct.length);
  let prev: Uint8Array = CBC_IV;
  const nBlocks = Math.floor(ct.length / 8);
  for (let b = 0; b < nBlocks; b++) {
    const blk = ct.slice(b * 8, b * 8 + 8);
    const dec = bf.decryptBlock(blk);
    out.set(xorInto(dec, prev), b * 8);
    prev = blk;
  }
  const tailLen = ct.length - nBlocks * 8;
  if (tailLen > 0) {
    // CFB8 收尾：keystream = E(上一密文块)，P* = C* ^ ks[0:tailLen]
    const ks = bf.encryptBlock(prev);
    for (let i = 0; i < tailLen; i++) {
      out[nBlocks * 8 + i] = ct[nBlocks * 8 + i]! ^ ks[i]!;
    }
  }
  return out;
}

/**
 * 加密（解密的逆，用于自造测试夹具与往返验证）：
 * 整块区标准 CBC；尾部 P* → C* = P* ^ E(上一密文块)[0:len]。
 */
export function encryptTinaLib(plain: Uint8Array): Uint8Array {
  const bf = new Blowfish(ripemd256(KEY_BLOB));
  const ct = new Uint8Array(plain.length);
  let prev: Uint8Array = CBC_IV;
  const nBlocks = Math.floor(plain.length / 8);
  for (let b = 0; b < nBlocks; b++) {
    const pt = xorInto(plain.slice(b * 8, b * 8 + 8), prev);
    const blk = bf.encryptBlock(pt);
    ct.set(blk, b * 8);
    prev = blk;
  }
  const tailLen = plain.length - nBlocks * 8;
  if (tailLen > 0) {
    const ks = bf.encryptBlock(prev);
    for (let i = 0; i < tailLen; i++) {
      ct[nBlocks * 8 + i] = plain[nBlocks * 8 + i]! ^ ks[i]!;
    }
  }
  const out = new Uint8Array(TINA_ENCRYPTED_HEADER.length + ct.length);
  out.set(TINA_ENCRYPTED_HEADER);
  out.set(ct, TINA_ENCRYPTED_HEADER.length);
  return out;
}
