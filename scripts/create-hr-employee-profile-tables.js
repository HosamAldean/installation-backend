// ------------------------------------------------------
// backend/scripts/create-hr-employee-profile-tables.js
// ------------------------------------------------------
// Creates the 2 app-owned tables behind the Employee Details page and the
// monthly salary advance list (routes/hrEmployees.js):
//   - HrEmployeeProfiles  (group, advance limit, external bank loan)
//   - HrMonthlyAdvances   (one row per employee per month)
//   - HrAdvanceMonths     (approval / lock state per month)
// Both on sequelizeUtf8. Model .sync() = create-if-missing, never alters or
// drops, so it is safe to re-run. Nothing in the ERP is touched.
import { HrEmployeeProfile } from "../models/HrEmployeeProfile.js";
import { HrMonthlyAdvance } from "../models/HrMonthlyAdvance.js";
import { HrAdvanceMonth } from "../models/HrAdvanceMonth.js";

const run = async () => {
    try {
        await HrEmployeeProfile.sync();
        console.log("✅ HrEmployeeProfiles ready");
        await HrMonthlyAdvance.sync();
        console.log("✅ HrMonthlyAdvances ready");
        await HrAdvanceMonth.sync();
        console.log("✅ HrAdvanceMonths ready");
        process.exit(0);
    } catch (err) {
        console.error("❌ Failed to create HR employee profile tables:", err);
        process.exit(1);
    }
};

run();
