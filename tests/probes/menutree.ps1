# Enumerate the full menu tree of the running TINA window via Win32
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public class MenuEnum {
  [DllImport("user32.dll")] public static extern IntPtr GetMenu(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetMenuItemCount(IntPtr hMenu);
  [DllImport("user32.dll")] public static extern bool GetMenuStringW(IntPtr hMenu, uint uIDItem, StringBuilder lpString, int cchMax, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetSubMenu(IntPtr hMenu, int nPos);
  [DllImport("user32.dll")] public static extern uint GetMenuItemID(IntPtr hMenu, int nPos);
  [DllImport("user32.dll")] public static extern bool GetMenuItemInfoW(IntPtr hMenu, uint item, bool byPos, ref MENUITEMINFOW lpmii);
  [DllImport("user32.dll")] public static extern IntPtr FindWindowW(string cls, string title);

  [StructLayout(LayoutKind.Sequential)]
  public struct MENUITEMINFOW {
    public uint cbSize;
    public uint fMask;
    public uint fType;
    public uint fState;
    public uint wID;
    public IntPtr hSubMenu;
    public IntPtr hbmpChecked;
    public IntPtr hbmpUnchecked;
    public UIntPtr dwItemData;
    public string dwTypeData;
    public uint cch;
    public IntPtr hbmpItem;
  }

  public static IntPtr FindTinaWindow() {
    IntPtr w = FindWindowW(null, "TINA");
    return w;
  }

  public static string GetText(IntPtr hMenu, uint id, bool byPosition) {
    var sb = new StringBuilder(256);
    // MIIM_STRING = 0x40
    var mii = new MENUITEMINFOW();
    mii.cbSize = (uint)Marshal.SizeOf(typeof(MENUITEMINFOW));
    mii.fMask = 0x40;
    mii.dwTypeData = sb.ToString();
    mii.cch = 256;
    if (byPosition) {
      if (!GetMenuItemInfoW(hMenu, id, true, ref mii)) return "?";
    }
    // use GetMenuStringW by position for simplicity at call sites
    return sb.ToString();
  }

  public static string Str(IntPtr hMenu, uint pos) {
    var sb = new StringBuilder(256);
    // MF_BYPOSITION = 0x400
    GetMenuStringW(hMenu, pos, sb, 256, 0x400);
    return sb.ToString();
  }
}
'@
Add-Type -TypeDefinition $src -Language CSharp

function Walk([IntPtr]$menu, [string]$path, [int]$depth) {
  if ($depth -gt 3) { return }
  $n = [MenuEnum]::GetMenuItemCount($menu)
  if ($n -lt 0) { return }
  for ($i = 0; $i -lt $n; $i++) {
    $text = [MenuEnum]::Str($menu, [uint32]$i)
    if ($null -eq $text) { $text = '' }
    $clean = $text -replace '&', '' -replace "`t.*", ''
    $sub = [MenuEnum]::GetSubMenu($menu, $i)
    if ($sub -ne [IntPtr]::Zero) {
      Write-Output ("{0}+- {1}" -f ('  ' * $depth), $clean)
      Walk $sub "$path\$clean" ($depth + 1)
    } else {
      $id = [MenuEnum]::GetMenuItemID($menu, $i)
      Write-Output ("{0}+- {1}   [cmd=0x{2:X}]" -f ('  ' * $depth), $clean, $id)
    }
  }
}

$hwnd = [MenuEnum]::FindTinaWindow()
if ($hwnd -eq [IntPtr]::Zero) { Write-Output 'TINA window not found'; exit 1 }
Write-Output "TINA hwnd: $hwnd"
$menu = [MenuEnum]::GetMenu($hwnd)
if ($menu -eq [IntPtr]::Zero) { Write-Output 'no menu'; exit 1 }
Walk $menu '' 0
