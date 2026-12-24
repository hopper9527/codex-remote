# Verify the connected server before forwarding any IPC frames.
$ErrorActionPreference = 'Stop'
$pipe = [IO.Pipes.NamedPipeClientStream]::new('.', 'codex-ipc',
    [IO.Pipes.PipeDirection]::InOut, [IO.Pipes.PipeOptions]::Asynchronous,
    [Security.Principal.TokenImpersonationLevel]::Identification)
try {
    $pipe.Connect(800)
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class PipeIdentity {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);
}
'@
    [uint32]$serverId = 0
    if (-not [PipeIdentity]::GetNamedPipeServerProcessId($pipe.SafePipeHandle, [ref]$serverId)) { throw 'Cannot verify server' }
    $server = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$serverId"
    $owner = Invoke-CimMethod -InputObject $server -MethodName GetOwnerSid
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $app = Split-Path -Parent (Split-Path -Parent $env:HAPI_DESKTOP_CODEX_BIN)
    if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne $me -or
        $server.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId -or
        $server.ExecutablePath -notin @((Join-Path $app 'ChatGPT.exe'), (Join-Path $app 'Codex.exe'))) {
        throw 'Unverified desktop process'
    }
    [Console]::Error.WriteLine('READY')
    $inputStream = [Console]::OpenStandardInput()
    $outputStream = [Console]::OpenStandardOutput()
    $up = $inputStream.CopyToAsync($pipe)
    $down = $pipe.CopyToAsync($outputStream)
    [void][Threading.Tasks.Task]::WaitAny([Threading.Tasks.Task[]]@($up, $down))
} catch { exit 1 } finally { $pipe.Dispose() }
