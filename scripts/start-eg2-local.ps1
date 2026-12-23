#!/usr/bin/env pwsh
<#
.SYNOPSIS
    启动本地 EmbeddingGemma 2 多模态向量服务（Windows + CUDA）。

.DESCRIPTION
    固定使用 venv 中的 egemma2.exe 和模型目录，后台隐藏运行并等待 /health 就绪。
    服务监听 EasyTier 地址，向量接口需要 Bearer 密钥；密钥来自环境变量或本地文件，
    脚本不会把密钥打印出来，也不会通过命令行参数传递，避免进程列表泄漏。

.PARAMETER BaseDir
    基础目录，默认 E:\Models\eg2。

.PARAMETER BindAddress
    监听地址，默认 EasyTier 地址 10.126.126.2。

.PARAMETER Port
    监听端口，默认 18099。

.PARAMETER ModelDir
    模型目录，默认 <BaseDir>\google-embeddinggemma-2。

.PARAMETER VenvDir
    Python 虚拟环境目录，默认 <BaseDir>\venv。

.PARAMETER ApiKeyFile
    API key 文件，默认 <BaseDir>\api-key.txt；环境变量 EGEMMA2_API_KEY 优先。
#>
[CmdletBinding()]
param(
    [ValidateNotNullOrEmpty()]
    [string]$BaseDir = 'E:\Models\eg2',

    [ValidateNotNullOrEmpty()]
    [string]$BindAddress = '10.126.126.2',

    [ValidateRange(1, 65535)]
    [int]$Port = 18099,

    [string]$ModelDir,

    [string]$VenvDir,

    [string]$ApiKeyFile
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if ([string]::IsNullOrWhiteSpace($ModelDir)) {
    $ModelDir = Join-Path $BaseDir 'google-embeddinggemma-2'
}
if ([string]::IsNullOrWhiteSpace($VenvDir)) {
    $VenvDir = Join-Path $BaseDir 'venv'
}
if ([string]::IsNullOrWhiteSpace($ApiKeyFile)) {
    $ApiKeyFile = Join-Path $BaseDir 'api-key.txt'
}

$exePath = Join-Path $VenvDir 'Scripts\egemma2.exe'
$scriptDir = Split-Path -Parent $exePath
$cudaDir = Join-Path $VenvDir 'Lib\site-packages\nvidia\cu13\bin\x86_64'
$modelFile = Join-Path $ModelDir 'model.safetensors'
$healthUrl = "http://${BindAddress}:${Port}/health"

if (-not (Test-Path -LiteralPath $exePath -PathType Leaf)) {
    throw "找不到 egemma2.exe：$exePath"
}
if (-not (Test-Path -LiteralPath $cudaDir -PathType Container)) {
    throw "找不到 CUDA DLL 目录：$cudaDir"
}
if (-not (Test-Path -LiteralPath $modelFile -PathType Leaf)) {
    throw "找不到模型文件：$modelFile"
}

# 把虚拟环境 Scripts 和 CUDA DLL 目录放到 PATH 最前面，确保子进程能加载 CUDA 运行库。
$pathEntries = $env:PATH -split ';'
foreach ($dir in @($scriptDir, $cudaDir)) {
    if (-not ($pathEntries | Where-Object { $_ -and ($_ -ieq $dir) })) {
        $env:PATH = "$dir;$env:PATH"
    }
}

function Test-Eg2Health {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Url,
        [int]$TimeoutSec = 2
    )
    try {
        $response = Invoke-WebRequest -Uri $Url -Method Get -TimeoutSec $TimeoutSec -NoProxy -ErrorAction Stop
        return ($response.StatusCode -ge 200 -and $response.StatusCode -lt 300)
    }
    catch {
        return $false
    }
}

# 服务已经在跑时直接退出，避免重复拉起进程抢占显存。
if (Test-Eg2Health -Url $healthUrl -TimeoutSec 2) {
    Write-Host "eg2 本地服务已在运行：$healthUrl（跳过启动）"
    exit 0
}

# API key 优先级：环境变量 > key 文件 > 首次生成。
$apiKey = $null
$keySource = ''
if (-not [string]::IsNullOrWhiteSpace($env:EGEMMA2_API_KEY)) {
    $apiKey = $env:EGEMMA2_API_KEY.Trim()
    $keySource = '环境变量 EGEMMA2_API_KEY'
}
elseif (Test-Path -LiteralPath $ApiKeyFile -PathType Leaf) {
    $fileKey = [System.IO.File]::ReadAllText($ApiKeyFile).Trim()
    if ([string]::IsNullOrWhiteSpace($fileKey)) {
        throw "API key 文件为空：$ApiKeyFile"
    }
    $apiKey = $fileKey
    $keySource = "文件 $ApiKeyFile"
}
else {
    # 32 字节随机密钥（64 位十六进制），只写入文件并收紧 ACL，不落命令行。
    $bytes = [System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
    $apiKey = [System.Convert]::ToHexString($bytes).ToLowerInvariant()

    $keyDir = Split-Path -Parent $ApiKeyFile
    if (-not [string]::IsNullOrWhiteSpace($keyDir) -and -not (Test-Path -LiteralPath $keyDir -PathType Container)) {
        $null = New-Item -ItemType Directory -Path $keyDir -Force
    }
    [System.IO.File]::WriteAllText($ApiKeyFile, $apiKey, [System.Text.UTF8Encoding]::new($false))

    # 关闭继承并只保留当前用户的完全控制权限。
    $acl = [System.Security.AccessControl.FileSecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
        $currentUser,
        [System.Security.AccessControl.FileSystemRights]::FullControl,
        [System.Security.AccessControl.AccessControlType]::Allow
    )
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $ApiKeyFile -AclObject $acl

    $keySource = "新生成文件 $ApiKeyFile"
}

# egemma2 serve 默认从 EGEMMA2_API_KEY 读取密钥；不传 --api-key，避免进程参数泄漏。
$env:EGEMMA2_API_KEY = $apiKey

if (-not (Test-Path -LiteralPath $BaseDir -PathType Container)) {
    $null = New-Item -ItemType Directory -Path $BaseDir -Force
}
$outLog = Join-Path $BaseDir 'egemma2.out.log'
$errLog = Join-Path $BaseDir 'egemma2.err.log'

$arguments = "--device cuda --bf16 --model-dir `"$ModelDir`" serve --http `"${BindAddress}:${Port}`""
Write-Host "启动 egemma2：$exePath"
Write-Host "参数：$arguments"

$process = Start-Process -FilePath $exePath `
    -ArgumentList $arguments `
    -WorkingDirectory $BaseDir `
    -WindowStyle Hidden `
    -RedirectStandardOutput $outLog `
    -RedirectStandardError $errLog `
    -PassThru

# 等待健康检查，最多 60 秒。
$deadline = (Get-Date).AddSeconds(60)
$healthy = $false
while ((Get-Date) -lt $deadline) {
    if (Test-Eg2Health -Url $healthUrl -TimeoutSec 2) {
        $healthy = $true
        break
    }
    if ($process.HasExited) {
        break
    }
    Start-Sleep -Milliseconds 500
}

if (-not $healthy) {
    if ($process.HasExited) {
        Write-Host "eg2 本地服务启动失败，进程已退出（退出码：$($process.ExitCode)）。"
    }
    else {
        Write-Host "eg2 本地服务在 60 秒内未通过健康检查：$healthUrl（PID：$($process.Id)）。"
    }
    if (Test-Path -LiteralPath $errLog -PathType Leaf) {
        Write-Host '----- egemma2.err.log 末尾 -----'
        Get-Content -LiteralPath $errLog -Tail 40 -Encoding utf8 | ForEach-Object {
            $line = $_.ToString()
            # 兜底脱敏：即使错误日志意外回显密钥，也不会出现在终端。
            if (-not [string]::IsNullOrEmpty($apiKey)) {
                $line = $line.Replace($apiKey, '***')
            }
            Write-Host $line
        }
    }
    else {
        Write-Host "未找到错误日志：$errLog"
    }
    exit 1
}

Write-Host "eg2 本地服务已启动（PID：$($process.Id)）"
Write-Host "健康检查：$healthUrl -> OK"
Write-Host "向量接口：http://${BindAddress}:${Port}/v1/embeddings（需要 Authorization: Bearer <密钥>）"
Write-Host "密钥来源：$keySource（已通过环境变量 EGEMMA2_API_KEY 传给子进程，未打印、未写入命令行）。"
exit 0
