// backend/routes/hrEmployees.js
// Employee Details page (ملف الموظف) + monthly salary advance list
// (كشف السلف) + its reports. Replaces HR's Excel workbook sheets
// Employees_Master (group), Advances_Loan_Flags, the 7 monthly group sheets
// and "Dashboard السلف".
//
// Data sources:
//   - ERP (SQL Server), READ-ONLY: name, company, department, job, hire date,
//     work status, salary bank (PayEmp / Pay_Job / Pay_BankTransfer / Banks)
//     and this month's MD (cash advance) deductions (Pay_AlddTrans).
//   - App tables (MySQL, sequelizeUtf8): HrEmployeeProfiles (group, advance
//     limit, external bank loan) and HrMonthlyAdvances (the monthly list).
// Nothing here ever writes to the ERP. Salary and IBAN are deliberately not
// read at all.
import express from "express";
import { Op } from "sequelize";
import { withSqlRetry } from "../config/db.js";
import { authenticateToken } from "../middleware/auth.js";
import { requirePermission, requireAnyPermission, blockGmWrites } from "../middleware/permissions.js";
import { PERMISSIONS } from "../constants/permissions.js";
import { HrEmployeeProfile } from "../models/HrEmployeeProfile.js";
import { HrMonthlyAdvance } from "../models/HrMonthlyAdvance.js";
import { HrAdvanceMonth } from "../models/HrAdvanceMonth.js";
import { HrAdvanceRequestSetting } from "../models/HrAdvanceRequestSetting.js";
import { User } from "../models/User.js";
import {
    HR_ADVANCE_GROUPS,
    SAFWA_LOAN_LIMIT,
    DEFAULT_ADVANCE_LIMIT,
    MAX_ADVANCE_LIMIT,
    isSafwaBank,
    safwaCapApplies,
    effectiveLimit,
    isValidMonth,
    previousMonth,
    monthRange,
    roundMoney,
} from "../utils/hrAdvanceRules.js";

const router = express.Router();
const VIEW = requirePermission(PERMISSIONS.HR_EMPLOYEE_PROFILES);
const EDIT = requirePermission(PERMISSIONS.HR_EMPLOYEE_PROFILES_EDIT);
// Salary advance page: one key per tab (HR and accounting get what they need).
const ADV_SHEET = requirePermission(PERMISSIONS.HR_ADVANCES_SHEET);
const ADV_DASHBOARD = requirePermission(PERMISSIONS.HR_ADVANCES_DASHBOARD);
const ADV_LOANS = requirePermission(PERMISSIONS.HR_ADVANCES_LOANS);
const ADV_RULES = requirePermission(PERMISSIONS.HR_ADVANCES_RULES);
const ADV_ERP = requirePermission(PERMISSIONS.HR_ADVANCES_ERP);
const ADV_EDIT = requirePermission(PERMISSIONS.HR_ADVANCES_EDIT);
const ADV_APPROVE = requirePermission(PERMISSIONS.HR_ADVANCES_APPROVE);
// The approval state is visible to anyone who can open any tab of the page.
const ADV_ANY = requireAnyPermission(
    PERMISSIONS.HR_ADVANCES_SHEET, PERMISSIONS.HR_ADVANCES_DASHBOARD, PERMISSIONS.HR_ADVANCES_LOANS,
    PERMISSIONS.HR_ADVANCES_RULES, PERMISSIONS.HR_ADVANCES_ERP, PERMISSIONS.HR_ADVANCES_APPROVE,
);

// ------------------------------------------------------------------
// ERP helpers (read-only)
// ------------------------------------------------------------------

// PayEmp.WPlaceDesc = org levels separated by runs of 2+ spaces, most
// specific last (see utils/employeeLookup.js). The last level is the
// department HR uses in its sheets.
function lastOrgLevel(wPlaceDesc) {
    if (!wPlaceDesc) return null;
    const levels = String(wPlaceDesc).split(/\s{2,}/).map((s) => s.trim()).filter(Boolean);
    return levels.at(-1) ?? null;
}

const ERP_CACHE_MS = 60 * 1000;
let erpCache = { at: 0, rows: null };

// Every ERP employee (active and not), keyed by empNo. Active Emp_num is
// unique across companies (verified live 2026-12-01); for the 3 historic
// duplicates the active row wins.
async function loadErpEmployees({ fresh = false } = {}) {
    if (!fresh && erpCache.rows && Date.now() - erpCache.at < ERP_CACHE_MS) return erpCache.rows;
    const result = await withSqlRetry("erp", (pool) => pool.request().query(`
        SELECT e.Comp_num, e.Emp_num, e.EmpName, e.EmpEngName, e.Work_status, e.Apt_Date,
               e.Work_place, e.WPlaceDesc, j.job_Desc, b.Bank_code, bk.BnkDesc
        FROM dbo.PayEmp e
        LEFT JOIN dbo.Pay_Job j ON e.Job_code = j.job_code AND j.Comp_num = e.Comp_num
        LEFT JOIN dbo.Pay_BankTransfer b ON b.CompNo = e.Comp_num AND b.EmpNo = e.Emp_num
        LEFT JOIN dbo.Banks bk ON bk.BnkNo = b.Bank_code
    `));
    const map = new Map();
    for (const r of result.recordset) {
        const empNo = Number(r.Emp_num);
        const active = r.Work_status === true || r.Work_status === 1 || r.Work_status === "1";
        const prev = map.get(empNo);
        if (prev && prev.erpActive && !active) continue;
        map.set(empNo, {
            empNo,
            compNum: Number(r.Comp_num),
            nameAr: r.EmpName ? String(r.EmpName).trim() : null,
            nameEn: r.EmpEngName ? String(r.EmpEngName).trim() : null,
            erpActive: active,
            hireDate: r.Apt_Date || null,
            workPlace: r.Work_place ?? null,
            department: lastOrgLevel(r.WPlaceDesc),
            job: r.job_Desc ? String(r.job_Desc).trim() : null,
            salaryBank: r.BnkDesc ? String(r.BnkDesc).trim() : null,
        });
    }
    erpCache = { at: Date.now(), rows: map };
    return map;
}

// MD (cash advance) deductions per empNo for one month. The ERP only keeps
// the current payroll month in Pay_AlddTrans, so older months come back
// empty -- callers report that as "ERP data not available".
async function loadErpMd(month) {
    const { from, to } = monthRange(month);
    const result = await withSqlRetry("erp", (pool) => pool.request()
        .input("from", from)
        .input("to", to)
        .query(`
            SELECT EmpNo, SUM(Aldd_amount) AS amount
            FROM dbo.Pay_AlddTrans
            WHERE Aldd_code = 'MD' AND Aldd_start_date >= @from AND Aldd_start_date < @to
            GROUP BY EmpNo
        `));
    const map = new Map();
    for (const r of result.recordset) map.set(Number(r.EmpNo), roundMoney(r.amount));
    return map;
}

// ------------------------------------------------------------------
// Shaping
// ------------------------------------------------------------------

function profileFields(p) {
    if (!p) {
        return {
            hasProfile: false,
            groupName: null,
            advanceLimit: DEFAULT_ADVANCE_LIMIT,
            loanActive: false,
            loanBank: null,
            loanNote: null,
            loanInAdvanceList: true,
            notes: null,
            safwaCap: false,
            effectiveLimit: DEFAULT_ADVANCE_LIMIT,
            profileUpdatedAt: null,
        };
    }
    return {
        hasProfile: true,
        groupName: p.groupName,
        advanceLimit: roundMoney(p.advanceLimit),
        loanActive: !!p.loanActive,
        loanBank: p.loanBank,
        loanNote: p.loanNote,
        loanInAdvanceList: p.loanInAdvanceList !== false,
        notes: p.notes,
        safwaCap: safwaCapApplies(p),
        effectiveLimit: effectiveLimit(p),
        profileUpdatedAt: p.updatedAt,
    };
}

function employeeRow(erp, profile) {
    if (erp) {
        return {
            empNo: erp.empNo,
            inErp: true,
            compNum: erp.compNum,
            name: erp.nameAr || erp.nameEn || null,
            nameEn: erp.nameEn,
            active: erp.erpActive,
            hireDate: erp.hireDate,
            department: erp.department,
            job: erp.job,
            salaryBank: erp.salaryBank,
            ...profileFields(profile),
        };
    }
    return {
        empNo: profile.empNo,
        inErp: false,
        compNum: null,
        name: profile.manualName,
        nameEn: null,
        active: profile.manualActive !== false,
        hireDate: null,
        department: profile.manualDepartment,
        job: null,
        salaryBank: null,
        ...profileFields(profile),
    };
}

// All employees the HR pages show: every active ERP employee, plus anyone
// with a profile (manual employees, and ERP employees who have since left
// so their history stays visible).
async function loadAllEmployees() {
    const [erp, profiles] = await Promise.all([loadErpEmployees(), HrEmployeeProfile.findAll()]);
    const byEmp = new Map(profiles.map((p) => [p.empNo, p]));
    const rows = [];
    for (const e of erp.values()) {
        const p = byEmp.get(e.empNo);
        if (e.erpActive || p) rows.push(employeeRow(e, p));
    }
    for (const p of profiles) {
        if (!erp.has(p.empNo)) rows.push(employeeRow(null, p));
    }
    rows.sort((a, b) => a.empNo - b.empNo);
    return rows;
}

function parseEmpNo(v) {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
}

function cleanStr(v, max) {
    if (v === undefined) return undefined;
    if (v === null) return null;
    const s = String(v).trim();
    return s ? s.slice(0, max) : null;
}

// Validates + normalises the editable profile fields. Returns { values } or
// { error }.
function validateProfileInput(body, existing) {
    const values = {};
    if (body.groupName !== undefined) {
        const g = cleanStr(body.groupName, 50);
        if (g !== null && !HR_ADVANCE_GROUPS.includes(g)) return { error: "Unknown group" };
        values.groupName = g;
    }
    if (body.advanceLimit !== undefined) {
        const n = Number(body.advanceLimit);
        if (!Number.isFinite(n) || n < 0 || n > MAX_ADVANCE_LIMIT) return { error: `Advance limit must be 0-${MAX_ADVANCE_LIMIT}` };
        values.advanceLimit = roundMoney(n);
    }
    if (body.loanActive !== undefined) values.loanActive = !!body.loanActive;
    if (body.loanInAdvanceList !== undefined) values.loanInAdvanceList = !!body.loanInAdvanceList;
    const loanBank = cleanStr(body.loanBank, 100);
    if (loanBank !== undefined) values.loanBank = loanBank;
    const loanNote = cleanStr(body.loanNote, 255);
    if (loanNote !== undefined) values.loanNote = loanNote;
    if (body.notes !== undefined) values.notes = body.notes === null ? null : String(body.notes).slice(0, 4000);

    // HR rule: Safwa loan => limit can't go above SAFWA_LOAN_LIMIT.
    const merged = { ...(existing ? existing.get({ plain: true }) : { advanceLimit: DEFAULT_ADVANCE_LIMIT, loanInAdvanceList: true }), ...values };
    if (safwaCapApplies(merged) && Number(merged.advanceLimit) > SAFWA_LOAN_LIMIT) {
        return { error: `Employees with an active Safwa Islamic Bank loan can't have a limit above ${SAFWA_LOAN_LIMIT} JOD`, code: "safwa_cap" };
    }
    return { values };
}

// ------------------------------------------------------------------
// Employees
// ------------------------------------------------------------------

router.get("/meta", authenticateToken, VIEW, (req, res) => {
    res.json({
        success: true,
        groups: HR_ADVANCE_GROUPS,
        safwaLoanLimit: SAFWA_LOAN_LIMIT,
        defaultAdvanceLimit: DEFAULT_ADVANCE_LIMIT,
        maxAdvanceLimit: MAX_ADVANCE_LIMIT,
    });
});

router.get("/", authenticateToken, VIEW, async (req, res) => {
    try {
        const rows = await loadAllEmployees();
        res.json({ success: true, employees: rows });
    } catch (err) {
        console.error("❌ HR EMPLOYEES LIST ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load employees" });
    }
});

// Add someone who is not on the ERP payroll (buses, security).
router.post("/manual", authenticateToken, EDIT, blockGmWrites, async (req, res) => {
    try {
        const empNo = parseEmpNo(req.body?.empNo);
        const name = cleanStr(req.body?.name, 150);
        if (!empNo || !name) return res.status(400).json({ success: false, message: "Employee number and name are required" });
        const erp = await loadErpEmployees({ fresh: true });
        if (erp.has(empNo)) return res.status(409).json({ success: false, message: "This employee number exists in the ERP; edit that employee instead" });
        if (await HrEmployeeProfile.findOne({ where: { empNo } })) return res.status(409).json({ success: false, message: "This employee number already exists" });
        const { values, error } = validateProfileInput(req.body || {}, null);
        if (error) return res.status(400).json({ success: false, message: error });
        const p = await HrEmployeeProfile.create({
            advanceLimit: DEFAULT_ADVANCE_LIMIT,
            ...values,
            empNo,
            inErp: false,
            manualName: name,
            manualDepartment: cleanStr(req.body?.department, 150) ?? null,
            manualActive: true,
            updatedByUserId: req.user.userId ?? null,
        });
        res.json({ success: true, employee: employeeRow(null, p) });
    } catch (err) {
        console.error("❌ HR EMPLOYEE MANUAL ADD ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to add employee" });
    }
});

router.get("/:empNo", authenticateToken, VIEW, async (req, res) => {
    const empNo = parseEmpNo(req.params.empNo);
    if (!empNo) return res.status(400).json({ success: false, message: "Invalid employee number" });
    try {
        const [erp, profile] = await Promise.all([loadErpEmployees(), HrEmployeeProfile.findOne({ where: { empNo } })]);
        const e = erp.get(empNo);
        if (!e && !profile) return res.status(404).json({ success: false, message: "Employee not found" });
        const advances = await HrMonthlyAdvance.findAll({ where: { empNo }, order: [["month", "DESC"]], limit: 24 });
        let erpMdThisMonth = null;
        if (e) {
            const now = new Date();
            const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
            const md = await loadErpMd(month);
            erpMdThisMonth = { month, amount: md.get(empNo) ?? 0 };
        }
        res.json({
            success: true,
            employee: employeeRow(e || null, profile),
            advances: advances.map((a) => ({ month: a.month, amount: roundMoney(a.amount), groupName: a.groupName, note: a.note, updatedAt: a.updatedAt })),
            erpMdThisMonth,
        });
    } catch (err) {
        console.error("❌ HR EMPLOYEE DETAIL ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load employee" });
    }
});

router.put("/:empNo/profile", authenticateToken, EDIT, blockGmWrites, async (req, res) => {
    const empNo = parseEmpNo(req.params.empNo);
    if (!empNo) return res.status(400).json({ success: false, message: "Invalid employee number" });
    try {
        const erp = await loadErpEmployees();
        const e = erp.get(empNo);
        let profile = await HrEmployeeProfile.findOne({ where: { empNo } });
        if (!e && !profile) return res.status(404).json({ success: false, message: "Employee not found" });
        const { values, error, code } = validateProfileInput(req.body || {}, profile);
        if (error) return res.status(400).json({ success: false, message: error, code });
        if (profile && !profile.inErp) {
            const name = cleanStr(req.body?.name, 150);
            if (name) values.manualName = name;
            const dept = cleanStr(req.body?.department, 150);
            if (dept !== undefined) values.manualDepartment = dept;
            if (req.body?.active !== undefined) values.manualActive = !!req.body.active;
        }
        values.updatedByUserId = req.user.userId ?? null;
        if (profile) await profile.update(values);
        else profile = await HrEmployeeProfile.create({ advanceLimit: DEFAULT_ADVANCE_LIMIT, ...values, empNo, inErp: true });
        res.json({ success: true, employee: employeeRow(e || null, profile) });
    } catch (err) {
        console.error("❌ HR EMPLOYEE PROFILE SAVE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save" });
    }
});

// ------------------------------------------------------------------
// Monthly advance list (كشف السلف)
// ------------------------------------------------------------------

// Who belongs on a month's list: active employees with a group, plus anyone
// who already has a saved row for that month (so a past list never loses
// people who later left or changed group).
async function buildMonthRows(month) {
    const [employees, saved, erpMd] = await Promise.all([
        loadAllEmployees(),
        HrMonthlyAdvance.findAll({ where: { month } }),
        loadErpMd(month),
    ]);
    const savedBy = new Map(saved.map((s) => [s.empNo, s]));
    const rows = [];
    for (const e of employees) {
        const s = savedBy.get(e.empNo);
        if (!s && !(e.active && e.groupName)) continue;
        const amount = s ? roundMoney(s.amount) : 0;
        rows.push({
            empNo: e.empNo,
            name: e.name,
            inErp: e.inErp,
            compNum: e.compNum,
            active: e.active,
            department: e.department,
            groupName: s?.groupName || e.groupName,
            amount,
            saved: !!s,
            note: s?.note ?? null,
            effectiveLimit: e.effectiveLimit,
            safwaCap: e.safwaCap,
            loanActive: e.loanActive,
            loanBank: e.loanBank,
            overLimit: amount > e.effectiveLimit,
            erpAmount: e.inErp ? (erpMd.get(e.empNo) ?? 0) : null,
        });
    }
    const groupOrder = (g) => { const i = HR_ADVANCE_GROUPS.indexOf(g); return i === -1 ? 99 : i; };
    rows.sort((a, b) => groupOrder(a.groupName) - groupOrder(b.groupName) || a.empNo - b.empNo);
    return { rows, erpAvailable: erpMd.size > 0 };
}

// ------------------------------------------------------------------
// Month approval: approved = the list is locked for everyone (accounting
// works from it); reopen unlocks it for HR again. Every action is kept in
// the history column.
// ------------------------------------------------------------------
async function loadMonthStatus(month, options = {}) {
    return HrAdvanceMonth.findOne({ where: { month }, ...options });
}

function parseHistory(row) {
    try { return JSON.parse(row?.history || "[]"); } catch { return []; }
}

function statusJson(row) {
    if (!row) return { status: "open", approvedByName: null, approvedAt: null, approvedTotal: null, approvedCount: null, reopenedByName: null, reopenedAt: null, history: [] };
    return {
        status: row.status,
        approvedByName: row.approvedByName,
        approvedAt: row.approvedAt,
        approvedTotal: row.approvedTotal == null ? null : roundMoney(row.approvedTotal),
        approvedCount: row.approvedCount,
        reopenedByName: row.reopenedByName,
        reopenedAt: row.reopenedAt,
        history: parseHistory(row),
    };
}

async function currentUsername(userId) {
    if (!userId) return null;
    const u = await User.findByPk(userId, { attributes: ["username"] });
    return u?.username ?? null;
}

router.get("/advances/status", authenticateToken, ADV_ANY, async (req, res) => {
    const month = String(req.query.month || "");
    if (!isValidMonth(month)) return res.status(400).json({ success: false, message: "month must be YYYY-MM" });
    try {
        res.json({ success: true, month, ...statusJson(await loadMonthStatus(month)) });
    } catch (err) {
        console.error("❌ HR ADVANCES STATUS ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load the month status" });
    }
});

async function setMonthStatus(req, res, action) {
    const month = String(req.query.month || req.body?.month || "");
    if (!isValidMonth(month)) return res.status(400).json({ success: false, message: "month must be YYYY-MM" });
    try {
        const userId = req.user.userId ?? null;
        const username = await currentUsername(userId);
        const now = new Date();
        let result = null;
        await HrAdvanceMonth.sequelize.transaction(async (t) => {
            let row = await loadMonthStatus(month, { transaction: t, lock: t.LOCK.UPDATE });
            const history = parseHistory(row);
            if (action === "approve") {
                if (row?.status === "approved") { result = { code: 409, message: "This month is already approved", errCode: "already_approved" }; return; }
                const saved = await HrMonthlyAdvance.findAll({ where: { month }, transaction: t });
                if (saved.length === 0) { result = { code: 400, message: "Save the list before approving it", errCode: "not_saved" }; return; }
                const withAdv = saved.filter((r) => Number(r.amount) > 0);
                const total = roundMoney(withAdv.reduce((s, r) => s + Number(r.amount), 0));
                history.push({ action, userId, username, at: now.toISOString(), total, count: withAdv.length });
                const fields = { status: "approved", approvedByUserId: userId, approvedByName: username, approvedAt: now, approvedTotal: total, approvedCount: withAdv.length, history: JSON.stringify(history) };
                if (row) await row.update(fields, { transaction: t });
                else row = await HrAdvanceMonth.create({ month, ...fields }, { transaction: t });
            } else {
                if (!row || row.status !== "approved") { result = { code: 409, message: "This month is not approved", errCode: "not_approved" }; return; }
                history.push({ action, userId, username, at: now.toISOString() });
                await row.update({ status: "open", reopenedByUserId: userId, reopenedByName: username, reopenedAt: now, history: JSON.stringify(history) }, { transaction: t });
            }
            result = { row };
        });
        if (result?.code) return res.status(result.code).json({ success: false, message: result.message, code: result.errCode });
        res.json({ success: true, month, ...statusJson(result.row) });
    } catch (err) {
        console.error(`❌ HR ADVANCES ${action.toUpperCase()} ERROR:`, err);
        res.status(500).json({ success: false, message: "Failed to update the month status" });
    }
}

router.post("/advances/month/approve", authenticateToken, ADV_APPROVE, blockGmWrites, (req, res) => setMonthStatus(req, res, "approve"));
router.post("/advances/month/reopen", authenticateToken, ADV_APPROVE, blockGmWrites, (req, res) => setMonthStatus(req, res, "reopen"));

router.get("/advances/month", authenticateToken, ADV_SHEET, async (req, res) => {
    const month = String(req.query.month || "");
    if (!isValidMonth(month)) return res.status(400).json({ success: false, message: "month must be YYYY-MM" });
    try {
        const [{ rows, erpAvailable }, statusRow] = await Promise.all([buildMonthRows(month), loadMonthStatus(month)]);
        res.json({ success: true, month, groups: HR_ADVANCE_GROUPS, rows, erpAvailable, monthStatus: statusJson(statusRow) });
    } catch (err) {
        console.error("❌ HR ADVANCES MONTH ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load the advance list" });
    }
});

// Bulk save amounts for a month: body { rows: [{ empNo, amount, note? }] }.
// All-or-nothing: any amount above the employee's limit rejects the save
// and lists the offenders.
router.put("/advances/month", authenticateToken, ADV_EDIT, blockGmWrites, async (req, res) => {
    const month = String(req.query.month || req.body?.month || "");
    if (!isValidMonth(month)) return res.status(400).json({ success: false, message: "month must be YYYY-MM" });
    const input = Array.isArray(req.body?.rows) ? req.body.rows : null;
    if (!input || input.length === 0) return res.status(400).json({ success: false, message: "No rows to save" });
    if (input.length > 2000) return res.status(400).json({ success: false, message: "Too many rows" });
    try {
        if ((await loadMonthStatus(month))?.status === "approved") return res.status(409).json({ success: false, message: "This month is approved and locked. Reopen it to edit.", code: "month_approved" });
        const employees = await loadAllEmployees();
        const byEmp = new Map(employees.map((e) => [e.empNo, e]));
        const errors = [];
        const clean = [];
        for (const r of input) {
            const empNo = parseEmpNo(r?.empNo);
            const amount = Number(r?.amount);
            const e = empNo ? byEmp.get(empNo) : null;
            if (!e) { errors.push({ empNo: r?.empNo ?? null, message: "Unknown employee" }); continue; }
            if (!Number.isFinite(amount) || amount < 0) { errors.push({ empNo, message: "Invalid amount" }); continue; }
            if (amount > e.effectiveLimit) {
                errors.push({ empNo, name: e.name, amount, limit: e.effectiveLimit, safwaCap: e.safwaCap, message: e.safwaCap ? `Safwa loan: max ${SAFWA_LOAN_LIMIT} JOD` : `Above limit (${e.effectiveLimit} JOD)` });
                continue;
            }
            clean.push({ empNo, amount: roundMoney(amount), note: cleanStr(r?.note, 255) ?? null, groupName: e.groupName });
        }
        if (errors.length) return res.status(400).json({ success: false, message: "Some amounts are not allowed", errors });

        const existing = await HrMonthlyAdvance.findAll({ where: { month, empNo: { [Op.in]: clean.map((c) => c.empNo) } } });
        const existingBy = new Map(existing.map((x) => [x.empNo, x]));
        const userId = req.user.userId ?? null;
        let created = 0, updated = 0;
        let lockedMeanwhile = false;
        await HrMonthlyAdvance.sequelize.transaction(async (t) => {
            // Re-check inside the transaction: it may have been approved meanwhile.
            if ((await loadMonthStatus(month, { transaction: t, lock: t.LOCK.UPDATE }))?.status === "approved") { lockedMeanwhile = true; return; }
            for (const c of clean) {
                const x = existingBy.get(c.empNo);
                if (x) {
                    if (roundMoney(x.amount) !== c.amount || (x.note ?? null) !== c.note) {
                        await x.update({ amount: c.amount, note: c.note, updatedByUserId: userId }, { transaction: t });
                        updated++;
                    }
                } else {
                    await HrMonthlyAdvance.create({ month, empNo: c.empNo, groupName: c.groupName, amount: c.amount, note: c.note, updatedByUserId: userId }, { transaction: t });
                    created++;
                }
            }
        });
        if (lockedMeanwhile) return res.status(409).json({ success: false, message: "This month is approved and locked. Reopen it to edit.", code: "month_approved" });
        res.json({ success: true, created, updated });
    } catch (err) {
        console.error("❌ HR ADVANCES SAVE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save the advance list" });
    }
});

// Dashboard السلف: per group, this month vs last month.
router.get("/advances/dashboard", authenticateToken, ADV_DASHBOARD, async (req, res) => {
    const month = String(req.query.month || "");
    if (!isValidMonth(month)) return res.status(400).json({ success: false, message: "month must be YYYY-MM" });
    try {
        const prev = previousMonth(month);
        const [{ rows }, prevRows, employees, statusRow] = await Promise.all([
            buildMonthRows(month),
            HrMonthlyAdvance.findAll({ where: { month: prev } }),
            loadAllEmployees(),
            loadMonthStatus(month),
        ]);
        const summarize = (list, amountOf) => {
            const out = {};
            for (const g of [...HR_ADVANCE_GROUPS, null]) out[g ?? ""] = { employees: 0, withAdvance: 0, total: 0 };
            for (const r of list) {
                const k = HR_ADVANCE_GROUPS.includes(r.groupName) ? r.groupName : "";
                const a = amountOf(r);
                out[k].employees++;
                if (a > 0) { out[k].withAdvance++; out[k].total = roundMoney(out[k].total + a); }
            }
            return out;
        };
        const cur = summarize(rows, (r) => r.amount);
        const old = summarize(prevRows, (r) => roundMoney(r.amount));
        const groups = [...HR_ADVANCE_GROUPS, ""].map((g) => ({
            groupName: g || null,
            employees: cur[g].employees,
            withAdvance: cur[g].withAdvance,
            total: cur[g].total,
            prevWithAdvance: old[g].withAdvance,
            prevTotal: old[g].total,
            diffTotal: roundMoney(cur[g].total - old[g].total),
            diffWithAdvance: cur[g].withAdvance - old[g].withAdvance,
        })).filter((g) => g.groupName || g.employees || g.prevWithAdvance);
        const sum = (k) => groups.reduce((s, g) => roundMoney(s + g[k]), 0);
        res.json({
            success: true,
            month,
            previousMonth: prev,
            groups,
            totals: {
                employees: sum("employees"), withAdvance: sum("withAdvance"), total: sum("total"),
                prevWithAdvance: sum("prevWithAdvance"), prevTotal: sum("prevTotal"),
                diffTotal: sum("diffTotal"), diffWithAdvance: sum("diffWithAdvance"),
            },
            safwaLoans: employees.filter((e) => e.active && e.safwaCap).length,
            saved: rows.some((r) => r.saved),
            monthStatus: statusJson(statusRow),
        });
    } catch (err) {
        console.error("❌ HR ADVANCES DASHBOARD ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load the dashboard" });
    }
});

// Bank loans list (replaces Advances_Loan_Flags).
router.get("/reports/loans", authenticateToken, ADV_LOANS, async (req, res) => {
    try {
        const rows = (await loadAllEmployees()).filter((e) => e.loanActive || e.loanBank);
        const byBank = {};
        for (const r of rows) {
            const k = r.loanBank || "-";
            byBank[k] = byBank[k] || { bank: k, total: 0, active: 0, safwa: isSafwaBank(k) };
            byBank[k].total++;
            if (r.loanActive && r.active) byBank[k].active++;
        }
        res.json({ success: true, rows, byBank: Object.values(byBank).sort((a, b) => b.total - a.total) });
    } catch (err) {
        console.error("❌ HR LOANS REPORT ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load loans" });
    }
});

// Rule check: everything HR should look at before the list goes to finance.
router.get("/reports/rule-check", authenticateToken, ADV_RULES, async (req, res) => {
    const month = String(req.query.month || "");
    if (!isValidMonth(month)) return res.status(400).json({ success: false, message: "month must be YYYY-MM" });
    try {
        const [{ rows }, employees] = await Promise.all([buildMonthRows(month), loadAllEmployees()]);
        const pick = (r) => ({ empNo: r.empNo, name: r.name, groupName: r.groupName, department: r.department, amount: r.amount ?? null, effectiveLimit: r.effectiveLimit, loanBank: r.loanBank ?? null });
        res.json({
            success: true,
            month,
            safwaOverCap: rows.filter((r) => r.safwaCap && r.amount > SAFWA_LOAN_LIMIT).map(pick),
            overLimit: rows.filter((r) => r.overLimit && !(r.safwaCap && r.amount > SAFWA_LOAN_LIMIT)).map(pick),
            noGroup: employees.filter((e) => e.active && !e.groupName && [1, 2, 3].includes(e.compNum)).map(pick),
            inactiveWithAmount: rows.filter((r) => !r.active && r.amount > 0).map(pick),
        });
    } catch (err) {
        console.error("❌ HR RULE CHECK ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to run the rule check" });
    }
});

// ERP check: the app's list vs the ERP MD deductions for the month.
router.get("/reports/erp-check", authenticateToken, ADV_ERP, async (req, res) => {
    const month = String(req.query.month || "");
    if (!isValidMonth(month)) return res.status(400).json({ success: false, message: "month must be YYYY-MM" });
    try {
        const [{ rows, erpAvailable }, erpMd, erp] = await Promise.all([buildMonthRows(month), loadErpMd(month), loadErpEmployees()]);
        const listed = new Set(rows.map((r) => r.empNo));
        const differences = rows
            .filter((r) => r.inErp && roundMoney(r.amount) !== roundMoney(r.erpAmount ?? 0))
            .map((r) => ({ empNo: r.empNo, name: r.name, groupName: r.groupName, appAmount: r.amount, erpAmount: r.erpAmount ?? 0 }));
        const erpOnly = [...erpMd.entries()]
            .filter(([empNo, amt]) => !listed.has(empNo) && amt > 0)
            .map(([empNo, amt]) => { const e = erp.get(empNo); return { empNo, name: e?.nameAr || e?.nameEn || null, compNum: e?.compNum ?? null, erpAmount: amt }; });
        const notInErp = rows.filter((r) => !r.inErp && r.amount > 0).map((r) => ({ empNo: r.empNo, name: r.name, groupName: r.groupName, appAmount: r.amount }));
        const matched = rows.filter((r) => r.inErp && roundMoney(r.amount) === roundMoney(r.erpAmount ?? 0) && r.amount > 0).length;
        res.json({ success: true, month, erpAvailable, matched, differences, erpOnly, notInErp });
    } catch (err) {
        console.error("❌ HR ERP CHECK ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to run the ERP check" });
    }
});

// ------------------------------------------------------------------
// Employee self-service salary advance request (web portal + mobile).
// No approval step (HR decision 2026-12-01): the employee's amount goes
// straight into this month's list, up to their limit, while HR has the
// feature switched on and the month is not approved (locked).
// ------------------------------------------------------------------
export const EMPLOYEE_REQUEST_NOTE = "Requested by employee";
const EMPLOYEE_CANCEL_NOTE = "Cancelled by employee";

async function getRequestSetting() {
    let row = await HrAdvanceRequestSetting.findOne({ order: [["id", "ASC"]] });
    if (!row) row = await HrAdvanceRequestSetting.create({ enabled: false });
    return row;
}

// The current payroll month on the server clock (Jordan time).
function serverMonth() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

// The caller's employee + eligibility for this month.
async function loadMyAdvance(req) {
    const empNo = parseEmpNo(req.user.assignedEmpNo);
    const month = serverMonth();
    const [setting, statusRow] = await Promise.all([getRequestSetting(), loadMonthStatus(month)]);
    const base = { enabled: !!setting.enabled, month, locked: statusRow?.status === "approved" };
    if (!empNo) return { ...base, eligible: false, reason: "no_employee" };
    const erp = await loadErpEmployees();
    const profile = await HrEmployeeProfile.findOne({ where: { empNo } });
    const e = erp.get(empNo);
    if (!e && !profile) return { ...base, empNo, eligible: false, reason: "not_on_list" };
    const emp = employeeRow(e ?? null, profile);
    const onList = emp.hasProfile && HR_ADVANCE_GROUPS.includes(emp.groupName);
    const row = await HrMonthlyAdvance.findOne({ where: { month, empNo } });
    const history = await HrMonthlyAdvance.findAll({ where: { empNo, month: { [Op.ne]: month } }, order: [["month", "DESC"]], limit: 6 });
    return {
        ...base,
        empNo,
        name: emp.name,
        eligible: emp.active && onList,
        reason: !emp.active ? "inactive" : onList ? null : "not_on_list",
        limit: emp.effectiveLimit,
        safwaCap: emp.safwaCap,
        groupName: emp.groupName,
        amount: row ? roundMoney(row.amount) : 0,
        byEmployee: !!row && (row.note === EMPLOYEE_REQUEST_NOTE || row.note === EMPLOYEE_CANCEL_NOTE),
        updatedAt: row?.updatedAt ?? null,
        history: history.map((h) => ({ month: h.month, amount: roundMoney(h.amount) })),
    };
}

// Any signed-in user: should the portal/mobile show the request at all?
router.get("/advance-request/visibility", authenticateToken, async (req, res) => {
    try {
        res.json({ success: true, enabled: !!(await getRequestSetting()).enabled });
    } catch (err) {
        console.error("❌ ADVANCE REQUEST VISIBILITY ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load the setting" });
    }
});

// HR on/off switch (hr.advance_requests_manage).
router.put("/advance-request/visibility", authenticateToken, requirePermission(PERMISSIONS.HR_ADVANCE_REQUESTS_MANAGE), blockGmWrites, async (req, res) => {
    try {
        const row = await getRequestSetting();
        await row.update({ enabled: !!req.body?.enabled, updatedByUserId: req.user.userId ?? null });
        res.json({ success: true, enabled: row.enabled });
    } catch (err) {
        console.error("❌ ADVANCE REQUEST VISIBILITY SAVE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save the setting" });
    }
});

// The caller's own request for this month.
router.get("/advance-request/mine", authenticateToken, async (req, res) => {
    try {
        res.json({ success: true, ...(await loadMyAdvance(req)) });
    } catch (err) {
        console.error("❌ MY ADVANCE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load your advance" });
    }
});

// Set (amount > 0) or cancel (amount = 0) the caller's request for this month.
router.put("/advance-request/mine", authenticateToken, async (req, res) => {
    try {
        const me = await loadMyAdvance(req);
        if (!me.enabled) return res.status(403).json({ success: false, code: "disabled", message: "Salary advance requests are closed." });
        if (me.locked) return res.status(409).json({ success: false, code: "month_approved", message: "This month's advance list is approved and closed." });
        if (!me.eligible) return res.status(403).json({ success: false, code: me.reason, message: me.reason === "no_employee" ? "Your account isn't linked to a payroll record." : "You are not on the salary advance list. Please contact HR." });
        const amount = Number(req.body?.amount);
        if (!Number.isFinite(amount) || amount < 0) return res.status(400).json({ success: false, code: "invalid", message: "Invalid amount" });
        if (amount > me.limit) return res.status(400).json({ success: false, code: me.safwaCap ? "safwa_cap" : "over_limit", limit: me.limit, message: `The most you can request is ${me.limit} JOD.` });
        const value = roundMoney(amount);
        let lockedMeanwhile = false;
        await HrMonthlyAdvance.sequelize.transaction(async (t) => {
            if ((await loadMonthStatus(me.month, { transaction: t, lock: t.LOCK.UPDATE }))?.status === "approved") { lockedMeanwhile = true; return; }
            const row = await HrMonthlyAdvance.findOne({ where: { month: me.month, empNo: me.empNo }, transaction: t, lock: t.LOCK.UPDATE });
            const note = value > 0 ? EMPLOYEE_REQUEST_NOTE : EMPLOYEE_CANCEL_NOTE;
            const userId = req.user.userId ?? null;
            if (row) await row.update({ amount: value, note, updatedByUserId: userId }, { transaction: t });
            else if (value > 0) await HrMonthlyAdvance.create({ month: me.month, empNo: me.empNo, groupName: me.groupName, amount: value, note, updatedByUserId: userId }, { transaction: t });
        });
        if (lockedMeanwhile) return res.status(409).json({ success: false, code: "month_approved", message: "This month's advance list is approved and closed." });
        res.json({ success: true, ...(await loadMyAdvance(req)) });
    } catch (err) {
        console.error("❌ MY ADVANCE SAVE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save your request" });
    }
});

export default router;
