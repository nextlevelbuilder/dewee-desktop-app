# Samples TCP and UDP endpoints owned by any process whose image path is the
# pinned Cua Driver build, every 250 ms, until the stop file appears.
# Output: one line per sample with connections (remote addresses only, no payload).
param(
    [Parameter(Mandatory = $true)][string]$ExePath,
    [Parameter(Mandatory = $true)][string]$OutFile,
    [Parameter(Mandatory = $true)][string]$StopFile
)
$ErrorActionPreference = 'Stop'
$target = (Resolve-Path $ExePath).Path
$samples = 0
$seenPids = @{}
$hits = New-Object System.Collections.Generic.List[string]
while (-not (Test-Path $StopFile)) {
    $procs = Get-CimInstance Win32_Process -Filter "Name = 'cua-driver.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ExecutablePath -eq $target }
    foreach ($p in $procs) { $seenPids[[int]$p.ProcessId] = $true }
    $ids = @($procs | ForEach-Object { [int]$_.ProcessId })
    if ($ids.Count -gt 0) {
        $tcp = Get-NetTCPConnection -ErrorAction SilentlyContinue | Where-Object { $ids -contains $_.OwningProcess }
        foreach ($c in $tcp) { $hits.Add("tcp pid=$($c.OwningProcess) $($c.LocalAddress):$($c.LocalPort) -> $($c.RemoteAddress):$($c.RemotePort) $($c.State)") }
        $udp = Get-NetUDPEndpoint -ErrorAction SilentlyContinue | Where-Object { $ids -contains $_.OwningProcess }
        foreach ($u in $udp) { $hits.Add("udp pid=$($u.OwningProcess) $($u.LocalAddress):$($u.LocalPort)") }
    }
    $samples++
    Start-Sleep -Milliseconds 250
}
$result = [ordered]@{
    samples = $samples
    distinct_cua_pids = $seenPids.Count
    endpoint_observations = $hits.Count
    distinct_endpoints = @($hits | Sort-Object -Unique)
}
$result | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 $OutFile
