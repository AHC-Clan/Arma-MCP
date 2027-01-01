param([int]$ClientId, [int]$ServerId, [int]$ParentId)
$ErrorActionPreference = 'Stop'
$parent = Get-Process -Id $ParentId
$processes = @{client = Get-Process -Id $ClientId; server = Get-Process -Id $ServerId}
$last = @{}
$logical = [Environment]::ProcessorCount
while (!$parent.HasExited -and !$processes.client.HasExited -and !$processes.server.HasExited) {
    $otherClients = @(Get-Process -Name arma3_x64,arma3profiling_x64,arma3diag_x64,arma3,arma3profiling,arma3diag -ErrorAction SilentlyContinue |
        Where-Object { $_.Id -ne $ClientId }).Count
    $gpu = $null
    $vram = $null
    try {
        $engines = @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -Filter "Name LIKE 'pid_${ClientId}_%engtype_3D'" -OperationTimeoutSec 5)
        if ($engines.Count) { $gpu = ($engines | Measure-Object UtilizationPercentage -Maximum).Maximum }
        $memory = @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory -Filter "Name LIKE 'pid_${ClientId}_%'" -OperationTimeoutSec 5)
        if ($memory.Count) { $vram = [math]::Round(($memory | Measure-Object DedicatedUsage -Sum).Sum / 1MB, 1) }
    } catch { }
    foreach ($role in 'client','server') {
        $p = $processes[$role]
        if ($p.HasExited) { return }
        $p.Refresh()
        $at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $total = $p.TotalProcessorTime.TotalMilliseconds
        $prev = $last[$role]
        if ($prev -and $at -gt $prev.at) {
            $row = [ordered]@{role=$role; pid=$p.Id; at=$at; from=$prev.at; otherClients=$otherClients
                cpu=[math]::Round(100*($total-$prev.total)/($at-$prev.at)/$logical, 3)
                ram=[math]::Round($p.WorkingSet64/1MB, 1)
                privateMB=[math]::Round($p.PrivateMemorySize64/1MB, 1)}
            if ($role -eq 'client') { $row.gpu=$gpu; $row.vram=$vram }
            [Console]::WriteLine(($row | ConvertTo-Json -Compress))
        }
        $last[$role] = @{at=$at; total=$total}
    }
    Start-Sleep -Milliseconds 2000
}
