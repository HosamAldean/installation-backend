// backend/scripts/create-hr-custom-approval-rules-tables.js
// Custom approval rules (2026-12-08, Approval Rules page): creates 2 new
// app-owned, empty tables. Touches no existing table. Safe to re-run.
//   HrApprovalCustomRules -- who gives the second approval (or none) for
//     requests matching conditions; checked before the built-in rules.
//   HrRequestApprovers -- which approver a request at pending_factory_mgr
//     waits on when a custom rule chose them (the built-in approvers are
//     still derived from who gave the first approval).
import { sequelizeUtf8 } from "../config/db.js";

const run = async () => {
    try {
        await sequelizeUtf8.query(`
            CREATE TABLE IF NOT EXISTS HrApprovalCustomRules (
                id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                name VARCHAR(150) NOT NULL,
                active TINYINT(1) NOT NULL DEFAULT 1,
                sortOrder INT NOT NULL DEFAULT 100,
                requestTypes VARCHAR(100) NULL,
                compNos VARCHAR(255) NULL,
                workPlaces VARCHAR(1000) NULL,
                empNos VARCHAR(2000) NULL,
                approvedByWorkPlaces VARCHAR(1000) NULL,
                leaveKind VARCHAR(16) NULL,
                minLeaveDays INT NULL,
                approverType VARCHAR(24) NOT NULL,
                approverEmpNo INT NULL,
                note VARCHAR(500) NULL,
                createdByUserId INT NULL,
                createdAt DATETIME NULL,
                updatedByUserId INT NULL,
                updatedAt DATETIME NULL
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8`);
        await sequelizeUtf8.query(`
            CREATE TABLE IF NOT EXISTS HrRequestApprovers (
                id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                requestType VARCHAR(16) NOT NULL,
                requestId BIGINT NOT NULL,
                approverEmpNo INT NOT NULL,
                ruleId INT NULL,
                createdAt DATETIME NOT NULL,
                UNIQUE KEY uq_request (requestType, requestId),
                KEY ix_approver (approverEmpNo)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8`);
        const [t] = await sequelizeUtf8.query("SHOW TABLES LIKE 'Hr%Approv%'");
        console.log("✅ tables ready:", t.map((r) => Object.values(r)[0]).join(", "));
        process.exit(0);
    } catch (err) {
        console.error("❌", err.message);
        process.exit(1);
    }
};
run();
