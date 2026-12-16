// backend/routes/vpnReport.js
// IT VPN usage report (2026-12-16): who used the company VPN, when, for how
// long, and which office PC they worked on over Remote Desktop. Data from
// services/vpnUsage.js (Meraki VPN event log + PC report RDP events).
// Gated by it.vpn_report.
import express from "express";
import { authenticateToken } from "../middleware/auth.js";
import { requirePermission } from "../middleware/permissions.js";
import { PERMISSIONS } from "../constants/permissions.js";
import { buildVpnReport, pollVpnEvents, ammanDay } from "../services/vpnUsage.js";

const router = express.Router();
router.use(authenticateToken, requirePermission(PERMISSIONS.IT_VPN_REPORT));

const MAX_DAYS = 93;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// GET /api/vpn-report?from=YYYY-MM-DD&to=YYYY-MM-DD&login=x  (Amman days)
router.get("/", async (req, res) => {
    const today = ammanDay(new Date());
    const to = DAY_RE.test(String(req.query.to ?? "")) ? String(req.query.to) : today;
    let from = DAY_RE.test(String(req.query.from ?? "")) ? String(req.query.from) : null;
    if (!from) {
        const d = new Date(`${to}T00:00:00Z`);
        d.setUTCDate(d.getUTCDate() - 6);
        from = d.toISOString().slice(0, 10);
    }
    const days = (new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000 + 1;
    if (days < 1 || days > MAX_DAYS) {
        return res.status(400).json({ success: false, message: `Pick a range of 1 to ${MAX_DAYS} days` });
    }
    const login = req.query.login ? String(req.query.login).slice(0, 150) : null;
    try {
        const data = await buildVpnReport({ from, to, login });
        res.json({ success: true, ...data });
    } catch (err) {
        console.error("❌ VPN report failed:", err);
        res.status(500).json({ success: false, message: "Could not build the VPN report" });
    }
});

// POST /api/vpn-report/refresh -- read the Meraki VPN log now.
let lastManual = 0;
router.post("/refresh", async (req, res) => {
    if (Date.now() - lastManual < 30 * 1000) {
        return res.status(429).json({ success: false, message: "Refreshed less than 30 seconds ago" });
    }
    lastManual = Date.now();
    const result = await pollVpnEvents();
    res.status(result.ok ? 200 : 502).json({ success: !!result.ok, ...result, message: result.ok ? undefined : (result.error || (result.errors || []).join("; ")) });
});

export default router;
