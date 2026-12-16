<#
  backend/scripts/pc/Send-PcReport.ps1

  Runs on every domain PC (deployed by GPO, as SYSTEM, at startup and every
  4 hours) and reports the PC to the IT network page:
    POST https://app.petralu.net/api/network/report   (header X-Report-Token)

  Sends: computer name, logged-on user, Windows edition/build, Windows and
  Office license/activation status (SoftwareLicensingProduct), installed
  Office products (Uninstall registry + Click-to-Run config), NICs (MAC/IP),
  make/model/serial, CPU (model/cores/load), RAM (total/free), drives
  (size/free) and physical disks (SSD/HDD, health).
  Since 2026-11-25 also: antivirus (Security Center, Defender, Trend Micro
  agent services + update status) and health (real running time with Fast
  Startup, kernel memory pool, commit, top processes, pending restart,
  Windows Update history).
  On servers (ProductType 2/3) also: PowerShell version, the server's own UTC
  clock (the app compares it with the time the report arrives) and automatic
  services that are not running -- for the IT Servers & Backups page.
  Also installed programs (machine-wide Uninstall entries) for the IT
  software page.
  Since 2026-12-16 also: Remote Desktop logon/logoff/disconnect/reconnect
  events of the last 3 days (with the connecting address) for the IT VPN
  usage report.

  The report itself is READ-ONLY on the PC: CIM queries and registry reads;
  it never activates or removes anything. Since 2026-11-26 (Software Library
  phase 2) the reply can carry installs IT queued in the app for this PC;
  those run silently from \\PETRA-FILES\Software$ only, after a SHA-256
  check (Invoke-InstallJobs). No queued install = nothing runs.

  The token below is the LOW-privilege report token (NETWORK_REPORT_TOKEN),
  readable by any domain user in SYSVOL by design: all it allows is
  overwriting one PC's report on the page.

  Test by hand (elevated):  powershell -NoProfile -ExecutionPolicy Bypass -File Send-PcReport.ps1 -DryRun
#>
param(
    [string]$ApiUrl = 'https://app.petralu.net/api/network/report',
    [string]$Token = '__REPORT_TOKEN__',
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Iso($d) { if ($d) { ([datetime]$d).ToUniversalTime().ToString('o') } else { $null } }

# One-line result for troubleshooting: C:\ProgramData\PetraPcReport\last-run.log
# (ProgramData is readable by every local user; no secrets are written).
function Write-RunLog($text) {
    try {
        $dir = Join-Path $env:ProgramData 'PetraPcReport'
        New-Item -ItemType Directory -Force $dir | Out-Null
        "$(Get-Date -Format s) [$([Security.Principal.WindowsIdentity]::GetCurrent().Name)] $text" |
            Set-Content -Path (Join-Path $dir 'last-run.log') -Encoding UTF8
    } catch { }
}

# --- Software Library phase 2 (2026-11-26): installs queued in the app ------
# The /report reply lists installs IT queued for this PC. Each one is only
# run if: its path is inside the software share (only Domain Admins can
# write there), it is an .msi/.msp/.exe, and the SHA-256 of the LOCAL copy
# equals the approved hash from the app. Runs silently as SYSTEM, never
# restarts the PC (/norestart for MSI), 2-hour limit, result sent back.
$ShareRoot = '\\PETRA-FILES\Software$\'

function Get-Sha256($path) {
    $sha = [Security.Cryptography.SHA256]::Create()
    $fs = [IO.File]::OpenRead($path)
    try { ([BitConverter]::ToString($sha.ComputeHash($fs)) -replace '-', '').ToLower() }
    finally { $fs.Dispose(); $sha.Dispose() }
}

function Send-JobResult($id, $ok, $code, $message) {
    try {
        $r = [ordered]@{ computerName = $env:COMPUTERNAME; id = $id; ok = [bool]$ok; exitCode = $code; message = $message }
        Invoke-RestMethod -Method Post -Uri "$ApiUrl/job" -Headers @{ 'X-Report-Token' = $Token } `
            -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes(($r | ConvertTo-Json -Compress))) -TimeoutSec 60 | Out-Null
    } catch { }
}

function Invoke-InstallJobs($jobs) {
    $work = Join-Path $env:ProgramData 'PetraPcReport\Installs'
    New-Item -ItemType Directory -Force $work | Out-Null
    # Progress lines in installs.log, so a stuck install shows where it stopped.
    function Step($id, $text) { try { "$(Get-Date -Format s) job $id $text" | Add-Content -Path (Join-Path $work 'installs.log') -Encoding UTF8 } catch { } }
    foreach ($j in $jobs) {
        $ok = $false; $code = $null; $msg = $null; $dir = $null
        try {
            $id = [int]$j.id
            $path = [string]$j.path
            if (-not $path.StartsWith($ShareRoot, [StringComparison]::OrdinalIgnoreCase) -or $path.Contains('..')) { throw 'Refused: path is outside the software share' }
            $ext = [IO.Path]::GetExtension($path).ToLower()
            if (@('.msi', '.msp', '.exe') -notcontains $ext) { throw "Refused: $ext files are not allowed" }
            if (-not (Test-Path -LiteralPath $path)) { throw 'Installer not reachable from this PC (share access or file moved)' }

            $dir = Join-Path $work "job-$id"
            New-Item -ItemType Directory -Force $dir | Out-Null
            $local = Join-Path $dir ([IO.Path]::GetFileName($path))
            Copy-Item -LiteralPath $path -Destination $local -Force
            if ((Get-Sha256 $local) -ne ([string]$j.sha256).ToLower()) { throw 'Refused: SHA-256 differs from the approved file' }
            # Files downloaded in a browser carry an "internet" mark
            # (Zone.Identifier). Through the shell that pops an invisible
            # security prompt under SYSTEM and the install hangs forever, so:
            # drop the mark on our verified local copy, and start the
            # installer directly (UseShellExecute = false), never via the shell.
            Remove-Item -LiteralPath $local -Stream Zone.Identifier -ErrorAction SilentlyContinue
            Step $id 'copied, SHA-256 OK'

            $extra = [string]$j.args
            $log = Join-Path $work "job-$id.log"
            $sys32 = [Environment]::GetFolderPath('System')
            if ($ext -eq '.msi') { $exe = Join-Path $sys32 'msiexec.exe'; $argLine = "/i `"$local`" /qn /norestart /L*v `"$log`" $extra" }
            elseif ($ext -eq '.msp') { $exe = Join-Path $sys32 'msiexec.exe'; $argLine = "/p `"$local`" /qn /norestart /L*v `"$log`" $extra" }
            else { $exe = $local; $argLine = $extra }

            $psi = New-Object Diagnostics.ProcessStartInfo
            $psi.FileName = $exe
            $psi.Arguments = $argLine.Trim()
            $psi.WorkingDirectory = $dir
            $psi.UseShellExecute = $false
            $psi.CreateNoWindow = $true
            $p = [Diagnostics.Process]::Start($psi)
            Step $id "started pid $($p.Id)"
            if (-not $p.WaitForExit(2 * 60 * 60 * 1000)) { try { $p.Kill() } catch { }; throw 'Stopped: still running after 2 hours' }
            $code = $p.ExitCode
            $ok = @(0, 3010, 1641) -contains $code
            if (-not $ok) { $msg = "Installer exit code $code" + $(if ($ext -ne '.exe') { " (log: $log)" } else { '' }) }
        } catch {
            $msg = $_.Exception.Message
        } finally {
            if ($dir) { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue }
        }
        Send-JobResult $id $ok $code $msg
        Step $id "($($j.name)) done: ok=$ok code=$code $msg"
    }
}

$WindowsAppId = '55c92734-d682-4d71-983e-d6ec3f16059f'
$OfficeAppId = '0ff1ce15-a989-479d-af46-f275c6370663'

function LicenseRows($items) {
    @($items | ForEach-Object {
        [ordered]@{
            name          = $_.Name
            description   = $_.Description
            status        = [int]$_.LicenseStatus
            partialKey    = $_.PartialProductKey
            kmsHost       = $_.KeyManagementServiceMachine
            kmsDiscovered = $_.DiscoveredKeyManagementServiceMachineName
            graceMinutes  = [int]$_.GracePeriodRemaining
        }
    })
}

try {
    $os = Get-CimInstance Win32_OperatingSystem
    $cs = Get-CimInstance Win32_ComputerSystem
    $bios = Get-CimInstance Win32_BIOS
    $cv = try { Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction Stop } catch { $null }

    # Licenses with a key installed (filtering on PartialProductKey keeps the
    # query fast). Office 2010 licenses live in OfficeSoftwareProtectionProduct.
    $lic = @(Get-CimInstance SoftwareLicensingProduct -Filter 'PartialProductKey IS NOT NULL')
    $winLic = LicenseRows ($lic | Where-Object { $_.ApplicationID -eq $WindowsAppId })
    $offLic = @(LicenseRows ($lic | Where-Object { $_.ApplicationID -eq $OfficeAppId }))
    try {
        $offLic += LicenseRows (Get-CimInstance OfficeSoftwareProtectionProduct -Filter 'PartialProductKey IS NOT NULL' -ErrorAction Stop)
    } catch { }

    # Installed Office (MSI + Click-to-Run entries), without updates,
    # language packs, proofing tools and helper components.
    # Read each uninstall key on its own: one malformed value (e.g. a DWORD
    # with the wrong size) makes Get-ItemProperty throw "Specified cast is not
    # valid" as a terminating error, which used to abort the whole report.
    $roots = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
             'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
    $entries = foreach ($root in $roots) {
        foreach ($key in @(Get-ChildItem $root -ErrorAction SilentlyContinue)) {
            try { Get-ItemProperty $key.PSPath -ErrorAction Stop } catch { }
        }
    }
    $office = @($entries |
        Where-Object {
            $_.DisplayName -match '^(Microsoft (Office|365|Visio|Project|Word|Excel|Outlook|PowerPoint|Access|Publisher)\b)' -and
            $_.DisplayName -notmatch '(Update|Language|Proof|MUI|Shared|Click-to-Run|Extensibility|Licensing|Localization|Interop|Primary Interop|Runtime|Tools|Add-in|Components|Viewer|Validation|Web Components|Get Started|Live Meeting|Visual Studio)' -and
            -not $_.SystemComponent -and -not $_.ParentKeyName
        } |
        Sort-Object DisplayName -Unique |
        ForEach-Object {
            [ordered]@{
                name    = $_.DisplayName
                version = $_.DisplayVersion
                source  = if ($_.PSChildName -match '^O365|ProPlus|Retail|Volume' -or $_.UninstallString -match 'OfficeClickToRun') { 'c2r' } else { 'msi' }
            }
        })

    $c2r = $null
    $cfg = try { Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Office\ClickToRun\Configuration' -ErrorAction Stop } catch { $null }
    if ($cfg) {
        $c2r = [ordered]@{
            productIds = $cfg.ProductReleaseIds
            version    = $cfg.VersionToReport
            platform   = $cfg.Platform
            channel    = if ($cfg.UpdateChannel) { $cfg.UpdateChannel } else { $cfg.CDNBaseUrl }
        }
    }

    # CPU / RAM / disks (read-only CIM queries)
    $cpus = @(Get-CimInstance Win32_Processor)
    $cpu = [ordered]@{
        name    = (($cpus | Select-Object -First 1).Name -replace '\s+', ' ').Trim()
        sockets = $cpus.Count
        cores   = [int](($cpus | Measure-Object NumberOfCores -Sum).Sum)
        threads = [int](($cpus | Measure-Object NumberOfLogicalProcessors -Sum).Sum)
        loadPct = [int](($cpus | Measure-Object LoadPercentage -Average).Average)
    }
    $volumes = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType = 3' |
        ForEach-Object {
            [ordered]@{
                drive  = $_.DeviceID
                label  = $_.VolumeName
                fs     = $_.FileSystem
                sizeGb = [math]::Round($_.Size / 1GB, 1)
                freeGb = [math]::Round($_.FreeSpace / 1GB, 1)
            }
        })
    $physical = @()
    try {
        $physical = @(Get-PhysicalDisk -ErrorAction Stop | ForEach-Object {
            [ordered]@{
                model     = ($_.FriendlyName -replace '\s+', ' ').Trim()
                mediaType = "$($_.MediaType)"
                busType   = "$($_.BusType)"
                sizeGb    = [math]::Round($_.Size / 1GB, 0)
                health    = "$($_.HealthStatus)"
            }
        })
    } catch { }

    $nics = @(Get-CimInstance Win32_NetworkAdapterConfiguration -Filter 'IPEnabled = TRUE' |
        Where-Object { $_.MACAddress } |
        ForEach-Object {
            [ordered]@{
                mac = $_.MACAddress
                ip  = @($_.IPAddress | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' })[0]
            }
        })

    # --- Antivirus (read-only). Security Center lists what Windows thinks
    # protects the PC (workstations only -- Windows Server has no
    # SecurityCenter2). productState: bits 12-15 = 1 on, bits 4-7 = 0 up to date.
    $avProducts = @()
    try {
        $avProducts = @(Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct -ErrorAction Stop |
            ForEach-Object {
                $st = [int]$_.productState
                [ordered]@{
                    name     = $_.displayName
                    state    = $st
                    enabled  = ((($st -shr 12) -band 0xF) -eq 1)
                    upToDate = ((($st -shr 4) -band 0xF) -eq 0)
                }
            })
    } catch { }

    # Defender: throws when its service is stopped (Trend installed) -- fine.
    $defender = $null
    try {
        $mp = Get-MpComputerStatus -ErrorAction Stop
        $defender = [ordered]@{
            mode             = "$($mp.AMRunningMode)"
            serviceEnabled   = [bool]$mp.AMServiceEnabled
            antivirusEnabled = [bool]$mp.AntivirusEnabled
            realTime         = [bool]$mp.RealTimeProtectionEnabled
            signatureUpdated = Iso $mp.AntivirusSignatureLastUpdated
            quickScan        = Iso $mp.QuickScanEndTime
        }
    } catch { }

    # Trend Micro Worry-Free / Apex One agent: services + its own registry
    # status. Values are read one by one (see the uninstall-key note above).
    function FromUnix($v) {
        if ($v -and [double]$v -gt 0) { (Get-Date '1970-01-01T00:00:00Z').ToUniversalTime().AddSeconds([double]$v).ToString('o') } else { $null }
    }
    function ParseLocal($v, $formats) {
        if (-not $v) { return $null }
        foreach ($f in $formats) {
            try { return Iso ([datetime]::ParseExact("$v", $f, [Globalization.CultureInfo]::InvariantCulture)) } catch { }
        }
        return $null
    }
    $trend = $null
    $trendSvc = @(Get-CimInstance Win32_Service -Filter "Name='ntrtscan' OR Name='tmlisten' OR Name='TMBMServer' OR Name='TmCCSF' OR Name='PccNTUpd' OR Name='TmPfw'" |
        ForEach-Object { [ordered]@{ name = $_.Name; state = "$($_.State)"; startMode = "$($_.StartMode)" } })
    $tk = $null
    foreach ($p in 'HKLM:\SOFTWARE\WOW6432Node\TrendMicro\PC-cillinNTCorp\CurrentVersion\Misc.',
                   'HKLM:\SOFTWARE\TrendMicro\PC-cillinNTCorp\CurrentVersion\Misc.') {
        if (-not $tk) { $tk = try { Get-Item -LiteralPath $p -ErrorAction Stop } catch { $null } }
    }
    if ($tk -or $trendSvc.Count) {
        $tv = { param($n) try { $tk.GetValue($n) } catch { $null } }
        # LastUpdateTime is only the last update *attempt*. What the agent
        # really has is the date of its newest pattern file (Smart Scan
        # icrc$oth.*, conventional lpt$vpn.*) -- on 2026-11-25 these were
        # stuck at 2025-12-29 while LastUpdateTime said "today".
        $patternDate = $null
        try {
            $appPath = (Get-Item -LiteralPath (Split-Path $tk.PSPath -Parent)).GetValue('Application Path')
            $newest = Get-ChildItem -LiteralPath $appPath -File -ErrorAction Stop |
                Where-Object { $_.Name -match '^(icrc\$oth|lpt\$vpn)\.\d+$' } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
            if ($newest) { $patternDate = Iso $newest.LastWriteTime }
        } catch { }
        $trend = [ordered]@{
            product           = if ($tk) { & $tv 'ProductName' } else { $null }
            version           = if ($tk) { "$(& $tv 'TmListen_Ver')" } else { $null }
            lastUpdate        = if ($tk) { FromUnix (& $tv 'LastUpdateTime') } else { $null }
            patternTooOld     = if ($tk) { [int](& $tv 'PatternTooOld') -eq 1 -or [int](& $tv 'PatternTooOldSmartScan') -eq 1 } else { $null }
            patternDate       = $patternDate
            lastScheduledScan = if ($tk) { ParseLocal (& $tv 'VirusScheduleScanDateTime') @('yyyy/MM/dd HH:mm:ss') } else { $null }
            lastInfection     = if ($tk) { ParseLocal (& $tv 'LastInfectedSpywareDateTime') @('M/d/yyyy H:mm:ss', 'yyyy/MM/dd HH:mm:ss') } else { $null }
            services          = @($trendSvc)
        }
    }

    # --- Windows 11 readiness (read-only): TPM, firmware, Secure Boot, CPU.
    # The verdict (CPU generation etc.) is worked out on the server.
    $tpm = $null
    try {
        $t = Get-CimInstance -Namespace root/cimv2/Security/MicrosoftTpm -ClassName Win32_Tpm -ErrorAction Stop | Select-Object -First 1
        if ($t) {
            $tpm = [ordered]@{
                specVersion = $t.SpecVersion            # "2.0, 0, 1.38" or "1.2, 2, 3"
                enabled     = [bool]$t.IsEnabled_InitialValue
                activated   = [bool]$t.IsActivated_InitialValue
            }
        }
    } catch { }
    $secureBoot = $null
    try { $secureBoot = [bool](Confirm-SecureBootUEFI -ErrorAction Stop) } catch {
        try { $secureBoot = [int](Get-Item 'HKLM:\SYSTEM\CurrentControlSet\Control\SecureBoot\State' -ErrorAction Stop).GetValue('UEFISecureBootEnabled') -eq 1 } catch { }
    }
    $cpu0 = $cpus | Select-Object -First 1
    $win11 = [ordered]@{
        firmware   = $env:firmware_type                 # UEFI / Legacy
        secureBoot = $secureBoot
        tpmPresent = [bool]$tpm
        tpm        = $tpm
        arch       = $os.OSArchitecture
        cpuMaker   = $cpu0.Manufacturer
        cpuCaption = $cpu0.Caption                      # Intel64 Family 6 Model 158 ...
    }

    # --- PC health (read-only)
    # Fast Startup keeps LastBootUpTime from the last full boot, so the real
    # "running since" is the newest Kernel-General 12 (logged on every start).
    $lastStart = $null
    try {
        $ev = Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-Kernel-General'; Id = 12 } -MaxEvents 1 -ErrorAction Stop
        $lastStart = Iso $ev.TimeCreated
    } catch { }
    $fastStartup = $null
    try { $fastStartup = [int](Get-Item 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power' -ErrorAction Stop).GetValue('HiberbootEnabled') -eq 1 } catch { }

    $memPerf = try { Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory -ErrorAction Stop } catch { $null }
    $topProcs = @(Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 5 |
        ForEach-Object { [ordered]@{ name = $_.ProcessName; mb = [int]($_.WorkingSet64 / 1MB) } })

    $rebootPending = (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') -or
                     (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending')

    # Windows Update history (installed OK = Operation 1, ResultCode 2;
    # failed = ResultCode 4). Antivirus definition updates are left out.
    $updates = $null
    try {
        $searcher = (New-Object -ComObject Microsoft.Update.Session).CreateUpdateSearcher()
        $count = $searcher.GetTotalHistoryCount()
        if ($count -gt 0) {
            $hist = @($searcher.QueryHistory(0, [math]::Min($count, 150)) |
                Where-Object {
                    $_.Operation -eq 1 -and
                    $_.Title -notmatch 'Definition|Security Intelligence|Defender Antivirus|Malicious Software Removal' -and
                    $_.Title -notmatch '^[0-9A-Z]{12}-'   # Microsoft Store app updates
                })
            $ok = @($hist | Where-Object { $_.ResultCode -eq 2 } | Sort-Object Date -Descending)
            # Windows itself (monthly cumulative / preview / rollup), not drivers or .NET
            $cu = @($ok | Where-Object {
                ($_.Title -match '^\d{4}-\d{2} .*(Cumulative|Preview|Security) .*Update|Monthly Quality Rollup|Feature update') -and
                $_.Title -notmatch '\.NET|Preparation Package|Servicing Stack'
            }) | Select-Object -First 1
            $since = (Get-Date).ToUniversalTime().AddDays(-30)
            $updates = [ordered]@{
                lastInstalled      = if ($ok.Count) { Iso ([datetime]::SpecifyKind($ok[0].Date, 'Utc')) } else { $null }
                lastTitle          = if ($ok.Count) { $ok[0].Title } else { $null }
                lastCumulative     = if ($cu) { Iso ([datetime]::SpecifyKind($cu.Date, 'Utc')) } else { $null }
                lastCumulativeName = if ($cu) { $cu.Title } else { $null }
                failed30d          = @($hist | Where-Object { $_.ResultCode -eq 4 -and $_.Date -gt $since }).Count
            }
        }
    } catch { }

    # Stability (read-only, last 30 days of the System log): unexpected
    # restarts (Kernel-Power 41; BugcheckCode 0 = power lost / hard hang,
    # otherwise a blue screen), blue-screen reports (WER 1001), hardware
    # errors (WHEA-Logger) and CPU speed limited by firmware (Kernel-
    # Processor-Power 37, usually heat or power). Plus the ACPI thermal
    # zone temperature where the PC exposes one (many desktops don't).
    $stability = $null
    try {
        $since30 = (Get-Date).AddDays(-30)
        $sysEv = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; StartTime = $since30;
                ProviderName = 'Microsoft-Windows-Kernel-Power', 'Microsoft-Windows-WER-SystemErrorReporting',
                'Microsoft-Windows-WHEA-Logger', 'Microsoft-Windows-Kernel-Processor-Power' } -ErrorAction SilentlyContinue)
        $restarts = @($sysEv | Where-Object { $_.ProviderName -eq 'Microsoft-Windows-Kernel-Power' -and $_.Id -eq 41 } |
            Sort-Object TimeCreated -Descending | Select-Object -First 20 | ForEach-Object {
                $code = 0
                try { $code = [int64]$_.Properties[0].Value } catch { }
                [ordered]@{ at = Iso $_.TimeCreated; bugcheck = if ($code) { '0x{0:X}' -f $code } else { $null } }
            })
        $hw = @($sysEv | Where-Object { $_.ProviderName -eq 'Microsoft-Windows-WHEA-Logger' })
        $throttle = @($sysEv | Where-Object { $_.ProviderName -eq 'Microsoft-Windows-Kernel-Processor-Power' -and $_.Id -eq 37 })
        $temps = @()
        try {
            $temps = @(Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop |
                Where-Object { $_.CurrentTemperature -gt 0 } | Select-Object -First 4 | ForEach-Object {
                    [ordered]@{ zone = "$($_.InstanceName)" -replace '^ACPI\\ThermalZone\\', ''; c = [math]::Round($_.CurrentTemperature / 10 - 273.15, 1) }
                })
        } catch { }
        $stability = [ordered]@{
            days           = 30
            restarts       = @($restarts)                # newest first, max 20
            bsodCount      = @($restarts | Where-Object { $_.bugcheck }).Count
            powerLossCount = @($restarts | Where-Object { -not $_.bugcheck }).Count
            hwErrors       = $hw.Count
            lastHwError    = if ($hw.Count) { Iso ($hw | Sort-Object TimeCreated -Descending | Select-Object -First 1).TimeCreated } else { $null }
            throttleCount  = $throttle.Count
            lastThrottle   = if ($throttle.Count) { Iso ($throttle | Sort-Object TimeCreated -Descending | Select-Object -First 1).TimeCreated } else { $null }
            temps          = @($temps)
        }
    } catch { }

    # Installed programs, machine-wide (both Uninstall views), for the IT
    # software page. Hidden system components and updates are skipped;
    # per-user installs (HKCU) are not visible to SYSTEM and not sent.
    $software = @()
    try {
        $seenSw = @{}
        foreach ($root in @(
                @{ path = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall'; arch = if ([Environment]::Is64BitOperatingSystem) { 'x64' } else { 'x86' } },
                @{ path = 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'; arch = 'x86' })) {
            foreach ($k in @(Get-ChildItem -LiteralPath $root.path -ErrorAction SilentlyContinue)) {
                $dn = $k.GetValue('DisplayName')
                if (-not $dn) { continue }
                if ($k.GetValue('SystemComponent') -eq 1 -or $k.GetValue('ParentKeyName') -or "$($k.GetValue('ReleaseType'))" -match 'Update|Hotfix') { continue }
                $ver = "$($k.GetValue('DisplayVersion'))"
                $id = "$dn|$ver"
                if ($seenSw.ContainsKey($id)) { continue }
                $seenSw[$id] = $true
                $software += [ordered]@{
                    name        = "$dn".Trim()
                    version     = $ver
                    publisher   = "$($k.GetValue('Publisher'))"
                    installDate = "$($k.GetValue('InstallDate'))"
                    arch        = $root.arch
                }
            }
        }
    } catch { }

    # Servers only: clock, PowerShell version, stopped automatic services.
    # Services that are Automatic but normally stop on their own are skipped.
    $server = $null
    if ($os.ProductType -ne 1) {
        $quiet = '^(gupdate|gupdatem|sppsvc|RemoteRegistry|TrustedInstaller|clr_optimization.*|MapsBroker|edgeupdate|MicrosoftEdgeElevationService|tiledatamodelsvc|CDPSvc|ShellHWDetection|WbioSrvc|DoSvc|BITS|UsoSvc|sedsvc|WaaSMedicSvc|wuauserv|IntelAudioService|GoogleUpdater.*|AdobeARMservice|stisvc|SysMain|dmwappushservice|OneSyncSvc.*|CDPUserSvc.*|WpnUserService.*|NetTcpPortSharing|ehRecvr|ehSched|FontCache3.0.0.0|tapisrv|wlidsvc|KeyIso|swprv|VSS|MSDTC|RemoteAccess|PccNTUpd|TmCCSF|TmWSCSvc|Sense|WinDefend|MsMpSvc)$'
        $stopped = @(Get-CimInstance Win32_Service -Filter "StartMode = 'Auto' AND State <> 'Running'" |
            Where-Object { $_.Name -notmatch $quiet -and -not $_.DelayedAutoStart } |
            Select-Object -First 30 | ForEach-Object { [ordered]@{ name = $_.Name; displayName = $_.DisplayName } })
        $server = [ordered]@{
            psVersion       = $PSVersionTable.PSVersion.ToString()
            clientTimeUtc   = $null # set just before sending
            stoppedServices = $stopped
        }
    }

    # Remote Desktop sessions (read-only, last 3 days) for the IT VPN usage
    # report (2026-12-16): logon 21, logoff 23, disconnect 24, reconnect 25
    # from TerminalServices-LocalSessionManager. Console logons (source
    # LOCAL) are skipped; the app links the source address to a VPN session.
    $rdp = @()
    try {
        $rdpEv = @(Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-TerminalServices-LocalSessionManager/Operational';
                Id = 21, 23, 24, 25; StartTime = (Get-Date).AddDays(-3) } -MaxEvents 400 -ErrorAction SilentlyContinue)
        foreach ($ev in $rdpEv) {
            $ud = ([xml]$ev.ToXml()).Event.UserData.EventXML
            $src = "$($ud.Address)".Trim()
            if ($ev.Id -ne 23 -and ($src -eq '' -or $src -eq 'LOCAL')) { continue }
            $rdp += [ordered]@{
                at        = Iso $ev.TimeCreated
                id        = $ev.Id
                sessionId = "$($ud.SessionID)"
                user      = "$($ud.User)"
                source    = if ($src -and $src -ne 'LOCAL') { $src } else { $null }
            }
        }
    } catch { }

    $body = [ordered]@{
        computerName    = $env:COMPUTERNAME
        # Tells the app this script runs queued installs (older copies don't).
        agent           = [ordered]@{ installs = 1 }
        user            = $cs.UserName
        os              = [ordered]@{
            caption        = $os.Caption
            version        = $os.Version
            build          = "$($os.BuildNumber).$($cv.UBR)"
            displayVersion = $cv.DisplayVersion
            installDate    = Iso $os.InstallDate
            lastBoot       = Iso $os.LastBootUpTime
        }
        hardware        = [ordered]@{
            manufacturer = $cs.Manufacturer
            model        = $cs.Model
            serial       = $bios.SerialNumber
            ramGb        = [math]::Round($cs.TotalPhysicalMemory / 1GB, 1)
            ramFreeGb    = [math]::Round($os.FreePhysicalMemory / 1MB, 1)
            cpu          = $cpu
            volumes      = @($volumes)
            disks        = @($physical)
        }
        windowsLicenses = @($winLic)
        officeLicenses  = @($offLic)
        officeProducts  = @($office)
        clickToRun      = $c2r
        nics            = @($nics)
        security        = [ordered]@{
            products = @($avProducts)
            defender = $defender
            trend    = $trend
        }
        health          = [ordered]@{
            lastStart      = $lastStart
            fastStartup    = $fastStartup
            poolNonPagedMb = if ($memPerf) { [int]($memPerf.PoolNonpagedBytes / 1MB) } else { $null }
            poolPagedMb    = if ($memPerf) { [int]($memPerf.PoolPagedBytes / 1MB) } else { $null }
            commitGb       = if ($memPerf) { [math]::Round($memPerf.CommittedBytes / 1GB, 1) } else { $null }
            commitLimitGb  = if ($memPerf) { [math]::Round($memPerf.CommitLimit / 1GB, 1) } else { $null }
            topProcesses   = @($topProcs)
            rebootPending  = [bool]$rebootPending
            updates        = $updates
            stability      = $stability
        }
        win11           = $win11
        server          = $server
        software        = @($software)
        rdp             = @($rdp)
    }
    if ($server) { $server.clientTimeUtc = (Get-Date).ToUniversalTime().ToString('o') }
    $json = $body | ConvertTo-Json -Depth 6 -Compress

    if ($DryRun) { $body | ConvertTo-Json -Depth 6; return }

    $resp = Invoke-RestMethod -Method Post -Uri $ApiUrl -Headers @{ 'X-Report-Token' = $Token } `
        -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($json)) -TimeoutSec 60
    $jobs = @($resp.jobs | Where-Object { $_ })
    Write-RunLog "OK sent $($json.Length) bytes, $($jobs.Count) install job(s)"
    if ($jobs.Count) { Invoke-InstallJobs $jobs }
}
catch {
    # Never bother the user; the page shows when a PC last reported.
    Write-RunLog "FAILED at line $($_.InvocationInfo.ScriptLineNumber): $($_.Exception.Message)"
    exit 1
}
