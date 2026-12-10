// ------------------------------------------------------
// backend/scripts/create-mobile-attendance-tables.js
// ------------------------------------------------------
// Creates the 5 app-owned tables behind mobile check-in by location
// (routes/mobileAttendance.js): MobAttLocations, MobAttEmployees,
// MobAttEmployeeLocations, MobAttPunches, MobAttSheetRows. .sync() =
// create-if-missing, never alters or drops; safe to re-run. Touches no ERP
// table.
import {
    MobAttLocation, MobAttEmployee, MobAttEmployeeLocation, MobAttPunch, MobAttSheetRow,
} from "../models/MobileAttendance.js";

const run = async () => {
    try {
        for (const model of [MobAttLocation, MobAttEmployee, MobAttEmployeeLocation, MobAttPunch, MobAttSheetRow]) {
            await model.sync();
            console.log(`✅ ${model.getTableName()} ready`);
        }
        process.exit(0);
    } catch (err) {
        console.error("❌ Failed to create mobile attendance tables:", err);
        process.exit(1);
    }
};

run();
