# 构建 PC 客户端：Windows + Linux 静态二进制（CGO 关闭，无运行时依赖）。
# 用法：pwsh -File build.ps1
# 输出：dist/dsh-access-pc.exe、dist/dsh-access-pc-linux-amd64

$ErrorActionPreference = 'Stop'

# 没装 Go 时可以用仓库内的便携工具链
$portableGo = Join-Path $PSScriptRoot '..\..\.tools\go\bin\go.exe'
if (Get-Command go -ErrorAction SilentlyContinue) {
    $go = 'go'
} elseif (Test-Path $portableGo) {
    $go = (Resolve-Path $portableGo).Path
} else {
    throw '找不到 go，请先安装 Go 1.23+ 或把工具链放到 .tools/go'
}

$env:CGO_ENABLED = '0'
$ldflags = '-s -w'
New-Item -ItemType Directory -Force (Join-Path $PSScriptRoot 'dist') | Out-Null

Push-Location $PSScriptRoot
try {
    $env:GOOS = 'windows'; $env:GOARCH = 'amd64'
    & $go build -trimpath -ldflags $ldflags -o 'dist\dsh-access-pc.exe' .
    Write-Host "built dist\dsh-access-pc.exe"

    $env:GOOS = 'linux'; $env:GOARCH = 'amd64'
    & $go build -trimpath -ldflags $ldflags -o 'dist\dsh-access-pc-linux-amd64' .
    Write-Host "built dist\dsh-access-pc-linux-amd64"

    $env:GOOS = 'linux'; $env:GOARCH = 'arm64'
    & $go build -trimpath -ldflags $ldflags -o 'dist/dsh-access-pc-linux-arm64' .
    Write-Host "built dist/dsh-access-pc-linux-arm64"
} finally {
    Pop-Location
}
