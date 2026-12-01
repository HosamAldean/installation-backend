// ------------------------------------------------------
// backend/scripts/import-hr-employee-profiles.js
// ------------------------------------------------------
// One-time import of HR's Excel data into the app tables:
//   node scripts/import-hr-employee-profiles.js <file.json>           (dry run)
//   node scripts/import-hr-employee-profiles.js <file.json> --apply   (write)
//
// <file.json> = { profiles: [...], advances: { month, rows: [...] } } built
// from HR's workbook (Employees_Master group + Advances_Loan_Flags) and the
// monthly advance file. It holds no salary or IBAN.
//
// Rules:
//   - Only creates rows that don't exist yet: an existing profile or month
//     row (edited in the app) is never overwritten.
//   - Initial limit = 50, or the employee's last-month amount if higher;
//     an active Safwa loan caps it at 30 (HR rule).
//   - Employees not in the ERP are imported as manual employees (name +
//     department from HR's sheet).
// Reads the ERP (PayEmp) only to tell ERP from non-ERP employees.
import fs from "fs";
import { withSqlRetry } from "../config/db.js";
import { HrEmployeeProfile } from "../models/HrEmployeeProfile.js";
import { HrMonthlyAdvance } from "../models/HrMonthlyAdvance.js";
import { HR_ADVANCE_GROUPS, DEFAULT_ADVANCE_LIMIT, SAFWA_LOAN_LIMIT, safwaCapApplies, isValidMonth, roundMoney } from "../utils/hrAdvanceRules.js";

const file = process.argv[2];
const apply = process.argv.includes("--apply");

const run = async () => {
    if (!file) throw new Error("Usage: node scripts/import-hr-employee-profiles.js <file.json> [--apply]");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const erp = await withSqlRetry("erp", (pool) => pool.request().query("SELECT Emp_num FROM dbo.PayEmp"));
    const erpSet = new Set(erp.recordset.map((r) => Number(r.Emp_num)));

    const lastAmount = new Map((data.advances?.rows || []).map((r) => [Number(r.empNo), Number(r.amount) || 0]));
    const existing = new Set((await HrEmployeeProfile.findAll({ attributes: ["empNo"] })).map((p) => p.empNo));

    const toCreate = [];
    const skipped = { exists: 0, badGroup: 0, noNameManual: 0 };
    for (const p of data.profiles || []) {
        const empNo = Number(p.empNo);
        if (!Number.isInteger(empNo) || empNo <= 0) continue;
        if (existing.has(empNo)) { skipped.exists++; continue; }
        if (p.groupName && !HR_ADVANCE_GROUPS.includes(p.groupName)) { skipped.badGroup++; continue; }
        const inErp = erpSet.has(empNo);
        if (!inErp && !p.manualName) { skipped.noNameManual++; continue; }
        const row = {
            empNo,
            inErp,
            manualName: inErp ? null : p.manualName,
            manualDepartment: inErp ? null : (p.manualDepartment || null),
            manualActive: true,
            groupName: p.groupName || null,
            loanActive: !!p.loanActive,
            loanBank: p.loanBank || null,
            loanNote: p.loanNote || null,
            loanInAdvanceList: p.loanInAdvanceList !== false,
            notes: null,
        };
        let limit = Math.max(DEFAULT_ADVANCE_LIMIT, lastAmount.get(empNo) || 0);
        if (safwaCapApplies(row)) limit = Math.min(limit, SAFWA_LOAN_LIMIT);
        row.advanceLimit = roundMoney(limit);
        toCreate.push(row);
    }

    const month = data.advances?.month;
    let advToCreate = [];
    if (month) {
        if (!isValidMonth(month)) throw new Error(`Bad month ${month}`);
        const have = new Set((await HrMonthlyAdvance.findAll({ where: { month }, attributes: ["empNo"] })).map((r) => r.empNo));
        advToCreate = (data.advances.rows || [])
            .filter((r) => !have.has(Number(r.empNo)))
            .map((r) => ({ month, empNo: Number(r.empNo), groupName: r.groupName || null, amount: roundMoney(Number(r.amount) || 0), note: "Imported from HR Excel" }));
    }

    const safwa = toCreate.filter(safwaCapApplies).length;
    const manual = toCreate.filter((r) => !r.inErp).length;
    console.log(`Profiles to create: ${toCreate.length} (manual non-ERP: ${manual}, Safwa cap: ${safwa}, loans: ${toCreate.filter((r) => r.loanActive).length})`);
    console.log(`Profiles skipped: ${JSON.stringify(skipped)}`);
    const limits = {}; toCreate.forEach((r) => { limits[r.advanceLimit] = (limits[r.advanceLimit] || 0) + 1; });
    console.log(`Initial limits: ${JSON.stringify(limits)}`);
    console.log(`Advance rows to create for ${month || "-"}: ${advToCreate.length}, total ${roundMoney(advToCreate.reduce((s, r) => s + r.amount, 0))} JOD`);

    if (!apply) { console.log("DRY RUN - nothing written. Add --apply to write."); return; }
    await HrEmployeeProfile.sequelize.transaction(async (t) => {
        if (toCreate.length) await HrEmployeeProfile.bulkCreate(toCreate, { transaction: t });
        if (advToCreate.length) await HrMonthlyAdvance.bulkCreate(advToCreate, { transaction: t });
    });
    console.log("✅ Import written.");
};

run().then(() => process.exit(0)).catch((err) => { console.error("❌ Import failed:", err); process.exit(1); });
