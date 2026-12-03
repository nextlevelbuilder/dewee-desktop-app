<#
Per-process network egress trace for the Computer Use P0 spike (CI virtual machines).

  etw-egress.ps1 start -Etl <file.etl>
  etw-egress.ps1 stop  -Etl <file.etl> -Out <result.json> [-Control <image.exe>]

`start` opens a kernel-mode ETW session with three providers for the whole run:
  Microsoft-Windows-Kernel-Process  process starts (pid -> image name)
  Microsoft-Windows-Kernel-Network  every TCP/UDP send, receive, connect and accept, with the owning pid
  Microsoft-Windows-DNS-Client      DNS queries, with the pid of the process that asked
`stop` closes the session and attributes every network and DNS event to the image of
its process. Loopback traffic is counted apart from off-machine traffic. `-Control`
names the positive-control image (a process that is known to reach the network
during the trace); the result is valid only if that image shows off-machine
traffic and a DNS query. Needs an elevated shell, which GitHub's Windows runners are.
#>
param(
    [Parameter(Mandatory, Position = 0)][ValidateSet('start', 'stop')][string]$Action,
    [Parameter(Mandatory)][string]$Etl,
    [string]$Out,
    [string]$Control = 'curl.exe'
)
$ErrorActionPreference = 'Stop'
$session = 'cu-p0-egress'

function Invoke-Logman([string[]]$LogmanArgs) {
    $o = & logman.exe @LogmanArgs 2>&1
    if ($LASTEXITCODE -ne 0) { throw "logman $($LogmanArgs[0]) failed ($LASTEXITCODE): $o" }
}

if ($Action -eq 'start') {
    if (Test-Path $Etl) { Remove-Item $Etl -Force }
    Invoke-Logman @('start', $session, '-p', 'Microsoft-Windows-Kernel-Process', '0x10', '0xff', '-o', $Etl, '-ets', '-max', '2048', '-bs', '1024', '-nb', '64', '512')
    Invoke-Logman @('update', 'trace', $session, '-p', 'Microsoft-Windows-Kernel-Network', '0xffffffffffffffff', '0xff', '-ets')
    Invoke-Logman @('update', 'trace', $session, '-p', 'Microsoft-Windows-DNS-Client', '0xffffffffffffffff', '0xff', '-ets')
    Write-Output "egress trace started"
    exit 0
}

if (-not $Out) { throw '-Out is required for stop' }
Invoke-Logman @('stop', $session, '-ets')

$images = @{}      # pid -> image leaf name at the current point of the trace (events are read in time order)
$starts = @{}      # image leaf name -> number of process starts seen
$stats = @{}       # image -> counters
function Get-Stat([string]$img) {
    if (-not $stats.ContainsKey($img)) {
        $stats[$img] = [ordered]@{ pids = [System.Collections.Generic.HashSet[int]]::new(); loopback_events = 0; offbox_events = 0
            offbox_endpoints = [System.Collections.Generic.HashSet[string]]::new(); dns_queries = [System.Collections.Generic.HashSet[string]]::new() }
    }
    $stats[$img]
}
function Test-Loopback([string]$addr) {
    $addr -match '^(127\.|::1$|0:0:0:0:0:0:0:1$|0\.0\.0\.0$|::$)'
}

$counts = [ordered]@{ process_starts = 0; network_events = 0; dns_events = 0; unattributed_network_events = 0 }
$events = Get-WinEvent -Path $Etl -Oldest -ErrorAction SilentlyContinue
foreach ($e in $events) {
    $prov = $e.ProviderName
    if ($prov -eq 'Microsoft-Windows-Kernel-Process' -and $e.Id -eq 1) {
        $x = [xml]$e.ToXml()
        $d = @{}; foreach ($n in $x.Event.EventData.Data) { $d[$n.Name] = $n.'#text' }
        $leaf = [System.IO.Path]::GetFileName($d['ImageName'])
        $images[[int]$d['ProcessID']] = $leaf
        $starts[$leaf] = 1 + [int]$starts[$leaf]
        $counts.process_starts++
    }
    elseif ($prov -eq 'Microsoft-Windows-Kernel-Network') {
        $x = [xml]$e.ToXml()
        $d = @{}; foreach ($n in $x.Event.EventData.Data) { $d[$n.Name] = $n.'#text' }
        if (-not $d.ContainsKey('PID') -or -not $d.ContainsKey('daddr')) { continue }
        $counts.network_events++
        $procId = [int]$d['PID']
        $img = $images[$procId]
        if (-not $img) { $counts.unattributed_network_events++; $img = "(started before trace) pid $procId" }
        $s = Get-Stat $img
        [void]$s.pids.Add($procId)
        if ((Test-Loopback $d['daddr']) -and (Test-Loopback $d['saddr'])) { $s.loopback_events++ }
        else { $s.offbox_events++; [void]$s.offbox_endpoints.Add("$($d['daddr']):$($d['dport'])") }
    }
    elseif ($prov -eq 'Microsoft-Windows-DNS-Client' -and $e.Id -in 3006, 3008, 3020) {
        $x = [xml]$e.ToXml()
        $d = @{}; foreach ($n in $x.Event.EventData.Data) { $d[$n.Name] = $n.'#text' }
        $counts.dns_events++
        $procId = [int]$e.ProcessId
        $img = $images[$procId]; if (-not $img) { $img = "(started before trace) pid $procId" }
        $s = Get-Stat $img
        [void]$s.pids.Add($procId)
        if ($d['QueryName']) { [void]$s.dns_queries.Add($d['QueryName']) }
    }
}

$per = [ordered]@{}
foreach ($k in ($stats.Keys | Sort-Object)) {
    $s = $stats[$k]
    $per[$k] = [ordered]@{ pids = @($s.pids | Sort-Object); loopback_events = $s.loopback_events; offbox_events = $s.offbox_events
        offbox_endpoints = @($s.offbox_endpoints | Sort-Object); dns_queries = @($s.dns_queries | Sort-Object) }
}
$ctl = $stats[$Control]
$controlOk = [bool]($ctl -and $ctl.offbox_events -gt 0 -and $ctl.dns_queries.Count -gt 0)
$watched = 'cua-driver.exe', 'cua_adapter.exe', 'driver.exe', 'harness.exe', 'fixture.exe', 'cover.exe', 'fixture-wpf.exe', 'fixture-winui.exe', 'electron.exe'
$verdict = [ordered]@{}
foreach ($w in $watched) {
    $s = $stats[$w]
    $started = [int]$starts[$w]
    $verdict[$w] = [ordered]@{ processes_started = $started; offbox_events = if ($s) { $s.offbox_events } else { 0 }
        dns_queries = if ($s) { @($s.dns_queries) } else { @() }; loopback_events = if ($s) { $s.loopback_events } else { 0 } }
}
$result = [ordered]@{
    method = 'ETW kernel session: Kernel-Process (starts), Kernel-Network (TCP/UDP send/recv/connect/accept with owning pid), DNS-Client (queries with caller pid), for the whole run'
    positive_control = [ordered]@{ image = $Control; offbox_events = if ($ctl) { $ctl.offbox_events } else { 0 }; dns_queries = if ($ctl) { @($ctl.dns_queries) } else { @() }; passed = $controlOk }
    counts = $counts
    spike_images = $verdict
    per_image = $per
    caveats = @('events are read in time order and each pid is mapped to the image of the latest process start seen before the event, so a reused pid is attributed to its new image',
        'DNS resolved by the DNS Client service on behalf of a process is attributed to the caller only when the event carries the caller pid')
}
$result | ConvertTo-Json -Depth 6 | Set-Content -Path $Out -Encoding utf8NoBOM
Write-Output "egress: control passed=$controlOk; cua-driver offbox=$($verdict['cua-driver.exe'].offbox_events) dns=$($verdict['cua-driver.exe'].dns_queries.Count); driver offbox=$($verdict['driver.exe'].offbox_events)"
if (-not $controlOk) { exit 2 }
