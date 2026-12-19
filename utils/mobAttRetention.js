// backend/utils/mobAttRetention.js
// Check-in photo retention (2026-12-19, user's choice: 6 months, admin can
// switch between 3, 6 and 12). Once a day, deletes the selfie FILES of
// punches older than that, when the day was already posted to the ERP (or
// the punch was rejected, so it never goes to the ERP). The punch rows and
// the face-check results (scores, flags) are kept; the face code of a
// deleted photo is cleared. A photo in use as someone's reference photo is
// never deleted, and HR-uploaded reference photos are not touched.
import fs from "fs";
import path from "path";
import { Op, QueryTypes } from "sequelize";
import { sequelizeUtf8 } from "../config/db.js";
import { MobAttPunch, MobAttFaceScore, MobAttSetting } from "../models/MobileAttendance.js";

export const RETENTION_OPTIONS = [3, 6, 12];
export const DEFAULT_RETENTION_MONTHS = 6;
const SELFIE_DIR = path.resolve(process.cwd(), "private-uploads/mobile-attendance");
const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH = 500;

export async function getMobAttSettings() {
    let row = await MobAttSetting.findOne({ order: [["id", "ASC"]] });
    if (!row) row = await MobAttSetting.create({ photoRetentionMonths: DEFAULT_RETENTION_MONTHS });
    return row;
}

export async function retentionMonths() {
    const n = (await getMobAttSettings()).photoRetentionMonths;
    return RETENTION_OPTIONS.includes(n) ? n : DEFAULT_RETENTION_MONTHS;
}

// First day that is kept (Amman date), as YYYY-MM-DD.
export function cutoffDate(months, now = new Date()) {
    const today = now.toLocaleDateString("en-CA", { timeZone: "Asia/Amman" });
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - months);
    return d.toISOString().slice(0, 10);
}

let running = false;

export async function purgeOldSelfies() {
    if (running) return null;
    running = true;
    let removed = 0;
    try {
        const months = await retentionMonths();
        const cutoff = cutoffDate(months);
        for (;;) {
            const rows = await sequelizeUtf8.query(
                `SELECT p.id, p.selfieFile FROM MobAttPunches p
                 WHERE p.selfieFile IS NOT NULL AND p.workDate < :cutoff
                   AND (p.status = 'rejected' OR EXISTS (
                        SELECT 1 FROM MobAttSheetRows s
                        WHERE s.empNo = p.empNo AND s.workDate = p.workDate AND s.postedAt IS NOT NULL))
                   AND p.id NOT IN (SELECT r.punchId FROM MobAttFaceRefs r WHERE r.punchId IS NOT NULL)
                 ORDER BY p.id LIMIT ${BATCH}`,
                { replacements: { cutoff }, type: QueryTypes.SELECT },
            );
            if (!rows.length) break;
            for (const r of rows) {
                await fs.promises.unlink(path.join(SELFIE_DIR, path.basename(r.selfieFile))).catch(() => {});
            }
            const ids = rows.map((r) => r.id);
            await MobAttPunch.update({ selfieFile: null }, { where: { id: { [Op.in]: ids } } });
            await MobAttFaceScore.update({ embedding: null }, { where: { punchId: { [Op.in]: ids } } });
            removed += ids.length;
            if (rows.length < BATCH) break;
        }
        await MobAttSetting.update({ lastCleanupAt: new Date(), lastCleanupCount: removed }, { where: {} });
        if (removed) console.log(`🧹 Check-in photos: removed ${removed} older than ${cutoff} (${months} months)`);
        return { removed, cutoff, months };
    } catch (err) {
        console.error("❌ Check-in photo retention failed:", err.message);
        return null;
    } finally {
        running = false;
    }
}

export function startSelfieRetention() {
    setTimeout(() => purgeOldSelfies().catch(() => {}), 10 * 60 * 1000).unref();
    setInterval(() => purgeOldSelfies().catch(() => {}), DAY_MS).unref();
}
