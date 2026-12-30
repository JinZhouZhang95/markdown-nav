# Drive Edge's folder-picker dialog to the wanted folder and confirm.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File dialog.ps1 -Path <folder path> [-TimeoutSec 20]
# ASCII only (Windows PowerShell 5.1 reads BOM-less scripts as ANSI): Chinese labels are built from char codes.
# The dialog is a #32770 window titled "... select a location where this site can save changes" (zh: starts with "\u9009\u62e9").
# UI Automation cannot find it from the desktop root (it belongs to another process), so it is located with EnumWindows first.
# The "Folder:" box ignores ValuePattern / WM_SETTEXT, so the path is typed into the address bar (Enter navigates there), then the
# confirm button (starts with "Select") is pressed. Keys are only sent when the dialog is the foreground window.
param([string]$Path, [int]$TimeoutSec = 20)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text;
public class F {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
  [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr h, int id);
  public static bool ClickById(IntPtr dlg, int id) { IntPtr b = GetDlgItem(dlg, id); if (b == IntPtr.Zero) return false; PostMessage(b, 0x00F5, IntPtr.Zero, IntPtr.Zero); return true; } // BM_CLICK
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  public static string Cls(IntPtr h) { var c = new StringBuilder(64); GetClassName(h, c, 64); return c.ToString(); }
  public static string Txt(IntPtr h) { var t = new StringBuilder(1024); GetWindowText(h, t, 1024); return t.ToString(); }
  public static IntPtr FindDialog(string part) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h) || Cls(h) != "#32770") return true;
      if (Txt(h).Contains(part)) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  // Pressing Alt lets this process take the foreground; true when the dialog is the foreground window afterwards
  public static bool Foreground(IntPtr h) {
    keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero);
    SetForegroundWindow(h);
    System.Threading.Thread.Sleep(400);
    return GetForegroundWindow() == h;
  }
}
"@
$sel = [string]([char]0x9009) + [string]([char]0x62e9) # "Select" in Chinese: the start of the dialog title and of the confirm button's label
$deadline = (Get-Date).AddSeconds($TimeoutSec)
$h = [IntPtr]::Zero
while ((Get-Date) -lt $deadline -and $h -eq [IntPtr]::Zero) {
  $h = [F]::FindDialog($sel)
  if ($h -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 300 }
}
if ($h -eq [IntPtr]::Zero) { Write-Output 'DIALOG_NOT_FOUND'; exit 1 }
Write-Output ("DIALOG: " + [F]::Txt($h))
if (-not [F]::Foreground($h)) { Write-Output 'NOT_FOREGROUND'; exit 1 }
$auto = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]::Descendants
$dlg = $auto::FromHandle($h)
# Focus the address bar's edit (id 41477): set the path directly (a real Edit), else type it; Enter navigates there
$addrCond = New-Object System.Windows.Automation.PropertyCondition($auto::AutomationIdProperty, '41477')
$addr = $dlg.FindFirst($scope, $addrCond)
$escaped = ''
foreach ($ch in $Path.ToCharArray()) { $s = [string]$ch; if ($s -match '[+^%~(){}\[\]]') { $escaped += '{' + $s + '}' } else { $escaped += $s } }
$typed = $false
try {
  $vp = $addr.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
  $vp.SetValue($Path)
  $typed = $vp.Current.Value -ne $Path
} catch { $typed = $true }
[void]$addr.SetFocus()
Start-Sleep -Milliseconds 200
if ($typed) {
  [System.Windows.Forms.SendKeys]::SendWait('^a')
  [System.Windows.Forms.SendKeys]::SendWait($escaped)
}
[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
Start-Sleep -Milliseconds 1500
# After navigating, keyboard focus sits in the "Folder:" box (id 1152); stray keystrokes must not stay there, it decides what is selected
$dlg = $auto::FromHandle($h) # the dialog re-creates its contents on navigation
$folderCond = New-Object System.Windows.Automation.PropertyCondition($auto::AutomationIdProperty, '1152')
$box = $dlg.FindFirst($scope, $folderCond)
if ($box) { try { [void]$box.SetFocus(); Start-Sleep -Milliseconds 100; [System.Windows.Forms.SendKeys]::SendWait('^a{BACKSPACE}') } catch {} }
Start-Sleep -Milliseconds 300
# The breadcrumb toolbar (id 1001) is named "Address: <folder>"
$bcCond = New-Object System.Windows.Automation.PropertyCondition($auto::AutomationIdProperty, '1001')
$bc = $dlg.FindFirst($scope, $bcCond)
Write-Output ("ADDRESS=" + $(if ($bc) { $bc.Current.Name } else { '?' }))
# Confirm with the dialog's default button (IDOK = 1, "Select Folder")
[void][F]::ClickById($h, 1)
Start-Sleep -Milliseconds 800
Write-Output ("CLICKED IDOK dialogStillOpen=" + [F]::IsWindowVisible($h))
