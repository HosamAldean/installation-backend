// backend/routes/hrApprovalRules.js
// Approval Rules page (2026-12-08, PERMISSIONS.HR_APPROVAL_RULES -- admin
// and hr_manager): per-employee routing exceptions and the fixed approvers
// that used to be hardcoded in utils/hrScope.js. Every change is logged in
// HrApprovalRuleLog and applied immediately via refreshApprovalRules().
import express from "express";
import { sequelizeUtf8, withSqlRetry } from "../config/db.js";
import { authenticateToken } from "../middleware/auth.js";
import { requirePermission, blockGmWrites } from "../middleware/permissions.js";
import { PERMISSIONS } from "../constants/permissions.js";
import { User } from "../models/User.js";
import { resolveEmployeeNames } from "../utils/employeeLookup.js";
import { resolveUserNames } from "../utils/userLookup.js";
import {
    refreshApprovalRules,
    currentApprovalRules,
    APPROVAL_SETTING_KEYS,
    APPROVAL_EXCEPTION_TYPES,
    SECOND_APPROVAL_SOURCE_WORK_PLACES,
    VISIT_REPORT_WORK_PLACES,
} from "../utils/hrScope.js";

const router = express.Router();
const guard = [authenticateToken, requirePermission(PERMISSIONS.HR_APPROVAL_RULES)];
const writeGuard = [...guard, blockGmWrites];

async function activeEmployee(empNo) {
    const r = await withSqlRetry("erp", (pool) => pool.request()
        .input("empNo", empNo)
        .query("SELECT TOP 1 Emp_num, Comp_num, Work_place FROM [DB].[dbo].[PayEmp] WHERE Emp_num = @empNo AND Work_status = '1'"));
    return r.recordset[0] || null;
}

async function accountStatus(empNos) {
    const users = await User.findAll({ where: { assignedEmpNo: empNos, active: true }, attributes: ["assignedEmpNo"] });
    return new Set(users.map((u) => Number(u.assignedEmpNo)));
}

async function log(action, ruleKey, empNo, oldEmpNo, note, userId) {
    await sequelizeUtf8.query(
        "INSERT INTO HrApprovalRuleLog (action, ruleKey, empNo, oldEmpNo, note, performedByUserId, createdAt) VALUES (?, ?, ?, ?, ?, ?, NOW())",
        { replacements: [action, ruleKey, empNo ?? null, oldEmpNo ?? null, note ?? null, userId ?? null] },
    );
}

// GET / -- everything the page shows.
router.get("/", ...guard, async (req, res) => {
    try {
        await refreshApprovalRules();
        const rules = currentApprovalRules();
        let exceptions = [];
        let history = [];
        let tablesReady = true;
        try {
            [exceptions] = await sequelizeUtf8.query("SELECT id, empNo, exceptionType, note, createdByUserId, createdAt FROM HrApprovalExceptions ORDER BY exceptionType, createdAt");
            [history] = await sequelizeUtf8.query("SELECT id, action, ruleKey, empNo, oldEmpNo, note, performedByUserId, createdAt FROM HrApprovalRuleLog ORDER BY id DESC LIMIT 50");
        } catch {
            tablesReady = false;
            exceptions = [
                ...rules.skip_factory_mgr.map((empNo) => ({ id: null, empNo, exceptionType: "skip_factory_mgr" })),
                ...rules.route_general_hr.map((empNo) => ({ id: null, empNo, exceptionType: "route_general_hr" })),
            ];
        }
        const settingEmpNos = APPROVAL_SETTING_KEYS.map((k) => rules[k]);
        const allEmpNos = [
            ...settingEmpNos,
            ...exceptions.map((e) => Number(e.empNo)),
            ...history.flatMap((h) => [Number(h.empNo), Number(h.oldEmpNo)]),
        ].filter((n) => Number.isInteger(n) && n > 0);
        const [names, withAccount, userNames] = await Promise.all([
            resolveEmployeeNames(allEmpNos),
            accountStatus(settingEmpNos),
            resolveUserNames([...exceptions.map((e) => e.createdByUserId), ...history.map((h) => h.performedByUserId)].filter(Boolean)),
        ]);
        res.json({
            success: true,
            tablesReady,
            settings: APPROVAL_SETTING_KEYS.map((key) => ({
                key,
                empNo: rules[key],
                employee: names[rules[key]] || null,
                hasAccount: withAccount.has(Number(rules[key])),
            })),
            exceptions: exceptions.map((e) => ({
                ...e,
                empNo: Number(e.empNo),
                employee: names[e.empNo] || null,
                createdBy: e.createdByUserId ? userNames[e.createdByUserId] || null : null,
            })),
            history: history.map((h) => ({
                ...h,
                employee: h.empNo ? names[h.empNo] || null : null,
                oldEmployee: h.oldEmpNo ? names[h.oldEmpNo] || null : null,
                performedBy: h.performedByUserId ? userNames[h.performedByUserId] || null : null,
            })),
            fixedRules: {
                factoryWorkPlaces: "Petra 6000-6999 + 8001 (Iron Production), and MIX (company 2)",
                ironProductionPrefix: "300",
                secondApprovalSourceWorkPlaces: SECOND_APPROVAL_SOURCE_WORK_PLACES,
                visitReportWorkPlaces: VISIT_REPORT_WORK_PLACES,
            },
        });
    } catch (err) {
        console.error("❌ APPROVAL RULES GET ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load approval rules" });
    }
});

// GET /employees?q= -- active employees by number or name (picker).
router.get("/employees", ...guard, async (req, res) => {
    try {
        const q = String(req.query.q || "").trim();
        if (q.length < 2) return res.json({ success: true, items: [] });
        const r = await withSqlRetry("erp", (pool) => pool.request()
            .input("q", `%${q}%`)
            .input("num", /^\d+$/.test(q) ? parseInt(q) : -1)
            .query(`
                SELECT TOP 20 e.Emp_num AS empNo, e.EmpName AS name_ar, e.EmpEngName AS name_en, t.ItemDesc AS dept, e.Comp_num AS compNo
                FROM [DB].[dbo].[PayEmp] e
                LEFT JOIN [DB].[dbo].[Pay_CompTree] t ON t.CompNo = e.Comp_num AND t.ItemID = e.Work_place
                WHERE e.Work_status = '1' AND (e.Emp_num = @num OR CAST(e.Emp_num AS VARCHAR) LIKE @q OR e.EmpName LIKE @q OR e.EmpEngName LIKE @q)
                ORDER BY CASE WHEN e.Emp_num = @num THEN 0 ELSE 1 END, e.Emp_num`));
        res.json({ success: true, items: r.recordset.map((x) => ({ ...x, name_ar: x.name_ar?.trim(), name_en: x.name_en?.trim(), dept: x.dept?.trim() })) });
    } catch (err) {
        console.error("❌ APPROVAL RULES EMPLOYEE SEARCH ERROR:", err);
        res.status(500).json({ success: false, message: "Search failed" });
    }
});

// POST /exceptions { empNo, type, note }
router.post("/exceptions", ...writeGuard, async (req, res) => {
    try {
        const empNo = parseInt(req.body?.empNo);
        const type = String(req.body?.type || "");
        const note = req.body?.note ? String(req.body.note).slice(0, 500) : null;
        if (!empNo || !APPROVAL_EXCEPTION_TYPES.includes(type)) {
            return res.status(400).json({ success: false, message: "Employee and exception type are required" });
        }
        if (!(await activeEmployee(empNo))) {
            return res.status(400).json({ success: false, message: "No active employee with this number" });
        }
        const [existing] = await sequelizeUtf8.query("SELECT id FROM HrApprovalExceptions WHERE empNo = ? AND exceptionType = ?", { replacements: [empNo, type] });
        if (existing.length) return res.status(409).json({ success: false, message: "This employee already has this exception" });
        await sequelizeUtf8.query(
            "INSERT INTO HrApprovalExceptions (empNo, exceptionType, note, createdByUserId, createdAt) VALUES (?, ?, ?, ?, NOW())",
            { replacements: [empNo, type, note, req.user.userId] },
        );
        await log("exception_added", type, empNo, null, note, req.user.userId);
        await refreshApprovalRules();
        res.json({ success: true });
    } catch (err) {
        console.error("❌ APPROVAL RULES ADD EXCEPTION ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to add exception" });
    }
});

// DELETE /exceptions/:id
router.delete("/exceptions/:id", ...writeGuard, async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const [rows] = await sequelizeUtf8.query("SELECT id, empNo, exceptionType, note FROM HrApprovalExceptions WHERE id = ?", { replacements: [id] });
        if (!rows.length) return res.status(404).json({ success: false, message: "Not found" });
        await sequelizeUtf8.query("DELETE FROM HrApprovalExceptions WHERE id = ?", { replacements: [id] });
        await log("exception_removed", rows[0].exceptionType, rows[0].empNo, null, rows[0].note, req.user.userId);
        await refreshApprovalRules();
        res.json({ success: true });
    } catch (err) {
        console.error("❌ APPROVAL RULES REMOVE EXCEPTION ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to remove exception" });
    }
});

// PUT /settings/:key { empNo }
router.put("/settings/:key", ...writeGuard, async (req, res) => {
    try {
        const key = req.params.key;
        const empNo = parseInt(req.body?.empNo);
        if (!APPROVAL_SETTING_KEYS.includes(key) || !empNo) {
            return res.status(400).json({ success: false, message: "Invalid setting or employee" });
        }
        if (!(await activeEmployee(empNo))) {
            return res.status(400).json({ success: false, message: "No active employee with this number" });
        }
        const old = currentApprovalRules()[key];
        if (old === empNo) return res.json({ success: true, unchanged: true });
        await sequelizeUtf8.query(
            "INSERT INTO HrApprovalSettings (settingKey, empNo, updatedByUserId, updatedAt) VALUES (?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE empNo = VALUES(empNo), updatedByUserId = VALUES(updatedByUserId), updatedAt = NOW()",
            { replacements: [key, empNo, req.user.userId] },
        );
        await log("approver_changed", key, empNo, old, null, req.user.userId);
        await refreshApprovalRules();
        res.json({ success: true });
    } catch (err) {
        console.error("❌ APPROVAL RULES SETTING ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to update approver" });
    }
});

export default router;
