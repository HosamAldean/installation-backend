// backend/utils/erpAttendance.js
// Company-generic versions of the ERP attendance helpers that
// utils/ittihadEmployeeLookup.js has for Ittihad (CompNo=10) only, used by
// routes/mobileAttendance.js, whose employees can belong to any company.
// Same tables and same rules (verified for the Ittihad import):
//   - Ta_EmpCardInfo = the employee's real shift assignment (ShiftNo)
//   - TA_DailyProgram = that shift's schedule (ProgID = ShiftNo)
//   - TA_EmpTimeSheet = the daily summary payroll reads
//   - TA_ReadData = raw per-punch rows (the ERP "Edit Time Clock" screen)
// The Ittihad route keeps its own copies; nothing there changes.
import { withSqlRetry } from "../config/db.js";
import { to12hPadded } from "./ittihadEmployeeLookup.js";

export { to12hPadded };

// TA_ReadData.UserID for rows written by mobile check-in (varchar(10)), so
// they are easy to tell apart from clock rows (NULL) and HR's manual ones.
export const MOBILE_READDATA_USER = "Mobile";

const ERP_CACHE_MS = 60 * 1000;
let empCache = { at: 0, map: null };

// PayEmp.WPlaceDesc: org levels separated by runs of 2+ spaces, most
// specific last (see utils/employeeLookup.js).
function lastOrgLevel(desc) {
    if (!desc) return null;
    const levels = String(desc).split(/\s{2,}/).map((s) => s.trim()).filter(Boolean);
    return levels[levels.length - 1] ?? null;
}

// Every ERP employee keyed by empNo; the active row wins for the few
// historic duplicate Emp_nums (active Emp_num is unique across companies).
export async function loadErpEmployees({ fresh = false } = {}) {
    if (!fresh && empCache.map && Date.now() - empCache.at < ERP_CACHE_MS) return empCache.map;
    const result = await withSqlRetry("erp", (pool) => pool.request().query(`
        SELECT e.Comp_num, e.Emp_num, e.EmpName, e.EmpEngName, e.Work_status, e.Work_place, e.WPlaceDesc, j.job_Desc
        FROM [DB].[dbo].[PayEmp] e
        LEFT JOIN [DB].[dbo].[Pay_Job] j ON e.Job_code = j.job_code AND j.Comp_num = e.Comp_num
    `));
    const map = new Map();
    for (const r of result.recordset) {
        const empNo = Number(r.Emp_num);
        const active = r.Work_status === true || r.Work_status === 1 || r.Work_status === "1";
        const prev = map.get(empNo);
        if (prev && prev.active && !active) continue;
        map.set(empNo, {
            empNo,
            compNo: Number(r.Comp_num),
            nameAr: r.EmpName ? String(r.EmpName).trim() : null,
            nameEn: r.EmpEngName ? String(r.EmpEngName).trim() : null,
            active,
            workPlace: r.Work_place ?? null,
            department: lastOrgLevel(r.WPlaceDesc),
            job: r.job_Desc ? String(r.job_Desc).trim() : null,
        });
    }
    empCache = { at: Date.now(), map };
    return map;
}

export async function getErpEmployee(empNo) {
    return (await loadErpEmployees()).get(Number(empNo)) || null;
}

// Free-text search over active employees (name or exact number), max 30.
export async function searchErpEmployees(q) {
    const term = String(q || "").trim().toLowerCase();
    if (!term) return [];
    const all = [...(await loadErpEmployees()).values()].filter((e) => e.active);
    const isNum = /^\d+$/.test(term);
    return all
        .filter((e) => (isNum ? String(e.empNo).startsWith(term)
            : (e.nameAr || "").toLowerCase().includes(term) || (e.nameEn || "").toLowerCase().includes(term)))
        .slice(0, 30);
}

// { [empNo]: shiftNo } for employees of ONE company. Employees with no
// card-info row are absent -- callers leave the shift fields NULL then,
// never guess (lesson from the Ittihad import).
export async function resolveShiftAssignments(compNo, empNos) {
    const ids = [...new Set(empNos)].filter((n) => Number.isInteger(n));
    if (!ids.length || !Number.isInteger(compNo)) return {};
    const result = await withSqlRetry("erp", (pool) => pool.request().input("compNo", compNo).query(`
        SELECT EmpNo AS empNo, ShiftNo AS shiftNo
        FROM [DB].[dbo].[Ta_EmpCardInfo]
        WHERE CompNo = @compNo AND EmpNo IN (${ids.join(",")})
    `));
    const out = {};
    for (const r of result.recordset) out[r.empNo] = r.shiftNo;
    return out;
}

// { [progId]: { progIn, progOut, shiftHrs } } for ONE company.
export async function getDailyPrograms(compNo) {
    if (!Number.isInteger(compNo)) return {};
    const result = await withSqlRetry("erp", (pool) => pool.request().input("compNo", compNo).query(`
        SELECT ProgID AS progId, Prog_IN AS progIn24, Prog_OUT AS progOut24, Shift_Hrs AS shiftHrs
        FROM [DB].[dbo].[TA_DailyProgram]
        WHERE CompNo = @compNo
    `));
    const out = {};
    for (const r of result.recordset) {
        out[String(r.progId).trim()] = { progIn: to12hPadded(r.progIn24), progOut: to12hPadded(r.progOut24), shiftHrs: r.shiftHrs };
    }
    return out;
}

// Raw punch row, delete-by-key then insert (Ta_ImportClock's own dedup
// pattern) so re-posting a day never leaves duplicates.
// Only our own ('Mobile') row is replaced; if a clock or HR row already has
// this exact minute, it is kept and nothing is inserted (the punch is there
// either way, and undo then leaves it alone).
export async function writeReadDataPunch(pool, { compNo, empNo, workDate, time, keyF, shiftNo }) {
    await deleteReadDataPunch(pool, { compNo, empNo, workDate, time, onlyMobile: true });
    const other = await pool.request()
        .input("compNo", compNo).input("empNo", empNo)
        .input("workDate", workDate).input("time", time)
        .query(`SELECT 1 FROM [DB].[dbo].[TA_ReadData] WHERE CompNo=@compNo AND EmpNo=@empNo AND Day_Date=@workDate AND Day_Time=@time`);
    if (other.recordset.length) return;
    await pool.request()
        .input("compNo", compNo).input("empNo", empNo)
        .input("workDate", workDate).input("time", time)
        .input("cardNo", String(empNo))
        .input("keyF", keyF)
        .input("dateT", `${workDate}T${time}:00`)
        .input("shiftNo", shiftNo ?? null)
        .input("userId", MOBILE_READDATA_USER)
        .query(`
            INSERT INTO [DB].[dbo].[TA_ReadData] (CompNo, EmpNo, Day_Date, Day_Time, CardNo, KeyF, DateT, ShiftNo, ClockID, SysUpd, UserID, EntryDate)
            VALUES (@compNo, @empNo, @workDate, @time, @cardNo, @keyF, @dateT, @shiftNo, '0', 0, @userId, GETDATE())
        `);
}

// onlyMobile: delete only rows mobile check-in wrote -- undo must never take
// away a clock punch that happens to share the same minute.
export async function deleteReadDataPunch(pool, { compNo, empNo, workDate, time, onlyMobile = false }) {
    if (!time) return;
    await pool.request()
        .input("compNo", compNo).input("empNo", empNo)
        .input("workDate", workDate).input("time", time)
        .input("userId", MOBILE_READDATA_USER)
        .query(`DELETE FROM [DB].[dbo].[TA_ReadData] WHERE CompNo=@compNo AND EmpNo=@empNo AND Day_Date=@workDate AND Day_Time=@time${onlyMobile ? " AND UserID=@userId" : ""}`);
}

// The ERP itself stores a missing IN or OUT as "00:00" (with a NULL *DT).
const ERP_NO_TIME = "00:00";
const SUMMARY_FIELDS = ["Emp_IN", "Emp_Out", "Emp_INDT", "Emp_OutDT", "VacType", "Vacation", "Absence", "DayOff", "Reject"];
const SHIFT_FIELDS = ["ShiftNo", "Prog_IN", "Prog_Out", "ShiftHrs", "Daily_Prog"];

// Writes one employee/day into TA_EmpTimeSheet (insert or update) and the
// IN/OUT rows into TA_ReadData -- the same two writes the Ittihad confirm
// does, for any company. Leave/absence flags are force-cleared (a stale
// VacType next to real punches hides the day from the ERP's own daily
// attendance report -- seen live on the Ittihad import). Returns the
// bookkeeping undo needs.
// staleTimes (re-post, 2026-12-14): times an earlier post wrote to
// TA_ReadData that are no longer the day's IN/OUT -- removed (our rows only).
export async function postDayToErp({ compNo, empNo, workDate, inTime, outTime, shiftNo, schedule, staleTimes = [] }) {
    const fields = [...SUMMARY_FIELDS];
    const params = SUMMARY_FIELDS.map((f) => `@${f}`);
    if (schedule) {
        fields.push(...SHIFT_FIELDS);
        params.push(...SHIFT_FIELDS.map((f) => `@${f}`));
    }
    let wasNewRow = false;
    await withSqlRetry("erp", async (pool) => {
        const existing = await pool.request()
            .input("compNo", compNo).input("sDate", workDate).input("empNo", empNo)
            .query(`SELECT 1 FROM [DB].[dbo].[TA_EmpTimeSheet] WHERE CompNo=@compNo AND SDate=@sDate AND EmpNo=@empNo`);
        wasNewRow = existing.recordset.length === 0;

        const request = pool.request()
            .input("compNo", compNo).input("sDate", workDate).input("empNo", empNo)
            .input("Emp_IN", inTime ? to12hPadded(inTime) : ERP_NO_TIME)
            .input("Emp_Out", outTime ? to12hPadded(outTime) : ERP_NO_TIME)
            .input("Emp_INDT", inTime ? `${workDate}T${inTime}:00` : null)
            .input("Emp_OutDT", outTime ? `${workDate}T${outTime}:00` : null)
            .input("VacType", null).input("Vacation", false).input("Absence", false).input("DayOff", false).input("Reject", false)
            .input("ShiftNo", schedule ? shiftNo : null)
            .input("Prog_IN", schedule ? schedule.progIn : null)
            .input("Prog_Out", schedule ? schedule.progOut : null)
            .input("ShiftHrs", schedule ? schedule.shiftHrs : null)
            .input("Daily_Prog", schedule ? String(shiftNo) : null);

        if (!wasNewRow) {
            await request.query(`UPDATE [DB].[dbo].[TA_EmpTimeSheet] SET ${fields.map((f, i) => `${f}=${params[i]}`).join(", ")}
                                 WHERE CompNo=@compNo AND SDate=@sDate AND EmpNo=@empNo`);
        } else {
            await request.query(`INSERT INTO [DB].[dbo].[TA_EmpTimeSheet] (CompNo, SDate, EmpNo, ${fields.join(", ")})
                                 VALUES (@compNo, @sDate, @empNo, ${params.join(", ")})`);
        }
        for (const t of staleTimes) {
            if (t && t !== inTime && t !== outTime) await deleteReadDataPunch(pool, { compNo, empNo, workDate, time: t, onlyMobile: true });
        }
        if (inTime) await writeReadDataPunch(pool, { compNo, empNo, workDate, time: inTime, keyF: "IN", shiftNo });
        if (outTime) await writeReadDataPunch(pool, { compNo, empNo, workDate, time: outTime, keyF: "OUT", shiftNo });
    });
    return { postedAsNewRow: wasNewRow, postedShiftFields: !!schedule };
}

// Undo of postDayToErp: deletes the summary row if we created it, else
// nulls back only the fields we wrote; always deletes our TA_ReadData rows.
export async function undoDayInErp({ compNo, empNo, workDate, postedAsNewRow, postedShiftFields, inTime, outTime }) {
    await withSqlRetry("erp", async (pool) => {
        if (postedAsNewRow) {
            await pool.request().input("compNo", compNo).input("sDate", workDate).input("empNo", empNo)
                .query(`DELETE FROM [DB].[dbo].[TA_EmpTimeSheet] WHERE CompNo=@compNo AND SDate=@sDate AND EmpNo=@empNo`);
        } else {
            const fields = [...SUMMARY_FIELDS, ...(postedShiftFields ? SHIFT_FIELDS : [])];
            await pool.request().input("compNo", compNo).input("sDate", workDate).input("empNo", empNo)
                .query(`UPDATE [DB].[dbo].[TA_EmpTimeSheet] SET ${fields.map((f) => `${f}=NULL`).join(", ")}
                        WHERE CompNo=@compNo AND SDate=@sDate AND EmpNo=@empNo`);
        }
        await deleteReadDataPunch(pool, { compNo, empNo, workDate, time: inTime, onlyMobile: true });
        await deleteReadDataPunch(pool, { compNo, empNo, workDate, time: outTime, onlyMobile: true });
    });
}
