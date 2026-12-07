<#
  backend/scripts/ittihad/Send-IttihadInventory.ps1

  Ittihad (IttihadGlass.local) network inventory -> Petra IT Network page.

  Why a separate script: Ittihad's DC + DHCP server ITTIHAD-DCSRV (192.168.1.1)
  is Windows Server 2003 -- no DHCP/AD PowerShell modules and no TLS 1.2, so
  Send-NetworkInventory.ps1 can't run there. This runs on another, always-on
  Ittihad machine (IttihadServer, 192.168.1.4) and reads the 2003 server
  remotely with old interfaces:
    dhcp  netsh dhcp server \\192.168.1.1 ...  (scopes, leases, reservations)
    ad    ADSI / LDAP computer objects            (no AD module needed)
  then POSTs to https://app.petralu.net/api/network/ingest (X-Ingest-Token),
  which saves them as dhcp_<DOMAIN> / ad_<DOMAIN>.

  Works on PowerShell 2.0+ (no ConvertTo-Json / Invoke-RestMethod needed).
  TLS 1.2 needs .NET Framework 4.5+ on this machine.

  READ-ONLY: nothing on the DHCP server or in AD is changed.

  Rights: the account running it (SYSTEM = this computer's account) must be
  in the "DHCP Users" group on ITTIHAD-DCSRV to read DHCP.

  Test:  powershell -NoProfile -ExecutionPolicy Bypass -File Send-IttihadInventory.ps1 -DryRun
#>
param(
    [string]$DhcpServer = '192.168.1.1',
    [string]$Parts = 'dhcp,ad',
    [string]$Domain = '',
    [string]$ApiUrl = 'https://app.petralu.net/api/network/ingest',
    [string]$TokenFile = '',
    [string]$LogFile = '',
    [switch]$DryRun
)

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $TokenFile) { $TokenFile = Join-Path $here 'ingest-token.txt' }
if (-not $LogFile) { $LogFile = Join-Path $here 'last-run.log' }
$PartList = @($Parts -split ',' | ForEach-Object { $_.Trim().ToLower() } | Where-Object { $_ })

function Iso($d) { if ($d) { $d.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') } else { $null } }

function Netsh-Lines([string]$cmdArgs) {
    $out = & netsh.exe dhcp server "\\$DhcpServer" $cmdArgs.Split(' ') 2>&1
    $text = ($out | Out-String)
    if ($cmdArgs -eq 'show scope') { $script:scopeRaw = (($text -split "`r?`n" | Where-Object { $_.Trim() }) | Select-Object -First 6) -join ' / ' }
    if ($text -match 'Access is denied|not have enough privilege|0x5\b') { throw "netsh: access denied on $DhcpServer (add this computer to 'DHCP Users' there)" }
    if ($text -match 'unable to contact|could not be contacted|RPC server is unavailable') { throw "netsh: cannot reach DHCP server $DhcpServer" }
    return @($out | ForEach-Object { "$_" })
}

$ipRe = '\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}'

try {
    $body = @{}
    $summary = @()

    if (-not $Domain) {
        $Domain = $env:USERDOMAIN
        if (-not $Domain -or $Domain -eq 'WORKGROUP' -or $Domain -eq $env:COMPUTERNAME) { $Domain = 'ITTIHADGLASS' }
    }
    $Domain = $Domain.ToUpper()

    # --- DHCP (netsh works against Server 2003)
    if ($PartList -contains 'dhcp') {
        $scopes = @(); $leases = @(); $reservations = @()

        # mibinfo: per-scope in use / free counts
        $stats = @{}
        $cur = $null
        foreach ($l in (Netsh-Lines 'show mibinfo')) {
            if ($l -match "Subnet\s*=\s*($ipRe)") { $cur = $Matches[1]; $stats[$cur] = @{ inUse = 0; free = 0 } }
            elseif ($cur -and $l -match 'Addresses in use\s*=\s*(\d+)') { $stats[$cur].inUse = [int]$Matches[1] }
            elseif ($cur -and $l -match 'free Addresses\s*=\s*(\d+)') { $stats[$cur].free = [int]$Matches[1] }
        }

        # show scope:  192.168.1.0  - 255.255.255.0  -Active   -Name   -Comment
        foreach ($l in (Netsh-Lines 'show scope')) {
            if ($l -notmatch "^\s*($ipRe)\s*-\s*($ipRe)\s*-\s*(\w[\w ]*?)\s*-(.*?)-") { continue }
            $sid = $Matches[1]; $state = $Matches[3].Trim(); $name = $Matches[4].Trim()
            $st = $stats[$sid]; if (-not $st) { $st = @{ inUse = 0; free = 0 } }
            $total = $st.inUse + $st.free
            $pct = 0; if ($total -gt 0) { $pct = [math]::Round(100 * $st.inUse / $total, 1) }

            # ip range
            $start = $null; $end = $null
            foreach ($r in (Netsh-Lines "scope $sid show iprange")) {
                if ($r -match "^\s*($ipRe)\s*-\s*($ipRe)") { $start = $Matches[1]; $end = $Matches[2]; break }
            }
            $scopes += @{ scopeId = $sid; name = $name; startRange = $start; endRange = $end; state = $state;
                inUse = $st.inUse; free = $st.free; percentInUse = $pct }

            # clients level 1:  IP - Mask - UniqueID - Expires -Type- Name
            foreach ($c in (Netsh-Lines "scope $sid show clients 1")) {
                if ($c -notmatch "^\s*($ipRe)\s*-\s*$ipRe\s*-\s*([0-9a-fA-F]{2}(?:-?[0-9a-fA-F]{2}){5})-?\s*-\s*(.*?)\s*-\s*(\w)\s*-\s*(.*)$") { continue }
                $lip = $Matches[1]; $lmac = $Matches[2]; $exp = $Matches[3].Trim(); $lname = $Matches[5].Trim()
                $state2 = 'Active'
                if ($exp -match 'INACTIVE') { $state2 = 'Inactive' }
                elseif ($exp -match 'NEVER') { $state2 = 'ActiveReservation' }
                $leases += @{ ip = $lip; mac = $lmac; hostName = $lname; addressState = $state2;
                    leaseExpiry = $exp; scopeId = $sid }
            }

            # reservations:  192.168.1.5  -  00-11-22-33-44-55-
            foreach ($r in (Netsh-Lines "scope $sid show reservedip")) {
                if ($r -notmatch "^\s*($ipRe)\s*-\s*([0-9a-fA-F]{2}(?:-?[0-9a-fA-F]{2}){5})") { continue }
                $rip = $Matches[1]; $rmac = $Matches[2]
                $rname = $null
                foreach ($x in $leases) { if ($x.ip -eq $rip) { $rname = $x.hostName; break } }
                $reservations += @{ ip = $rip; mac = $rmac; name = $rname; description = $null; scopeId = $sid }
            }
        }
        $body.dhcp = @{ server = $DhcpServer; domain = $Domain; scopes = $scopes; leases = $leases; reservations = $reservations }
        $summary += "scopes=$($scopes.Count) leases=$($leases.Count) reservations=$($reservations.Count)"
        if ($scopes.Count -eq 0) { $summary += "netsh-said: $script:scopeRaw" }
    }

    # --- AD computers via ADSI (no AD module on 2003-era domains)
    if ($PartList -contains 'ad') {
        $root = New-Object DirectoryServices.DirectoryEntry("LDAP://$DhcpServer")
        $ds = New-Object DirectoryServices.DirectorySearcher($root)
        $ds.Filter = '(objectCategory=computer)'
        $ds.PageSize = 500
        foreach ($p in 'name', 'dnshostname', 'operatingsystem', 'operatingsystemversion', 'useraccountcontrol', 'lastlogontimestamp', 'description', 'distinguishedname') { [void]$ds.PropertiesToLoad.Add($p) }
        $computers = @()
        foreach ($r in $ds.FindAll()) {
            $P = $r.Properties
            $uac = 0; if ($P['useraccountcontrol'].Count) { $uac = [int]$P['useraccountcontrol'][0] }
            $ll = $null; if ($P['lastlogontimestamp'].Count) { $ll = Iso ([datetime]::FromFileTime([int64]$P['lastlogontimestamp'][0])) }
            $dn = "$($P['distinguishedname'][0])"
            # IP from Ittihad DNS, so the LAN-scan rows (no MAC across the VPN) get a name
            $ip4 = $null
            $h = "$($P['dnshostname'][0])"
            if ($h -and -not ($uac -band 2)) {
                try {
                    foreach ($a in [Net.Dns]::GetHostAddresses($h)) {
                        if ($a.AddressFamily -eq [Net.Sockets.AddressFamily]::InterNetwork) { $ip4 = [string]$a.ToString(); break }
                    }
                } catch { }
            }
            $computers += @{
                name        = "$($P['name'][0])"
                dnsHostName = "$($P['dnshostname'][0])"
                os          = "$($P['operatingsystem'][0])"
                osVersion   = "$($P['operatingsystemversion'][0])"
                enabled     = -not ($uac -band 2)
                lastLogon   = $ll
                description = "$($P['description'][0])"
                ou          = ($dn -split ',', 2)[1]
                ipv4        = $ip4
            }
        }
        $body.ad = @{ domain = $Domain; computers = $computers }
        $summary += "ad=$($computers.Count)"
    }

    Add-Type -AssemblyName System.Web.Extensions
    $ser = New-Object Web.Script.Serialization.JavaScriptSerializer
    $ser.MaxJsonLength = 50MB
    $json = $ser.Serialize($body)

    if ($DryRun) {
        [IO.File]::WriteAllText((Join-Path $here 'dry-run.json'), $json)
        "$(Get-Date -Format s) DRYRUN domain=$Domain $($summary -join ' ') (dry-run.json written, nothing sent)"
        return
    }

    try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]3072 }
    catch { throw "TLS 1.2 not available - install .NET Framework 4.5 or later on this machine" }
    $token = ([IO.File]::ReadAllText($TokenFile)).Trim()
    $wc = New-Object Net.WebClient
    $wc.Headers.Add('X-Ingest-Token', $token)
    $wc.Headers.Add('Content-Type', 'application/json; charset=utf-8')
    $resp = $wc.UploadData($ApiUrl, 'POST', [Text.Encoding]::UTF8.GetBytes($json))
    $saved = ''
    try { $saved = ($ser.DeserializeObject([Text.Encoding]::UTF8.GetString($resp)))['saved'] -join ',' } catch { }
    "$(Get-Date -Format s) OK domain=$Domain $($summary -join ' ') saved=$saved" | Set-Content -Path $LogFile
    Get-Content $LogFile
}
catch {
    "$(Get-Date -Format s) FAILED $($_.Exception.Message) (line $($_.InvocationInfo.ScriptLineNumber))" | Set-Content -Path $LogFile
    Get-Content $LogFile
    exit 1
}
