# 快闪活动预约 - 一键部署脚本（必须以管理员身份运行）
# 流程：前置检查 -> 备份 -> Git 更新 -> 依赖 -> 数据库检查/幂等迁移 -> 防火墙 -> 开机自启 -> 启动 -> 接口测试
# 安全：不删除 JSON 文件、不执行 DROP/TRUNCATE、不覆盖已有 MySQL 数据、不触碰 3306 端口。
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$serverDir = Join-Path $root 'server'
$publicIp = '47.96.123.151'
$taskName = 'FlashEventBookingWatchdog'
$firewallRule = 'FlashEventBooking-API-3000'

function Log([string]$msg) { Write-Host '[部署] ' $msg -ForegroundColor Cyan }
function Fail([string]$msg) { Write-Host '[失败] ' $msg -ForegroundColor Red; exit 1 }

# 0) 管理员权限
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Fail '请以管理员身份运行（右键 → 以管理员身份运行）'
}

# 1) 前置检查
if (-not (Test-Path (Join-Path $serverDir 'config.json'))) { Fail '缺少 server/config.json' }
$cfg = Get-Content -Raw -Encoding UTF8 (Join-Path $serverDir 'config.json') | ConvertFrom-Json
if (-not $cfg.mysql -or -not $cfg.mysql.database -or -not $cfg.mysql.user) {
    Fail 'server/config.json 缺少 mysql 节点，请先按部署说明添加（脚本不会写入密码）'
}
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail '未找到 Node.js' }
Log '前置检查通过'

# 2) 备份（配置 + MySQL 逻辑备份），失败即停止
Log '备份配置与数据库...'
$ts = Get-Date -Format 'yyyyMMdd_HHmmss'
$backupDir = Join-Path $serverDir 'backups'
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
Copy-Item (Join-Path $serverDir 'config.json') (Join-Path $backupDir "config.json.bak.$ts") -Force
Push-Location $serverDir
try {
    & node scripts\backup-mysql.js
    if ($LASTEXITCODE -ne 0) { Fail '数据库备份失败，已停止部署' }
} finally { Pop-Location }

# 3) Git 更新（config.json 被 .gitignore 忽略，不会被覆盖）
Log '拉取最新代码...'
Push-Location $root
try {
    & git pull --ff-only
    if ($LASTEXITCODE -ne 0) { Fail 'git pull 失败（可能存在本地改动），已停止部署' }
} finally { Pop-Location }

# 4) 依赖
if (-not (Test-Path (Join-Path $serverDir 'node_modules\mysql2'))) {
    Log '安装依赖 mysql2...'
    Push-Location $serverDir
    try {
        & npm install --omit=dev
        if ($LASTEXITCODE -ne 0) { Fail 'npm install 失败' }
    } finally { Pop-Location }
} else {
    Log '依赖已存在，跳过安装'
}

# 4.5) 确保 MySQL 服务开机自启（否则后端重启后仍连不上库）
Log '确认 MySQL80 服务自动启动...'
$mysqlSvc = Get-Service -Name 'MySQL80' -ErrorAction SilentlyContinue
if ($mysqlSvc) {
    if ($mysqlSvc.StartType -ne 'Automatic') { Set-Service -Name 'MySQL80' -StartupType Automatic }
    if ($mysqlSvc.Status -ne 'Running') {
        Start-Service -Name 'MySQL80'
        Start-Sleep -Seconds 3
    }
} else {
    Log '未发现名为 MySQL80 的服务，请确认实际服务名（后续连通性检查会报错）'
}

# 5) 数据库检查 + 幂等迁移
Log '检查数据库状态...'
Push-Location $serverDir
try {
    $json = & node scripts\check-db.js
    if ($LASTEXITCODE -ne 0) { Fail '数据库检查失败' }
    $dbState = $json | ConvertFrom-Json
    Log ('数据库状态: ' + ($dbState | ConvertTo-Json -Compress))
    if (-not $dbState.hasMeta -and $dbState.totalBusiness -gt 0) {
        Log '已有业务数据但缺 meta，补齐元数据（不修改业务数据）...'
        & node scripts\repair-meta.js
        if ($LASTEXITCODE -ne 0) { Fail '补齐 meta 失败' }
    }
    if (Test-Path (Join-Path $serverDir 'data\db.json')) {
        Log '发现 data/db.json，执行幂等迁移（不覆盖已有数据）...'
        & node scripts\migrate-to-mysql.js
        if ($LASTEXITCODE -ne 0) { Fail '数据迁移失败' }
    } else {
        Log '未发现 data/db.json，跳过迁移（数据已在 MySQL）'
    }
} finally { Pop-Location }

# 6) 防火墙：仅放行 3000，绝不触碰 3306
Log '配置防火墙（仅 TCP 3000，不触碰 3306）...'
$existing = Get-NetFirewallRule -DisplayName $firewallRule -ErrorAction SilentlyContinue
if (-not $existing) {
    & netsh advfirewall firewall add rule name=$firewallRule dir=in action=allow protocol=TCP localport=3000
    Log '已添加入站规则：TCP 3000'
} else {
    Log '入站规则已存在，跳过'
}

# 7) 开机自启 + 崩溃自动拉起
Log '注册每分钟看门狗任务（开机自启 + 崩溃恢复）...'
$watchdog = Join-Path $root 'deploy-watchdog.ps1'
if (-not (Test-Path $watchdog)) { Fail '缺少 deploy-watchdog.ps1' }
$tr = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' + $watchdog + '"'
& schtasks.exe /Create /TN $taskName /TR $tr /SC MINUTE /MO 1 /RU SYSTEM /RL HIGHEST /F
if ($LASTEXITCODE -ne 0) { Fail '任务计划注册失败' }

# 8) 立即启动并等待健康检查
Log '立即启动后端并等待健康检查...'
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $watchdog
$ok = $false
for ($i = 0; $i -lt 30; $i++) {
    try {
        $r = Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/ping' -TimeoutSec 2
        if ($r.data.pong -eq $true) { $ok = $true; break }
    } catch { }
    Start-Sleep -Seconds 1
}
if (-not $ok) { Fail '本机健康检查失败，请查看 server\logs\server-err.log' }

# 9) 全接口回归测试
Log '执行接口回归测试...'
Push-Location $serverDir
try {
    & node scripts\test-api.js
    if ($LASTEXITCODE -ne 0) { Fail '接口测试失败，请查看上方失败项' }
} finally { Pop-Location }

Log '部署完成！'
Write-Host ('公网验证地址: http://' + $publicIp + ':3000/api/ping') -ForegroundColor Green
Write-Host ('管理端: http://' + $publicIp + ':3000/') -ForegroundColor Green
Write-Host '提醒: 阿里云安全组需放行 TCP 3000；数据库 3306 不要放行到公网。' -ForegroundColor Yellow
