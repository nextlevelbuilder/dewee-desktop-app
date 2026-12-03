# Sends Windows' end-session messages to a window, as logging off or shutting down does,
# and reads the reason a window gave for holding the session open. Used by run.mjs.
#
# Usage: end-session.ps1 hwnd <pid>           prints the process's main window handle
#        end-session.ps1 query <hwnd>         sends WM_QUERYENDSESSION; prints the answer
#        end-session.ps1 end <hwnd> <0|1>     sends WM_ENDSESSION (1: the session ends)
#        end-session.ps1 end-all <pid>        sends WM_ENDSESSION (the session ends) to every
#                                             top-level window of the process, as Windows does
#        end-session.ps1 reason <hwnd>        prints the window's shutdown block reason
param(
  [Parameter(Mandatory)] [ValidateSet("hwnd", "query", "end", "end-all", "reason")] [string] $Action,
  [Parameter(Mandatory)] [long] $Target,
  [int] $Ends = 0
)
$ErrorActionPreference = "Stop"
# Only ever one window, or the windows of one process: never the session itself. Nothing
# here logs off or shuts down the machine; a missing target must not widen the reach.
if ($Target -le 0) { throw "The target window or process must be given." }

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class EndSession {
  [DllImport("user32.dll", SetLastError = true)]
  public static extern IntPtr SendMessageTimeoutW(IntPtr hwnd, uint msg, UIntPtr wParam, IntPtr lParam,
    uint flags, uint timeoutMs, out UIntPtr result);

  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool ShutdownBlockReasonQuery(IntPtr hwnd, StringBuilder reason, ref uint size);

  delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr data);
  [DllImport("user32.dll")]
  static extern bool EnumWindows(EnumWindowsProc callback, IntPtr data);
  [DllImport("user32.dll")]
  static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);

  public static List<IntPtr> TopLevelWindows(uint pid) {
    var found = new List<IntPtr>();
    EnumWindows((hwnd, data) => {
      uint owner;
      GetWindowThreadProcessId(hwnd, out owner);
      if (owner == pid) found.Add(hwnd);
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@

$WM_QUERYENDSESSION = 0x11
$WM_ENDSESSION = 0x16
$SMTO_ABORTIFHUNG = 0x2

function Send([uint32] $msg, [uint64] $wParam, [long] $hwnd = $Target) {
  $result = [UIntPtr]::Zero
  $sent = [EndSession]::SendMessageTimeoutW([IntPtr] $hwnd, $msg, [UIntPtr] $wParam, [IntPtr]::Zero,
    $SMTO_ABORTIFHUNG, 10000, [ref] $result)
  $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
  if ($sent -eq [IntPtr]::Zero) { "sent=false error=$err" } else { "sent=true result=$($result.ToUInt64())" }
}

switch ($Action) {
  "hwnd" { (Get-Process -Id $Target).MainWindowHandle.ToInt64() }
  # lParam 0: the system is shutting down or restarting.
  "query" { Send $WM_QUERYENDSESSION 0 }
  "end" { Send $WM_ENDSESSION $Ends }
  # The runtime ends the process from its own hidden window, so every window gets it.
  "end-all" {
    $windows = [EndSession]::TopLevelWindows([uint32] $Target)
    "windows=$($windows.Count)"
    foreach ($hwnd in $windows) { Send $WM_ENDSESSION 1 $hwnd.ToInt64() }
  }
  "reason" {
    $size = [uint32] 0
    [void] [EndSession]::ShutdownBlockReasonQuery([IntPtr] $Target, $null, [ref] $size)
    if ($size -eq 0) { "none error=$([Runtime.InteropServices.Marshal]::GetLastWin32Error())"; break }
    $text = New-Object System.Text.StringBuilder ([int] $size)
    if ([EndSession]::ShutdownBlockReasonQuery([IntPtr] $Target, $text, [ref] $size)) { "reason=$text" }
    else { "none error=$([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
  }
}
