// backend/scripts/add-mobatt-face-confirm-columns.js
// 2026-12-19: MobAttSheetRows.faceConfirmedAt / faceConfirmedByUserId (HR
// confirms a flagged day before posting) and MobAttSettings.autoAddedEmpNos
// (new hires auto-added once). Adds only missing nullable columns; safe to
// re-run.
import { sequelizeUtf8 } from "../config/db.js";

const COLUMNS = [
    ["MobAttSheetRows", "faceConfirmedAt", "DATETIME NULL"],
    ["MobAttSheetRows", "faceConfirmedByUserId", "INT NULL"],
    ["MobAttSettings", "autoAddedEmpNos", "TEXT NULL"],
];

const run = async () => {
    try {
        for (const [table, col, type] of COLUMNS) {
            const [rows] = await sequelizeUtf8.query(`SHOW COLUMNS FROM ${table} LIKE '${col}'`);
            if (rows.length) { console.log(`= ${table}.${col} already there`); continue; }
            await sequelizeUtf8.query(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
            console.log(`+ ${table}.${col}`);
        }
        process.exit(0);
    } catch (err) {
        console.error("❌", err);
        process.exit(1);
    }
};
run();
