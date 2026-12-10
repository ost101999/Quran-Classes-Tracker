const { spawn } = require('child_process');

// Chrome selects its tab itself. Windows can still keep its window behind the
// tracker, so activate the matching native Chrome window as a separate step.
const focusScript = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class TrackerWindowFocus {
    public delegate bool EnumWindowsProc(IntPtr window, IntPtr state);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr state);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr window, StringBuilder text, int maxCount);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr window, StringBuilder text, int maxCount);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint source, uint target, bool attach);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int processId);
    [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr window, bool altTab);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extraInfo);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr window);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
}
'@

function Normalize-Title([string]$s) {
    if ([string]::IsNullOrEmpty($s)) { return '' }
    return ([regex]::Replace($s, '[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]', '') -replace '\s+', ' ').Trim()
}

$normTab = Normalize-Title $env:QURAN_TRACKER_CHROME_TITLE
$normHost = Normalize-Title $env:QURAN_TRACKER_CHROME_HOST
if ([string]::IsNullOrWhiteSpace($normTab) -and [string]::IsNullOrWhiteSpace($normHost)) { exit 1 }

for ($attempt = 0; $attempt -lt 15; $attempt++) {
    $exactMatches = [System.Collections.Generic.List[hashtable]]::new()
    $substringMatches = [System.Collections.Generic.List[hashtable]]::new()
    $hostMatches = [System.Collections.Generic.List[hashtable]]::new()
    $allChrome = [System.Collections.Generic.List[hashtable]]::new()

    $callback = [TrackerWindowFocus+EnumWindowsProc] {
        param($window, $state)
        if (-not [TrackerWindowFocus]::IsWindowVisible($window)) { return $true }
        $class = [System.Text.StringBuilder]::new(256)
        [void][TrackerWindowFocus]::GetClassName($window, $class, $class.Capacity)
        if ($class.ToString() -ne 'Chrome_WidgetWin_1') { return $true }
        [uint32]$processId = 0
        [void][TrackerWindowFocus]::GetWindowThreadProcessId($window, [ref]$processId)
        $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
        if (-not $process -or $process.ProcessName -ne 'chrome') { return $true }

        $text = [System.Text.StringBuilder]::new(4096)
        [void][TrackerWindowFocus]::GetWindowText($window, $text, $text.Capacity)
        $normWindow = Normalize-Title $text.ToString()
        $entry = @{ Handle = $window; Pid = $processId }
        $allChrome.Add($entry)

        if (-not [string]::IsNullOrEmpty($normTab)) {
            if (
                $normWindow -eq $normTab -or
                $normWindow.StartsWith($normTab + ' - ', [System.StringComparison]::OrdinalIgnoreCase) -or
                $normWindow.StartsWith($normTab + ' – ', [System.StringComparison]::OrdinalIgnoreCase) -or
                $normWindow.Contains('"' + $normTab + '"')
            ) {
                $exactMatches.Add($entry)
                return $true
            }
            if ($normTab.Length -ge 4 -and $normWindow.IndexOf($normTab, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                $substringMatches.Add($entry)
            }
        }
        if ($normHost.Length -ge 3 -and $normWindow.IndexOf($normHost, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            $hostMatches.Add($entry)
        }
        return $true
    }
    [void][TrackerWindowFocus]::EnumWindows($callback, [IntPtr]::Zero)

    $target = $null
    if ($exactMatches.Count -gt 0) {
        $target = $exactMatches[0]
    } elseif ($substringMatches.Count -gt 0) {
        $target = $substringMatches[0]
    } elseif (($attempt -ge 3 -or [string]::IsNullOrEmpty($normTab)) -and $hostMatches.Count -gt 0) {
        $target = $hostMatches[0]
    } elseif (($attempt -ge 4 -or [string]::IsNullOrEmpty($normTab)) -and $allChrome.Count -eq 1) {
        $target = $allChrome[0]
    }

    if ($null -ne $target) {
        $hwnd = $target.Handle
        $targetPid = [uint32]$target.Pid
        $foreground = [TrackerWindowFocus]::GetForegroundWindow()
        [uint32]$unusedFg = 0
        $foregroundThread = [TrackerWindowFocus]::GetWindowThreadProcessId($foreground, [ref]$unusedFg)
        [uint32]$unusedTarget = 0
        $targetThread = [TrackerWindowFocus]::GetWindowThreadProcessId($hwnd, [ref]$unusedTarget)
        $currentThread = [TrackerWindowFocus]::GetCurrentThreadId()

        $attachedFg = $foregroundThread -ne 0 -and $foregroundThread -ne $currentThread -and [TrackerWindowFocus]::AttachThreadInput($currentThread, $foregroundThread, $true)
        $attachedTarget = $targetThread -ne 0 -and $targetThread -ne $currentThread -and $targetThread -ne $foregroundThread -and [TrackerWindowFocus]::AttachThreadInput($currentThread, $targetThread, $true)
        try {
            [void][TrackerWindowFocus]::AllowSetForegroundWindow([int]$targetPid)
            [void][TrackerWindowFocus]::AllowSetForegroundWindow(-1)
            if ([TrackerWindowFocus]::IsIconic($hwnd)) {
                [void][TrackerWindowFocus]::ShowWindow($hwnd, 9)
            }
            [void][TrackerWindowFocus]::BringWindowToTop($hwnd)
            [void][TrackerWindowFocus]::SetForegroundWindow($hwnd)
            if ([TrackerWindowFocus]::GetForegroundWindow() -ne $hwnd) {
                [TrackerWindowFocus]::SwitchToThisWindow($hwnd, $true)
                [void][TrackerWindowFocus]::SetForegroundWindow($hwnd)
            }
            if ([TrackerWindowFocus]::GetForegroundWindow() -ne $hwnd -and $attempt -ge 1) {
                [void][TrackerWindowFocus]::SetWindowPos($hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x0043)
                [void][TrackerWindowFocus]::SetWindowPos($hwnd, [IntPtr](-2), 0, 0, 0, 0, 0x0043)
                [TrackerWindowFocus]::keybd_event(0x12, 0x38, 0, [UIntPtr]::Zero)
                [TrackerWindowFocus]::keybd_event(0x12, 0x38, 2, [UIntPtr]::Zero)
                [void][TrackerWindowFocus]::BringWindowToTop($hwnd)
                [void][TrackerWindowFocus]::SetForegroundWindow($hwnd)
            }
        } finally {
            if ($attachedTarget) { [void][TrackerWindowFocus]::AttachThreadInput($currentThread, $targetThread, $false) }
            if ($attachedFg) { [void][TrackerWindowFocus]::AttachThreadInput($currentThread, $foregroundThread, $false) }
        }
        Start-Sleep -Milliseconds 90
        if ([TrackerWindowFocus]::GetForegroundWindow() -eq $hwnd) { exit 0 }
    }
    Start-Sleep -Milliseconds 120
}
exit 1
`;

function extractHost(url) {
    if (!url || typeof url !== 'string') return '';
    try {
        return new URL(url).hostname || '';
    } catch {
        return '';
    }
}

function focusChromeWindow(title, options = {}) {
    const cleanTitle = typeof title === 'string' ? title : '';
    const host = extractHost(options && options.url);
    if (process.platform !== 'win32' || (!cleanTitle && !host)) {
        return Promise.resolve(false);
    }
    return new Promise(resolve => {
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(safetyTimer);
            resolve(result);
        };
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(focusScript, 'utf16le').toString('base64')], {
            windowsHide: true,
            stdio: 'ignore',
            env: {
                ...process.env,
                QURAN_TRACKER_CHROME_TITLE: cleanTitle,
                QURAN_TRACKER_CHROME_HOST: host,
            },
        });
        const safetyTimer = setTimeout(() => {
            try { child.kill(); } catch { /* ignore */ }
            finish(false);
        }, 6500);
        child.once('error', () => finish(false));
        child.once('exit', code => finish(code === 0));
    });
}

module.exports = { focusChromeWindow };
