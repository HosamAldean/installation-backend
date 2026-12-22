// backend/scripts/add-job-extra-roles.js
// 2026-12-22: Job Structure additional jobs. Creates the empty HrJobExtraRoles
// table if it does not exist (changes no other table). Safe to re-run.
// Run BEFORE starting a backend that uses the HrJobExtraRole model.
import { sequelizeUtf8 } from "../config/db.js";
import { HrJobExtraRole } from "../models/HrJobStructure.js";

const [t] = await sequelizeUtf8.query("SHOW TABLES LIKE 'HrJobExtraRoles'");
if (t.length) console.log("HrJobExtraRoles already exists");
else {
    await HrJobExtraRole.sync();
    console.log("HrJobExtraRoles created");
}
await sequelizeUtf8.close();
