param(
    [string]$BaseUrl = "http://127.0.0.1:8765",
    [string]$Channel = "default",
    [int]$PollSeconds = 2,
    [string]$Token = $env:LUNGABRIDGE_TOKEN
)

# Load LUNGABRIDGE_TOKEN from .env if not passed via environment
$envFile = Join-Path (Split-Path $PSScriptRoot -Parent) ".env"
if (-not $Token -and (Test-Path $envFile)) {
    Get-Content $envFile | ForEach-Object {
        if ($_ -match '^\s*LUNGABRIDGE_TOKEN\s*=\s*(.+)\s*$') {
            $Token = $Matches[1].Trim()
        }
    }
}

Add-Type @"
using System;
using System.Runtime.InteropServices;

public class WinFocus {
    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentThreadId();

    public static bool FocusWindow(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return false;
        if (IsIconic(hWnd)) {
            ShowWindow(hWnd, 9); // SW_RESTORE
        }
        IntPtr fg = GetForegroundWindow();
        uint pid;
        uint fgThread = GetWindowThreadProcessId(fg, out pid);
        uint curThread = GetCurrentThreadId();
        if (fgThread != curThread) {
            AttachThreadInput(curThread, fgThread, true);
            SetForegroundWindow(hWnd);
            AttachThreadInput(curThread, fgThread, false);
        } else {
            SetForegroundWindow(hWnd);
        }
        return true;
    }
}
"@

Add-Type -AssemblyName System.Windows.Forms

$headers = @{}
if ($Token) {
    $headers["Authorization"] = "Bearer $Token"
}

Write-Host "[LUNGABRIDGE UI Injector] Polling $BaseUrl/api/messages (channel=$Channel) every ${PollSeconds}s..."
Write-Host "[LUNGABRIDGE UI Injector] Target window process: Antigravity"

while ($true) {
    try {
        $url = "$BaseUrl/api/messages?channel=$([uri]::EscapeDataString($Channel))&unreadOnly=true"
        $res = Invoke-RestMethod -Uri $url -Headers $headers -Method Get -TimeoutSec 10

        if ($res.count -gt 0) {
            $proc = Get-Process -Name "Antigravity" -ErrorAction SilentlyContinue |
                Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } |
                Select-Object -First 1

            if (-not $proc) {
                Write-Warning "Antigravity window not found. Message(s) received but could not focus window."
            } else {
                foreach ($item in $res.instructions) {
                    $text = "[From Muse | instructionId=$($item.id)] $($item.instruction)"
                    if ($item.context) {
                        $ctxJson = $item.context | ConvertTo-Json -Compress -Depth 5
                        $text += " (context: $ctxJson)"
                    }

                    $prevClip = $null
                    try { $prevClip = Get-Clipboard -Raw -ErrorAction SilentlyContinue } catch {}

                    [WinFocus]::FocusWindow($proc.MainWindowHandle) | Out-Null
                    Start-Sleep -Milliseconds 300

                    Set-Clipboard -Value $text
                    Start-Sleep -Milliseconds 100

                    [System.Windows.Forms.SendKeys]::SendWait("^v")
                    Start-Sleep -Milliseconds 150
                    [System.Windows.Forms.SendKeys]::SendWait("{ENTER}")

                    Start-Sleep -Milliseconds 200
                    if ($null -ne $prevClip) {
                        try { Set-Clipboard -Value $prevClip } catch {}
                    }

                    Write-Host "[Injected $(Get-Date -Format 'HH:mm:ss')] $($item.id): $($item.instruction.Substring(0, [Math]::Min(80, $item.instruction.Length)))"
                }
            }
        }
    } catch {
        Write-Warning "Poll error: $($_.Exception.Message)"
    }

    Start-Sleep -Seconds $PollSeconds
}
