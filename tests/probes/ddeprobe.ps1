# DDE probe: enumerate TINA's DDE service/topic/item surface via DDEML
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public class DdeProbe {
  [DllImport("user32.dll")] static extern UInt32 DdeInitializeW(out UInt32 pidInst, IntPtr pfnCallback, UInt32 afCmd, UInt32 ulRes);
  [DllImport("user32.dll")] static extern IntPtr DdeCreateStringHandleW(UInt32 idInst, string psz, UInt32 codepage);
  [DllImport("user32.dll")] static extern bool DdeFreeStringHandle(UInt32 idInst, IntPtr hsz);
  [DllImport("user32.dll")] static extern IntPtr DdeConnect(UInt32 idInst, IntPtr hszService, IntPtr hszTopic, IntPtr pCC);
  [DllImport("user32.dll")] static extern bool DdeDisconnect(IntPtr hConv);
  [DllImport("user32.dll")] static extern IntPtr DdeClientTransaction(IntPtr pData, UInt32 cbData, IntPtr hConv, IntPtr hszItem, UInt32 wFmt, UInt16 wType, UInt32 dwTimeout, out UInt32 puResult);
  [DllImport("user32.dll")] static extern IntPtr DdeAccessData(IntPtr hData, out UInt32 pcbDataSize);
  [DllImport("user32.dll")] static extern bool DdeUnaccessData(IntPtr hData);
  [DllImport("user32.dll")] static extern bool DdeFreeDataHandle(IntPtr hData);

  const UInt32 APPCMD_CLIENTONLY = 0x10;
  const UInt16 XTYP_REQUEST = 0x20B0;
  const UInt16 XTYP_EXECUTE = 0x4050;
  const UInt32 CP_WINUNICODE = 0x04B0;
  const UInt32 CF_TEXT = 1;
  const UInt32 CF_UNICODETEXT = 13;
  const UInt32 TIMEOUT = 6000;

  static UInt32 idInst;

  public static string Request(string service, string topic, string item, bool unicode) {
    if (idInst == 0) {
      UInt32 inst;
      DdeInitializeW(out inst, IntPtr.Zero, APPCMD_CLIENTONLY, 0);
      idInst = inst;
    }
    IntPtr hSvc = DdeCreateStringHandleW(idInst, service, CP_WINUNICODE);
    IntPtr hTop = DdeCreateStringHandleW(idInst, topic, CP_WINUNICODE);
    IntPtr hItm = DdeCreateStringHandleW(idInst, item, CP_WINUNICODE);
    IntPtr hConv = DdeConnect(idInst, hSvc, hTop, IntPtr.Zero);
    string result = null;
    if (hConv != IntPtr.Zero) {
      UInt32 res;
      IntPtr hData = DdeClientTransaction(IntPtr.Zero, 0, hConv, hItm, unicode ? CF_UNICODETEXT : CF_TEXT, XTYP_REQUEST, TIMEOUT, out res);
      if (hData != IntPtr.Zero) {
        UInt32 size;
        IntPtr ptr = DdeAccessData(hData, out size);
        result = Marshal.PtrToStringUni(ptr, (int)size / 2).TrimEnd('\0');
        DdeUnaccessData(hData);
        DdeFreeDataHandle(hData);
      }
      DdeDisconnect(hConv);
    }
    DdeFreeStringHandle(idInst, hItm);
    DdeFreeStringHandle(idInst, hTop);
    DdeFreeStringHandle(idInst, hSvc);
    return result ?? "(no connection/data)";
  }
}
'@
Add-Type -TypeDefinition $src -Language CSharp

$services = @('TINA','Tina','tina','TINA9','TinaTI','TINA-TI','tina.exe','TINA Application','Ddemgr','TINADDE')
$topics   = @('System','TINA','Tina','DDE','Ddemgr','Mgr','Main')
foreach ($s in $services) {
  foreach ($t in $topics) {
    $r = [DdeProbe]::Request($s, $t, 'Topics', $true)
    if ($r -ne '(no connection/data)') {
      Write-Output "HIT service=[$s] topic=[$t] Topics-item=[$r]"
    }
  }
}
Write-Output 'probe done'
