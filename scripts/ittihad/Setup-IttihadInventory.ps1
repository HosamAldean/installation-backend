# Petra network inventory for Ittihad - setup on IttihadServer (192.168.1.4)
#
# Run ONCE in an elevated (Run as administrator) PowerShell from the folder
# that holds this file, Send-IttihadInventory.ps1 and ingest-token.txt.
# Works on PowerShell 2.0+. Reads DHCP + AD from ITTIHAD-DCSRV (192.168.1.1,
# Server 2003) - nothing there is changed.
#
# Creates: C:\Scripts\PetraNetwork\ (script + token, token readable by SYSTEM
# and Administrators only) and the task "Petra Network Inventory" (SYSTEM,
# every 10 minutes).
# Undo: schtasks /Delete /TN "Petra Network Inventory" /F  and delete C:\Scripts\PetraNetwork

$ErrorActionPreference = 'Stop'
$src = Split-Path -Parent $MyInvocation.MyCommand.Path
$dst = 'C:\Scripts\PetraNetwork'

Write-Host "== 1. This machine"
$os = (Get-WmiObject Win32_OperatingSystem).Caption
$net = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' -ErrorAction SilentlyContinue).Release
Write-Host "Computer: $env:COMPUTERNAME   Domain: $env:USERDOMAIN   OS: $os   PowerShell: $($PSVersionTable.PSVersion)"
if (-not $net -or $net -lt 378389) { throw ".NET Framework 4.5 or later is needed (for TLS 1.2). Install it, then run this again." }
Write-Host ".NET 4.5+ OK"
# netsh "dhcp" context comes with the DHCP management tools (not the DHCP role).
$probe = (& netsh.exe dhcp help 2>&1 | Out-String)
if ($probe -match 'was not found') {
    if (Get-Command Install-WindowsFeature -ErrorAction SilentlyContinue) {
        Write-Host "Installing DHCP management tools (RSAT-DHCP, tools only - not the DHCP server role)..."
        Install-WindowsFeature RSAT-DHCP | Out-Null
    } else { throw "netsh dhcp is missing - install the DHCP Server Tools (RSAT) on this machine, then run again." }
}
Write-Host "netsh dhcp OK"

Write-Host "== 2. Copy files to $dst"
New-Item -ItemType Directory -Force -Path $dst | Out-Null
Copy-Item (Join-Path $src 'Send-IttihadInventory.ps1') $dst -Force
$tokDst = Join-Path $dst 'ingest-token.txt'
if (Test-Path $tokDst) { & icacls $tokDst /grant '*S-1-5-32-544:F' | Out-Null }
Copy-Item (Join-Path $src 'ingest-token.txt') $dst -Force
& icacls (Join-Path $dst 'ingest-token.txt') /inheritance:r /grant:r 'SYSTEM:R' '*S-1-5-32-544:R' | Out-Null

Write-Host "== 3. Can this computer read DHCP on 192.168.1.1?"
# Pick up a fresh "DHCP Users" membership for the computer account (Win7/2008 R2+).
& klist.exe -li 0x3e7 purge 2>$null | Out-Null
$cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File $dst\Send-IttihadInventory.ps1"
& schtasks.exe /Create /TN 'Petra Network Inventory' /TR $cmd /SC MINUTE /MO 10 /RU SYSTEM /RL HIGHEST /F | Out-Null
& schtasks.exe /Run /TN 'Petra Network Inventory' | Out-Null
Write-Host "Running the task once as SYSTEM, wait 45 seconds..."
Start-Sleep 45
$log = Get-Content "$dst\last-run.log" -ErrorAction SilentlyContinue
Write-Host "Result: $log"
if ("$log" -match 'access denied') {
    Write-Host ""
    Write-Host "ONE STEP LEFT on ITTIHAD-DCSRV (192.168.1.1), in a command prompt as admin:" -ForegroundColor Yellow
    Write-Host "   net localgroup `"DHCP Users`" `"$env:USERDOMAIN\$env:COMPUTERNAME`$`" /add" -ForegroundColor Yellow
    Write-Host "(or Active Directory Users and Computers > Users > DHCP Users > Members > Add > Object Types: Computers > $env:COMPUTERNAME)"
    Write-Host "Then run this setup again. The task stays scheduled and retries every 10 minutes."
} elseif ("$log" -match ' OK ') {
    Write-Host "Done - the task sends every 10 minutes. Tell Claude 'Ittihad setup done'." -ForegroundColor Green
} else {
    Write-Host "Something else went wrong - send Claude a screenshot." -ForegroundColor Yellow
}
