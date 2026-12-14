// backend/scripts/create-mobatt-face-tables.js
// Creates MobAttFaceScores + MobAttFaceRefs (face match, silent mode,
// 2026-12-14). New tables only -- .sync() never touches existing ones, so
// it is safe to re-run.
import { MobAttFaceScore, MobAttFaceRef } from "../models/MobileAttendance.js";

const run = async () => {
    try {
        await MobAttFaceScore.sync();
        await MobAttFaceRef.sync();
        console.log("✅ MobAttFaceScores + MobAttFaceRefs ready");
        process.exit(0);
    } catch (err) {
        console.error("❌", err);
        process.exit(1);
    }
};
run();
