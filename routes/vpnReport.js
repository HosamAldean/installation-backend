// backend/routes/vpnReport.js
// IT VPN usage report (2026-12-16): who used the company VPN, when, for how
// long, and which office PC they worked on over Remote Desktop. Data from
// services/vpnUsage.js (Meraki VPN event log + PC report RDP events).
// Gated by it.vpn_report. Each viewer sees every VPN user or only a list set
// by admin on the "Who sees what" tab (VpnReportViewers, 2026-12-16).
import express from "express";
import { authenticateToken } from "../middleware/auth.js";
import { requirePermission } from "../middleware/permissions.js";
import { PERMISSIONS } from "../constants/permissions.js";
import { getPermissionsForRole } from "../middleware/permissions.js";
import { buildVpnReport, pollVpnEvents, ammanDay, vpnLoginOptions } from "../services/vpnUsage.js";
import { VpnReportViewer } from "../models/VpnUsage.js";
import { User } from "../models/User.js";

const router = express.Router();
router.use(authenticateToken, requirePermission(PERMISSIONS.IT_VPN_REPORT));

const MAX_DAYS = 93;

// null = sees every VPN user; array = only these logins.
async function allowedLoginsFor(user) {
    if (user.role === "admin") return null;
    const row = await VpnReportViewer.findByPk(user.userId, { raw: true });
    if (!row || row.mode !== "list") return null;
    try {
        const list = JSON.parse(row.logins || "[]");
        return Array.isArray(list) ? list.map((l) => String(l).toLowerCase()) : [];
    } catch {
        return [];
    }
}

const adminOnly = (req, res, next) =>
    req.user.role === "admin" ? next() : res.status(403).json({ success: false, message: "Only admin can change who sees what" });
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
        const allowedLogins = await allowedLoginsFor(req.user);
        const data = await buildVpnReport({ from, to, login, allowedLogins });
        res.json({ success: true, ...data, scope: allowedLogins ? "list" : "all", isAdmin: req.user.role === "admin" });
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

// GET /api/vpn-report/viewers (admin) -- every account that can open the
// page (role has it.vpn_report), with its scope, plus every VPN login seen.
router.get("/viewers", adminOnly, async (req, res) => {
    try {
        const users = await User.findAll({ attributes: ["userId", "username", "firstName", "lastName", "role", "active"], raw: true });
        const roleCache = new Map();
        const viewers = [];
        for (const u of users) {
            if (u.role === "admin" || u.active === false || u.active === 0) continue;
            if (!roleCache.has(u.role)) roleCache.set(u.role, (await getPermissionsForRole(u.role)).includes(PERMISSIONS.IT_VPN_REPORT));
            if (roleCache.get(u.role)) viewers.push(u);
        }
        const rows = await VpnReportViewer.findAll({ raw: true });
        const byId = new Map(rows.map((r) => [r.userId, r]));
        res.json({
            success: true,
            viewers: viewers.map((u) => {
                const r = byId.get(u.userId);
                let logins = [];
                try { logins = JSON.parse(r?.logins || "[]"); } catch { logins = []; }
                return { userId: u.userId, username: u.username, name: [u.firstName, u.lastName].filter(Boolean).join(" ") || u.username, role: u.role, mode: r?.mode === "list" ? "list" : "all", logins };
            }),
            logins: await vpnLoginOptions(),
        });
    } catch (err) {
        console.error("❌ VPN viewers failed:", err);
        res.status(500).json({ success: false, message: "Could not load the viewers" });
    }
});

// PUT /api/vpn-report/viewers/:userId { mode: 'all'|'list', logins: [] } (admin)
router.put("/viewers/:userId", adminOnly, async (req, res) => {
    const userId = parseInt(req.params.userId, 10);
    const mode = req.body?.mode === "list" ? "list" : "all";
    const logins = Array.isArray(req.body?.logins)
        ? [...new Set(req.body.logins.map((l) => String(l).trim().toLowerCase().slice(0, 150)).filter(Boolean))].slice(0, 500)
        : [];
    if (!userId) return res.status(400).json({ success: false, message: "Bad user" });
    try {
        const user = await User.findByPk(userId, { attributes: ["userId", "username"], raw: true });
        if (!user) return res.status(404).json({ success: false, message: "User not found" });
        await VpnReportViewer.upsert({ userId, mode, logins: JSON.stringify(mode === "list" ? logins : []), updatedByUserId: req.user.userId });
        console.log(`🔐 VPN report scope: user ${user.username} -> ${mode}${mode === "list" ? ` (${logins.length})` : ""} by ${req.user.userId}`);
        res.json({ success: true });
    } catch (err) {
        console.error("❌ VPN viewer save failed:", err);
        res.status(500).json({ success: false, message: "Could not save" });
    }
});

export default router;
