// backend/utils/faceMatchJobs.js
// Background face-match work for check-in selfies (2026-12-14). Scores are
// stored in MobAttFaceScores; since 2026-12-15 HR sees them as flags on the
// daily sheet (faceFlag below). No punch is ever blocked. See
// utils/faceMatch.js for the engine.
//
//   sweep()        every minute: analyse selfies that have no score yet
//                  (new punches and the one-time backfill), oldest first.
//   pickAutoRefs() after a sweep that added scores: per employee, the
//                  selfie most like their other selfies becomes the 'auto'
//                  reference (never replaces an 'hr' one), then every score
//                  is compared again with the references.
//
// Off with FACE_MATCH=off, or when the model files are missing.
import fs from "fs";
import path from "path";
import { Op } from "sequelize";
import { MobAttPunch, MobAttFaceScore, MobAttFaceRef } from "../models/MobileAttendance.js";
import {
    analyseSelfie, faceModelsPresent, cosine, embeddingToBuffer, bufferToEmbedding, FACE_MODEL_VERSION,
} from "./faceMatch.js";

const SELFIE_DIR = path.resolve(process.cwd(), "private-uploads/mobile-attendance");
const SWEEP_EVERY_MS = 60 * 1000;
const SWEEP_BATCH = 40;
const REF_MIN_DET = 0.8;        // a reference must be a clear face ...
const REF_MIN_FACE_PX = 80;     // ... and not tiny
const REF_LAST_N = 60;          // consider this many recent good selfies per employee

let running = false;

export async function sweep() {
    if (running) return 0;
    running = true;
    let done = 0;
    try {
        const scored = (await MobAttFaceScore.findAll({ attributes: ["punchId"], raw: true })).map((r) => r.punchId);
        const todo = await MobAttPunch.findAll({
            where: { selfieFile: { [Op.ne]: null }, ...(scored.length ? { id: { [Op.notIn]: scored } } : {}) },
            attributes: ["id", "empNo", "selfieFile"],
            order: [["id", "ASC"]],
            limit: SWEEP_BATCH,
            raw: true,
        });
        for (const p of todo) {
            let row;
            try {
                const r = await analyseSelfie(path.join(SELFIE_DIR, path.basename(p.selfieFile)));
                row = {
                    status: r.status, detScore: r.detScore, faceCount: r.faceCount, faceSizePx: r.faceSizePx,
                    brightness: r.brightness, selfieHash: r.selfieHash,
                    embedding: r.embedding ? embeddingToBuffer(r.embedding) : null,
                };
            } catch (err) {
                row = { status: "error" };
                console.error(`face-match: punch ${p.id}:`, err.message);
            }
            await MobAttFaceScore.upsert({ punchId: p.id, empNo: p.empNo, modelVersion: FACE_MODEL_VERSION, ...row });
            done++;
        }
        if (done) await pickAutoRefs();
    } finally {
        running = false;
    }
    return done;
}

// Employees whose reference may be (re)picked automatically.
export async function pickAutoRefs() {
    const hrRefs = new Set((await MobAttFaceRef.findAll({ where: { source: "hr" }, attributes: ["empNo"], raw: true })).map((r) => r.empNo));
    const good = await MobAttFaceScore.findAll({
        where: { status: "ok", detScore: { [Op.gte]: REF_MIN_DET }, faceSizePx: { [Op.gte]: REF_MIN_FACE_PX } },
        attributes: ["punchId", "empNo", "embedding"],
        order: [["punchId", "DESC"]],
        raw: true,
    });
    // Only selfies of accepted punches make a reference.
    const accepted = new Set((await MobAttPunch.findAll({
        where: { id: { [Op.in]: good.map((g) => g.punchId) }, status: "accepted" }, attributes: ["id"], raw: true,
    })).map((p) => Number(p.id)));
    const byEmp = {};
    for (const g of good) {
        if (hrRefs.has(g.empNo) || !accepted.has(Number(g.punchId))) continue;
        const list = (byEmp[g.empNo] ||= []);
        if (list.length < REF_LAST_N) list.push({ punchId: g.punchId, e: bufferToEmbedding(g.embedding) });
    }
    for (const [empNo, list] of Object.entries(byEmp)) {
        // Medoid: the selfie with the highest average likeness to the rest.
        let best = list[0], bestAvg = -2;
        if (list.length > 1) {
            for (const a of list) {
                let s = 0;
                for (const b of list) if (a !== b) s += cosine(a.e, b.e);
                const avg = s / (list.length - 1);
                if (avg > bestAvg) { bestAvg = avg; best = a; }
            }
        }
        await MobAttFaceRef.upsert({
            empNo: Number(empNo), punchId: best.punchId, embedding: embeddingToBuffer(best.e),
            source: "auto", modelVersion: FACE_MODEL_VERSION,
        });
    }
    await rescoreAll();
}

// Compare every scored selfie with its own reference and with everyone else's.
export async function rescoreAll() {
    const refs = (await MobAttFaceRef.findAll({ raw: true })).map((r) => ({ empNo: r.empNo, e: bufferToEmbedding(r.embedding) }));
    const scores = await MobAttFaceScore.findAll({ where: { embedding: { [Op.ne]: null } }, attributes: ["punchId", "empNo", "embedding", "refScore", "bestOtherEmpNo", "bestOtherScore"], raw: true });
    for (const s of scores) {
        const e = bufferToEmbedding(s.embedding);
        let refScore = null, bestOtherEmpNo = null, bestOtherScore = null;
        for (const r of refs) {
            const c = cosine(e, r.e);
            if (r.empNo === s.empNo) refScore = c;
            else if (bestOtherScore == null || c > bestOtherScore) { bestOtherScore = c; bestOtherEmpNo = r.empNo; }
        }
        const round = (v) => (v == null ? null : Math.round(v * 1000) / 1000);
        const next = { refScore: round(refScore), bestOtherEmpNo, bestOtherScore: round(bestOtherScore) };
        const same = (a, b) => (a == null && b == null) || (a != null && b != null && Math.abs(a - b) < 0.0005);
        if (same(next.refScore, s.refScore) && next.bestOtherEmpNo === s.bestOtherEmpNo && same(next.bestOtherScore, s.bestOtherScore)) continue;
        await MobAttFaceScore.update(next, { where: { punchId: s.punchId } });
    }
}

// ---- Flags for HR (2026-12-15) ------------------------------------------
// Calibrated on the first 286 selfies: same person typically 0.79, two
// different employees 0.17, the closest different pair ever seen 0.53.
//   red     the face matches ANOTHER employee's reference this well: a likely
//           buddy punch (first real case: 0.92 on 15 Dec).
//   orange  weak match with the employee's own reference: usually a bad
//           photo (backlight, looking down), so HR looks, nothing more.
//   gray    no usable face: black photo, no face found, or it failed.
export const FACE_RED_OTHER = 0.70;
export const FACE_ORANGE_OWN = 0.50;

export function faceFlag(s) {
    if (!s) return null;
    if (s.status === "dark" || s.status === "no_face" || s.status === "error") return { level: "gray", reason: s.status };
    if (s.bestOtherScore != null && s.bestOtherScore >= FACE_RED_OTHER) return { level: "red", reason: "other" };
    if (s.refScore != null && s.refScore < FACE_ORANGE_OWN) return { level: "orange", reason: "low" };
    if (s.refScore == null) return { level: "none", reason: "no_ref" };
    return { level: "green", reason: s.status === "multi" ? "multi" : "ok" };
}

// HR picks an employee's reference photo (it is never replaced automatically
// after that), or clears it to go back to the automatic pick.
export async function setHrRef(empNo, punchId, userId) {
    const s = await MobAttFaceScore.findByPk(punchId, { raw: true });
    if (!s || Number(s.empNo) !== Number(empNo)) throw Object.assign(new Error("That photo is not this employee's"), { status: 400 });
    if (!s.embedding) throw Object.assign(new Error("No usable face in that photo"), { status: 400 });
    await MobAttFaceRef.upsert({
        empNo: Number(empNo), punchId, embedding: s.embedding, source: "hr",
        chosenByUserId: userId ?? null, modelVersion: s.modelVersion || FACE_MODEL_VERSION,
    });
    await fs.promises.unlink(uploadedRefFile(empNo)).catch(() => {});
    await rescoreAll();
}

export async function clearHrRef(empNo) {
    await MobAttFaceRef.destroy({ where: { empNo: Number(empNo) } });
    await fs.promises.unlink(uploadedRefFile(empNo)).catch(() => {});
    await pickAutoRefs();
}

// ---- Uploaded reference photo (2026-12-19) --------------------------------
// HR can upload a photo (e.g. an HR file photo) as the reference instead of
// picking a check-in selfie. Stored as private-uploads/face-refs/<empNo>.jpg;
// the MobAttFaceRefs row has source 'hr' and punchId null. Must show exactly
// one clear face, or it is refused.
export const REF_UPLOAD_DIR = path.resolve(process.cwd(), "private-uploads/face-refs");
export const uploadedRefFile = (empNo) => path.join(REF_UPLOAD_DIR, `${Number(empNo)}.jpg`);

export async function setUploadedRef(empNo, bytes, userId) {
    const { default: sharp } = await import("sharp");
    await fs.promises.mkdir(REF_UPLOAD_DIR, { recursive: true });
    const jpg = await sharp(bytes).rotate()
        .resize({ width: 1280, height: 1280, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 88 }).toBuffer();
    const tmp = path.join(REF_UPLOAD_DIR, `${Number(empNo)}.${Date.now()}.tmp.jpg`);
    await fs.promises.writeFile(tmp, jpg);
    try {
        const r = await analyseSelfie(tmp);
        const bad = (m) => Object.assign(new Error(m), { status: 400 });
        if (r.status === "dark") throw bad("The photo is too dark / الصورة معتمة جداً");
        if (r.status === "no_face") throw bad("No face found in the photo / لم يتم العثور على وجه في الصورة");
        if (r.status === "multi") throw bad("More than one face in the photo / يوجد أكثر من وجه في الصورة");
        if (r.status !== "ok" || !r.embedding) throw bad("The photo can't be used / لا يمكن استخدام الصورة");
        if ((r.detScore ?? 0) < REF_MIN_DET || (r.faceSizePx ?? 0) < REF_MIN_FACE_PX) {
            throw bad("The face is not clear enough or too small / الوجه غير واضح أو صغير جداً");
        }
        await fs.promises.rename(tmp, uploadedRefFile(empNo));
        await MobAttFaceRef.upsert({
            empNo: Number(empNo), punchId: null, embedding: embeddingToBuffer(r.embedding), source: "hr",
            chosenByUserId: userId ?? null, modelVersion: FACE_MODEL_VERSION,
        });
    } finally {
        await fs.promises.unlink(tmp).catch(() => {});
    }
    await rescoreAll();
}

export function startFaceMatch() {
    if (process.env.FACE_MATCH === "off") return console.log("face-match: off (FACE_MATCH=off)");
    if (!faceModelsPresent()) return console.log("face-match: model files missing, not started");
    const tick = () => sweep().catch((err) => console.error("face-match sweep:", err.message));
    setTimeout(tick, 30 * 1000);
    setInterval(tick, SWEEP_EVERY_MS);
    console.log("face-match: sweeping every minute");
}
