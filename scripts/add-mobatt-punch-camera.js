// backend/scripts/add-mobatt-punch-camera.js
// Adds MobAttPunches.camera ('front' | 'back', nullable) -- back camera for
// check-in, 2026-12-16. Only adds an empty column; safe to re-run (skips if
// it is already there). Run BEFORE deploying the code that uses it.
import { DataTypes } from "sequelize";
import { MobAttPunch } from "../models/MobileAttendance.js";

const run = async () => {
    try {
        const qi = MobAttPunch.sequelize.getQueryInterface();
        const cols = await qi.describeTable("MobAttPunches");
        if (cols.camera) console.log("camera column already there");
        else {
            await qi.addColumn("MobAttPunches", "camera", { type: DataTypes.STRING(8), allowNull: true });
            console.log("✅ MobAttPunches.camera added");
        }
        process.exit(0);
    } catch (err) {
        console.error("❌", err);
        process.exit(1);
    }
};
run();
