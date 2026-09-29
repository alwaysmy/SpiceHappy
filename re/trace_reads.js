// 记录 TINA 对 TSC 文件的读操作：偏移+长度+内容哈希特征 → 判断是否按记录 seek 读密文
'use strict';
const TSC_NAME = '.lib';
let tscHandle = null;

const CreateFileW = Module.getGlobalExportByName('CreateFileW');
Interceptor.attach(CreateFileW, {
  onLeave: function (retval) {
    if (retval.isNull()) return;
    // args 在 onEnter 才有效；这里偷懒: 用 onEnter 保存
  }
});

// 正确做法: onEnter 拿文件名
Interceptor.attach(CreateFileW, {
  onEnter: function (args) {
    try {
      const name = args[0].readUtf16String();
      if (name && name.toLowerCase().indexOf(TSC_NAME) >= 0) {
        this.isTsc = true;
      }
    } catch (e) { }
  },
  onLeave: function (retval) {
    if (this.isTsc && !retval.isNull()) {
      tscHandle = retval.toString();
      send({ type: 'open', handle: tscHandle });
    }
  }
});

const ReadFile = Module.getGlobalExportByName('ReadFile');
Interceptor.attach(ReadFile, {
  onEnter: function (args) {
    this.h = args[0].toString();
    this.buf = args[1];
    this.len = args[2].toInt32();
    this.pRead = args[3];
    if (args[4].isNull()) this.offset = null; // 同步读, 当前指针
    else {
      // OVERLAPPED: Offset (4B) @ +8, OffsetHigh @ +12
      try {
        this.offset = args[4].add(8).readU32() + args[4].add(12).readU32() * 4294967296;
      } catch (e) { this.offset = null; }
    }
  },
  onLeave: function (retval) {
    if (this.h !== tscHandle) return;
    let actual = -1;
    try { actual = this.pRead.readU32(); } catch (e) { }
    let head = '';
    try {
      const n = Math.min(16, actual >= 0 ? actual : this.len);
      const b = new Uint8Array(this.buf.readByteArray(n));
      head = Array.from(b).map(x => ('0' + x.toString(16)).slice(-2)).join('');
    } catch (e) { }
    send({ type: 'read', off: this.offset, req: this.len, got: actual, head: head });
  }
});

// SetFilePointer 跟踪（非 OVERLAPPED 读的偏移来源）
const SetFilePointer = Module.getGlobalExportByName('SetFilePointer');
Interceptor.attach(SetFilePointer, {
  onEnter: function (args) {
    this.h = args[0].toString();
    this.dist = args[1].toInt32();
    this.pHigh = args[2];
    this.method = args[3].toInt32();
  },
  onLeave: function (retval) {
    if (this.h !== tscHandle) return;
    let high = 0;
    try { if (!this.pHigh.isNull()) high = this.pHigh.readS32(); } catch (e) { }
    send({ type: 'seek', dist: this.dist, method: this.method, ret: retval.toInt32(), high: high });
  }
});

send({ type: 'info', msg: 'read-tracer ready' });
