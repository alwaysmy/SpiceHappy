const report = {};
for (const c of ['getGlobalExportByName', 'getExportByName', 'findExportByName']) {
  report['Module.' + c] = typeof Module[c];
}
report['Process.getModuleByName'] = typeof Process.getModuleByName;
const t = Process.getModuleByName('user32.dll');
const proto = Object.getPrototypeOf(t);
report.user32Methods = Object.getOwnPropertyNames(proto).filter(x => /export/i.test(x));
report.canCallFindExport = (() => { try { return typeof t.findExportByName; } catch (e) { return 'err'; } })();
report.exportTest = (() => { try { return t.findExportByName('ShowWindow') !== null; } catch (e) { return String(e); } })();
send(report);
