// backend/scripts/create-job-structure.js
// 2026-12-21: Job Structure page. Creates HrJobPositions + HrJobErpMaps,
// seeds the 163 positions from data/job-structure-2024.json (only codes not
// already there -- HR edits are kept), auto-maps company-1 ERP job codes by
// title (only codes not mapped yet), and grants the view + salary keys to
// hr_manager and gm and the edit key to hr_manager. Safe to re-run.
import fs from "fs";
import path from "path";
import { withSqlRetry } from "../config/db.js";
import { HrJobPosition, HrJobErpMap, HrJobExcludedEmp } from "../models/HrJobStructure.js";
import { PermissionGrant } from "../models/PermissionGrant.js";
import { PERMISSIONS } from "../constants/permissions.js";
import { jobTitleKey } from "../utils/jobTitleMatch.js";

const GRANTS = [
    ["hr_manager", PERMISSIONS.HR_JOB_STRUCTURE],
    ["hr_manager", PERMISSIONS.HR_JOB_STRUCTURE_SALARY],
    ["hr_manager", PERMISSIONS.HR_JOB_STRUCTURE_EDIT],
    ["gm", PERMISSIONS.HR_JOB_STRUCTURE],
    ["gm", PERMISSIONS.HR_JOB_STRUCTURE_SALARY],
    // 2026-12-21: hide/unhide employees -- admin (always) + hr_manager.
    ["hr_manager", PERMISSIONS.HR_JOB_STRUCTURE_EXCLUDE],
];

const run = async () => {
    try {
        await HrJobPosition.sync();
        await HrJobErpMap.sync();
        await HrJobExcludedEmp.sync();
        const seed = JSON.parse(fs.readFileSync(path.resolve("data/job-structure-2024.json"), "utf8"));
        const have = new Set((await HrJobPosition.findAll({ attributes: ["code"] })).map((p) => p.code));
        let added = 0;
        for (const [i, p] of seed.entries()) {
            if (have.has(p.code)) continue;
            await HrJobPosition.create({
                code: p.code, deptCode: p.dept || null, titleAr: p.titleAr || `#${p.code}`,
                parentCode: p.parentCode ?? null, oldCodes: p.oldCodes.join(",") || null, sortOrder: i,
            });
            added++;
        }
        console.log(`positions: ${seed.length} in file, ${added} added`);

        // Title keys: 2024 title, then 2009 titles.
        const byKey = new Map();
        for (const p of seed) if (p.titleAr) byKey.set(jobTitleKey(p.titleAr), p.code);
        for (const p of seed) for (const t of p.oldTitles) { const k = jobTitleKey(t); if (k && !byKey.has(k)) byKey.set(k, p.code); }

        const jobs = (await withSqlRetry("erp", (pool) => pool.request().query(`
            SELECT j.job_code AS code, j.job_Desc AS title, COUNT(e.Emp_num) AS n
            FROM [DB].dbo.Pay_Job j
            JOIN [DB].dbo.PayEmp e ON e.Job_code = j.job_code AND e.Comp_num = 1 AND e.Work_status = '1'
            WHERE j.Comp_num = 1 GROUP BY j.job_code, j.job_Desc`))).recordset;
        const mapped = new Set((await HrJobErpMap.findAll({ attributes: ["erpJobCode"] })).map((m) => m.erpJobCode));
        let auto = 0; const left = [];
        for (const j of jobs) {
            if (mapped.has(j.code)) continue;
            const pos = byKey.get(jobTitleKey(j.title));
            if (pos) { await HrJobErpMap.create({ erpJobCode: j.code, positionCode: pos, auto: true }); auto++; }
            else left.push(`${j.code} ${String(j.title).trim()} (${j.n})`);
        }
        console.log(`ERP job codes in use: ${jobs.length}, auto-mapped now: ${auto}, left for HR: ${left.length}`);
        if (left.length) console.log("  " + left.join("\n  "));

        for (const [role, permissionKey] of GRANTS) {
            const [, created] = await PermissionGrant.findOrCreate({ where: { role, permissionKey }, defaults: { grantedByUserId: null } });
            console.log(created ? `+ ${role} -> ${permissionKey}` : `= ${role} -> ${permissionKey}`);
        }
        process.exit(0);
    } catch (err) {
        console.error("❌", err);
        process.exit(1);
    }
};
run();
