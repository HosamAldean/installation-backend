// backend/scripts/create-hr-approval-rules-tables.js
// Approval Rules page (2026-12-08): creates the 3 app-owned tables and
// seeds them with the values that were hardcoded in utils/hrScope.js, so
// behaviour doesn't change on day one. Also grants hr.approval_rules to
// hr_manager (admin needs no grant). Safe to re-run (IF NOT EXISTS /
// INSERT IGNORE).
import { sequelizeUtf8 } from "../config/db.js";

const run = async () => {
    try {
        await sequelizeUtf8.query(`
            CREATE TABLE IF NOT EXISTS HrApprovalSettings (
                settingKey VARCHAR(64) NOT NULL PRIMARY KEY,
                empNo INT NOT NULL,
                updatedByUserId INT NULL,
                updatedAt DATETIME NULL
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8`);
        await sequelizeUtf8.query(`
            CREATE TABLE IF NOT EXISTS HrApprovalExceptions (
                id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                empNo INT NOT NULL,
                exceptionType VARCHAR(32) NOT NULL,
                note VARCHAR(500) NULL,
                createdByUserId INT NULL,
                createdAt DATETIME NULL,
                UNIQUE KEY uq_emp_type (empNo, exceptionType)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8`);
        await sequelizeUtf8.query(`
            CREATE TABLE IF NOT EXISTS HrApprovalRuleLog (
                id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                action VARCHAR(32) NOT NULL,
                ruleKey VARCHAR(64) NOT NULL,
                empNo INT NULL,
                oldEmpNo INT NULL,
                note VARCHAR(500) NULL,
                performedByUserId INT NULL,
                createdAt DATETIME NOT NULL
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8`);
        console.log("✅ tables ready");

        for (const [key, empNo] of [["factory_manager", 100254], ["installation_second_approver", 554], ["ittihad_transport_approver", 100254]]) {
            await sequelizeUtf8.query("INSERT IGNORE INTO HrApprovalSettings (settingKey, empNo, updatedAt) VALUES (?, ?, NOW())", { replacements: [key, empNo] });
        }
        for (const [empNo, type, note] of [
            [201855, "skip_factory_mgr", "Iron Production, 2xxxxx number -- manager then HR (2026-12-08)"],
            [100608, "route_general_hr", "Warehouses 6200, ERP supervisor in Accounting -- manager then general HR (2026-10-21)"],
        ]) {
            await sequelizeUtf8.query("INSERT IGNORE INTO HrApprovalExceptions (empNo, exceptionType, note, createdAt) VALUES (?, ?, ?, NOW())", { replacements: [empNo, type, note] });
        }
        await sequelizeUtf8.query("INSERT IGNORE INTO PermissionGrants (role, permissionKey, createdAt, updatedAt) SELECT 'hr_manager', 'hr.approval_rules', NOW(), NOW() FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM PermissionGrants WHERE role='hr_manager' AND permissionKey='hr.approval_rules')");
        const [s] = await sequelizeUtf8.query("SELECT * FROM HrApprovalSettings");
        const [e] = await sequelizeUtf8.query("SELECT empNo, exceptionType FROM HrApprovalExceptions");
        console.log("settings", JSON.stringify(s.map((r) => [r.settingKey, r.empNo])), "exceptions", JSON.stringify(e));
        process.exit(0);
    } catch (err) {
        console.error("❌", err.message);
        process.exit(1);
    }
};
run();
