// repair_generic.cjs — post-decrypt repairs for TI generic blocks library
// 1) join .MODEL parameter continuations (lost '+' markers)
// 2) comment out dash/equals separator decorations
// 3) dedupe duplicated .subckt blocks
const fs = require('fs');
const p = 'D:/WorkDesigns/3_WorkTools/SpiceHappy/models/ltspice_test/generic_blocks.lib';
const MAIN_LIB = 'D:/WorkDesigns/3_WorkTools/SpiceHappy/models/ltspice_test/TPS61376_TRANS.lib';
let s = fs.readFileSync(p, 'latin1');
const lines = s.split(/\r?\n/);

const isParamLine = (l) => {
  const t = (l || '').trim();
  if (!t) return false;
  return (
    t.startsWith('(') ||
    /^(VTO|KP|W=|L=|LAMBDA|CBD|CBS|CGSO|CGDO|IS|PB|MJ|PHI|TOX|RD|RS|RG|N=|TT=|CJO|M=|EG|XTI|BV|IBV|KF|AF)\b/i.test(t)
  );
};

const out = [];
let joined = 0;
for (let i = 0; i < lines.length; i++) {
  let L = lines[i];
  while (
    /^\.model\s/i.test(L) &&
    i + 1 < lines.length &&
    isParamLine(lines[i + 1]) &&
    !/^\.model\s/i.test(lines[i + 1])
  ) {
    L = L.replace(/\s+$/, '') + ' ' + lines[i + 1].trim();
    i++;
    joined++;
  }
  out.push(L);
}

// drop blocks whose name exists in the MAIN lib (it wins; avoid ill-formed dupes)
const mainLib = fs.readFileSync(MAIN_LIB, 'latin1');
const mainNames = new Set();
for (const m of mainLib.matchAll(/^\.subckt\s+(\S+)/gim)) mainNames.add(m[1].toUpperCase());

// comment separator decorations
const commented = out.map((L) => (/^[-=]{10,}\s*$/.test(L) ? '*' + L : L));

// dedupe duplicated .subckt blocks
const seen = new Set();
const final = [];
let dupes = 0;
let inDup = false;
for (const L of commented) {
  const m = /^\.subckt\s+(\S+)/i.exec(L);
  if (m) {
    const key = m[1].toUpperCase();
    if (mainNames.has(key)) { inDup = true; dupes++; continue; }
    if (seen.has(key)) {
      inDup = true;
      dupes++;
      continue;
    }
    seen.add(key);
    inDup = false;
    final.push(L);
    continue;
  }
  if (inDup) {
    if (/^\.ends/i.test(L)) inDup = false;
    continue;
  }
  final.push(L);
}

fs.writeFileSync(p, final.join('\n'), 'latin1');
console.log('joined', joined, '| dupes removed', dupes, '| final lines', final.length);
