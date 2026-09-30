import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const LIBDIR = 'D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/decrypted';
const WORK = 'D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/.libtest';
const NGSPICE = 'D:/WorkDesigns/3_WorkTools/SpiceHappy/tools/ngspice/Spice64/bin/ngspice_con.exe';
const OUT = 'D:/WorkDesigns/3_WorkTools/SpiceHappy-tina-re/re/quality_report.txt';

const PARALLEL = 8;
const TIMEOUT_MS = 10000;

fs.writeFileSync(path.join(WORK, '.spiceinit'), 'set ngbehavior=ps\n');

const libs = fs.readdirSync(LIBDIR).filter(f => f.toLowerCase().endsWith('.lib')).sort();

// benign batch-mode error: netlist has no devices/sim lines -- not a lib syntax error
const BENIGN_ERR = /incomplete or empty netlist|no "\.plot", "\.print", or "\.fourier"/i;

function testLib(name) {
  const libAbs = path.join(LIBDIR, name);
  // worker-local files, safe for parallel use
  // netPath/netIdx assigned by caller
}

const results = new Map(); // name -> {status, firstErr, firstWarn, errCount, warnCount, subckt, ends, timeout}

function runOne(name, idx) {
  const netFile = `t${idx}.cir`;
  const logFile = `t${idx}.log`;
  const libAbs = path.join(LIBDIR, name).replace(/\\/g, '/');
  fs.writeFileSync(path.join(WORK, netFile), `* parse test\n.include "${libAbs}"\n.end\n`);
  let log = '';
  let timedOut = false;
  let spawnFailed = false;
  try {
    const r = spawnSync(NGSPICE, ['-b', '-o', logFile, netFile], {
      cwd: WORK,
      timeout: TIMEOUT_MS,
      killSignal: 'SIGKILL',
      windowsHide: true,
    });
    if (r.error) {
      if (r.error.code === 'ETIMEDOUT' || r.signal === 'SIGKILL') timedOut = true;
      else if (r.error.code !== undefined && !r.status) spawnFailed = true;
    }
  } catch (e) {
    spawnFailed = true;
  }
  try {
    log = fs.readFileSync(path.join(WORK, logFile), 'utf8');
  } catch {
    log = '';
  }
  const lines = log.split(/\r?\n/);
  const errs = lines.filter(l => /error/i.test(l) && !BENIGN_ERR.test(l));
  const warns = lines.filter(l => /warning/i.test(l));

  let status;
  if (timedOut) status = 'ERROR';
  else if (spawnFailed && errs.length === 0) status = 'ERROR';
  else if (errs.length > 0) status = 'ERROR';
  else if (warns.length > 0) status = 'WARN';
  else status = 'OK';

  results.set(name, {
    status,
    firstErr: timedOut ? 'TIMEOUT after 10s, process killed' : (errs[0] || '').trim(),
    firstWarn: (warns[0] || '').trim(),
    errCount: errs.length,
    warnCount: warns.length,
  });
  return status;
}

// parallel worker pool
let cursor = 0;
const worker = async (wid) => {
  while (true) {
    const i = cursor++;
    if (i >= libs.length) break;
    runOne(libs[i], wid);
  }
};
const t0 = Date.now();
await Promise.all(Array.from({ length: PARALLEL }, (_, w) => worker(w)));
const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

// ---- .SUBCKT vs .ENDS text count ----
const unclosed = [];
const subcktCount = new Map();
for (const name of libs) {
  const txt = fs.readFileSync(path.join(LIBDIR, name), 'latin1');
  let sub = 0, ends = 0;
  for (const line of txt.split(/\r?\n/)) {
    const l = line.trim();
    if (/^[. ]*\bSUBCKT\b/i.test(l) || /^[.]*\s*subckt\b/i.test(l)) { /* handled below */ }
    const u = l.toUpperCase();
    if (/^\.?\s*SUBCKT\b/.test(u)) sub++;
    else if (/^\.?\s*ENDS\b/.test(u)) ends++;
  }
  subcktCount.set(name, { sub, ends });
  if (sub !== ends) unclosed.push({ name, sub, ends });
}

// ---- report ----
const all = libs.map(n => results.get(n));
const nOK = all.filter(r => r.status === 'OK').length;
const nWARN = all.filter(r => r.status === 'WARN').length;
const nERR = all.filter(r => r.status === 'ERROR').length;

const errsSorted = libs.filter(n => results.get(n).status === 'ERROR');
const warnsSorted = libs.filter(n => results.get(n).status === 'WARN');

const rep = [];
rep.push('OK: ' + nOK);
rep.push('WARN: ' + nWARN);
rep.push('ERROR: ' + nERR);
rep.push('');
rep.push('--- ERROR 明细(前30个) ---');
for (const n of errsSorted.slice(0, 30)) {
  rep.push(`${n}: ${results.get(n).firstErr}`);
}
if (errsSorted.length > 30) rep.push(`... 共 ${errsSorted.length} 个 ERROR`);
rep.push('');
rep.push('--- WARN 明细(前20个) ---');
for (const n of warnsSorted.slice(0, 20)) {
  rep.push(`${n}: ${results.get(n).firstWarn}`);
}
if (warnsSorted.length > 20) rep.push(`... 共 ${warnsSorted.length} 个 WARN`);
rep.push('');
rep.push('--- SUBCKT/.ENDS 不闭合文件 ---');
if (unclosed.length === 0) {
  rep.push('(无 — 全部 ' + libs.length + ' 个文件 SUBCKT 与 ENDS 计数一致)');
} else {
  for (const u of unclosed) {
    rep.push(`${u.name}: .SUBCKT=${u.sub} .ENDS=${u.ends}`);
  }
  rep.push(`共 ${unclosed.length} 个文件计数不匹配`);
}
rep.push('');
fs.writeFileSync(OUT, rep.join('\n'), 'utf8');

console.log(`total=${libs.length} ok=${nOK} warn=${nWARN} error=${nERR} unclosed=${unclosed.length} elapsed=${elapsed}s`);
