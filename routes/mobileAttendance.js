// backend/routes/mobileAttendance.js
// Mobile check-in / check-out by location -> daily sheet -> HR confirms
// into the ERP timesheet. Models and the full flow: models/MobileAttendance.js.
//
// Employee side (any logged-in user linked to a payroll record; only works
// for employees HR has turned on in MobAttEmployees):
//   GET  /me      -- enabled?, allowed locations, recent punches + sheet days
//   POST /punch   -- multipart: selfie (image) + type, lat, lng, accuracy,
//                    mocked, deviceInfo. Server time, server-side location
//                    check; every attempt is stored (accepted or rejected).
// HR side (hr.mobile_attendance; confirm/undo also hr.mobile_attendance_confirm),
// scoped like the HR queue for hr_factory / hr_ittihad:
//   locations CRUD, employees CRUD, punches list + selfie, sheet list /
//   edit / confirm / undo.
//
// Nothing reaches the ERP until HR confirms a sheet row (same two-table
// write as the Ittihad clock import, see utils/erpAttendance.js).
import express from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import { Op, literal } from "sequelize";
import { authenticateToken } from "../middleware/auth.js";
import { requirePermission, blockGmWrites } from "../middleware/permissions.js";
import { PERMISSIONS } from "../constants/permissions.js";
import {
    MobAttLocation, MobAttEmployee, MobAttEmployeeLocation, MobAttPunch, MobAttSheetRow,
    MobAttFaceScore, MobAttFaceRef,
} from "../models/MobileAttendance.js";
import { faceFlag, setHrRef, clearHrRef, setUploadedRef, uploadedRefFile } from "../utils/faceMatchJobs.js";
import { getMobAttSettings, retentionMonths, cutoffDate, RETENTION_OPTIONS } from "../utils/mobAttRetention.js";
import {
    loadErpEmployees, getErpEmployee, searchErpEmployees,
    resolveShiftAssignments, getDailyPrograms, postDayToErp, undoDayInErp,
} from "../utils/erpAttendance.js";
import { isHrScopedRole, getHrQueueEmpNos } from "../utils/hrScope.js";
import { resolveUserNames } from "../utils/userLookup.js";

const router = express.Router();
const HR = requirePermission(PERMISSIONS.HR_MOBILE_ATTENDANCE);
const HR_CONFIRM = requirePermission(PERMISSIONS.HR_MOBILE_ATTENDANCE_CONFIRM);

// ---- Rules -------------------------------------------------------------
export const MAX_ACCURACY_M = 100;   // GPS reading must be this good or better
const MIN_GAP_SECONDS = 120;         // no two punches closer than this (double tap)
const MIN_RADIUS_M = 30;
const MAX_RADIUS_M = 2000;

// ---- Selfie storage (private: served only through an HR-gated route) ----
const selfieDir = path.resolve(process.cwd(), "private-uploads/mobile-attendance");
fs.mkdirSync(selfieDir, { recursive: true });
const upload = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, selfieDir),
        filename: (req, file, cb) => {
            const ext = (path.extname(file.originalname).toLowerCase() || ".jpg").replace(/[^.a-z]/g, "");
            cb(null, `${Date.now()}-${Math.random().toString(36).slice(2, 10)}${ext}`);
        },
    }),
    fileFilter: (req, file, cb) => {
        if (/^image\/(jpeg|png|webp)$/.test(file.mimetype)) return cb(null, true);
        return cb(new Error("The selfie must be a JPG, PNG or WebP image"));
    },
    limits: { fileSize: 6 * 1024 * 1024 },
});
function uploadSelfie(req, res, next) {
    upload.single("selfie")(req, res, (err) => {
        if (err) return res.status(400).json({ success: false, message: err.code === "LIMIT_FILE_SIZE" ? "The photo is larger than 6 MB" : err.message });
        next();
    });
}
// HR-uploaded reference photo (2026-12-19): kept in memory, checked for one
// clear face and saved as a JPG by setUploadedRef.
const refUpload = multer({
    storage: multer.memoryStorage(),
    fileFilter: (req, file, cb) => {
        if (/^image\/(jpeg|png|webp)$/.test(file.mimetype)) return cb(null, true);
        return cb(new Error("The photo must be a JPG, PNG or WebP image"));
    },
    limits: { fileSize: 10 * 1024 * 1024 },
});
function uploadRefPhoto(req, res, next) {
    refUpload.single("photo")(req, res, (err) => {
        if (err) return res.status(400).json({ success: false, message: err.code === "LIMIT_FILE_SIZE" ? "The photo is larger than 10 MB" : err.message });
        next();
    });
}
function removeUploaded(req) {
    if (req.file?.path) fs.promises.unlink(req.file.path).catch(() => {});
}

// ---- Helpers -----------------------------------------------------------
function myEmpNo(req) {
    const n = Number(req.user.assignedEmpNo);
    return Number.isInteger(n) && n > 0 ? n : null;
}
function intOrNull(v) {
    const n = Number(v);
    return Number.isInteger(n) ? n : null;
}

// The server's "now" in Amman: { workDate: 'YYYY-MM-DD', localTime: 'HH:MM' }.
function ammanNow(date = new Date()) {
    const workDate = date.toLocaleDateString("en-CA", { timeZone: "Asia/Amman" });
    const localTime = date.toLocaleTimeString("en-GB", { timeZone: "Asia/Amman", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    return { workDate, localTime };
}
function todayAmman() { return ammanNow().workDate; }

// Punch type is decided by the Amman clock (user rule 2026-12-13):
// 00:00-10:59 = check IN, 11:00-23:59 = check OUT. The client's own
// choice is ignored, so every app/web version follows the same rule.
const OUT_FROM_HOUR = 11;

// Fresh-location rule (2026-12-13): phones sometimes hand back an old saved
// GPS fix (seen: same exact point at 07:34 check-in and 16:06 check-out).
// Clients send locationAgeS = seconds between the GPS fix and the send
// (phone clock vs. same phone clock, so clock skew doesn't matter). A punch
// with no age, an age over MAX_LOCATION_AGE_S, or exactly the same lat/lng as
// one of the employee's earlier punches is rejected as "stale_location".
// The age allows for the time on the selfie camera after the location check.
const MAX_LOCATION_AGE_S = 120;
const SAME_POINT_LOOKBACK_DAYS = 30;
// The same-point rule only applies to GPS-quality readings (2026-12-16). A
// network (Wi-Fi / cell) location -- Android reports accuracy 100 m for it --
// is the SAME fixed point every time near the same access point (one point
// was used by 30+ different employees), so it rejected honest second
// check-ins as "old location" (27 rejects in 3 days). A replayed GPS fix
// keeps its original, good accuracy and is still caught.
const SAME_POINT_MAX_ACCURACY_M = 50;
function punchTypeFor(localTime) {
    return Number(String(localTime).slice(0, 2)) < OUT_FROM_HOUR ? "IN" : "OUT";
}

function distanceMeters(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
}

function locationJson(l) {
    return {
        id: l.id, name: l.name, kind: l.kind,
        lat: Number(l.lat), lng: Number(l.lng), radiusM: l.radiusM,
        notes: l.notes, isActive: l.isActive,
    };
}

// Active locations this employee may punch at.
async function allowedLocationsFor(empNo, setup) {
    if (!setup?.isActive) return [];
    const links = await MobAttEmployeeLocation.findAll({ where: { empNo }, attributes: ["locationId"] });
    const ids = links.map((l) => l.locationId);
    const or = [];
    if (setup.allCompanySites) or.push({ kind: "company" });
    if (ids.length) or.push({ id: { [Op.in]: ids } });
    if (!or.length) return [];
    return MobAttLocation.findAll({ where: { isActive: true, [Op.or]: or }, order: [["name", "ASC"]] });
}

// Rebuilds a day's sheet row from that day's accepted punches (first IN,
// last OUT after it). A row HR edited keeps HR's times; a posted row is
// never touched (the punch is flagged afterPosting instead).
async function refreshSheetRow(empNo, compNo, workDate) {
    const punches = await MobAttPunch.findAll({
        where: { empNo, workDate, status: "accepted" },
        order: [["punchedAt", "ASC"]],
    });
    let row = await MobAttSheetRow.findOne({ where: { empNo, workDate } });
    if (row?.isEdited) return row;
    const firstIn = punches.find((p) => p.punchType === "IN");
    const outs = punches.filter((p) => p.punchType === "OUT" && (!firstIn || p.localTime >= firstIn.localTime));
    const lastOut = outs[outs.length - 1];
    const values = {
        compNo: compNo ?? row?.compNo ?? null,
        inTime: firstIn?.localTime ?? null,
        outTime: lastOut?.localTime ?? null,
        inLocationId: firstIn?.locationId ?? null,
        outLocationId: lastOut?.locationId ?? null,
    };
    // A posted day still takes later punches (2026-12-14: HR posted 13 Dec at
    // 14:39 and every OUT after that was lost). The ERP keeps what was posted
    // (postedInTime/postedOutTime) until HR posts the row again -- see
    // needsRepost.
    if (row?.postedAt) delete values.compNo;
    if (row) await row.update(values);
    else row = await MobAttSheetRow.create({ empNo, workDate, ...values });
    return row;
}

// Posted, but punches arriving after the post changed its IN/OUT.
function needsRepost(r) {
    return !!r.postedAt && ((r.inTime || null) !== (r.postedInTime || null) || (r.outTime || null) !== (r.postedOutTime || null));
}
const NEEDS_REPOST_SQL = "(postedAt IS NOT NULL AND (NOT (inTime <=> postedInTime) OR NOT (outTime <=> postedOutTime)))";

async function hrScopeSet(req) {
    if (!isHrScopedRole(req.user.role)) return null; // unscoped (hr_manager, admin, ...)
    return new Set((await getHrQueueEmpNos(req.user.role)).map(Number));
}
async function assertInScope(req, res, empNo) {
    const scope = await hrScopeSet(req);
    if (scope && !scope.has(Number(empNo))) {
        res.status(403).json({ success: false, message: "This employee is outside your HR scope" });
        return false;
    }
    return true;
}

function employeeJson(e) {
    if (!e) return null;
    return { empNo: e.empNo, compNo: e.compNo, nameAr: e.nameAr, nameEn: e.nameEn, department: e.department, job: e.job, active: e.active };
}

// =========================================================================
// EMPLOYEE SIDE
// =========================================================================

// GET /me -- what the mobile check-in screen needs.
router.get("/me", authenticateToken, async (req, res) => {
    const empNo = myEmpNo(req);
    if (!empNo) return res.json({ success: true, enabled: false, reason: "no_payroll_link" });
    try {
        const setup = await MobAttEmployee.findOne({ where: { empNo } });
        const locations = await allowedLocationsFor(empNo, setup);
        const today = todayAmman();
        const since = new Date(Date.now() - 7 * 86400000).toLocaleDateString("en-CA", { timeZone: "Asia/Amman" });
        const [punches, sheet] = await Promise.all([
            MobAttPunch.findAll({ where: { empNo, workDate: { [Op.gte]: since } }, order: [["punchedAt", "DESC"]], limit: 40 }),
            MobAttSheetRow.findAll({ where: { empNo, workDate: { [Op.gte]: since } }, order: [["workDate", "DESC"]] }),
        ]);
        res.json({
            success: true,
            enabled: !!setup?.isActive && locations.length > 0,
            reason: !setup?.isActive ? "not_enabled" : locations.length === 0 ? "no_location" : null,
            locations: locations.map(locationJson),
            rules: { maxAccuracyM: MAX_ACCURACY_M, selfieRequired: true, allowBackCamera: !!setup?.allowBackCamera },
            today,
            nextType: punchTypeFor(ammanNow().localTime),
            punches: punches.map((p) => ({
                id: p.id, type: p.punchType, workDate: p.workDate, time: p.localTime,
                status: p.status, rejectReason: p.rejectReason, distanceM: p.distanceM,
                locationId: p.locationId,
            })),
            sheet: sheet.map((s) => ({ workDate: s.workDate, inTime: s.inTime, outTime: s.outTime, posted: !!s.postedAt })),
        });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE ME ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load check-in" });
    }
});

// POST /punch -- one check-in or check-out.
router.post("/punch", authenticateToken, uploadSelfie, async (req, res) => {
    const empNo = myEmpNo(req);
    if (!empNo) {
        removeUploaded(req);
        return res.status(400).json({ success: false, message: "Your account isn't linked to a payroll record." });
    }
    try {
        const lat = Number(req.body.lat);
        const lng = Number(req.body.lng);
        const hasCoords = Number.isFinite(lat) && Number.isFinite(lng) && !(Math.abs(lat) < 0.001 && Math.abs(lng) < 0.001)
            && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
        const accuracy = Number(req.body.accuracy);
        const accuracyM = Number.isFinite(accuracy) ? Math.round(accuracy) : null;
        const mocked = req.body.mocked === true || req.body.mocked === "true" || req.body.mocked === "1";
        // Web punches (Employee Portal in a browser, 2026-12-11) must come
        // from a real GPS fix: browsers give a GPS fix an altitude, while a
        // PC's network/Wi-Fi location guess has none -- so a web punch with
        // no altitude is rejected as "not_gps". Mobile keeps its own checks.
        const source = String(req.body.source || "").toLowerCase() === "web" ? "web" : "mobile";
        const altitude = Number(req.body.altitude);
        const hasAltitude = req.body.altitude != null && req.body.altitude !== "" && Number.isFinite(altitude);
        const locationAgeRaw = Number(req.body.locationAgeS);
        const locationAgeS = req.body.locationAgeS != null && req.body.locationAgeS !== "" && Number.isFinite(locationAgeRaw)
            ? Math.round(locationAgeRaw) : null;
        const rawDevice = req.body.deviceInfo ? String(req.body.deviceInfo) : "";
        const deviceInfo = (source === "web" ? `[web] ${rawDevice}` : rawDevice).slice(0, 160) || null;
        // Back camera allowed since 2026-12-16; HR sees a "Back camera" label.
        const camRaw = String(req.body.camera || "").toLowerCase();
        const camera = camRaw === "back" || camRaw === "front" ? camRaw : null;

        const now = new Date();
        const { workDate, localTime } = ammanNow(now);
        const type = punchTypeFor(localTime);

        // Double tap / retry guard: not stored, the earlier punch stands.
        const recent = await MobAttPunch.findOne({
            where: { empNo, status: "accepted", punchedAt: { [Op.gte]: new Date(now.getTime() - MIN_GAP_SECONDS * 1000) } },
        });
        if (recent) {
            removeUploaded(req);
            return res.status(429).json({ success: false, reason: "too_soon", message: "You already punched in the last 2 minutes." });
        }

        const erpEmp = await getErpEmployee(empNo);
        const setup = await MobAttEmployee.findOne({ where: { empNo } });
        const locations = await allowedLocationsFor(empNo, setup);

        let nearest = null;
        if (hasCoords) {
            for (const l of locations) {
                const d = distanceMeters(lat, lng, Number(l.lat), Number(l.lng));
                // "inside" is judged against each location's own radius, so the
                // best match is the one we are deepest inside (smallest d - r).
                if (!nearest || d - l.radiusM < nearest.d - nearest.loc.radiusM) nearest = { loc: l, d };
            }
        }

        // Same exact point as an earlier punch = a reused saved location.
        let samePoint = null;
        if (hasCoords && accuracyM != null && accuracyM < SAME_POINT_MAX_ACCURACY_M) {
            samePoint = await MobAttPunch.findOne({
                where: {
                    empNo, lat: lat.toFixed(7), lng: lng.toFixed(7),
                    punchedAt: { [Op.gte]: new Date(now.getTime() - SAME_POINT_LOOKBACK_DAYS * 86400000) },
                },
                attributes: ["id"],
            });
        }

        let rejectReason = null;
        if (!setup?.isActive) rejectReason = "not_enabled";
        else if (!locations.length) rejectReason = "no_location";
        else if (!req.file) rejectReason = "no_selfie";
        else if (camera === "back" && !setup.allowBackCamera) rejectReason = "back_camera_off";
        else if (!hasCoords) rejectReason = "no_gps";
        else if (mocked) rejectReason = "mocked";
        else if (source === "web" && !hasAltitude) rejectReason = "not_gps";
        else if (locationAgeS == null || locationAgeS < -30 || locationAgeS > MAX_LOCATION_AGE_S || samePoint) rejectReason = "stale_location";
        else if (accuracyM == null || accuracyM > MAX_ACCURACY_M) rejectReason = "low_accuracy";
        else if (!nearest || nearest.d > nearest.loc.radiusM) rejectReason = "outside";

        const punch = await MobAttPunch.create({
            empNo,
            compNo: erpEmp?.compNo ?? null,
            punchType: type,
            punchedAt: now,
            workDate,
            localTime,
            lat: hasCoords ? lat : null,
            lng: hasCoords ? lng : null,
            accuracyM,
            mocked,
            locationId: nearest?.loc.id ?? null,
            distanceM: nearest ? Math.round(nearest.d) : null,
            status: rejectReason ? "rejected" : "accepted",
            rejectReason,
            selfieFile: req.file ? path.basename(req.file.path) : null,
            deviceInfo,
            camera,
        });

        if (!rejectReason) {
            const row = await refreshSheetRow(empNo, erpEmp?.compNo ?? null, workDate);
            if (row?.postedAt) await punch.update({ afterPosting: true });
        }

        res.status(rejectReason ? 422 : 200).json({
            success: !rejectReason,
            reason: rejectReason,
            punch: {
                id: punch.id, type, workDate, time: localTime, status: punch.status,
                locationName: nearest?.loc.name ?? null,
                distanceM: punch.distanceM,
                radiusM: nearest?.loc.radiusM ?? null,
                accuracyM,
            },
        });
    } catch (err) {
        removeUploaded(req);
        console.error("❌ MOBILE ATTENDANCE PUNCH ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save the punch" });
    }
});

// =========================================================================
// HR SIDE
// =========================================================================
router.use("/hr", authenticateToken, HR, blockGmWrites);

// ---- Locations ----------------------------------------------------------
router.get("/hr/locations", async (req, res) => {
    try {
        const rows = await MobAttLocation.findAll({ order: [["isActive", "DESC"], ["kind", "ASC"], ["name", "ASC"]] });
        const counts = await MobAttEmployeeLocation.findAll({
            attributes: ["locationId", [MobAttEmployeeLocation.sequelize.fn("COUNT", "*"), "n"]],
            group: ["locationId"], raw: true,
        });
        const byLoc = Object.fromEntries(counts.map((c) => [c.locationId, Number(c.n)]));
        res.json({ success: true, items: rows.map((l) => ({ ...locationJson(l), employeeCount: byLoc[l.id] || 0 })) });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE LOCATIONS ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load locations" });
    }
});

function parseLocationBody(body, partial = false) {
    const out = {};
    const errors = [];
    if (!partial || body.name !== undefined) {
        const name = String(body.name || "").trim();
        if (!name) errors.push("Name is required"); else out.name = name.slice(0, 120);
    }
    if (!partial || body.kind !== undefined) {
        if (!["company", "project", "personal"].includes(body.kind)) errors.push("Kind must be company, project or personal");
        else out.kind = body.kind;
    }
    if (!partial || body.lat !== undefined || body.lng !== undefined) {
        const lat = Number(body.lat), lng = Number(body.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) errors.push("Pick the location on the map");
        else { out.lat = lat; out.lng = lng; }
    }
    if (!partial || body.radiusM !== undefined) {
        const r = intOrNull(body.radiusM);
        if (r == null || r < MIN_RADIUS_M || r > MAX_RADIUS_M) errors.push(`Radius must be ${MIN_RADIUS_M}-${MAX_RADIUS_M} m`);
        else out.radiusM = r;
    }
    if (body.notes !== undefined) out.notes = body.notes ? String(body.notes).slice(0, 255) : null;
    if (partial && body.isActive !== undefined) out.isActive = !!body.isActive;
    return { out, errors };
}

router.post("/hr/locations", async (req, res) => {
    const { out, errors } = parseLocationBody(req.body);
    if (errors.length) return res.status(400).json({ success: false, message: errors.join("; ") });
    try {
        const row = await MobAttLocation.create({ ...out, createdByUserId: req.user.userId });
        res.json({ success: true, item: locationJson(row) });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE LOCATION CREATE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save the location" });
    }
});

router.patch("/hr/locations/:id", async (req, res) => {
    const { out, errors } = parseLocationBody(req.body, true);
    if (errors.length) return res.status(400).json({ success: false, message: errors.join("; ") });
    try {
        const row = await MobAttLocation.findByPk(req.params.id);
        if (!row) return res.status(404).json({ success: false, message: "Location not found" });
        await row.update(out);
        res.json({ success: true, item: locationJson(row) });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE LOCATION UPDATE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save the location" });
    }
});

// A location that punches already point to is only deactivated (kept as
// evidence); an unused one is deleted.
router.delete("/hr/locations/:id", async (req, res) => {
    try {
        const row = await MobAttLocation.findByPk(req.params.id);
        if (!row) return res.status(404).json({ success: false, message: "Location not found" });
        const used = await MobAttPunch.count({ where: { locationId: row.id } });
        if (used) {
            await row.update({ isActive: false });
            return res.json({ success: true, deactivated: true });
        }
        await MobAttEmployeeLocation.destroy({ where: { locationId: row.id } });
        await row.destroy();
        res.json({ success: true, deleted: true });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE LOCATION DELETE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to delete the location" });
    }
});

// ---- Employees ----------------------------------------------------------
router.get("/hr/employee-search", async (req, res) => {
    try {
        const scope = await hrScopeSet(req);
        const found = (await searchErpEmployees(req.query.q)).filter((e) => !scope || scope.has(e.empNo));
        res.json({ success: true, items: found.map(employeeJson) });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE EMPLOYEE SEARCH ERROR:", err);
        res.status(500).json({ success: false, message: "Search failed" });
    }
});

router.get("/hr/employees", async (req, res) => {
    try {
        const scope = await hrScopeSet(req);
        const rows = (await MobAttEmployee.findAll({ order: [["empNo", "ASC"]] })).filter((r) => !scope || scope.has(r.empNo));
        const links = await MobAttEmployeeLocation.findAll({ where: { empNo: { [Op.in]: rows.map((r) => r.empNo) } } });
        const emps = await loadErpEmployees();
        res.json({
            success: true,
            items: rows.map((r) => ({
                empNo: r.empNo,
                isActive: r.isActive,
                allCompanySites: r.allCompanySites,
                allowBackCamera: r.allowBackCamera,
                notes: r.notes,
                locationIds: links.filter((l) => l.empNo === r.empNo).map((l) => l.locationId),
                employee: employeeJson(emps.get(r.empNo)),
            })),
        });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE EMPLOYEES ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load employees" });
    }
});

// PUT /hr/employees/:empNo -- create or update one employee's setup.
// Body: { isActive, allCompanySites, allowBackCamera, locationIds: number[], notes }
router.put("/hr/employees/:empNo", async (req, res) => {
    const empNo = intOrNull(req.params.empNo);
    if (!empNo) return res.status(400).json({ success: false, message: "Bad employee number" });
    if (!(await assertInScope(req, res, empNo))) return;
    try {
        const emp = await getErpEmployee(empNo);
        if (!emp || !emp.active) return res.status(400).json({ success: false, message: "No active ERP employee with this number" });
        const locationIds = Array.isArray(req.body.locationIds) ? [...new Set(req.body.locationIds.map(intOrNull).filter(Boolean))] : [];
        if (locationIds.length) {
            const found = await MobAttLocation.count({ where: { id: { [Op.in]: locationIds } } });
            if (found !== locationIds.length) return res.status(400).json({ success: false, message: "Unknown location in the list" });
        }
        const values = {
            isActive: req.body.isActive !== false,
            allCompanySites: !!req.body.allCompanySites,
            allowBackCamera: !!req.body.allowBackCamera,
            notes: req.body.notes ? String(req.body.notes).slice(0, 255) : null,
        };
        const [row, created] = await MobAttEmployee.findOrCreate({ where: { empNo }, defaults: { ...values, createdByUserId: req.user.userId } });
        if (!created) await row.update(values);
        await MobAttEmployeeLocation.destroy({ where: { empNo, locationId: { [Op.notIn]: locationIds.length ? locationIds : [0] } } });
        for (const locationId of locationIds) await MobAttEmployeeLocation.findOrCreate({ where: { empNo, locationId } });
        res.json({ success: true, created });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE EMPLOYEE SAVE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save the employee" });
    }
});

router.delete("/hr/employees/:empNo", async (req, res) => {
    const empNo = intOrNull(req.params.empNo);
    if (!empNo) return res.status(400).json({ success: false, message: "Bad employee number" });
    if (!(await assertInScope(req, res, empNo))) return;
    try {
        await MobAttEmployeeLocation.destroy({ where: { empNo } });
        await MobAttEmployee.destroy({ where: { empNo } });
        res.json({ success: true });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE EMPLOYEE DELETE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to remove the employee" });
    }
});

// ---- Punches ------------------------------------------------------------
// GET /hr/punches?date=YYYY-MM-DD&status=accepted|rejected|all&empNo=
router.get("/hr/punches", async (req, res) => {
    try {
        const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || "") ? req.query.date : todayAmman();
        const where = { workDate: date };
        if (req.query.status === "accepted" || req.query.status === "rejected") where.status = req.query.status;
        const empFilter = intOrNull(req.query.empNo);
        if (empFilter) where.empNo = empFilter;
        const scope = await hrScopeSet(req);
        const rows = (await MobAttPunch.findAll({ where, order: [["punchedAt", "DESC"]], limit: 1000 }))
            .filter((p) => !scope || scope.has(p.empNo));
        const [emps, locs] = await Promise.all([
            loadErpEmployees(),
            MobAttLocation.findAll({ where: { id: { [Op.in]: [...new Set(rows.map((r) => r.locationId).filter(Boolean))] } } }),
        ]);
        const locById = Object.fromEntries(locs.map((l) => [l.id, l]));
        res.json({
            success: true,
            date,
            items: rows.map((p) => ({
                id: p.id, empNo: p.empNo, type: p.punchType, time: p.localTime, punchedAt: p.punchedAt,
                status: p.status, rejectReason: p.rejectReason,
                lat: p.lat != null ? Number(p.lat) : null, lng: p.lng != null ? Number(p.lng) : null,
                accuracyM: p.accuracyM, mocked: p.mocked, distanceM: p.distanceM,
                location: p.locationId && locById[p.locationId] ? { id: p.locationId, name: locById[p.locationId].name, radiusM: locById[p.locationId].radiusM } : null,
                hasSelfie: !!p.selfieFile,
                afterPosting: p.afterPosting,
                deviceInfo: p.deviceInfo,
                camera: p.camera,
                employee: employeeJson(emps.get(p.empNo)),
            })),
        });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE PUNCHES ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load punches" });
    }
});

router.get("/hr/punches/:id/selfie", async (req, res) => {
    try {
        const p = await MobAttPunch.findByPk(req.params.id);
        if (!p?.selfieFile) return res.status(404).json({ success: false, message: "No photo" });
        if (!(await assertInScope(req, res, p.empNo))) return;
        const file = path.join(selfieDir, path.basename(p.selfieFile));
        if (!fs.existsSync(file)) return res.status(404).json({ success: false, message: "Photo file missing" });
        res.setHeader("Cache-Control", "private, max-age=3600");
        res.sendFile(file);
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE SELFIE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load the photo" });
    }
});

// ---- Flagged days (2026-12-19) -------------------------------------------
// A day is flagged when any accepted selfie of it was taken with the back
// camera or its face check is red / orange / gray. Such a day must be
// confirmed by HR (POST /hr/sheet/:id/face-confirm) before it is posted.
const FLAG_FACE_LEVELS = ["red", "orange", "gray"];
function isFlaggedDay(list, face) {
    return (list || []).some((p) => p.camera === "back") || FLAG_FACE_LEVELS.includes(face?.level);
}
// Row ids (of the given rows) that are flagged and not yet confirmed.
async function unconfirmedFlaggedIds(rows) {
    const todo = rows.filter((r) => !r.faceConfirmedAt);
    if (!todo.length) return new Set();
    const punches = await MobAttPunch.findAll({
        where: { status: "accepted", [Op.or]: todo.map((r) => ({ empNo: r.empNo, workDate: r.workDate })) },
        attributes: ["id", "empNo", "workDate", "camera"], raw: true,
    });
    const scores = punches.length ? await MobAttFaceScore.findAll({
        where: { punchId: { [Op.in]: punches.map((p) => p.id) } },
        attributes: ["punchId", "status", "refScore", "bestOtherEmpNo", "bestOtherScore"], raw: true,
    }) : [];
    const scoreOf = Object.fromEntries(scores.map((x) => [String(x.punchId), x]));
    const out = new Set();
    for (const r of todo) {
        const list = punches.filter((p) => p.empNo === r.empNo && String(p.workDate) === String(r.workDate));
        const flagged = list.some((p) => p.camera === "back"
            || FLAG_FACE_LEVELS.includes(faceFlag(scoreOf[String(p.id)])?.level));
        if (flagged) out.add(r.id);
    }
    return out;
}

// ---- Daily sheet ---------------------------------------------------------
// GET /hr/sheet?posted=no|yes|all&dateFrom&dateTo&search&face=flagged
router.get("/hr/sheet", async (req, res) => {
    try {
        const where = {};
        if (req.query.posted === "yes") where.postedAt = { [Op.ne]: null };
        // "Not posted" also lists posted days that changed after the post.
        else if (req.query.posted !== "all") where[Op.or] = [{ postedAt: null }, literal(NEEDS_REPOST_SQL)];
        const { dateFrom, dateTo } = req.query;
        if (dateFrom || dateTo) {
            where.workDate = {};
            if (/^\d{4}-\d{2}-\d{2}$/.test(dateFrom || "")) where.workDate[Op.gte] = dateFrom;
            if (/^\d{4}-\d{2}-\d{2}$/.test(dateTo || "")) where.workDate[Op.lte] = dateTo;
        }
        const emps = await loadErpEmployees();
        const search = String(req.query.search || "").trim().toLowerCase();
        if (search) {
            const ids = /^\d+$/.test(search) ? [Number(search)]
                : [...emps.values()].filter((e) => (e.nameAr || "").toLowerCase().includes(search) || (e.nameEn || "").toLowerCase().includes(search)).map((e) => e.empNo);
            where.empNo = { [Op.in]: ids.length ? ids : [0] };
        }
        const scope = await hrScopeSet(req);
        const rows = (await MobAttSheetRow.findAll({ where, order: [["workDate", "DESC"], ["empNo", "ASC"]], limit: 2000 }))
            .filter((r) => !scope || scope.has(r.empNo));

        // Punch counts per row so HR sees how many readings fed it.
        const punchRows = rows.length ? await MobAttPunch.findAll({
            where: { status: "accepted", [Op.or]: rows.map((r) => ({ empNo: r.empNo, workDate: r.workDate })) },
            attributes: ["id", "empNo", "workDate", "punchType", "localTime", "selfieFile", "camera"],
            order: [["punchedAt", "ASC"]],
        }) : [];
        const punchesByKey = {};
        for (const p of punchRows) (punchesByKey[`${p.empNo}|${p.workDate}`] ||= []).push({ id: p.id, type: p.punchType, time: p.localTime, hasSelfie: !!p.selfieFile, camera: p.camera });
        // Selfies for the sheet row (2026-12-13): the first IN and the last OUT
        // punch of the day -- the same punches refreshSheetRow takes times from.
        const selfiesOf = (list = []) => {
            const firstIn = list.find((p) => p.type === "IN");
            const outs = list.filter((p) => p.type === "OUT" && (!firstIn || p.time >= firstIn.time));
            const lastOut = outs[outs.length - 1];
            return {
                inPunchId: firstIn?.hasSelfie ? firstIn.id : null,
                outPunchId: lastOut?.hasSelfie ? lastOut.id : null,
            };
        };

        // Face check (2026-12-15): every accepted punch of the day is scored;
        // the row shows the worst one, plus the in/out selfie flags.
        const scoreRows = punchRows.length ? await MobAttFaceScore.findAll({
            where: { punchId: { [Op.in]: punchRows.map((p) => p.id) } },
            attributes: ["punchId", "status", "refScore", "bestOtherEmpNo", "bestOtherScore"], raw: true,
        }) : [];
        const scoreOf = Object.fromEntries(scoreRows.map((x) => [String(x.punchId), x]));
        const refEmpNos = [...new Set([...rows.map((r) => r.empNo), ...scoreRows.map((x) => x.bestOtherEmpNo).filter(Boolean)])];
        const refOf = Object.fromEntries((refEmpNos.length ? await MobAttFaceRef.findAll({
            where: { empNo: { [Op.in]: refEmpNos } }, attributes: ["empNo", "punchId", "source"], raw: true,
        }) : []).map((x) => [String(x.empNo), x]));
        const RANK = { red: 4, orange: 3, gray: 2, none: 1, green: 0 };
        const faceOf = (empNo, list = []) => {
            let worst = null;
            for (const p of list) {
                const sc = scoreOf[String(p.id)];
                const f = faceFlag(sc);
                if (!f || (worst && RANK[f.level] <= RANK[worst.level])) continue;
                const other = f.level === "red" ? sc.bestOtherEmpNo : null;
                worst = {
                    ...f, punchId: p.id, type: p.type, time: p.time,
                    refScore: sc.refScore, otherScore: sc.bestOtherScore,
                    refPunchId: refOf[String(empNo)]?.punchId ?? null,
                    refSource: refOf[String(empNo)]?.source ?? null,
                    refUploaded: !!refOf[String(empNo)] && !refOf[String(empNo)].punchId,
                    otherEmpNo: other,
                    otherEmployee: other ? employeeJson(emps.get(other)) : null,
                    otherRefPunchId: other ? refOf[String(other)]?.punchId ?? null : null,
                    otherRefUploaded: !!(other && refOf[String(other)] && !refOf[String(other)].punchId),
                };
            }
            return worst;
        };
        const levelOf = (id) => (id ? faceFlag(scoreOf[String(id)])?.level ?? null : null);

        const locIds = [...new Set(rows.flatMap((r) => [r.inLocationId, r.outLocationId]).filter(Boolean))];
        const locs = locIds.length ? await MobAttLocation.findAll({ where: { id: { [Op.in]: locIds } } }) : [];
        const locName = Object.fromEntries(locs.map((l) => [l.id, l.name]));
        const userNames = await resolveUserNames(rows.flatMap((r) => [r.postedByUserId, r.faceConfirmedByUserId]).filter(Boolean));

        const items = rows.map((r) => {
            const list = punchesByKey[`${r.empNo}|${r.workDate}`];
            const sel = selfiesOf(list);
            const face = faceOf(r.empNo, list);
            const flaggedDay = isFlaggedDay(list, face);
            return {
                id: r.id, empNo: r.empNo, compNo: r.compNo, workDate: r.workDate,
                inTime: r.inTime, outTime: r.outTime,
                inLocation: r.inLocationId ? locName[r.inLocationId] || null : null,
                outLocation: r.outLocationId ? locName[r.outLocationId] || null : null,
                isEdited: r.isEdited, hrNote: r.hrNote,
                postedAt: r.postedAt,
                needsRepost: needsRepost(r),
                postedInTime: r.postedInTime, postedOutTime: r.postedOutTime,
                postedBy: r.postedByUserId ? (userNames[r.postedByUserId]?.name || null) : null,
                punches: (punchesByKey[`${r.empNo}|${r.workDate}`] || []).map(({ type, time, camera }) => ({ type, time, camera })),
                // Any accepted punch of the day taken with the back camera.
                backCamera: (list || []).some((p) => p.camera === "back"),
                ...sel,
                inFace: levelOf(sel.inPunchId),
                outFace: levelOf(sel.outPunchId),
                face,
                flagged: flaggedDay,
                faceConfirmedAt: r.faceConfirmedAt,
                faceConfirmedBy: r.faceConfirmedByUserId ? (userNames[r.faceConfirmedByUserId]?.name || null) : null,
                needsFaceConfirm: flaggedDay && !r.faceConfirmedAt,
                employee: employeeJson(emps.get(r.empNo)),
            };
        });
        const flagged = (i) => i.flagged;
        res.json({ success: true, items: req.query.face === "flagged" ? items.filter(flagged) : items });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE SHEET ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load the sheet" });
    }
});

// ---- Face reference photo (2026-12-15) ------------------------------------
// GET /hr/face/:empNo -- the current reference and recent usable selfies.
router.get("/hr/face/:empNo", async (req, res) => {
    try {
        const empNo = intOrNull(req.params.empNo);
        if (!empNo) return res.status(400).json({ success: false, message: "Bad employee number" });
        if (!(await assertInScope(req, res, empNo))) return;
        const ref = await MobAttFaceRef.findByPk(empNo, { attributes: ["punchId", "source", "chosenByUserId", "updatedAt"], raw: true });
        const scores = await MobAttFaceScore.findAll({
            where: { empNo, embedding: { [Op.ne]: null } },
            attributes: ["punchId", "status", "refScore"], order: [["punchId", "DESC"]], limit: 40, raw: true,
        });
        const punches = scores.length ? await MobAttPunch.findAll({
            where: { id: { [Op.in]: scores.map((x) => x.punchId) } },
            attributes: ["id", "workDate", "localTime", "punchType"], raw: true,
        }) : [];
        const pOf = Object.fromEntries(punches.map((p) => [String(p.id), p]));
        const names = ref?.chosenByUserId ? await resolveUserNames([ref.chosenByUserId]) : {};
        res.json({
            success: true,
            ref: ref ? { punchId: ref.punchId, source: ref.source, uploaded: ref.source === "hr" && !ref.punchId, chosenBy: names[ref.chosenByUserId]?.name || null, at: ref.updatedAt } : null,
            photos: scores.filter((x) => pOf[String(x.punchId)]).map((x) => {
                const p = pOf[String(x.punchId)];
                return { punchId: x.punchId, workDate: p.workDate, time: p.localTime, type: p.punchType, status: x.status, refScore: x.refScore };
            }),
        });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE FACE REF ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load the reference photo" });
    }
});

// PUT /hr/face/:empNo/ref { punchId } -- HR chooses the reference photo.
router.put("/hr/face/:empNo/ref", HR_CONFIRM, async (req, res) => {
    try {
        const empNo = intOrNull(req.params.empNo);
        const punchId = intOrNull(req.body.punchId);
        if (!empNo || !punchId) return res.status(400).json({ success: false, message: "Employee and photo are required" });
        if (!(await assertInScope(req, res, empNo))) return;
        await setHrRef(empNo, punchId, req.user.userId);
        res.json({ success: true });
    } catch (err) {
        if (err.status === 400) return res.status(400).json({ success: false, message: err.message });
        console.error("❌ MOBILE ATTENDANCE FACE REF SET ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to set the reference photo" });
    }
});

// POST /hr/face/:empNo/ref-upload (multipart "photo") -- HR uploads a photo
// as the reference (2026-12-19). Refused unless it shows one clear face.
router.post("/hr/face/:empNo/ref-upload", HR_CONFIRM, uploadRefPhoto, async (req, res) => {
    try {
        const empNo = intOrNull(req.params.empNo);
        if (!empNo) return res.status(400).json({ success: false, message: "Bad employee number" });
        if (!req.file?.buffer) return res.status(400).json({ success: false, message: "Choose a photo" });
        if (!(await assertInScope(req, res, empNo))) return;
        await setUploadedRef(empNo, req.file.buffer, req.user.userId);
        res.json({ success: true });
    } catch (err) {
        if (err.status === 400) return res.status(400).json({ success: false, message: err.message });
        console.error("❌ MOBILE ATTENDANCE FACE REF UPLOAD ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save the photo" });
    }
});

// GET /hr/face/:empNo/ref-photo -- the uploaded reference photo.
router.get("/hr/face/:empNo/ref-photo", async (req, res) => {
    try {
        const empNo = intOrNull(req.params.empNo);
        if (!empNo) return res.status(400).json({ success: false, message: "Bad employee number" });
        if (!(await assertInScope(req, res, empNo))) return;
        const file = uploadedRefFile(empNo);
        if (!fs.existsSync(file)) return res.status(404).json({ success: false, message: "No uploaded photo" });
        res.setHeader("Cache-Control", "private, no-cache");
        res.sendFile(file);
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE FACE REF PHOTO ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load the photo" });
    }
});

// ---- Settings (2026-12-19) ------------------------------------------------
// GET /hr/settings -- photo retention; PUT (admin only) { photoRetentionMonths }.
router.get("/hr/settings", async (req, res) => {
    try {
        const row = await getMobAttSettings();
        const months = await retentionMonths();
        res.json({
            success: true,
            photoRetentionMonths: months,
            options: RETENTION_OPTIONS,
            keepFrom: cutoffDate(months),
            lastCleanupAt: row.lastCleanupAt,
            lastCleanupCount: row.lastCleanupCount,
            canEdit: req.user.role === "admin",
        });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE SETTINGS ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load the settings" });
    }
});

router.put("/hr/settings", async (req, res) => {
    try {
        if (req.user.role !== "admin") return res.status(403).json({ success: false, message: "Only admin can change this" });
        const months = parseInt(req.body.photoRetentionMonths, 10);
        if (!RETENTION_OPTIONS.includes(months)) return res.status(400).json({ success: false, message: "Choose 3, 6 or 12 months" });
        const row = await getMobAttSettings();
        await row.update({ photoRetentionMonths: months, updatedByUserId: req.user.userId });
        res.json({ success: true, photoRetentionMonths: months, keepFrom: cutoffDate(months) });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE SETTINGS SAVE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save the settings" });
    }
});

// DELETE /hr/face/:empNo/ref -- back to the automatic pick.
router.delete("/hr/face/:empNo/ref", HR_CONFIRM, async (req, res) => {
    try {
        const empNo = intOrNull(req.params.empNo);
        if (!empNo) return res.status(400).json({ success: false, message: "Bad employee number" });
        if (!(await assertInScope(req, res, empNo))) return;
        await clearHrRef(empNo);
        res.json({ success: true });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE FACE REF CLEAR ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to reset the reference photo" });
    }
});

// PATCH /hr/sheet/:id -- HR fixes in/out before confirming. Body:
// { inTime: 'HH:MM'|'' , outTime: 'HH:MM'|'', hrNote }
router.patch("/hr/sheet/:id", async (req, res) => {
    try {
        const row = await MobAttSheetRow.findByPk(req.params.id);
        if (!row) return res.status(404).json({ success: false, message: "Row not found" });
        if (!(await assertInScope(req, res, row.empNo))) return;
        if (row.postedAt) return res.status(400).json({ success: false, message: "Already posted to the ERP; undo the post first" });
        const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;
        const { inTime, outTime, hrNote } = req.body;
        for (const [k, v] of [["inTime", inTime], ["outTime", outTime]]) {
            if (v != null && v !== "" && !timeRe.test(v)) return res.status(400).json({ success: false, message: `${k} must be HH:MM` });
        }
        const next = {
            inTime: inTime === "" ? null : (inTime ?? row.inTime),
            outTime: outTime === "" ? null : (outTime ?? row.outTime),
        };
        if (next.inTime && next.outTime && next.outTime <= next.inTime) {
            return res.status(400).json({ success: false, message: "Out time must be after in time" });
        }
        const changedTimes = next.inTime !== row.inTime || next.outTime !== row.outTime;
        await row.update({
            ...next,
            isEdited: row.isEdited || changedTimes,
            ...(hrNote !== undefined ? { hrNote: hrNote ? String(hrNote).slice(0, 255) : null } : {}),
        });
        res.json({ success: true });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE SHEET EDIT ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to update the row" });
    }
});

// POST /hr/sheet/:id/reset -- drop HR's edit, rebuild from the punches.
router.post("/hr/sheet/:id/reset", async (req, res) => {
    try {
        const row = await MobAttSheetRow.findByPk(req.params.id);
        if (!row) return res.status(404).json({ success: false, message: "Row not found" });
        if (!(await assertInScope(req, res, row.empNo))) return;
        if (row.postedAt) return res.status(400).json({ success: false, message: "Already posted to the ERP" });
        await row.update({ isEdited: false });
        await refreshSheetRow(row.empNo, row.compNo, row.workDate);
        res.json({ success: true });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE SHEET RESET ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to reset the row" });
    }
});

// POST /hr/sheet/confirm -- write the selected unposted rows into the ERP.
// Body: { ids: number[] }. Rows with no times at all, no company or an employee
// missing from the ERP are skipped and reported back.
router.post("/hr/sheet/confirm", HR_CONFIRM, async (req, res) => {
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(intOrNull).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ success: false, message: "No rows selected" });
    try {
        const scope = await hrScopeSet(req);
        const rows = (await MobAttSheetRow.findAll({ where: { id: { [Op.in]: ids } } }))
            .filter((r) => (!r.postedAt || needsRepost(r)) && (!scope || scope.has(r.empNo)));
        if (!rows.length) return res.status(400).json({ success: false, message: "None of the selected rows are pending" });

        const emps = await loadErpEmployees({ fresh: true });
        const byComp = {};
        for (const r of rows) {
            const compNo = emps.get(r.empNo)?.compNo ?? r.compNo;
            if (compNo != null) (byComp[compNo] ||= []).push(r.empNo);
        }
        const shiftByComp = {};
        const progByComp = {};
        for (const [comp, empNos] of Object.entries(byComp)) {
            const c = Number(comp);
            [shiftByComp[c], progByComp[c]] = await Promise.all([resolveShiftAssignments(c, empNos), getDailyPrograms(c)]);
        }

        const posted = [];
        const skipped = [];
        const needFace = await unconfirmedFlaggedIds(rows);
        for (const r of rows) {
            if (needFace.has(r.id)) { skipped.push({ id: r.id, reason: "face_not_confirmed" }); continue; }
            const emp = emps.get(r.empNo);
            const compNo = emp?.compNo ?? r.compNo;
            if (!emp || compNo == null) { skipped.push({ id: r.id, reason: "employee_not_in_erp" }); continue; }
            // A day with only an IN or only an OUT is posted as it is (HR's call);
            // the missing side goes in as the ERP's own "00:00".
            if (!r.inTime && !r.outTime) { skipped.push({ id: r.id, reason: "no_times" }); continue; }
            const shiftNo = shiftByComp[compNo]?.[r.empNo];
            const schedule = shiftNo != null ? progByComp[compNo]?.[String(shiftNo)] : undefined;
            try {
                const repost = !!r.postedAt;
                const book = await postDayToErp({
                    compNo, empNo: r.empNo, workDate: r.workDate,
                    inTime: r.inTime, outTime: r.outTime, shiftNo, schedule,
                    staleTimes: repost ? [r.postedInTime, r.postedOutTime] : [],
                });
                await r.update({
                    compNo,
                    postedAt: new Date(),
                    postedByUserId: req.user.userId,
                    // A re-post finds the summary row the first post made; undo
                    // must still know we created it.
                    postedAsNewRow: repost ? r.postedAsNewRow : book.postedAsNewRow,
                    postedShiftFields: repost ? (r.postedShiftFields || book.postedShiftFields) : book.postedShiftFields,
                    postedInTime: r.inTime,
                    postedOutTime: r.outTime,
                });
                posted.push(r.id);
            } catch (err) {
                console.error(`❌ MOBILE ATTENDANCE POST ROW ${r.id} ERROR:`, err);
                skipped.push({ id: r.id, reason: "erp_error" });
            }
        }
        res.json({ success: true, posted: posted.length, skipped });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE CONFIRM ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to post to the ERP" });
    }
});

// POST /hr/sheet/:id/undo -- take a posted day back out of the ERP; the
// row returns to pending (with its times) for HR to fix and confirm again.
// POST /hr/sheet/:id/face-confirm -- HR checked the photos of a flagged day
// and confirms it is the employee, so the day may be posted (2026-12-19).
router.post("/hr/sheet/:id/face-confirm", HR_CONFIRM, async (req, res) => {
    try {
        const row = await MobAttSheetRow.findByPk(req.params.id);
        if (!row) return res.status(404).json({ success: false, message: "Row not found" });
        if (!(await assertInScope(req, res, row.empNo))) return;
        await row.update({ faceConfirmedAt: new Date(), faceConfirmedByUserId: req.user.userId });
        res.json({ success: true });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE FACE CONFIRM ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to confirm" });
    }
});

router.post("/hr/sheet/:id/undo", HR_CONFIRM, async (req, res) => {
    try {
        const row = await MobAttSheetRow.findByPk(req.params.id);
        if (!row) return res.status(404).json({ success: false, message: "Row not found" });
        if (!(await assertInScope(req, res, row.empNo))) return;
        if (!row.postedAt) return res.status(400).json({ success: false, message: "This row is not posted" });
        await undoDayInErp({
            compNo: row.compNo, empNo: row.empNo, workDate: row.workDate,
            postedAsNewRow: row.postedAsNewRow, postedShiftFields: row.postedShiftFields,
            inTime: row.postedInTime, outTime: row.postedOutTime,
        });
        await row.update({
            postedAt: null, postedByUserId: null, postedAsNewRow: null, postedShiftFields: null,
            postedInTime: null, postedOutTime: null,
        });
        res.json({ success: true });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE UNDO ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to undo the post" });
    }
});

// DELETE /hr/sheet/:id -- discard an unposted row (its punches stay as
// evidence). A posted row must be undone first.
router.delete("/hr/sheet/:id", async (req, res) => {
    try {
        const row = await MobAttSheetRow.findByPk(req.params.id);
        if (!row) return res.status(404).json({ success: false, message: "Row not found" });
        if (!(await assertInScope(req, res, row.empNo))) return;
        if (row.postedAt) return res.status(400).json({ success: false, message: "Posted to the ERP; undo the post first" });
        await row.destroy();
        res.json({ success: true });
    } catch (err) {
        console.error("❌ MOBILE ATTENDANCE SHEET DELETE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to delete the row" });
    }
});

export default router;
