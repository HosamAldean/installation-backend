// backend/utils/leaveDays.js
// Number of days a leave request covers (HR decision 2026-12-01):
// from-date to to-date inclusive, minus Fridays (everyone's day off) and
// minus Saturdays for employees whose Saturday is a day off.
//
// "Saturday off" is read from the ERP timesheet (TA_EmpTimeSheet.DayOff,
// READ-ONLY): the ERP only fills the timesheet after the fact, so there
// are no future rows -- we use each employee's Saturdays in the last 9
// weeks (off on more than half of them = Saturday off). Public holidays
// are not in any table we can use, so they still count as leave days.
import { withSqlRetry } from "../config/db.js";

const CACHE_MS = 6 * 60 * 60 * 1000;
let cache = { at: 0, set: null };

// 1900-01-06 was a Saturday, so (days since then) % 7 = 0 is a Saturday,
// independent of SQL Server's DATEFIRST/language settings.
export async function loadSaturdayOffSet() {
    if (cache.set && Date.now() - cache.at < CACHE_MS) return cache.set;
    try {
        const r = await withSqlRetry("erp", (pool) => pool.request().query(`
            SELECT t.EmpNo, SUM(CAST(t.DayOff AS int)) AS offs, COUNT(*) AS n
            FROM [DB].[dbo].[TA_EmpTimeSheet] t
            JOIN [DB].[dbo].[PayEmp] e ON e.Emp_num = t.EmpNo AND e.Comp_num = t.CompNo
            WHERE t.SDate >= DATEADD(day, -63, CAST(GETDATE() AS date))
              AND DATEDIFF(day, '19000106', t.SDate) % 7 = 0
            GROUP BY t.EmpNo
        `));
        const set = new Set(r.recordset.filter((x) => x.n > 0 && x.offs * 2 > x.n).map((x) => Number(x.EmpNo)));
        cache = { at: Date.now(), set };
        return set;
    } catch (err) {
        console.error("❌ Saturday day-off lookup failed (counting Saturdays as working days):", err.message);
        return cache.set ?? new Set();
    }
}

export async function isSaturdayOff(empNo) {
    return (await loadSaturdayOffSet()).has(Number(empNo));
}

// Pure count. Dates are 'YYYY-MM-DD'. Returns null for bad/reversed input.
export function countLeaveDays(fromDate, toDate, saturdayOff) {
    if (!fromDate || !toDate) return null;
    const from = new Date(`${String(fromDate).slice(0, 10)}T00:00:00Z`);
    const to = new Date(`${String(toDate).slice(0, 10)}T00:00:00Z`);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to < from) return null;
    let days = 0;
    for (let d = new Date(from), i = 0; d <= to && i < 800; d.setUTCDate(d.getUTCDate() + 1), i++) {
        const wd = d.getUTCDay(); // 5 = Friday, 6 = Saturday
        if (wd === 5) continue;
        if (wd === 6 && saturdayOff) continue;
        days++;
    }
    return days;
}

// Adds leaveDays (number, or null for departures) to serialized leave rows.
export async function withLeaveDays(rows) {
    const set = rows.some((r) => r.kind === "leave") ? await loadSaturdayOffSet() : new Set();
    return rows.map((r) => ({
        ...r,
        leaveDays: r.kind === "leave" ? countLeaveDays(r.fromDate, r.toDate, set.has(Number(r.requesterEmpNo))) : null,
    }));
}
