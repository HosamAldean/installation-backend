// backend/utils/hrScope.js
// Employee scope for the 3 HR-tier roles (hr_factory, hr_ittihad, hr) --
// who each one can create/manage accounts for, approve hr-queue requests
// from, and see reports for. Company and department data lives in ERP
// PayEmp (Comp_num, Work_place), not InsUser, so this is always a live
// SQL Server lookup -- same pattern as utils/supervisorLookup.js.
import { withSqlRetry, sequelizeUtf8 } from "../config/db.js";
import { User } from "../models/User.js";
import { PermissionGrant } from "../models/PermissionGrant.js";
import { PERMISSIONS } from "../constants/permissions.js";
import { getCurrentGmEmpNos } from "./supervisorLookup.js";
import { countLeaveDays, isSaturdayOff } from "./leaveDays.js";

const SQL_DB = process.env.MSSQL1_DB;

// "المجمع الصناعي" (Industrial Complex) is a Petra (Comp_num=1) department
// spanning Work_place 6000-6999 -- confirmed live against Pay_CompTree,
// NOT a separate company. Factory HR also covers "إنتاج الحديد" (Iron
// Production, Work_place 8001 -- the 3xxxxx employees), per explicit
// direction 2026-10-15; it used to fall to general hr. MIX ("الشركة
// الفنية", Comp_num=2 -- treatment/painting/wood staff) also moved to
// factory HR, factory-manager stage and past-date rule included, per
// explicit direction 2026-11-01; it used to fall to general hr. Ittihad
// (Comp_num=10) is a genuinely separate company with its own employee-
// numbering scheme.
// Individual exceptions that stay with general hr despite a factory work
// place (so also no factory-manager stage): 100608 (Warehouses 6200, ERP
// supervisor in Accounting) -- manager -> general hr, per explicit
// direction 2026-10-21.
// Since 2026-12-08 this list (and the approvers below) is editable on the
// Approval Rules page -- see refreshApprovalRules at the bottom; the values
// here are only the defaults used until/unless the DB tables answer.
const FACTORY_SCOPE_WHERE = "((Comp_num = 1 AND (Work_place BETWEEN 6000 AND 6999 OR Work_place = 8001)) OR Comp_num = 2)";
let FACTORY_EXCLUDED_EMP_NOS = [100608];
function buildFactoryWhere() {
    return FACTORY_EXCLUDED_EMP_NOS.length
        ? `${FACTORY_SCOPE_WHERE} AND Emp_num NOT IN (${FACTORY_EXCLUDED_EMP_NOS.join(",")})`
        : FACTORY_SCOPE_WHERE;
}
export let FACTORY_WHERE = buildFactoryWhere();
const ITTIHAD_WHERE = "Comp_num = 10";
// Everyone not in either of the above two.
let GENERAL_WHERE = `NOT (${FACTORY_WHERE}) AND Comp_num <> 10`;

// role -> SQL WHERE fragment against PayEmp -- full scope for accounts,
// hr-queue requests, and reports alike. hr used to be split into two
// separate roles (hr / hr_general) by Emp_num prefix "100", but per
// explicit direction that was merged back into one 'hr' role covering the
// whole general pool -- the 100-prefix split still exists, just as an
// optional display/filter on the reports screen only (see
// getEmpNosByPrefixGroup below), not as an access-control boundary.
export const HR_ROLE_WHERE = {
    hr_factory: FACTORY_WHERE,
    hr_ittihad: ITTIHAD_WHERE,
    hr: GENERAL_WHERE,
};

export function isHrScopedRole(role) {
    return Object.prototype.hasOwnProperty.call(HR_ROLE_WHERE, role);
}

async function empNosForWhere(where) {
    if (!where) return [];
    const result = await withSqlRetry("erp", (pool) => pool.request()
        .query(`SELECT Emp_num FROM ${SQL_DB}.dbo.PayEmp WHERE Work_status = '1' AND ${where}`));
    return result.recordset.map((r) => r.Emp_num);
}

// Account-management/hr-queue/report scope -- identical for all 3 uses
// now that the 100-prefix split is reports-only (see below), so a single
// map/lookup covers everything.
export async function getHrScopedEmpNos(role) {
    return empNosForWhere(HR_ROLE_WHERE[role]);
}

export async function isInHrScope(role, targetEmpNo) {
    const where = HR_ROLE_WHERE[role];
    if (!where || !targetEmpNo || isNaN(targetEmpNo)) return false;
    const result = await withSqlRetry("erp", (pool) => pool.request()
        .input("empNo", targetEmpNo)
        .query(`SELECT 1 FROM ${SQL_DB}.dbo.PayEmp WHERE Emp_num = @empNo AND ${where}`));
    return result.recordset.length > 0;
}

// Iron Production (Petra company 1, Work_place 8001) -- all steel staff,
// whatever their employee number (2026-12-19: 70 active, 68 of them 300xxx).
export async function isIronProductionEmp(targetEmpNo) {
    const empNo = parseInt(targetEmpNo);
    if (!empNo) return false;
    const result = await withSqlRetry("erp", (pool) => pool.request()
        .input("empNo", empNo)
        .query(`SELECT 1 FROM ${SQL_DB}.dbo.PayEmp WHERE Emp_num = @empNo AND Comp_num = 1 AND Work_place = 8001`));
    return result.recordset.length > 0;
}

// hr-queue uses the exact same scope as everything else now -- kept as
// separate exports (rather than reusing getHrScopedEmpNos/isInHrScope
// directly) so routes/hrRequests.js's call sites don't need to change if
// queue and report/account scope ever need to diverge again.
export const getHrQueueEmpNos = getHrScopedEmpNos;
export const isInHrQueueScope = isInHrScope;

// Reports-screen-only display filter: every active employee whose Emp_num
// starts with "100", or (group='other') every active employee who doesn't.
// NOT a security/scope boundary -- confirmed this prefix isn't a real
// department (scattered across ~30 unrelated departments company-wide),
// just an existing hire-batch numbering convention -- so this is exposed
// as an optional slice on top of a role's normal (already-scoped) report
// view, not a role of its own. See GET /leave-attendance and GET
// /transport in routes/hrReports.js.
// Which HR-tier InsUser accounts to notify when a request reaches
// pending_hr/pending_hr_audit for this requester -- the scoped role that
// actually covers them (factory/ittihad/general), plus hr_manager, which
// stays unscoped/company-wide everywhere else in this file too.
export async function getHrReviewerUserIds(requesterEmpNo) {
    let scopedRole = "hr";
    if (await isInHrScope("hr_factory", requesterEmpNo)) scopedRole = "hr_factory";
    else if (await isInHrScope("hr_ittihad", requesterEmpNo)) scopedRole = "hr_ittihad";
    const reviewers = await User.findAll({
        where: { role: [scopedRole, "hr_manager"], active: true },
        attributes: ["userId"],
    });
    return reviewers.map((u) => u.userId);
}

// Factory-manager approval stage (status pending_factory_mgr), between
// the direct manager and the next stage (HR, HR audit, or for overtime the
// GM), per explicit direction 2026-10-18. Covers factory-HR employees
// (FACTORY_WHERE) except the 300xxx numbers (Iron Production staff). The
// factory manager is a fixed employee number -- 100254, head of
// Work_place 6000 (Industrial Complex) -- not a job code, as requested.
export let FACTORY_MANAGER_EMP_NO = 100254;

// Individual factory employees who skip the factory-manager stage (manager
// -> HR only). 201855 (Iron Production 8001, but a 2xxxxx number so the
// 300 rule below misses him) added 2026-12-08 at the user's direction --
// this employee only, not all of Iron Production.
let FACTORY_MGR_EXEMPT_EMP_NOS = [201855];

// Second-approval stage for Ittihad installation (per explicit direction
// 2026-10-20): any manager approval made by someone in Work_place 1364
// ("مشرف أعمال التركيب", installation works supervisor -- today 978) also
// needs employee 554's approval. Keyed on who gave the FIRST approval,
// not the requester's own work place, so it covers everyone that
// supervisor approves for (incl. 975 in Work_place 1354). Shares the
// pending_factory_mgr status/columns with the factory-manager stage; which
// of the two approvers a pending request waits on is derived by
// secondStageApproverFor below.
export const SECOND_APPROVAL_SOURCE_WORK_PLACES = [1364];
export let INSTALLATION_SECOND_APPROVER_EMP_NO = 554;

// Active employees whose approval triggers the 554 stage.
export async function getSecondApprovalSourceEmpNos() {
    return empNosForWhere(`Work_place IN (${SECOND_APPROVAL_SOURCE_WORK_PLACES.join(",")})`);
}

async function hasActiveAccount(empNo) {
    return (await User.count({ where: { assignedEmpNo: empNo, active: true } })) > 0;
}

// Which employee must give the second approval for a request that its
// manager (managerApproverEmpNo -- null when admin/hr_manager fallback
// decided) just approved, or null when no second stage applies. Skipped
// when that person already approved it as the direct manager, for their
// own requests, and when they have no active account (otherwise the
// request would wait on nobody).
// Ittihad transport reimbursements (per explicit direction 2026-11-15):
// 100254 approves after the manager -- as the second approval normally, or
// as a THIRD approval after 554 when the manager is in Work_place 1364
// (manager -> 554 -> 100254). Transport only; other Ittihad request types
// are unchanged. Skipped when 100254 is the requester, already approved
// as the manager, or has no active account.
export let ITTIHAD_TRANSPORT_APPROVER_EMP_NO = 100254;

async function ittihadTransportApproverApplies(type, requester, managerApprover) {
    if (type !== "transport") return false;
    const approver = ITTIHAD_TRANSPORT_APPROVER_EMP_NO;
    if (requester === approver || managerApprover === approver) return false;
    if (!(await getAllIttihadEmpNos()).has(requester)) return false;
    return hasActiveAccount(approver);
}

// After the second approver approved: who gives the third approval, or
// null to move on. Only the Ittihad-transport 554 -> 100254 chain has one.
export async function getThirdApproverEmpNo(type, requesterEmpNo, managerApproverEmpNo, secondApproverEmpNo) {
    const requester = parseInt(requesterEmpNo);
    const managerApprover = parseInt(managerApproverEmpNo);
    if (parseInt(secondApproverEmpNo) === ITTIHAD_TRANSPORT_APPROVER_EMP_NO) return null;
    return (await ittihadTransportApproverApplies(type, requester, managerApprover))
        ? ITTIHAD_TRANSPORT_APPROVER_EMP_NO
        : null;
}

// Who gives the second approval: { empNo, ruleId } -- empNo null = no
// second stage; ruleId set when a custom rule (HrApprovalCustomRules, see
// the end of this file) chose the approver, so the caller records it in
// HrRequestApprovers. request = the request row (leave kind/days), optional.
export async function resolveSecondApprover(requesterEmpNo, managerApproverEmpNo, type = null, request = null) {
    const requester = parseInt(requesterEmpNo);
    const managerApprover = parseInt(managerApproverEmpNo);
    if (!requester) return { empNo: null, ruleId: null };
    const custom = await customSecondApprover(type, requester, managerApprover, request);
    if (custom) return custom;
    return { empNo: await builtInSecondApprover(requester, managerApprover, type), ruleId: null };
}

export async function getSecondApproverEmpNo(requesterEmpNo, managerApproverEmpNo, type = null, request = null) {
    return (await resolveSecondApprover(requesterEmpNo, managerApproverEmpNo, type, request)).empNo;
}

async function builtInSecondApprover(requester, managerApprover, type) {
    if (managerApprover && (await getSecondApprovalSourceEmpNos()).includes(managerApprover)) {
        // Known gap: if 554 is skipped here for an Ittihad transport request
        // (554 is the requester / has no account), 100254's approval is
        // skipped too -- the awaited approver is derived from
        // managerApproverEmpNo, which would point at 554 (see
        // secondStageApproverFor).
        const approver = INSTALLATION_SECOND_APPROVER_EMP_NO;
        if (requester === approver || managerApprover === approver) return null;
        return (await hasActiveAccount(approver)) ? approver : null;
    }

    if (await ittihadTransportApproverApplies(type, requester, managerApprover)) {
        return ITTIHAD_TRANSPORT_APPROVER_EMP_NO;
    }

    if (requester === FACTORY_MANAGER_EMP_NO) return null;
    if (managerApprover === FACTORY_MANAGER_EMP_NO) return null;
    if (String(requester).startsWith("300")) return null;
    if (FACTORY_MGR_EXEMPT_EMP_NOS.includes(requester)) return null;
    if (!(await isInHrScope("hr_factory", requester))) return null;
    return (await hasActiveAccount(FACTORY_MANAGER_EMP_NO)) ? FACTORY_MANAGER_EMP_NO : null;
}

// For a request already at pending_factory_mgr: who it's waiting on.
// Derived from who gave the first approval, so no extra column is needed
// (and requests already pending for the factory manager stay his).
export function secondStageApproverFor(request, sourceEmpNos) {
    // Still pending although the second approver already approved = the
    // Ittihad-transport third stage (554 approved, waiting on 100254).
    if (isAwaitingThirdApproval(request)) return ITTIHAD_TRANSPORT_APPROVER_EMP_NO;
    return sourceEmpNos.includes(parseInt(request.managerApproverEmpNo))
        ? INSTALLATION_SECOND_APPROVER_EMP_NO
        : FACTORY_MANAGER_EMP_NO;
}

export function isAwaitingThirdApproval(request) {
    return request.status === "pending_factory_mgr" && request.factoryMgrDecision === "approved";
}

export function isSecondApproverEmpNo(empNo) {
    const n = parseInt(empNo);
    return isBuiltInSecondApproverEmpNo(n) || CUSTOM_APPROVER_EMP_NOS.has(n);
}

export function isBuiltInSecondApproverEmpNo(empNo) {
    const n = parseInt(empNo);
    return n === FACTORY_MANAGER_EMP_NO || n === INSTALLATION_SECOND_APPROVER_EMP_NO || n === ITTIHAD_TRANSPORT_APPROVER_EMP_NO;
}

// Active InsUser accounts for one second-stage approver.
export async function getUserIdsForEmpNo(empNo) {
    const users = await User.findAll({ where: { assignedEmpNo: empNo, active: true }, attributes: ["userId"] });
    return users.map((u) => u.userId);
}

// Transport-reimbursement finance stage split by company (per explicit
// direction 2026-11-15): Ittihad (Comp_num=10) requests belong to the
// dedicated accounting_ittihad role instead of plain accounting --
// finance queue, finance decision, mark-paid, notification, and the
// Transport report/export. accounting_manager/gm/admin (and any other
// role an admin grants these keys to) keep the full company-wide view as
// a fallback, e.g. while the Ittihad accountant is on leave.
export const ITTIHAD_ACCOUNTING_ROLE = "accounting_ittihad";

// "ittihad" | "non_ittihad" | "all"
export function financeScopeForRole(role) {
    if (role === ITTIHAD_ACCOUNTING_ROLE) return "ittihad";
    if (role === "accounting") return "non_ittihad";
    return "all";
}

// Every Ittihad Emp_num regardless of Work_status -- a request filed by
// someone who has since left still belongs to the Ittihad accountant.
export async function getAllIttihadEmpNos() {
    const result = await withSqlRetry("erp", (pool) => pool.request()
        .query(`SELECT Emp_num FROM ${SQL_DB}.dbo.PayEmp WHERE ${ITTIHAD_WHERE}`));
    return new Set(result.recordset.map((r) => Number(r.Emp_num)));
}

// Keeps only the rows (anything with a requesterEmpNo) the role's finance
// scope covers.
export async function filterByFinanceScope(role, rows) {
    const scope = financeScopeForRole(role);
    if (scope === "all" || rows.length === 0) return rows;
    const ittihad = await getAllIttihadEmpNos();
    return rows.filter((r) => ittihad.has(Number(r.requesterEmpNo)) === (scope === "ittihad"));
}

export async function isInFinanceScope(role, requesterEmpNo) {
    return (await filterByFinanceScope(role, [{ requesterEmpNo }])).length === 1;
}

// Which InsUser accounts to notify when a transport request reaches
// pending_finance -- whichever roles actually hold
// PERMISSIONS.ACCOUNTING_REQUESTS_QUEUE right now (admin-editable via
// PermissionGrants, so this stays correct if grants change rather than
// hardcoding accounting/accounting_manager), narrowed by company: an
// Ittihad requester notifies only the Ittihad accountant (or, if no such
// active account exists yet, the company-wide fallback roles so the
// request never waits on nobody); everyone else notifies every granted
// role except the Ittihad accountant.
export async function getFinanceReviewerUserIds(requesterEmpNo) {
    const grants = await PermissionGrant.findAll({
        where: { permissionKey: PERMISSIONS.ACCOUNTING_REQUESTS_QUEUE },
        attributes: ["role"],
    });
    const roles = grants.map((g) => g.role);
    if (roles.length === 0) return [];
    let reviewers = await User.findAll({
        where: { role: roles, active: true },
        attributes: ["userId", "role"],
    });
    const isIttihad = (await getAllIttihadEmpNos()).has(Number(requesterEmpNo));
    if (isIttihad) {
        const own = reviewers.filter((u) => u.role === ITTIHAD_ACCOUNTING_ROLE);
        reviewers = own.length > 0 ? own : reviewers.filter((u) => financeScopeForRole(u.role) === "all");
    } else {
        reviewers = reviewers.filter((u) => financeScopeForRole(u.role) !== "ittihad");
    }
    return reviewers.map((u) => u.userId);
}

// Which InsUser accounts to notify when an overtime request reaches
// pending_gm. Resolved live via getCurrentGmEmpNos (Job_code=11,
// Comp_num=1), not role or a stored empNo -- see that function's comment.
export async function getGmReviewerUserIds() {
    const gmEmpNos = await getCurrentGmEmpNos();
    if (gmEmpNos.length === 0) return [];
    const reviewers = await User.findAll({
        where: { assignedEmpNo: gmEmpNos, active: true },
        attributes: ["userId"],
    });
    return reviewers.map((u) => u.userId);
}

// Daily visits report (HR form 10-35) is only for these ERP work places,
// per explicit direction 2026-10-19: 5310 "خدمات القياس و المساحة"
// (Measurement & Survey Services, Projects dept., Comp_num 1). Checked
// live against PayEmp like the HR scopes above, so moving someone in or
// out of the department in the ERP takes effect without a code change.
export const VISIT_REPORT_WORK_PLACES = [5310];

export async function isEligibleForVisitReport(empNo) {
    const n = parseInt(empNo);
    if (!n) return false;
    const result = await withSqlRetry("erp", (pool) => pool.request()
        .input("empNo", n)
        .query(`SELECT 1 FROM ${SQL_DB}.dbo.PayEmp
                WHERE Emp_num = @empNo AND Work_status = 1
                  AND Work_place IN (${VISIT_REPORT_WORK_PLACES.map(Number).join(",")})`));
    return result.recordset.length > 0;
}

export async function getEmpNosByPrefixGroup(group) {
    const cond = group === '100'
        ? "CAST(Emp_num AS VARCHAR) LIKE '100%'"
        : "CAST(Emp_num AS VARCHAR) NOT LIKE '100%'";
    return empNosForWhere(cond);
}

// ============================================================
// Approval Rules page (2026-12-08): per-employee exceptions and the fixed
// approvers live in HrApprovalExceptions / HrApprovalSettings (app-owned
// tables, scripts/create-hr-approval-rules-tables.js). Loaded into the
// module-level values above (ES module live bindings, so importers see
// changes) every minute and right after an edit. If the tables can't be
// read, the last good values -- initially the defaults above -- stay.
// ============================================================
export const APPROVAL_SETTING_KEYS = ["factory_manager", "installation_second_approver", "ittihad_transport_approver"];
export const APPROVAL_EXCEPTION_TYPES = ["skip_factory_mgr", "route_general_hr"];

export function currentApprovalRules() {
    return {
        factory_manager: FACTORY_MANAGER_EMP_NO,
        installation_second_approver: INSTALLATION_SECOND_APPROVER_EMP_NO,
        ittihad_transport_approver: ITTIHAD_TRANSPORT_APPROVER_EMP_NO,
        skip_factory_mgr: [...FACTORY_MGR_EXEMPT_EMP_NOS],
        route_general_hr: [...FACTORY_EXCLUDED_EMP_NOS],
    };
}

function applyApprovalRules({ settings, exceptions }) {
    const num = (v, fallback) => (Number.isInteger(v) && v > 0 ? v : fallback);
    FACTORY_MANAGER_EMP_NO = num(settings.factory_manager, FACTORY_MANAGER_EMP_NO);
    INSTALLATION_SECOND_APPROVER_EMP_NO = num(settings.installation_second_approver, INSTALLATION_SECOND_APPROVER_EMP_NO);
    ITTIHAD_TRANSPORT_APPROVER_EMP_NO = num(settings.ittihad_transport_approver, ITTIHAD_TRANSPORT_APPROVER_EMP_NO);
    FACTORY_MGR_EXEMPT_EMP_NOS = exceptions.skip_factory_mgr;
    FACTORY_EXCLUDED_EMP_NOS = exceptions.route_general_hr;
    FACTORY_WHERE = buildFactoryWhere();
    GENERAL_WHERE = `NOT (${FACTORY_WHERE}) AND Comp_num <> 10`;
    HR_ROLE_WHERE.hr_factory = FACTORY_WHERE;
    HR_ROLE_WHERE.hr = GENERAL_WHERE;
}

let rulesLoadedOnce = false;
export async function refreshApprovalRules() {
    try {
        const [settingRows] = await sequelizeUtf8.query("SELECT settingKey, empNo FROM HrApprovalSettings");
        const [exceptionRows] = await sequelizeUtf8.query("SELECT empNo, exceptionType FROM HrApprovalExceptions");
        const settings = Object.fromEntries(settingRows.map((r) => [r.settingKey, Number(r.empNo)]));
        const exceptions = Object.fromEntries(APPROVAL_EXCEPTION_TYPES.map((t) => [t, []]));
        for (const r of exceptionRows) exceptions[r.exceptionType]?.push(Number(r.empNo));
        applyApprovalRules({ settings, exceptions });
        await refreshCustomRules();
        rulesLoadedOnce = true;
        return true;
    } catch (err) {
        if (!rulesLoadedOnce) console.error("⚠️ Approval rules tables not readable, using built-in defaults:", err.message);
        rulesLoadedOnce = true;
        return false;
    }
}

// ============================================================
// Custom approval rules (2026-12-08, option A on the Approval Rules page).
// Each active rule (HrApprovalCustomRules, lowest sortOrder first) has
// conditions -- request types, requester company / work place / employee
// numbers, the work place of whoever gave the first approval, and for
// leave the kind and minimum days; an empty condition matches all. The
// first matching rule decides the second approval INSTEAD of the built-in
// rules above: a fixed employee, the first approver's own manager
// (PayEmp.Supervisor_No), or none (manager -> next stage). It reuses the
// pending_factory_mgr status, so the mobile app needs no change; the
// chosen approver is stored in HrRequestApprovers. A chosen approver who
// is the requester, already approved as the manager, or has no active
// account is skipped (no second stage), same as the built-in rules. No
// third approval follows a custom second approval.
// ============================================================
export const CUSTOM_RULE_REQUEST_TYPES = ["leave", "attendance", "transport", "overtime", "visit"];
export const CUSTOM_RULE_APPROVER_TYPES = ["employee", "managers_manager", "none"];
let CUSTOM_RULES = [];
let CUSTOM_APPROVER_EMP_NOS = new Set();

const numList = (v) => String(v || "").split(",").map((x) => parseInt(x)).filter((n) => Number.isInteger(n) && n > 0);
const strList = (v) => String(v || "").split(",").map((x) => x.trim()).filter(Boolean);

export function parseCustomRule(r) {
    return {
        id: Number(r.id),
        name: r.name,
        active: !!Number(r.active),
        sortOrder: Number(r.sortOrder) || 0,
        requestTypes: strList(r.requestTypes).filter((t) => CUSTOM_RULE_REQUEST_TYPES.includes(t)),
        compNos: numList(r.compNos),
        workPlaces: numList(r.workPlaces),
        empNos: numList(r.empNos),
        approvedByWorkPlaces: numList(r.approvedByWorkPlaces),
        leaveKind: r.leaveKind === "leave" || r.leaveKind === "departure" ? r.leaveKind : null,
        minLeaveDays: r.minLeaveDays ? Number(r.minLeaveDays) : null,
        approverType: r.approverType,
        approverEmpNo: r.approverEmpNo ? Number(r.approverEmpNo) : null,
        note: r.note || null,
    };
}

async function refreshCustomRules() {
    try {
        const [rules] = await sequelizeUtf8.query("SELECT * FROM HrApprovalCustomRules WHERE active = 1 ORDER BY sortOrder, id");
        const [assigned] = await sequelizeUtf8.query("SELECT DISTINCT approverEmpNo FROM HrRequestApprovers");
        CUSTOM_RULES = rules.map(parseCustomRule).filter((r) => CUSTOM_RULE_APPROVER_TYPES.includes(r.approverType));
        CUSTOM_APPROVER_EMP_NOS = new Set([
            ...CUSTOM_RULES.filter((r) => r.approverType === "employee" && r.approverEmpNo).map((r) => r.approverEmpNo),
            ...assigned.map((a) => Number(a.approverEmpNo)),
        ]);
    } catch {
        // Tables not created yet -- no custom rules.
    }
}

async function erpEmpInfo(empNos) {
    const nums = [...new Set(empNos.filter((n) => Number.isInteger(n) && n > 0))];
    if (!nums.length) return new Map();
    const r = await withSqlRetry("erp", (pool) => pool.request().query(
        `SELECT Emp_num, Comp_num, Work_place, Supervisor_No FROM [DB].[dbo].[PayEmp] WHERE Emp_num IN (${nums.join(",")})`));
    return new Map(r.recordset.map((x) => [Number(x.Emp_num), {
        compNo: Number(x.Comp_num),
        workPlace: Number(x.Work_place),
        supervisor: parseInt(x.Supervisor_No) || null,
    }]));
}

function ruleMatches(rule, { type, requester, req, mgr, request, days }) {
    if (rule.requestTypes.length && !rule.requestTypes.includes(type)) return false;
    if (rule.empNos.length && !rule.empNos.includes(requester)) return false;
    if (rule.compNos.length && !rule.compNos.includes(req?.compNo)) return false;
    if (rule.workPlaces.length && !rule.workPlaces.includes(req?.workPlace)) return false;
    if (rule.approvedByWorkPlaces.length && !rule.approvedByWorkPlaces.includes(mgr?.workPlace)) return false;
    if (rule.leaveKind && (type !== "leave" || request?.kind !== rule.leaveKind)) return false;
    if (rule.minLeaveDays && (type !== "leave" || days === null || days < rule.minLeaveDays)) return false;
    return true;
}

// First matching custom rule -> { empNo, ruleId, rule }, or null when no
// rule matches (the built-in rules decide). rules can be passed to test
// a rule that isn't saved yet (preview).
export async function matchCustomRule(type, requester, managerApprover, request = null, rules = CUSTOM_RULES) {
    if (!rules.length || !type) return null;
    const info = await erpEmpInfo([requester, managerApprover]);
    const req = info.get(requester);
    const mgr = info.get(managerApprover);
    const needsDays = type === "leave" && request?.kind === "leave" && rules.some((r) => r.minLeaveDays);
    const days = needsDays ? countLeaveDays(request.fromDate, request.toDate, await isSaturdayOff(requester)) : null;
    const rule = rules.find((r) => ruleMatches(r, { type, requester, req, mgr, request, days }));
    if (!rule) return null;
    let approver = null;
    if (rule.approverType === "employee") approver = rule.approverEmpNo;
    else if (rule.approverType === "managers_manager") approver = mgr?.supervisor || null;
    if (approver && (approver === requester || approver === managerApprover || !(await hasActiveAccount(approver)))) approver = null;
    return { empNo: approver, ruleId: rule.id, rule };
}

async function customSecondApprover(type, requester, managerApprover, request) {
    try {
        const m = await matchCustomRule(type, requester, managerApprover, request);
        return m ? { empNo: m.empNo, ruleId: m.empNo ? m.ruleId : null } : null;
    } catch (err) {
        console.error("❌ Custom approval rule check failed, using built-in rules:", err.message);
        return null;
    }
}

// Store the custom approver a request now waits on (pending_factory_mgr).
export async function recordCustomApprover(type, requestId, approverEmpNo, ruleId) {
    await sequelizeUtf8.query(
        "INSERT INTO HrRequestApprovers (requestType, requestId, approverEmpNo, ruleId, createdAt) VALUES (?, ?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE approverEmpNo = VALUES(approverEmpNo), ruleId = VALUES(ruleId), createdAt = NOW()",
        { replacements: [type, requestId, approverEmpNo, ruleId] },
    );
    CUSTOM_APPROVER_EMP_NOS.add(Number(approverEmpNo));
}

// Custom approver of one request, or null (built-in approver applies).
export async function getCustomApprover(type, requestId) {
    if (!type || !requestId) return null;
    try {
        const [rows] = await sequelizeUtf8.query("SELECT approverEmpNo FROM HrRequestApprovers WHERE requestType = ? AND requestId = ?", { replacements: [type, requestId] });
        return rows.length ? Number(rows[0].approverEmpNo) : null;
    } catch {
        return null;
    }
}

// All custom assignments of one request type: [{ requestId, approverEmpNo }].
export async function getCustomAssignments(type) {
    try {
        const [rows] = await sequelizeUtf8.query("SELECT requestId, approverEmpNo FROM HrRequestApprovers WHERE requestType = ?", { replacements: [type] });
        return rows.map((r) => ({ requestId: Number(r.requestId), approverEmpNo: Number(r.approverEmpNo) }));
    } catch {
        return [];
    }
}

// Who a pending_factory_mgr request waits on, custom rule included.
export async function awaitedSecondApprover(request, type) {
    if (!isAwaitingThirdApproval(request)) {
        const custom = await getCustomApprover(type, request.id);
        if (custom) return custom;
    }
    return secondStageApproverFor(request, await getSecondApprovalSourceEmpNos());
}

refreshApprovalRules();
setInterval(refreshApprovalRules, 60 * 1000).unref();
