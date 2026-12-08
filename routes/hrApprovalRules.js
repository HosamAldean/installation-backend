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
    CUSTOM_RULE_REQUEST_TYPES,
    CUSTOM_RULE_APPROVER_TYPES,
    parseCustomRule,
    matchCustomRule,
    resolveSecondApprover,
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

// ============================================================
// Custom approval rules (HrApprovalCustomRules -- see utils/hrScope.js).
// ============================================================
const listStr = (arr) => (arr.length ? arr.join(",") : null);

// Validates the body -> { values } or { error }.
async function readRuleBody(body) {
    const nums = (v) => [...new Set((Array.isArray(v) ? v : String(v || "").split(",")).map((x) => parseInt(x)).filter((n) => Number.isInteger(n) && n > 0))];
    const name = String(body?.name || "").trim().slice(0, 150);
    if (!name) return { error: "Rule name is required" };
    const requestTypes = (Array.isArray(body?.requestTypes) ? body.requestTypes : []).filter((t) => CUSTOM_RULE_REQUEST_TYPES.includes(t));
    const compNos = nums(body?.compNos);
    const workPlaces = nums(body?.workPlaces);
    const empNos = nums(body?.empNos);
    const approvedByWorkPlaces = nums(body?.approvedByWorkPlaces);
    const leaveKind = body?.leaveKind === "leave" || body?.leaveKind === "departure" ? body.leaveKind : null;
    const minLeaveDays = parseInt(body?.minLeaveDays) > 0 ? parseInt(body.minLeaveDays) : null;
    const approverType = String(body?.approverType || "");
    const approverEmpNo = approverType === "employee" ? parseInt(body?.approverEmpNo) || null : null;
    const sortOrder = Number.isInteger(parseInt(body?.sortOrder)) ? parseInt(body.sortOrder) : 100;
    const note = body?.note ? String(body.note).slice(0, 500) : null;
    if (!CUSTOM_RULE_APPROVER_TYPES.includes(approverType)) return { error: "Choose who approves" };
    if (approverType === "employee") {
        if (!approverEmpNo) return { error: "Choose the approving employee" };
        if (!(await activeEmployee(approverEmpNo))) return { error: "No active employee with this number" };
    }
    if ((leaveKind || minLeaveDays) && requestTypes.length && !requestTypes.includes("leave")) {
        return { error: "Leave kind / minimum days only apply to leave requests -- add Leave to the request types" };
    }
    if (minLeaveDays && leaveKind === "departure") return { error: "Minimum days doesn't apply to departures" };
    if (!requestTypes.length && !compNos.length && !workPlaces.length && !empNos.length && !approvedByWorkPlaces.length && !leaveKind && !minLeaveDays) {
        return { error: "Add at least one condition -- a rule with none would change every request" };
    }
    return {
        values: {
            name, active: body?.active === false ? 0 : 1, sortOrder,
            requestTypes: listStr(requestTypes), compNos: listStr(compNos), workPlaces: listStr(workPlaces),
            empNos: listStr(empNos), approvedByWorkPlaces: listStr(approvedByWorkPlaces),
            leaveKind, minLeaveDays, approverType, approverEmpNo, note,
        },
    };
}

// GET /custom-rules -- all rules (inactive too) + names + how often used.
router.get("/custom-rules", ...guard, async (req, res) => {
    try {
        let rows = [];
        let usage = [];
        try {
            [rows] = await sequelizeUtf8.query("SELECT * FROM HrApprovalCustomRules ORDER BY sortOrder, id");
            [usage] = await sequelizeUtf8.query("SELECT ruleId, COUNT(*) AS n, MAX(createdAt) AS lastUsed FROM HrRequestApprovers GROUP BY ruleId");
        } catch {
            return res.json({ success: true, tablesReady: false, rules: [] });
        }
        const rules = rows.map((r) => ({ ...parseCustomRule(r), createdByUserId: r.createdByUserId, createdAt: r.createdAt, updatedAt: r.updatedAt }));
        const used = new Map(usage.map((u) => [Number(u.ruleId), { count: Number(u.n), lastUsed: u.lastUsed }]));
        const [names, userNames] = await Promise.all([
            resolveEmployeeNames(rules.flatMap((r) => [r.approverEmpNo, ...r.empNos]).filter(Boolean)),
            resolveUserNames(rules.map((r) => r.createdByUserId).filter(Boolean)),
        ]);
        res.json({
            success: true,
            tablesReady: true,
            rules: rules.map((r) => ({
                ...r,
                approver: r.approverEmpNo ? names[r.approverEmpNo] || null : null,
                employees: r.empNos.map((n) => ({ empNo: n, employee: names[n] || null })),
                createdBy: r.createdByUserId ? userNames[r.createdByUserId] || null : null,
                usedCount: used.get(r.id)?.count || 0,
                lastUsed: used.get(r.id)?.lastUsed || null,
            })),
        });
    } catch (err) {
        console.error("❌ CUSTOM RULES LIST ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load custom rules" });
    }
});

// GET /work-places -- companies and work places that have active staff.
router.get("/work-places", ...guard, async (req, res) => {
    try {
        const r = await withSqlRetry("erp", (pool) => pool.request().query(`
            SELECT e.Comp_num AS compNo, e.Work_place AS workPlace, MAX(t.ItemDesc) AS name, COUNT(*) AS staff
            FROM [DB].[dbo].[PayEmp] e
            LEFT JOIN [DB].[dbo].[Pay_CompTree] t ON t.CompNo = e.Comp_num AND t.ItemID = e.Work_place
            WHERE e.Work_status = '1'
            GROUP BY e.Comp_num, e.Work_place
            ORDER BY e.Comp_num, e.Work_place`));
        res.json({ success: true, items: r.recordset.map((x) => ({ compNo: Number(x.compNo), workPlace: Number(x.workPlace), name: x.name?.trim() || null, staff: Number(x.staff) })) });
    } catch (err) {
        console.error("❌ WORK PLACES ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load work places" });
    }
});

// POST /custom-rules
router.post("/custom-rules", ...writeGuard, async (req, res) => {
    try {
        const { values, error } = await readRuleBody(req.body);
        if (error) return res.status(400).json({ success: false, message: error });
        const cols = Object.keys(values);
        const [id] = await sequelizeUtf8.query(
            `INSERT INTO HrApprovalCustomRules (${cols.join(", ")}, createdByUserId, createdAt, updatedByUserId, updatedAt) VALUES (${cols.map(() => "?").join(", ")}, ?, NOW(), ?, NOW())`,
            { replacements: [...Object.values(values), req.user.userId, req.user.userId] },
        );
        await log("custom_rule_added", `custom:${id}`, values.approverEmpNo, null, values.name, req.user.userId);
        await refreshApprovalRules();
        res.json({ success: true, id });
    } catch (err) {
        console.error("❌ CUSTOM RULE ADD ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to add rule" });
    }
});

// PUT /custom-rules/:id -- full edit, or { active } alone to switch on/off.
router.put("/custom-rules/:id", ...writeGuard, async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const [rows] = await sequelizeUtf8.query("SELECT * FROM HrApprovalCustomRules WHERE id = ?", { replacements: [id] });
        if (!rows.length) return res.status(404).json({ success: false, message: "Not found" });
        const old = rows[0];
        if (Object.keys(req.body || {}).length === 1 && "active" in req.body) {
            const active = req.body.active ? 1 : 0;
            await sequelizeUtf8.query("UPDATE HrApprovalCustomRules SET active = ?, updatedByUserId = ?, updatedAt = NOW() WHERE id = ?", { replacements: [active, req.user.userId, id] });
            await log(active ? "custom_rule_on" : "custom_rule_off", `custom:${id}`, old.approverEmpNo, null, old.name, req.user.userId);
        } else {
            const { values, error } = await readRuleBody(req.body);
            if (error) return res.status(400).json({ success: false, message: error });
            const cols = Object.keys(values);
            await sequelizeUtf8.query(
                `UPDATE HrApprovalCustomRules SET ${cols.map((c) => `${c} = ?`).join(", ")}, updatedByUserId = ?, updatedAt = NOW() WHERE id = ?`,
                { replacements: [...Object.values(values), req.user.userId, id] },
            );
            await log("custom_rule_changed", `custom:${id}`, values.approverEmpNo, old.approverEmpNo, values.name, req.user.userId);
        }
        await refreshApprovalRules();
        res.json({ success: true });
    } catch (err) {
        console.error("❌ CUSTOM RULE UPDATE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to update rule" });
    }
});

// DELETE /custom-rules/:id -- requests already waiting on this rule's
// approver keep waiting on them (HrRequestApprovers is not touched).
router.delete("/custom-rules/:id", ...writeGuard, async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const [rows] = await sequelizeUtf8.query("SELECT id, name, approverEmpNo FROM HrApprovalCustomRules WHERE id = ?", { replacements: [id] });
        if (!rows.length) return res.status(404).json({ success: false, message: "Not found" });
        await sequelizeUtf8.query("DELETE FROM HrApprovalCustomRules WHERE id = ?", { replacements: [id] });
        await log("custom_rule_removed", `custom:${id}`, rows[0].approverEmpNo, null, rows[0].name, req.user.userId);
        await refreshApprovalRules();
        res.json({ success: true });
    } catch (err) {
        console.error("❌ CUSTOM RULE DELETE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to delete rule" });
    }
});

// POST /preview { empNo, type, managerEmpNo?, kind?, fromDate?, toDate?, rule? }
// Who would give the second approval for this employee (all rules, built-in
// included). managerEmpNo defaults to the ERP Supervisor_No. With rule (an
// unsaved form), tests that rule alone instead of the saved ones.
router.post("/preview", ...guard, async (req, res) => {
    try {
        const empNo = parseInt(req.body?.empNo);
        const type = String(req.body?.type || "");
        if (!empNo || !CUSTOM_RULE_REQUEST_TYPES.includes(type)) return res.status(400).json({ success: false, message: "Employee and request type are required" });
        const emp = await withSqlRetry("erp", (pool) => pool.request().input("e", empNo)
            .query("SELECT TOP 1 Emp_num, Supervisor_No FROM [DB].[dbo].[PayEmp] WHERE Emp_num = @e AND Work_status = '1'"));
        if (!emp.recordset.length) return res.status(400).json({ success: false, message: "No active employee with this number" });
        const managerEmpNo = parseInt(req.body?.managerEmpNo) || parseInt(emp.recordset[0].Supervisor_No) || null;
        const request = type === "leave"
            ? { kind: req.body?.kind === "departure" ? "departure" : "leave", fromDate: req.body?.fromDate || null, toDate: req.body?.toDate || null }
            : null;
        let result;
        let ruleName = null;
        if (req.body?.rule) {
            const { values, error } = await readRuleBody(req.body.rule);
            if (error) return res.status(400).json({ success: false, message: error });
            const m = await matchCustomRule(type, empNo, managerEmpNo, request, [parseCustomRule({ id: 0, ...values })]);
            result = m ? { matched: true, empNo: m.empNo } : { matched: false, empNo: null };
        } else {
            const m = await matchCustomRule(type, empNo, managerEmpNo, request).catch(() => null);
            const r = await resolveSecondApprover(empNo, managerEmpNo, type, request);
            ruleName = m ? m.rule.name : null;
            result = { matched: !!m, empNo: r.empNo };
        }
        const names = await resolveEmployeeNames([empNo, managerEmpNo, result.empNo].filter(Boolean));
        res.json({
            success: true,
            employee: names[empNo] || null,
            managerEmpNo,
            manager: managerEmpNo ? names[managerEmpNo] || null : null,
            customRule: ruleName,
            matched: result.matched,
            secondApproverEmpNo: result.empNo,
            secondApprover: result.empNo ? names[result.empNo] || null : null,
        });
    } catch (err) {
        console.error("❌ APPROVAL PREVIEW ERROR:", err);
        res.status(500).json({ success: false, message: "Preview failed" });
    }
});

export default router;
