// backend/routes/productionWorkforce.js
// Read-only factory workforce availability for production planning
// (/availability: PERMISSIONS.PRODUCTION_WORKFORCE, /attendance:
// PERMISSIONS.PRODUCTION_ATTENDANCE). See utils/factoryWorkforce.js.
import express from "express";
import { authenticateToken } from "../middleware/auth.js";
import { requirePermission } from "../middleware/permissions.js";
import { PERMISSIONS } from "../constants/permissions.js";
import { buildAvailability, buildAttendance, todayAmman, addDays } from "../utils/factoryWorkforce.js";

const router = express.Router();
const guard = [authenticateToken, requirePermission(PERMISSIONS.PRODUCTION_WORKFORCE)];
const attendanceGuard = [authenticateToken, requirePermission(PERMISSIONS.PRODUCTION_ATTENDANCE)];
const YMD = /^\d{4}-\d{2}-\d{2}$/;

function daysBetween(a, b) {
    return Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);
}

function parseRange(query, { defFrom, defTo, maxDays }) {
    const from = YMD.test(query.from || "") ? query.from : defFrom;
    const to = YMD.test(query.to || "") ? query.to : defTo;
    if (to < from) return { error: "'to' is before 'from'" };
    if (daysBetween(from, to) > maxDays) return { error: `Range too long (max ${maxDays + 1} days)` };
    return { from, to };
}

// GET /availability?from=&to= -- default today .. today+13, max 62 days.
router.get("/availability", ...guard, async (req, res) => {
    try {
        const today = todayAmman();
        const range = parseRange(req.query, { defFrom: today, defTo: addDays(today, 13), maxDays: 61 });
        if (range.error) return res.status(400).json({ success: false, message: range.error });
        res.json({ success: true, today, ...(await buildAvailability(range.from, range.to)) });
    } catch (err) {
        console.error("❌ WORKFORCE AVAILABILITY ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load workforce availability" });
    }
});

// GET /attendance?from=&to= -- ERP history, default last 30 days, max 93.
router.get("/attendance", ...attendanceGuard, async (req, res) => {
    try {
        const today = todayAmman();
        const range = parseRange(req.query, { defFrom: addDays(today, -30), defTo: addDays(today, -1), maxDays: 92 });
        if (range.error) return res.status(400).json({ success: false, message: range.error });
        res.json({ success: true, today, ...(await buildAttendance(range.from, range.to)) });
    } catch (err) {
        console.error("❌ WORKFORCE ATTENDANCE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load attendance history" });
    }
});

export default router;
