// backend/scripts/create-app-roles-table.js
// Roles page (2026-12-08): AppRoles table + the 25 existing roles as
// built-in rows (labels from the Users/Permissions pages). homePath NULL =
// keep the landing page defined in code (frontend roleHomePath.ts).
// Safe to re-run (INSERT IGNORE).
import { sequelize2 } from "../config/db.js";

const BUILT_IN = [
    ["admin", "Admin", "مشرف", 1],
    ["gm", "GM", "المدير العام", 0],
    ["installation_manager", "Installation Manager", "مدير التركيب", 0],
    ["installation_supervisor", "Installation Supervisor", "مشرف التركيب", 0],
    ["installation_employee", "Installation Employee", "موظف تركيب", 0],
    ["employee", "Employee", "الموظف", 0],
    ["production", "Production", "الإنتاج", 0],
    ["production_planning_manager", "Production Planning Manager", "مدير تخطيط الإنتاج", 1],
    ["shipping_manager", "Shipping Manager", "مدير الشحن", 0],
    ["material_user", "Material User", "مستخدم المستودع", 0],
    ["store_manager", "Store Manager", "مدير المستودع", 0],
    ["sales", "Sales", "المبيعات", 0],
    ["sales_manager", "Sales Manager", "مدير المبيعات", 0],
    ["accounting", "Accounting", "الحسابات", 0],
    ["accounting_manager", "Accounting Manager", "مدير الحسابات", 0],
    ["accounting_ittihad", "Accounting — Ittihad", "حسابات — الإتحاد", 0],
    ["project_manager", "Project Manager", "مدير المشروع", 0],
    ["hr_factory", "HR — Factory (Industrial Complex)", "موارد بشرية — المجمع الصناعي", 1],
    ["hr_ittihad", "HR — Ittihad", "موارد بشرية — الإتحاد", 1],
    ["hr", "HR — General", "الموارد البشرية", 1],
    ["hr_manager", "HR Manager", "مدير الموارد البشرية", 1],
    ["mix_employee", "Mix Employee", "موظف مكس", 1],
    ["mix_manager", "Mix Manager", "مدير مكس", 1],
    ["it_manager", "IT Manager", "مدير تقنية المعلومات", 1],
    ["it_support", "IT Support", "دعم تقنية المعلومات", 1],
];

const run = async () => {
    try {
        await sequelize2.query(`
            CREATE TABLE IF NOT EXISTS AppRoles (
                roleKey VARCHAR(64) NOT NULL PRIMARY KEY,
                labelEn VARCHAR(120) NOT NULL,
                labelAr VARCHAR(120) NOT NULL,
                homePath VARCHAR(200) NULL,
                builtIn TINYINT(1) NOT NULL DEFAULT 0,
                adminOnly TINYINT(1) NOT NULL DEFAULT 0,
                active TINYINT(1) NOT NULL DEFAULT 1,
                sortOrder INT NOT NULL DEFAULT 0,
                createdByUserId INT NULL,
                createdAt DATETIME NULL,
                updatedAt DATETIME NULL
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8`);
        let i = 0;
        for (const [key, en, ar, adminOnly] of BUILT_IN) {
            await sequelize2.query(
                "INSERT IGNORE INTO AppRoles (roleKey, labelEn, labelAr, builtIn, adminOnly, active, sortOrder, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, 1, ?, NOW(), NOW())",
                { replacements: [key, en, ar, adminOnly, (i += 10)] },
            );
        }
        const [rows] = await sequelize2.query("SELECT roleKey, builtIn, adminOnly FROM AppRoles ORDER BY sortOrder");
        const [users] = await sequelize2.query("SELECT DISTINCT role FROM InsUser");
        const known = new Set(rows.map((r) => r.roleKey));
        console.log(`✅ AppRoles: ${rows.length} rows; roles on accounts not in table:`, users.map((u) => u.role).filter((r) => !known.has(r)));
        process.exit(0);
    } catch (err) {
        console.error("❌", err.message);
        process.exit(1);
    }
};
run();
