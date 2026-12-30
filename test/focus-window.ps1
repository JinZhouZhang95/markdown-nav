# Find the Edge test window by title part, bring it to the foreground, and list visible top-level windows
# (class #32770 = common dialogs). ASCII only: Chinese labels are matched by the caller through -TitleLike.
param([string]$TitleLike = 'Microsoft Edge', [switch]$List)
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text; using System.Collections.Generic;
public class W {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
  public static List<string> List() { var r = new List<string>(); EnumWindows((h, l) => { if (!IsWindowVisible(h)) return true; var t = new StringBuilder(512); GetWindowText(h, t, 512); var c = new StringBuilder(256); GetClassName(h, c, 256); uint p; GetWindowThreadProcessId(h, out p); r.Add(h.ToInt64() + "|" + p + "|" + c + "|" + t); return true; }, IntPtr.Zero); return r; }
  public static long Find(string part) { long found = 0; EnumWindows((h, l) => { if (!IsWindowVisible(h)) return true; var t = new StringBuilder(512); GetWindowText(h, t, 512); if (t.ToString().Contains(part)) { found = h.ToInt64(); return false; } return true; }, IntPtr.Zero); return found; }
  public static string Focus(long h) { var hw = new IntPtr(h); ShowWindow(hw, 9); keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero); bool ok = SetForegroundWindow(hw); System.Threading.Thread.Sleep(300); return "focus ok=" + ok + " isForeground=" + (GetForegroundWindow().ToInt64() == h); }
}
"@
if ($List) { foreach ($w in [W]::List()) { if ($w -match '#32770|mdnav|a\.md|Edge') { Write-Output ("WIN " + $w) } } }
else {
  $h = [W]::Find($TitleLike)
  if ($h -eq 0) { Write-Output 'WINDOW_NOT_FOUND'; exit 1 }
  Write-Output ("hwnd=" + $h + " " + [W]::Focus($h))
}
