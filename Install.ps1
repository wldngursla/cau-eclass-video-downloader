# Run with Windows PowerShell. Installation is scoped to the current Windows user.
$ErrorActionPreference = 'Stop'

$frameworkCandidates = @(
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'),
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319')
)
$framework = $frameworkCandidates | Where-Object { Test-Path -LiteralPath (Join-Path $_ 'csc.exe') } | Select-Object -First 1
if (!$framework) { throw 'The Windows .NET Framework C# compiler was not found.' }
if (!(Test-Path -LiteralPath (Join-Path ([Environment]::SystemDirectory) 'curl.exe'))) { throw 'Windows curl.exe was not found.' }

$hostName = 'com.cau.eclass_downloader'
$installFolder = Join-Path $env:LOCALAPPDATA 'CAU E-Class Downloader'
$exe = Join-Path $installFolder 'NativeHost.exe'
$hostManifest = Join-Path $installFolder "$hostName.json"
$compileOutput = Join-Path $installFolder ('build-' + [Guid]::NewGuid().ToString('N') + '.exe')
$source = Join-Path $PSScriptRoot 'native\NativeHost.cs'
$extension = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'extension\manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$sha = [Security.Cryptography.SHA256]::Create()
try { $hash = $sha.ComputeHash([Convert]::FromBase64String($extension.key)) }
finally { $sha.Dispose() }
$alphabet = 'abcdefghijklmnop'
$extensionId = -join ($hash[0..15] | ForEach-Object { $alphabet[($_ -shr 4)]; $alphabet[($_ -band 15)] })

[IO.Directory]::CreateDirectory($installFolder) | Out-Null
try {
    & (Join-Path $framework 'csc.exe') '/nologo' '/target:exe' '/optimize+' '/codepage:65001' `
        "/out:$compileOutput" "/reference:$(Join-Path $framework 'System.Web.Extensions.dll')" $source
    if ($LASTEXITCODE -ne 0) { throw 'Could not compile the native host.' }
    if (Test-Path -LiteralPath $exe) { [IO.File]::Replace($compileOutput, $exe, [NullString]::Value) }
    else { [IO.File]::Move($compileOutput, $exe) }
} finally {
    if (Test-Path -LiteralPath $compileOutput) { Remove-Item -LiteralPath $compileOutput -Force }
}

$config = @{
    name = $hostName
    description = 'CAU E-Class curl download host'
    path = $exe
    type = 'stdio'
    allowed_origins = @("chrome-extension://$extensionId/")
} | ConvertTo-Json
[IO.File]::WriteAllText($hostManifest, $config, [Text.UTF8Encoding]::new($false))
$registryKey = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$hostName"
New-Item -Path $registryKey -Force | Out-Null
Set-Item -LiteralPath $registryKey -Value $hostManifest
Write-Host 'Native host installed for the current Windows user.'
Write-Host "Extension ID: $extensionId"
Write-Host "Extension folder: $(Join-Path $PSScriptRoot 'extension')"
