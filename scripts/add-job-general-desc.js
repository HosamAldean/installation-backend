// backend/scripts/add-job-general-desc.js
// 2026-12-21: Job Structure "الوصف العام للوظيفة". Adds HrJobPositions.generalDesc
// and fills it from data/job-general-desc-2009.json (typed in from page 1 of the
// job description PDFs). Only positions with no text yet are filled -- HR edits
// are kept. Safe to re-run.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { sequelizeUtf8 } from "../config/db.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const data = JSON.parse(fs.readFileSync(path.join(here, "..", "data", "job-general-desc-2009.json"), "utf8"));

const [cols] = await sequelizeUtf8.query("SHOW COLUMNS FROM HrJobPositions LIKE 'generalDesc'");
if (cols.length) console.log("generalDesc column already exists");
else {
    await sequelizeUtf8.query("ALTER TABLE HrJobPositions ADD COLUMN generalDesc TEXT NULL AFTER descName");
    console.log("generalDesc column added");
}

let filled = 0;
let kept = 0;
let notFound = 0;
for (const [code, text] of Object.entries(data)) {
    const [rows] = await sequelizeUtf8.query("SELECT generalDesc FROM HrJobPositions WHERE code = ?", { replacements: [Number(code)] });
    if (!rows.length) { notFound++; continue; }
    if (rows[0].generalDesc) { kept++; continue; }
    await sequelizeUtf8.query("UPDATE HrJobPositions SET generalDesc = ? WHERE code = ?", { replacements: [text, Number(code)] });
    filled++;
}
console.log(`filled ${filled}, kept (already set) ${kept}, position not found ${notFound}`);
await sequelizeUtf8.close();
