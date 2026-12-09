# TEST TOOLING (Windows only). Brings the given Chrome process's window to the foreground and presses
# the extension's own "capture-one-frame" shortcut, Alt+Shift+K. That command is read-only: it takes
# ONE screenshot of the visible tab and runs card recognition on it. This script sends no mouse input,
# clicks nothing in any page, and presses nothing but that one chord.
#
# Why real key events: chrome.tabs.captureVisibleTab needs the activeTab grant, which only a genuine
# user gesture (toolbar click, extension command) gives. Synthetic CDP key events and WScript's
# SendKeys do not reach Chrome's extension-command handler; keybd_event does.
param([Parameter(Mandatory = $true)][int]$ProcId)

Add-Type @"
using System; using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
}
"@

$p = Get-Process -Id $ProcId
$h = $p.MainWindowHandle
[W]::ShowWindow($h, 9) | Out-Null
# Windows' foreground lock: a bare Alt tap first lets SetForegroundWindow succeed.
[W]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [W]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
[W]::SetForegroundWindow($h) | Out-Null
Start-Sleep -Milliseconds 800

$fg = [W]::GetForegroundWindow(); $fpid = 0
[W]::GetWindowThreadProcessId($fg, [ref]$fpid) | Out-Null
"foreground pid=$fpid (wanted $ProcId)"
if ($fpid -ne $ProcId) { "refusing to send keys: the test Chrome window is not in the foreground"; exit 3 }

# Alt+Shift+K
[W]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [W]::keybd_event(0x10, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 80
[W]::keybd_event(0x4B, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 80; [W]::keybd_event(0x4B, 0, 2, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 80
[W]::keybd_event(0x10, 0, 2, [UIntPtr]::Zero); [W]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
"sent Alt+Shift+K"
