# Keep WSL2 Debian alive so background QQ + SnowLuma + whale-gateway + dsh web stay running.
$ErrorActionPreference = "Stop"

$existing = Get-CimInstance Win32_Process -Filter "Name = 'wsl.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match '-d\s+Debian\b.*sleep\s+infinity' }

if (-not $existing) {
  Start-Process -FilePath "wsl.exe" `
    -ArgumentList @("-d", "Debian", "-u", "root", "--", "sleep", "infinity") `
    -WindowStyle Hidden
  Start-Sleep -Seconds 2
}

& wsl.exe -d Debian -u root -- /root/start-sandbox.sh
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}

Write-Output ""
Write-Output "Keepalive active (Debian stays Running in background)."
Write-Output "  - Reset sandbox without dropping QQ login: wsl -d Debian -u root -- /root/reset-sandbox.sh"
Write-Output "  - Stop entire WSL Debian stack:         wsl --terminate Debian"
