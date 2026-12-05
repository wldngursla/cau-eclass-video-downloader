$ErrorActionPreference = 'Stop'
$hostName = 'com.cau.eclass_downloader'
$registryKey = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$hostName"
$installFolder = Join-Path $env:LOCALAPPDATA 'CAU E-Class Downloader'

foreach ($name in @('NativeHost.exe', "$hostName.json")) {
    $file = Join-Path $installFolder $name
    if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file }
}
if (Test-Path -LiteralPath $registryKey) { Remove-Item -LiteralPath $registryKey }
Write-Host 'Native host unregistered. Remove the extension separately in chrome://extensions.'
