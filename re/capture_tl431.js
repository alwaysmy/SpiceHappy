// TL431 触发: .cir 导入流程 + 完整缓冲捕获
'use strict';
const PATTERN = 'TL431';
const IMPORT_PATH = ['D:', 'WorkDesigns', '3_WorkTools', 'SpiceHappy-tina-re', 're', 'tl431_trigger.cir'].join('\\');
const MAX_CAPTURES = 10;
let captured = 0;

function containsPattern(bytes, pat) {
  outer: for (let i = 0; i + pat.length <= bytes.length; i++) {
    for (let j = 0; j < pat.length; j++) {
      if (bytes[i + j] !== pat.charCodeAt(j)) continue outer;
    }
    return i;
  }
  return -1;
}

function tryCapture(base, size, source) {
  if (captured >= MAX_CAPTURES || size <= 0 || size > 4 << 20) return false;
  let buf;
  try { buf = base.readByteArray(size); } catch (e) { return false; }
  const bytes = new Uint8Array(buf);
  if (containsPattern(bytes, PATTERN) < 0) return false;
  captured++;
  send({ type: 'capture', source: source, size: size, addr: base.toString() }, buf);
  return true;
}

const RtlSizeHeap = new NativeFunction(Module.getGlobalExportByName('RtlSizeHeap'), 'size_t', ['pointer', 'uint32', 'pointer']);
Interceptor.attach(Module.getGlobalExportByName('RtlFreeHeap'), {
  onEnter: function (args) {
    const heap = args[0], flags = args[1].toInt32() >>> 0, base = args[2];
    if (base.isNull()) return;
    let size = 0;
    try { size = Number(RtlSizeHeap(heap, flags, base)); } catch (e) { return; }
    if (size <= 0 || size > 4 << 20) return;
    tryCapture(base, size, 'free');
  }
});

// 文件对话框隐形应答（生产同款）
let importDone = false;
function makeFileDialogHook(isWide) {
  return new NativeCallback(function (ofn) {
    if (!importDone && !ofn.isNull()) {
      try {
        const lpstrFile = ofn.add(28).readPointer();
        const nMaxFile = ofn.add(32).readU32();
        if (!lpstrFile.isNull() && IMPORT_PATH.length * 2 + 2 <= nMaxFile) {
          if (isWide) lpstrFile.writeUtf16String(IMPORT_PATH);
          else lpstrFile.writeAnsiString(IMPORT_PATH);
          importDone = true;
          send({ type: 'import-path', api: isWide ? 'W' : 'A' });
          return 1;
        }
      } catch (e) { send({ type: 'import-error', msg: String(e) }); }
    }
    return 0;
  }, 'int', ['pointer']);
}

const ofnW = Module.getGlobalExportByName('GetOpenFileNameW');
const ofnA = Module.getGlobalExportByName('GetOpenFileNameA');
if (ofnW && !ofnW.isNull()) Interceptor.replace(ofnW, makeFileDialogHook(true));
if (ofnA && !ofnA.isNull()) Interceptor.replace(ofnA, makeFileDialogHook(false));

send({ type: 'info', msg: 'tl431-capture ready' });
