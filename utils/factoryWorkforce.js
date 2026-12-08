// backend/utils/factoryWorkforce.js
// Factory workforce availability for the production planning manager
// (2026-12-08). "Factory staff" = the same population hr_factory covers
// (FACTORY_WHERE in utils/hrScope.js: Petra work places 6000-6999 + 8001
// Iron Production, plus MIX), active only. ERP is READ-ONLY here.
//
// Privacy: planning sees WHO is away, WHEN and the leave TYPE -- never the
// reason text, notes or sick-leave attachments.
import { Op } from "sequelize";
import { withSqlRetry } from "../config/db.js";
import { HrLeaveRequest } from "../models/HrLeaveRequest.js";
import { FACTORY_WHERE } from "./hrScope.js";
import { loadSaturdayOffSet } from "./leaveDays.js";

const CACHE_MS = 10 * 60 * 1000;
let staffCache = { at: 0, rows: null };

export const ACTIVE_STATUSES = ["pending_manager", "pending_factory_mgr", "pending_hr", "approved"];

// [{ empNo, name_ar, name_en, compNo, workPlace, dept }]
export async function getFactoryStaff() {
    if (staffCache.rows && Date.now() - staffCache.at < CACHE_MS) return staffCache.rows;
    const r = await withSqlRetry("erp", (pool) => pool.request().query(`
        SELECT e.Emp_num AS empNo, e.EmpName AS name_ar, e.EmpEngName AS name_en,
               e.Comp_num AS compNo, e.Work_place AS workPlace, t.ItemDesc AS dept
        FROM [DB].[dbo].[PayEmp] e
        LEFT JOIN [DB].[dbo].[Pay_CompTree] t ON t.CompNo = e.Comp_num AND t.ItemID = e.Work_place
        WHERE e.Work_status = '1' AND ${FACTORY_WHERE.replace(/\b(Comp_num|Work_place|Emp_num)\b/g, "e.$1")}
    `));
    const rows = r.recordset.map((x) => ({
        empNo: Number(x.empNo),
        name_ar: x.name_ar?.trim() || null,
        name_en: x.name_en?.trim() || null,
        compNo: Number(x.compNo),
        workPlace: Number(x.workPlace),
        // MIX (Comp_num 2) department names are prefixed so they don't
        // read like Petra departments of the same name.
        dept: `${Number(x.compNo) === 2 ? "MIX - " : ""}${x.dept?.trim() || x.workPlace}`,
    }));
    // Two work places can share a name (6001 and 6120 are both
    // "إنتاج الألمنيوم") -- add the work place number to tell them apart.
    const placesByName = new Map();
    for (const r of rows) (placesByName.get(r.dept) ?? placesByName.set(r.dept, new Set()).get(r.dept)).add(r.workPlace);
    for (const r of rows) if (placesByName.get(r.dept).size > 1) r.dept = `${r.dept} (${r.workPlace})`;
    staffCache = { at: Date.now(), rows };
    return rows;
}

export function deptKey(s) {
    return `${s.compNo}-${s.workPlace}`;
}

export function departmentsOf(staff) {
    const map = new Map();
    for (const s of staff) {
        const k = deptKey(s);
        if (!map.has(k)) map.set(k, { key: k, compNo: s.compNo, workPlace: s.workPlace, name: s.dept, headcount: 0 });
        map.get(k).headcount++;
    }
    return [...map.values()].sort((a, b) => a.compNo - b.compNo || a.workPlace - b.workPlace);
}

export function todayAmman() {
    return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Amman" });
}

export function addDays(ymd, n) {
    const d = new Date(`${ymd}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}

export function eachDay(from, to, max = 400) {
    const out = [];
    for (let d = from, i = 0; d <= to && i < max; d = addDays(d, 1), i++) out.push(d);
    return out;
}

// 0 = Sunday ... 5 = Friday, 6 = Saturday
function weekday(ymd) {
    return new Date(`${ymd}T00:00:00Z`).getUTCDay();
}

export function isWorkingDay(ymd, empNo, saturdayOff) {
    const wd = weekday(ymd);
    if (wd === 5) return false;
    if (wd === 6 && saturdayOff.has(empNo)) return false;
    return true;
}

// Leaves/departures of factory staff overlapping [from, to], not canceled
// or rejected. Returns plain objects WITHOUT reason/notes/attachments.
export async function getFactoryRequests(from, to, staff) {
    const empNos = staff.map((s) => s.empNo);
    if (!empNos.length) return [];
    const rows = await HrLeaveRequest.findAll({
        where: {
            requesterEmpNo: { [Op.in]: empNos },
            status: { [Op.in]: ACTIVE_STATUSES },
            [Op.or]: [
                { kind: "leave", fromDate: { [Op.lte]: to }, toDate: { [Op.gte]: from } },
                { kind: "departure", fromDate: { [Op.between]: [from, to] } },
            ],
        },
        attributes: ["id", "requesterEmpNo", "kind", "leaveType", "fromDate", "toDate", "fromTime", "toTime", "status", "createdAt"],
        order: [["fromDate", "ASC"], ["fromTime", "ASC"]],
    });
    const byEmp = new Map(staff.map((s) => [s.empNo, s]));
    return rows.map((r) => {
        const s = byEmp.get(Number(r.requesterEmpNo));
        return {
            id: Number(r.id),
            empNo: Number(r.requesterEmpNo),
            name_ar: s?.name_ar ?? null,
            name_en: s?.name_en ?? null,
            deptKey: s ? deptKey(s) : null,
            dept: s?.dept ?? null,
            kind: r.kind,
            leaveType: r.leaveType,
            fromDate: r.fromDate,
            toDate: r.kind === "leave" ? r.toDate : r.fromDate,
            fromTime: r.fromTime,
            toTime: r.toTime,
            status: r.status,
            approved: r.status === "approved",
        };
    });
}

// Per-day x per-department board. A leave makes the person unavailable on
// each of their working days in range; a departure is a partial absence,
// counted separately (they still show up for part of the shift).
export async function buildAvailability(from, to) {
    const [staff, saturdayOff] = await Promise.all([getFactoryStaff(), loadSaturdayOffSet()]);
    const requests = await getFactoryRequests(from, to, staff);
    const depts = departmentsOf(staff);
    const days = eachDay(from, to);

    // working headcount per day per dept
    const cell = {}; // `${day}|${dept}` -> counters
    const get = (day, dk) => (cell[`${day}|${dk}`] ??= { working: 0, leaveApproved: 0, leavePending: 0, departureApproved: 0, departurePending: 0 });
    for (const day of days) {
        for (const s of staff) if (isWorkingDay(day, s.empNo, saturdayOff)) get(day, deptKey(s)).working++;
    }
    for (const r of requests) {
        if (!r.deptKey) continue;
        if (r.kind === "leave") {
            const start = r.fromDate < from ? from : r.fromDate;
            const end = r.toDate > to ? to : r.toDate;
            for (const day of eachDay(start, end)) {
                if (!isWorkingDay(day, r.empNo, saturdayOff)) continue;
                get(day, r.deptKey)[r.approved ? "leaveApproved" : "leavePending"]++;
            }
        } else if (r.fromDate >= from && r.fromDate <= to) {
            get(r.fromDate, r.deptKey)[r.approved ? "departureApproved" : "departurePending"]++;
        }
    }

    const board = days.map((day) => {
        const perDept = depts.map((d) => {
            const c = get(day, d.key);
            return { deptKey: d.key, ...c, available: Math.max(0, c.working - c.leaveApproved) };
        });
        const total = perDept.reduce((a, c) => {
            for (const k of ["working", "leaveApproved", "leavePending", "departureApproved", "departurePending", "available"]) a[k] += c[k];
            return a;
        }, { working: 0, leaveApproved: 0, leavePending: 0, departureApproved: 0, departurePending: 0, available: 0 });
        return { day, weekday: weekday(day), perDept, total };
    });

    return { from, to, departments: depts, totalHeadcount: staff.length, board, requests };
}

// "  8:00AM" -> 480 ; returns null if unparseable
function progToMinutes(s) {
    const m = /^\s*(\d{1,2}):(\d{2})\s*([AP]M)\s*$/i.exec(String(s || ""));
    if (!m) return null;
    let h = Number(m[1]) % 12;
    if (m[3].toUpperCase() === "PM") h += 12;
    return h * 60 + Number(m[2]);
}

// ERP timesheet (READ-ONLY) per department over [from, to]: absences,
// vacations, late arrivals (> LATE_GRACE_MIN after the scheduled start),
// missing punches, overtime hours. Only past days exist in the ERP.
export const LATE_GRACE_MIN = 5;

export async function buildAttendance(from, to) {
    const staff = await getFactoryStaff();
    const byEmp = new Map(staff.map((s) => [s.empNo, s]));
    const depts = departmentsOf(staff);
    if (!staff.length) return { from, to, departments: depts, perDept: [], perEmployee: [], lastDate: null };

    const r = await withSqlRetry("erp", (pool) => pool.request()
        .input("from", from)
        .input("to", to)
        .query(`
            SELECT t.EmpNo, t.SDate, t.Prog_IN, t.Emp_INDT, t.Emp_OutDT, t.Absence, t.Vacation, t.DayOff, t.Tot_Overt
            FROM (
                -- the ERP keeps only the current month in TA_EmpTimeSheet;
                -- closed months move to TA_EmpTimeSheetHist (same columns)
                SELECT EmpNo, SDate, Prog_IN, Emp_INDT, Emp_OutDT, Absence, Vacation, DayOff, Tot_Overt FROM [DB].[dbo].[TA_EmpTimeSheet]
                UNION ALL
                SELECT EmpNo, SDate, Prog_IN, Emp_INDT, Emp_OutDT, Absence, Vacation, DayOff, Tot_Overt FROM [DB].[dbo].[TA_EmpTimeSheetHist]
            ) t
            WHERE t.SDate BETWEEN @from AND @to
              AND t.EmpNo IN (${staff.map((s) => s.empNo).join(",")})
        `));

    const zero = () => ({ workDays: 0, present: 0, absent: 0, vacation: 0, late: 0, lateMinutes: 0, missingPunch: 0, overtimeHours: 0 });
    const perDept = new Map(depts.map((d) => [d.key, zero()]));
    const perEmp = new Map();
    let lastDate = null;

    for (const row of r.recordset) {
        const s = byEmp.get(Number(row.EmpNo));
        if (!s) continue;
        const day = new Date(row.SDate).toISOString().slice(0, 10);
        if (!lastDate || day > lastDate) lastDate = day;
        if (row.DayOff) continue;
        const d = perDept.get(deptKey(s));
        const e = perEmp.get(s.empNo) ?? perEmp.set(s.empNo, zero()).get(s.empNo);
        for (const c of [d, e]) {
            c.workDays++;
            c.overtimeHours += Number(row.Tot_Overt) || 0;
        }
        if (row.Absence) { d.absent++; e.absent++; continue; }
        if (row.Vacation) { d.vacation++; e.vacation++; continue; }
        if (!row.Emp_INDT) { d.missingPunch++; e.missingPunch++; continue; }
        d.present++; e.present++;
        const sched = progToMinutes(row.Prog_IN);
        const inAt = new Date(row.Emp_INDT);
        const inMin = inAt.getUTCHours() * 60 + inAt.getUTCMinutes(); // mssql returns ERP local time as UTC fields
        if (sched != null && inMin - sched > LATE_GRACE_MIN) {
            d.late++; e.late++;
            d.lateMinutes += inMin - sched; e.lateMinutes += inMin - sched;
        }
    }

    const round = (o) => ({ ...o, overtimeHours: Math.round(o.overtimeHours * 10) / 10 });
    return {
        from,
        to,
        lastDate,
        lateGraceMinutes: LATE_GRACE_MIN,
        departments: depts,
        perDept: depts.map((dpt) => ({ deptKey: dpt.key, ...round(perDept.get(dpt.key)) })),
        perEmployee: [...perEmp.entries()]
            .map(([empNo, c]) => {
                const s = byEmp.get(empNo);
                return { empNo, name_ar: s.name_ar, name_en: s.name_en, deptKey: deptKey(s), dept: s.dept, ...round(c) };
            })
            .sort((a, b) => b.absent - a.absent || b.late - a.late),
    };
}
