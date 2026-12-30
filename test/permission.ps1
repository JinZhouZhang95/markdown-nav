# Answer Edge's follow-up permission bubble "Allow this site to edit files?" by pressing its "Allow" button.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File permission.ps1 -TitleLike <part of the Edge window title> [-TimeoutSec 8]
# ASCII only: the button label is built from char codes ("Allow" in Chinese = U+5141 U+8BB8).
param([string]$TitleLike, [int]$TimeoutSec = 8)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text;
public class P {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public static IntPtr Find(string cls, string titlePart) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var c = new StringBuilder(64); GetClassName(h, c, 64);
      if (c.ToString() != cls) return true;
      var t = new StringBuilder(512); GetWindowText(h, t, 512);
      if (t.ToString().Contains(titlePart)) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
$allow = [string]([char]0x5141) + [string]([char]0x8BB8)
$auto = [System.Windows.Automation.AutomationElement]
$deadline = (Get-Date).AddSeconds($TimeoutSec)
$result = 'NO_PROMPT'
while ((Get-Date) -lt $deadline -and $result -eq 'NO_PROMPT') {
  $h = [P]::Find('Chrome_WidgetWin_1', $TitleLike)
  if ($h -ne [IntPtr]::Zero) {
    try {
      $win = $auto::FromHandle($h)
      $btnCond = New-Object System.Windows.Automation.PropertyCondition($auto::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
      foreach ($b in $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)) {
        if ($b.Current.Name -eq $allow) { $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); $result = 'ALLOWED'; break }
      }
    } catch { $result = 'UIA_ERROR: ' + $_.Exception.Message }
  }
  if ($result -eq 'NO_PROMPT') { Start-Sleep -Milliseconds 400 }
}
Write-Output $result
