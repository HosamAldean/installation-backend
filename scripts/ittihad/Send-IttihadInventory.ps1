<#
  backend/scripts/ittihad/Send-IttihadInventory.ps1

  Ittihad (IttihadGlass.local) network inventory -> Petra IT Network page.

  Why a separate script: Ittihad's DC + DHCP server ITTIHAD-DCSRV (192.168.1.1)
  is Windows Server 2003 -- no DHCP/AD PowerShell modules and no TLS 1.2, so
  Send-NetworkInventory.ps1 can't run there. This runs on another, always-on
  Ittihad machine (IttihadServer, 192.168.1.4) and reads the 2003 server
  remotely with old interfaces:
    dhcp  dhcpsapi.dll DHCP management API     (scopes, leases, reservations)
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

# DHCP management API (dhcpsapi.dll, built into Windows) -- talks to Server 2003.
$dhcpCs = @'
// Read-only DHCP server queries through dhcpsapi.dll (works against Server 2003+,
// no netsh "dhcp" context or DhcpServer module needed). Loaded by
// Send-IttihadInventory.ps1 with Add-Type.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class PetraDhcp
{
    [StructLayout(LayoutKind.Sequential)] struct IP_ARRAY { public uint Num; public IntPtr Elements; }
    [StructLayout(LayoutKind.Sequential)] struct HOST_INFO { public uint Ip; public IntPtr NetBios; public IntPtr Host; }
    [StructLayout(LayoutKind.Sequential)] struct SUBNET_INFO { public uint Address; public uint Mask; public IntPtr Name; public IntPtr Comment; public HOST_INFO Primary; public int State; }
    [StructLayout(LayoutKind.Sequential)] struct BINARY { public uint Len; public IntPtr Data; }
    [StructLayout(LayoutKind.Sequential)] struct DATE_TIME { public uint Low; public uint High; }
    [StructLayout(LayoutKind.Sequential)] struct CLIENT_INFO { public uint Ip; public uint Mask; public BINARY Hw; public IntPtr Name; public IntPtr Comment; public DATE_TIME Expires; public HOST_INFO Owner; }
    [StructLayout(LayoutKind.Sequential)] struct CLIENT_ARRAY { public uint Num; public IntPtr Clients; }
    [StructLayout(LayoutKind.Sequential)] struct ELEMENT_DATA { public int Type; public IntPtr Element; }
    [StructLayout(LayoutKind.Sequential)] struct ELEMENT_ARRAY { public uint Num; public IntPtr Elements; }
    [StructLayout(LayoutKind.Sequential)] struct IP_RANGE { public uint Start; public uint End; }
    [StructLayout(LayoutKind.Sequential)] struct RESERVATION { public uint Ip; public IntPtr Client; }
    [StructLayout(LayoutKind.Sequential)] struct MIB_INFO { public uint Discovers, Offers, Requests, Acks, Naks, Declines, Releases; public DATE_TIME Start; public uint Scopes; public IntPtr ScopeInfo; }
    [StructLayout(LayoutKind.Sequential)] struct SCOPE_MIB { public uint Subnet, InUse, Free, Pending; }

    [DllImport("dhcpsapi.dll", CharSet = CharSet.Unicode)] static extern uint DhcpEnumSubnets(string server, ref uint resume, uint pref, out IntPtr info, out uint read, out uint total);
    [DllImport("dhcpsapi.dll", CharSet = CharSet.Unicode)] static extern uint DhcpGetSubnetInfo(string server, uint subnet, out IntPtr info);
    [DllImport("dhcpsapi.dll", CharSet = CharSet.Unicode)] static extern uint DhcpEnumSubnetClients(string server, uint subnet, ref uint resume, uint pref, out IntPtr info, out uint read, out uint total);
    [DllImport("dhcpsapi.dll", CharSet = CharSet.Unicode)] static extern uint DhcpEnumSubnetElements(string server, uint subnet, int type, ref uint resume, uint pref, out IntPtr info, out uint read, out uint total);
    [DllImport("dhcpsapi.dll", CharSet = CharSet.Unicode)] static extern uint DhcpGetMibInfo(string server, out IntPtr info);
    [DllImport("dhcpsapi.dll")] static extern void DhcpRpcFreeMemory(IntPtr p);

    const uint MORE = 234, NO_MORE = 259;

    public static string Ip(uint a) { return ((a >> 24) & 255) + "." + ((a >> 16) & 255) + "." + ((a >> 8) & 255) + "." + (a & 255); }
    static string Str(IntPtr p) { return p == IntPtr.Zero ? null : Marshal.PtrToStringUni(p); }
    static string Mac(BINARY b)
    {
        if (b.Data == IntPtr.Zero || b.Len < 6) return null;
        byte[] d = new byte[b.Len]; Marshal.Copy(b.Data, d, 0, (int)b.Len);
        int o = d.Length - 6; // reservation UIDs can carry a prefix; the MAC is the last 6 bytes
        return BitConverter.ToString(d, o, 6).ToLower();
    }
    static void Check(uint rc, string what) { if (rc != 0 && rc != MORE && rc != NO_MORE) throw new Exception(what + " failed: error " + rc + (rc == 5 ? " (access denied - add this computer to 'DHCP Users' on the DHCP server)" : rc == 1753 || rc == 1722 ? " (DHCP server not reachable)" : "")); }

    public static List<Dictionary<string, object>> Scopes(string server)
    {
        var res = new List<Dictionary<string, object>>();
        var stats = new Dictionary<uint, uint[]>();
        IntPtr mib;
        if (DhcpGetMibInfo(server, out mib) == 0 && mib != IntPtr.Zero)
        {
            var m = (MIB_INFO)Marshal.PtrToStructure(mib, typeof(MIB_INFO));
            int sz = Marshal.SizeOf(typeof(SCOPE_MIB));
            for (int i = 0; i < m.Scopes; i++)
            {
                var s = (SCOPE_MIB)Marshal.PtrToStructure(new IntPtr(m.ScopeInfo.ToInt64() + i * sz), typeof(SCOPE_MIB));
                stats[s.Subnet] = new uint[] { s.InUse, s.Free };
            }
            DhcpRpcFreeMemory(mib);
        }
        uint resume = 0, read, total; uint rc;
        do
        {
            IntPtr info;
            rc = DhcpEnumSubnets(server, ref resume, 1000, out info, out read, out total);
            Check(rc, "DhcpEnumSubnets");
            if (info == IntPtr.Zero) break;
            var arr = (IP_ARRAY)Marshal.PtrToStructure(info, typeof(IP_ARRAY));
            for (int i = 0; i < arr.Num; i++)
            {
                uint subnet = (uint)Marshal.ReadInt32(new IntPtr(arr.Elements.ToInt64() + i * 4));
                var d = new Dictionary<string, object>();
                d["scopeId"] = Ip(subnet);
                IntPtr si;
                if (DhcpGetSubnetInfo(server, subnet, out si) == 0 && si != IntPtr.Zero)
                {
                    var s = (SUBNET_INFO)Marshal.PtrToStructure(si, typeof(SUBNET_INFO));
                    d["name"] = Str(s.Name);
                    d["state"] = s.State == 0 ? "Active" : "Inactive";
                    DhcpRpcFreeMemory(si);
                }
                uint[] st; stats.TryGetValue(subnet, out st);
                uint inUse = st == null ? 0 : st[0], free = st == null ? 0 : st[1];
                d["inUse"] = inUse; d["free"] = free;
                d["percentInUse"] = inUse + free > 0 ? Math.Round(100.0 * inUse / (inUse + free), 1) : 0.0;
                var range = Elements(server, subnet, 0);
                if (range.Count > 0) { d["startRange"] = range[0]["start"]; d["endRange"] = range[0]["end"]; }
                d["subnet"] = subnet;
                res.Add(d);
            }
            DhcpRpcFreeMemory(info);
        } while (rc == MORE);
        return res;
    }

    // type 0 = IP ranges, 2 = reservations
    public static List<Dictionary<string, object>> Elements(string server, uint subnet, int type)
    {
        var res = new List<Dictionary<string, object>>();
        uint resume = 0, read, total, rc;
        do
        {
            IntPtr info;
            rc = DhcpEnumSubnetElements(server, subnet, type, ref resume, 65536, out info, out read, out total);
            Check(rc, "DhcpEnumSubnetElements");
            if (info == IntPtr.Zero) break;
            var arr = (ELEMENT_ARRAY)Marshal.PtrToStructure(info, typeof(ELEMENT_ARRAY));
            int sz = Marshal.SizeOf(typeof(ELEMENT_DATA));
            for (int i = 0; i < arr.Num; i++)
            {
                var e = (ELEMENT_DATA)Marshal.PtrToStructure(new IntPtr(arr.Elements.ToInt64() + i * sz), typeof(ELEMENT_DATA));
                if (e.Element == IntPtr.Zero) continue;
                var d = new Dictionary<string, object>();
                if (type == 0)
                {
                    var r = (IP_RANGE)Marshal.PtrToStructure(e.Element, typeof(IP_RANGE));
                    d["start"] = Ip(r.Start); d["end"] = Ip(r.End);
                }
                else
                {
                    var r = (RESERVATION)Marshal.PtrToStructure(e.Element, typeof(RESERVATION));
                    d["ip"] = Ip(r.Ip);
                    d["mac"] = r.Client == IntPtr.Zero ? null : Mac((BINARY)Marshal.PtrToStructure(r.Client, typeof(BINARY)));
                }
                res.Add(d);
            }
            DhcpRpcFreeMemory(info);
        } while (rc == MORE);
        return res;
    }

    public static List<Dictionary<string, object>> Clients(string server, uint subnet)
    {
        var res = new List<Dictionary<string, object>>();
        uint resume = 0, read, total, rc;
        do
        {
            IntPtr info;
            rc = DhcpEnumSubnetClients(server, subnet, ref resume, 65536, out info, out read, out total);
            Check(rc, "DhcpEnumSubnetClients");
            if (info == IntPtr.Zero) break;
            var arr = (CLIENT_ARRAY)Marshal.PtrToStructure(info, typeof(CLIENT_ARRAY));
            for (int i = 0; i < arr.Num; i++)
            {
                IntPtr p = Marshal.ReadIntPtr(new IntPtr(arr.Clients.ToInt64() + i * IntPtr.Size));
                if (p == IntPtr.Zero) continue;
                var c = (CLIENT_INFO)Marshal.PtrToStructure(p, typeof(CLIENT_INFO));
                long ft = ((long)c.Expires.High << 32) | c.Expires.Low;
                string exp, state = "Active";
                if (ft == 0) { exp = "INACTIVE"; state = "Inactive"; }
                else if (c.Expires.High == 0x7FFFFFFF || ft < 0) { exp = "NEVER EXPIRES"; state = "ActiveReservation"; }
                else { try { exp = DateTime.FromFileTimeUtc(ft).ToString("yyyy-MM-ddTHH:mm:ssZ"); if (DateTime.FromFileTimeUtc(ft) < DateTime.UtcNow) state = "Expired"; } catch { exp = null; } }
                var d = new Dictionary<string, object>();
                d["ip"] = Ip(c.Ip); d["mac"] = Mac(c.Hw); d["hostName"] = Str(c.Name);
                d["addressState"] = state; d["leaseExpiry"] = exp; d["scopeId"] = Ip(subnet);
                res.Add(d);
            }
            DhcpRpcFreeMemory(info);
        } while (rc == MORE);
        return res;
    }
}
'@

try {
    $body = @{}
    $summary = @()

    if (-not $Domain) {
        $Domain = $env:USERDOMAIN
        if (-not $Domain -or $Domain -eq 'WORKGROUP' -or $Domain -eq $env:COMPUTERNAME) { $Domain = 'ITTIHADGLASS' }
    }
    $Domain = $Domain.ToUpper()

    # --- DHCP via dhcpsapi.dll (read-only)
    if ($PartList -contains 'dhcp') {
        if (-not ('PetraDhcp' -as [type])) { Add-Type -TypeDefinition $dhcpCs }
        $scopes = @(); $leases = @(); $reservations = @()
        try {
        foreach ($sc in [PetraDhcp]::Scopes($DhcpServer)) {
            $subnet = [uint32]$sc['subnet']
            $scopes += @{ scopeId = $sc['scopeId']; name = $sc['name']; startRange = $sc['startRange']; endRange = $sc['endRange'];
                state = $sc['state']; inUse = [int]$sc['inUse']; free = [int]$sc['free']; percentInUse = [double]$sc['percentInUse'] }
            $names = @{}
            foreach ($c in [PetraDhcp]::Clients($DhcpServer, $subnet)) {
                if ($c['hostName']) { $names[$c['ip']] = $c['hostName'] }
                if (-not $c['mac']) { continue }
                $leases += @{ ip = $c['ip']; mac = $c['mac']; hostName = $c['hostName']; addressState = $c['addressState'];
                    leaseExpiry = $c['leaseExpiry']; scopeId = $c['scopeId'] }
            }
            foreach ($r in [PetraDhcp]::Elements($DhcpServer, $subnet, 2)) {
                if (-not $r['mac']) { continue }
                $reservations += @{ ip = $r['ip']; mac = $r['mac']; name = $names[$r['ip']]; description = $null; scopeId = $sc['scopeId'] }
            }
        }
        $body.dhcp = @{ server = $DhcpServer; domain = $Domain; scopes = $scopes; leases = $leases; reservations = $reservations }
        $summary += "scopes=$($scopes.Count) leases=$($leases.Count) reservations=$($reservations.Count)"
        } catch { $summary += "dhcp-error: $($_.Exception.Message)" }
    }

    # --- AD computers via ADSI (no AD module on 2003-era domains)
    if ($PartList -contains 'ad') {
        $root = New-Object DirectoryServices.DirectoryEntry("LDAP://$DhcpServer")
        $ds = New-Object DirectoryServices.DirectorySearcher($root)
        $ds.Filter = '(objectCategory=computer)'
        $ds.PageSize = 500
        foreach ($p in 'name', 'dnshostname', 'operatingsystem', 'operatingsystemversion', 'useraccountcontrol', 'lastlogontimestamp', 'lastlogon', 'pwdlastset', 'description', 'distinguishedname') { [void]$ds.PropertiesToLoad.Add($p) }
        $computers = @()
        foreach ($r in $ds.FindAll()) {
            $P = $r.Properties
            $uac = 0; if ($P['useraccountcontrol'].Count) { $uac = [int]$P['useraccountcontrol'][0] }
            # lastLogonTimestamp needs a 2003+ domain level; Ittihad has one DC, so its own lastLogon is exact. pwdLastSet (machine password, ~30 days) is the last resort.
            $llv = [int64]0
            foreach ($k in 'lastlogontimestamp', 'lastlogon', 'pwdlastset') { if ($P[$k].Count) { $v = [int64]$P[$k][0]; if ($v -gt $llv) { $llv = $v } } }
            $ll = $null; if ($llv -gt 0) { $ll = Iso ([datetime]::FromFileTime($llv)) }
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
