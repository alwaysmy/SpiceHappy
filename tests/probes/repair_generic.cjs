// repair_generic.cjs v2 — nested-aware post-decrypt repairs
// 1) join .MODEL parameter continuations (lost '+' markers)
// 2) comment out separator decorations
// 3) remove blocks whose name duplicates the MAIN lib (nested-aware: tracks
//    .subckt/.ends depth so inner blocks are not orphaned)
const fs = require('fs');
const LIB = 'D:/WorkDesigns/3_WorkTools/SpiceHappy/models/ltspice_test/generic_blocks.lib';
const MAIN = 'D:/WorkDesigns/3_WorkTools/SpiceHappy/models/ltspice_test/TPS61376_TRANS.lib';

// --- pass 1: join .MODEL continuations ---
let lines = fs.readFileSync(LIB, 'latin1').split(/\r?\n/);
const isParamLine = (l) => {
  const t = (l || '').trim();
  if (!t) return false;
  return t.startsWith('(') ||
    /^(VTO|KP|W=|L=|LAMBDA|CBD|CBS|CGSO|CGDO|IS|PB|MJ|PHI|TOX|RD|RS|RG|N=|TT=|CJO|M=|EG|XTI|BV|IBV|KF|AF)\b/i.test(t);
};
const joinedLines = [];
let joined = 0;
for (let i = 0; i < lines.length; i++) {
  let L = lines[i];
  while (/^\.model\s/i.test(L) && i + 1 < lines.length && isParamLine(lines[i + 1]) && !/^\.model\s/i.test(lines[i + 1])) {
    L = L.replace(/\s+$/, '') + ' ' + lines[i + 1].trim();
    i++;
    joined++;
  }
  joinedLines.push(L);
}
let s = joinedLines.join('\n');

// --- pass 2: comment separators ---
s = s.split(/\r?\n/).map((L) => (/^[-=]{10,}\s*$/.test(L) ? '*' + L : L)).join('\n');

// --- pass 3: remove duplicate-name blocks (nested-aware) ---
const mainLib = fs.readFileSync(MAIN, 'latin1');
const mainNames = new Set();
for (const m of mainLib.matchAll(/^\.subckt\s+(\S+)/gim)) mainNames.add(m[1].toUpperCase());

const out = [];
let depth = 0;              // .subckt nesting depth inside a removed block
let removing = false;
let removedBlocks = 0;
for (const L of s.split(/\r?\n/)) {
  const sub = /^\.subckt\s+(\S+)/i.exec(L);
  const ends = /^\.ends/i.test(L);
  if (removing) {
    if (sub) depth++;                      // nested subckt inside removed block
    if (ends) {
      if (depth === 0) { removing = false; continue; }  // block fully consumed
      depth--;
    }
    continue;                              // drop the line
  }
  if (sub) {
    const key = m = sub[1].toUpperCase();
    if (mainNames.has(key)) {
      removing = true;
      depth = 0;
      removedBlocks++;
      continue;
    }
  }
  out.push(L);
}

fs.writeFileSync(LIB, out.join('\n'), 'latin1');
console.log('joined', joined, '| removed blocks', removedBlocks, '| final lines', out.length);
