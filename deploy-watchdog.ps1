# 快闪活动预约 - 后端看门狗
# 由任务计划程序每分钟调用：3000 端口未监听时拉起 node server.js
# 该脚本只负责启动进程，不修改任何数据库数据。
$ErrorActionPreference = 'SilentlyContinue'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$serverDir = Join-Path $root 'server'
$logDir = Join-Path $serverDir 'logs'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$logFile = Join-Path $logDir 'watchdog.log'

function Write-Log([string]$msg) {
    $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $msg
    try { Add-Content -Path $logFile -Value $line -Encoding UTF8 } catch { }
}

# Windows PowerShell 5.1 的 Start-Process 在环境变量存在大小写重复键
# （例如 HTTPS_PROXY 与 https_proxy 同时存在）时会报「已添加项」并启动失败。
# 这里删除当前进程里大小写重复的项（只影响本进程，不修改系统环境变量）。
function Normalize-EnvForStartProcess {
    $seen = @{}
    $duplicates = @()
    foreach ($k in [Environment]::GetEnvironmentVariables().Keys) {
        $lower = $k.ToLowerInvariant()
        if ($seen.ContainsKey($lower)) { $duplicates += $k } else { $seen[$lower] = $k }
    }
    foreach ($k in $duplicates) {
        try { Remove-Item -Path ('Env:' + $k) -ErrorAction SilentlyContinue } catch { }
    }
}

# 1) 端口已在监听：正常退出
$listening = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue
if ($listening) { exit 0 }

# 2) 已有 node server.js 进程但端口未起：等待，避免重复启动
$procs = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like '*server.js*' })
if ($procs.Count -gt 0) {
    Write-Log '端口未监听但 node 进程存在，本轮跳过启动'
    exit 0
}

# 3) 定位 node.exe
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if ([string]::IsNullOrEmpty($node)) {
    $candidate = Join-Path $env:ProgramFiles 'nodejs\node.exe'
    if (Test-Path $candidate) { $node = $candidate }
}
if ([string]::IsNullOrEmpty($node) -or -not (Test-Path $node)) {
    Write-Log '未找到 node.exe，无法启动'
    exit 1
}

# 4) 后台启动（隐藏窗口，日志落盘）
$out = Join-Path $logDir 'server-out.log'
$err = Join-Path $logDir 'server-err.log'
Normalize-EnvForStartProcess
$started = $false
try {
    Start-Process -FilePath $node -ArgumentList 'server.js' -WorkingDirectory $serverDir -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err
    $started = $true
    Write-Log '已拉起后端进程 node server.js'
} catch {
    Write-Log ('Start-Process 失败，尝试 WMI 方式: ' + $_.Exception.Message)
}
if (-not $started) {
    try {
        $js = Join-Path $serverDir 'server.js'
        $cmd = '"' + $node + '" "' + $js + '" > "' + $out + '" 2> "' + $err + '"'
        $result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; CurrentDirectory = $serverDir }
        if ($result.ReturnValue -eq 0) {
            Write-Log '已通过 WMI 拉起后端进程'
            $started = $true
        } else {
            Write-Log ('WMI 启动失败，ReturnValue=' + $result.ReturnValue)
        }
    } catch {
        Write-Log ('WMI 启动异常: ' + $_.Exception.Message)
    }
}
if (-not $started) { exit 1 }
