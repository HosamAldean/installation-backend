// backend/scripts/add-mobatt-punch-camera.js
// Back camera for check-in, 2026-12-16. Adds two columns, both safe to
// re-run (each is skipped if already there). Run BEFORE deploying the code:
//   MobAttPunches.camera            'front' | 'back', nullable
//   MobAttEmployees.allowBackCamera HR switch per employee, default off
import { DataTypes } from "sequelize";
import { MobAttPunch } from "../models/MobileAttendance.js";

const addIfMissing = async (qi, table, column, spec) => {
    const cols = await qi.describeTable(table);
    if (cols[column]) return console.log(`${table}.${column} already there`);
    await qi.addColumn(table, column, spec);
    console.log(`✅ ${table}.${column} added`);
};

const run = async () => {
    try {
        const qi = MobAttPunch.sequelize.getQueryInterface();
        await addIfMissing(qi, "MobAttPunches", "camera", { type: DataTypes.STRING(8), allowNull: true });
        await addIfMissing(qi, "MobAttEmployees", "allowBackCamera", { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false });
        process.exit(0);
    } catch (err) {
        console.error("❌", err);
        process.exit(1);
    }
};
run();
