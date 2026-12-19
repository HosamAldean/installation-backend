// backend/scripts/create-mobatt-settings-table.js
// Creates MobAttSettings (check-in photo retention, 2026-12-19) with one row
// (6 months). New table only -- .sync() never touches existing ones, so it is
// safe to re-run.
import { MobAttSetting } from "../models/MobileAttendance.js";

const run = async () => {
    try {
        await MobAttSetting.sync();
        if (!(await MobAttSetting.count())) await MobAttSetting.create({ photoRetentionMonths: 6 });
        console.log("✅ MobAttSettings ready:", JSON.stringify(await MobAttSetting.findOne({ raw: true })));
        process.exit(0);
    } catch (err) {
        console.error("❌", err);
        process.exit(1);
    }
};
run();
