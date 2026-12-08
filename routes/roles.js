// backend/routes/roles.js
// Roles page (2026-12-08). GET is for every logged-in user (labels and
// landing pages for the UI); creating/editing roles is admin-only.
// Custom roles are permissions-only; built-in roles can only get new
// labels / landing page (their key and special code behaviour stay).
import express from "express";
import { Op } from "sequelize";
import { sequelize2 } from "../config/db.js";
import { authenticateToken, authorizeRoles } from "../middleware/auth.js";
import { invalidatePermissionsCache } from "../middleware/permissions.js";
import { PermissionGrant } from "../models/PermissionGrant.js";
import { PermissionGrantAudit } from "../models/PermissionGrantAudit.js";
import { User } from "../models/User.js";
import { getAppRoles, invalidateRolesCache, ROLE_KEY_RE } from "../utils/roles.js";

const router = express.Router();

function cleanPath(p) {
    if (p === null || p === undefined || p === "") return null;
    const s = String(p).trim();
    return /^\/[A-Za-z0-9/_-]{0,190}$/.test(s) ? s : undefined;
}

// GET / -- active roles (admin: all roles + user and grant counts)
router.get("/", authenticateToken, async (req, res) => {
    try {
        const rows = await getAppRoles({ fresh: req.user.role === "admin" });
        if (req.user.role !== "admin") {
            return res.json({ success: true, roles: rows.filter((r) => r.active).map(({ roleKey, labelEn, labelAr, builtIn, adminOnly }) => ({ roleKey, labelEn, labelAr, builtIn, adminOnly })) });
        }
        const [users] = await sequelize2.query("SELECT role, SUM(active = 1) AS activeUsers, COUNT(*) AS allUsers FROM InsUser GROUP BY role");
        const [grants] = await sequelize2.query("SELECT role, COUNT(*) AS n FROM PermissionGrants GROUP BY role");
        const u = new Map(users.map((x) => [x.role, x]));
        const g = new Map(grants.map((x) => [x.role, Number(x.n)]));
        res.json({
            success: true,
            roles: rows.map((r) => ({
                ...r,
                activeUsers: Number(u.get(r.roleKey)?.activeUsers || 0),
                allUsers: Number(u.get(r.roleKey)?.allUsers || 0),
                grants: g.get(r.roleKey) || 0,
            })),
        });
    } catch (err) {
        console.error("❌ ROLES LIST ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load roles" });
    }
});

// POST / { roleKey, labelEn, labelAr, homePath, adminOnly, copyFrom }
router.post("/", authenticateToken, authorizeRoles("admin"), async (req, res) => {
    try {
        const roleKey = String(req.body?.roleKey || "").trim().toLowerCase();
        const labelEn = String(req.body?.labelEn || "").trim().slice(0, 120);
        const labelAr = String(req.body?.labelAr || "").trim().slice(0, 120);
        const homePath = cleanPath(req.body?.homePath);
        const adminOnly = req.body?.adminOnly ? 1 : 0;
        const copyFrom = req.body?.copyFrom ? String(req.body.copyFrom) : null;
        if (!ROLE_KEY_RE.test(roleKey)) {
            return res.status(400).json({ success: false, message: "Role key: 3-41 characters, lowercase letters, numbers and _ , starting with a letter" });
        }
        if (!labelEn || !labelAr) return res.status(400).json({ success: false, message: "English and Arabic names are required" });
        if (homePath === undefined) return res.status(400).json({ success: false, message: "Landing page must be a path like /profile" });
        const existing = await getAppRoles({ fresh: true });
        if (existing.some((r) => r.roleKey === roleKey)) return res.status(409).json({ success: false, message: "A role with this key already exists" });
        if (copyFrom && !existing.some((r) => r.roleKey === copyFrom)) return res.status(400).json({ success: false, message: "Unknown role to copy from" });

        const maxSort = Math.max(0, ...existing.map((r) => r.sortOrder || 0));
        await sequelize2.query(
            "INSERT INTO AppRoles (roleKey, labelEn, labelAr, homePath, builtIn, adminOnly, active, sortOrder, createdByUserId, createdAt, updatedAt) VALUES (?, ?, ?, ?, 0, ?, 1, ?, ?, NOW(), NOW())",
            { replacements: [roleKey, labelEn, labelAr, homePath, adminOnly, maxSort + 10, req.user.userId] },
        );
        let copied = 0;
        if (copyFrom && copyFrom !== "admin") {
            const source = await PermissionGrant.findAll({ where: { role: copyFrom }, attributes: ["permissionKey"] });
            for (const { permissionKey } of source) {
                await PermissionGrant.findOrCreate({ where: { role: roleKey, permissionKey }, defaults: { grantedByUserId: req.user.userId } });
                await PermissionGrantAudit.create({ role: roleKey, permissionKey, action: "granted", performedByUserId: req.user.userId });
                copied++;
            }
            invalidatePermissionsCache();
        }
        invalidateRolesCache();
        console.log(`👤 Role created: ${roleKey} by user ${req.user.userId} (copied ${copied} grants from ${copyFrom || "-"})`);
        res.json({ success: true, copied });
    } catch (err) {
        console.error("❌ ROLE CREATE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to create role" });
    }
});

// PATCH /:key { labelEn, labelAr, homePath, adminOnly, active }
router.patch("/:key", authenticateToken, authorizeRoles("admin"), async (req, res) => {
    try {
        const roles = await getAppRoles({ fresh: true });
        const role = roles.find((r) => r.roleKey === req.params.key);
        if (!role) return res.status(404).json({ success: false, message: "Role not found" });

        const sets = [];
        const vals = [];
        if (req.body.labelEn !== undefined) {
            const v = String(req.body.labelEn).trim().slice(0, 120);
            if (!v) return res.status(400).json({ success: false, message: "English name is required" });
            sets.push("labelEn = ?"); vals.push(v);
        }
        if (req.body.labelAr !== undefined) {
            const v = String(req.body.labelAr).trim().slice(0, 120);
            if (!v) return res.status(400).json({ success: false, message: "Arabic name is required" });
            sets.push("labelAr = ?"); vals.push(v);
        }
        if (req.body.homePath !== undefined) {
            const p = cleanPath(req.body.homePath);
            if (p === undefined) return res.status(400).json({ success: false, message: "Landing page must be a path like /profile" });
            if (role.roleKey === "admin" && p) return res.status(400).json({ success: false, message: "Admin always lands on the dashboard" });
            sets.push("homePath = ?"); vals.push(p);
        }
        if (req.body.adminOnly !== undefined) {
            if (role.builtIn) return res.status(400).json({ success: false, message: "Built-in roles keep their rules in code" });
            sets.push("adminOnly = ?"); vals.push(req.body.adminOnly ? 1 : 0);
        }
        if (req.body.active !== undefined) {
            if (role.builtIn) return res.status(400).json({ success: false, message: "Built-in roles can't be deactivated" });
            if (!req.body.active) {
                const n = await User.count({ where: { role: role.roleKey, active: { [Op.ne]: 0 } } });
                if (n > 0) return res.status(409).json({ success: false, message: `${n} active user(s) still have this role -- change them first` });
            }
            sets.push("active = ?"); vals.push(req.body.active ? 1 : 0);
        }
        if (!sets.length) return res.json({ success: true, unchanged: true });
        await sequelize2.query(`UPDATE AppRoles SET ${sets.join(", ")}, updatedAt = NOW() WHERE roleKey = ?`, { replacements: [...vals, role.roleKey] });
        invalidateRolesCache();
        console.log(`👤 Role updated: ${role.roleKey} by user ${req.user.userId}: ${sets.join(", ")}`);
        res.json({ success: true });
    } catch (err) {
        console.error("❌ ROLE UPDATE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to update role" });
    }
});

export default router;
