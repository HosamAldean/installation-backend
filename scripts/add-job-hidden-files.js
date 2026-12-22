// backend/scripts/add-job-hidden-files.js
// 2026-12-22: Job Structure -- HR can remove the 2009/current PDFs from a
// position. Adds HrJobPositions.hiddenFiles (TEXT NULL). Changes no data.
// Safe to re-run. Run BEFORE starting a backend that has the new model field.
import { sequelizeUtf8 } from "../config/db.js";

const [cols] = await sequelizeUtf8.query("SHOW COLUMNS FROM HrJobPositions LIKE 'hiddenFiles'");
if (cols.length) console.log("hiddenFiles column already exists");
else {
    await sequelizeUtf8.query("ALTER TABLE HrJobPositions ADD COLUMN hiddenFiles TEXT NULL AFTER generalDesc");
    console.log("hiddenFiles column added");
}
await sequelizeUtf8.close();
