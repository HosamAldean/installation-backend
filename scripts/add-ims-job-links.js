// backend/scripts/add-ims-job-links.js
// 2026-12-23: Ways of Working <-> Job Structure links. Creates the empty
// ImsJobLinks table if it does not exist (changes no other table). Safe to re-run.
import { sequelizeUtf8 } from "../config/db.js";
import { ImsJobLink } from "../models/Ims.js";

const [t] = await sequelizeUtf8.query("SHOW TABLES LIKE 'ImsJobLinks'");
if (t.length) console.log("ImsJobLinks already exists");
else {
    await ImsJobLink.sync();
    console.log("ImsJobLinks created");
}
await sequelizeUtf8.close();
