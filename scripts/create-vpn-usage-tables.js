// ------------------------------------------------------
// backend/scripts/create-vpn-usage-tables.js
// ------------------------------------------------------
// Creates the 4 app-owned tables behind the IT VPN usage report
// (routes/vpnReport.js): VpnSessions, VpnTunnelEvents, PcRdpEvents and
// VpnReportViewers. .sync() =
// create-if-missing, never alters or drops; safe to re-run.
import { VpnSession, VpnTunnelEvent, PcRdpEvent, VpnReportViewer } from "../models/VpnUsage.js";

const run = async () => {
    try {
        await VpnSession.sync();
        console.log("✅ VpnSessions ready");
        await VpnTunnelEvent.sync();
        console.log("✅ VpnTunnelEvents ready");
        await PcRdpEvent.sync();
        console.log("✅ PcRdpEvents ready");
        await VpnReportViewer.sync();
        console.log("✅ VpnReportViewers ready");
        process.exit(0);
    } catch (err) {
        console.error("❌ Failed to create VPN usage tables:", err);
        process.exit(1);
    }
};

run();
