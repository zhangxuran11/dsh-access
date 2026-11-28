<#
.SYNOPSIS
    列出本机可作为 DSH 接入入口的候选地址，并标出应排除的虚拟网卡。

.DESCRIPTION
    M0-5 宿主自检：DSH 的 Web 服务器只接受「一个具体的本地地址」，不能绑 0.0.0.0。
    本脚本枚举 IPv4/IPv6 地址，按网卡类型与状态分类，给出建议绑定地址与排除原因，
    供 M1 的「网卡选择」UI 与二维码地址生成使用。

    只读：不改路由、不改防火墙、不监听端口。

.PARAMETER Port
    可选。给出后额外检查是否存在放行该端口的入站规则（需要管理员权限，读不到会标注 unknown）。

.PARAMETER Json
    输出机器可读 JSON，供插件调用。

.EXAMPLE
    .\host-check.ps1
    .\host-check.ps1 -Port 7443
    .\host-check.ps1 -Json | ConvertFrom-Json
#>
[CmdletBinding()]
param(
    [ValidateRange(0, 65535)]
    [int]$Port = 0,
    [switch]$Json
)

$ErrorActionPreference = 'Stop'

# 这些网卡上的地址不应作为 LAN 入口广播给手机：地址通常不可达，且暴露面不必要。
$virtualPatterns = @(
    'vEthernet', 'Hyper-V', 'WSL', 'VMware', 'VirtualBox', 'ZeroTier', 'Tailscale',
    'WireGuard', 'TAP-', 'OpenVPN', 'VPN', 'Bluetooth', 'Pseudo-Interface', 'Loopback'
)

function Get-AdapterKind {
    param([string]$InterfaceAlias, [string]$InterfaceDescription)

    $text = "$InterfaceAlias $InterfaceDescription"
    foreach ($pattern in $virtualPatterns) {
        if ($text -like "*$pattern*") { return 'virtual' }
    }
    return 'physical'
}

function Test-FirewallRule {
    param([int]$Port)

    try {
        $profiles = Get-NetFirewallProfile -ErrorAction Stop
        $blocked = @($profiles | Where-Object { -not $_.Enabled })
        if ($blocked.Count -gt 0) {
            return @{ state = 'disabled'; detail = ($blocked.Name -join ',') }
        }
        if ($Port -le 0) { return @{ state = 'enabled'; detail = '' } }
        $rules = Get-NetFirewallRule -Direction Inbound -Action Allow -Enabled True -ErrorAction Stop |
            Where-Object { $_.DisplayName -like "*$Port*" -or $_.DisplayName -like '*dsh*' }
        if (@($rules).Count -gt 0) {
            return @{ state = 'rule-found'; detail = (@($rules.DisplayName) -join '; ') }
        }
        return @{ state = 'no-rule'; detail = "未找到放行 $Port 的入站规则；首次监听会触发系统提示" }
    }
    catch {
        return @{ state = 'unknown'; detail = '需要管理员权限读取防火墙状态' }
    }
}

$candidates = @()
$addresses = @(
    Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue
    Get-NetIPAddress -AddressFamily IPv6 -ErrorAction SilentlyContinue
)

foreach ($address in $addresses) {
    if ($address.AddressState -ne 'Preferred') { continue }
    $ip = [string]$address.IPAddress

    # 回环、链路本地与 APIPA 永远不作为候选。
    if ($ip -like '127.*' -or $ip -eq '::1' -or $ip -like '169.254.*' -or $ip -like 'fe80::*') {
        continue
    }
    # IPv6 只保留全局地址；ULA（fc00::/7）保留但标注。
    if ($address.AddressFamily -eq 'IPv6' -and $ip -like 'fd*') { }

    $alias = [string]$address.InterfaceAlias
    $adapter = Get-NetAdapter -InterfaceIndex ([int]$address.InterfaceIndex) -ErrorAction SilentlyContinue
    $description = if ($adapter) { [string]$adapter.InterfaceDescription } else { '' }
    $kind = Get-AdapterKind -InterfaceAlias $alias -InterfaceDescription $description
    $state = if ($adapter) { [string]$adapter.Status } else { 'unknown' }

    # 配对二维码优先用稳定地址：IPv4 可读性最好，其次 IPv6 /64；/128 多为隐私/临时地址。
    $priority = if ($address.AddressFamily -eq 'IPv4') { 1 } elseif ($address.PrefixLength -eq 64) { 2 } else { 3 }
    $note = ''
    if ($address.AddressFamily -eq 'IPv6' -and $address.PrefixLength -eq 128) {
        $note = 'IPv6 隐私/临时地址，不保证长期不变'
    }

    $reasons = @()
    if ($kind -eq 'virtual') { $reasons += '虚拟网卡（VPN/VM/容器）' }
    if ($state -ne 'Up') { $reasons += "网卡状态 $state" }

    $candidates += [pscustomobject]@{
        interfaceAlias = $alias
        address        = $ip
        prefixLength   = [int]$address.PrefixLength
        family         = [string]$address.AddressFamily
        adapterKind    = $kind
        adapterState   = $state
        priority       = $priority
        note           = $note
        recommended    = ($reasons.Count -eq 0)
        excludedReason = ($reasons -join '；')
    }
}

$candidates = @($candidates | Sort-Object priority, address)

$firewall = Test-FirewallRule -Port $Port
$recommended = @($candidates | Where-Object { $_.recommended })

$result = [pscustomobject]@{
    checkedAt    = (Get-Date).ToString('o')
    hostName     = $env:COMPUTERNAME
    port         = $Port
    firewall     = $firewall.state
    firewallNote = $firewall.detail
    candidates   = $candidates
    recommended  = $recommended
}

if ($Json) {
    $result | ConvertTo-Json -Depth 5
}
else {
    Write-Output "宿主自检：$($result.hostName)   $($result.checkedAt)"
    Write-Output ''
    Write-Output '候选地址：'
    if ($candidates.Count -eq 0) {
        Write-Output '  （没有可用地址）'
    }
    foreach ($c in $candidates) {
        $mark = if ($c.recommended) { '[建议]' } else { '[排除]' }
        $reason = if ($c.recommended) { '' } else { '  <- ' + $c.excludedReason }
        $note = if ($c.note) { '  · ' + $c.note } else { '' }
        Write-Output ("  {0} {1}/{2}  {3} ({4}, {5}){6}{7}" -f $mark, $c.address, $c.prefixLength, $c.interfaceAlias, $c.adapterKind, $c.adapterState, $reason, $note)
    }
    Write-Output ''
    Write-Output "防火墙：$($result.firewall)  $($result.firewallNote)"
}

if ($recommended.Count -eq 0) { exit 1 }
exit 0
