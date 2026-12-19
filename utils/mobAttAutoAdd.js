// backend/utils/mobAttAutoAdd.js
// New hires join mobile check-in automatically (2026-12-19, user request).
// Every hour: active ERP employees created / starting on or after
// AUTO_ADD_FROM who are not set up yet are added, enabled, at Petra HQ only
// (location 2) -- the same setup the 10 Dec bulk add gave everyone. Each
// employee is auto-added once only (MobAttSettings.autoAddedEmpNos), so
// someone HR removed is never added back.
import { Op } from "sequelize";
import { withSqlRetry } from "../config/db.js";
import { MobAttEmployee, MobAttEmployeeLocation, MobAttLocation } from "../models/MobileAttendance.js";
import { getMobAttSettings } from "./mobAttRetention.js";

const AUTO_ADD_FROM = "2026-12-10";   // the bulk add covered everyone before this
const DEFAULT_LOCATION_ID = 2;         // "Petra HQ"
const HOUR_MS = 60 * 60 * 1000;
let running = false;

export async function autoAddNewHires() {
    if (running) return null;
    running = true;
    try {
        const r = await withSqlRetry("erp", (pool) => pool.request()
            .input("from", AUTO_ADD_FROM)
            .query(`SELECT Emp_num FROM [DB].[dbo].[PayEmp]
                    WHERE Work_status = '1' AND (EntryDate >= @from OR Start_work_date >= @from)`));
        const candidates = r.recordset.map((x) => Number(x.Emp_num)).filter(Boolean);
        if (!candidates.length) return { added: [] };

        const settings = await getMobAttSettings();
        let done = [];
        try { done = JSON.parse(settings.autoAddedEmpNos || "[]").map(Number); } catch { done = []; }
        const doneSet = new Set(done);
        const existing = new Set((await MobAttEmployee.findAll({
            where: { empNo: { [Op.in]: candidates } }, attributes: ["empNo"], raw: true,
        })).map((x) => x.empNo));

        const loc = await MobAttLocation.findByPk(DEFAULT_LOCATION_ID);
        const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Amman" });
        const added = [];
        for (const empNo of candidates) {
            if (doneSet.has(empNo)) continue;
            if (!existing.has(empNo)) {
                await MobAttEmployee.create({
                    empNo, isActive: true, allCompanySites: false, allowBackCamera: false,
                    notes: `Auto-added new hire (${today})`,
                });
                if (loc) await MobAttEmployeeLocation.findOrCreate({ where: { empNo, locationId: DEFAULT_LOCATION_ID } });
                added.push(empNo);
            }
            // Already set up by HR counts as done too.
            doneSet.add(empNo);
        }
        if (doneSet.size !== done.length) {
            await settings.update({ autoAddedEmpNos: JSON.stringify([...doneSet].sort((a, b) => a - b)) });
        }
        if (added.length) console.log(`👤 Mobile check-in: auto-added new hires ${added.join(", ")}`);
        return { added };
    } catch (err) {
        console.error("❌ Mobile check-in auto-add failed:", err.message);
        return null;
    } finally {
        running = false;
    }
}

export function startMobAttAutoAdd() {
    setTimeout(() => autoAddNewHires().catch(() => {}), 3 * 60 * 1000).unref();
    setInterval(() => autoAddNewHires().catch(() => {}), HOUR_MS).unref();
}
