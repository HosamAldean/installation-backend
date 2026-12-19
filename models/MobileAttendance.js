// backend/models/MobileAttendance.js
// Mobile check-in / check-out by location (routes/mobileAttendance.js).
//
// Flow: HR sets up work locations (map point + radius) and turns mobile
// check-in on for chosen employees -> the employee punches IN/OUT from the
// mobile app with GPS + a selfie -> the server checks the location and
// stores the punch -> accepted punches build one daily sheet row per
// employee/day (first IN, last OUT) -> HR reviews/edits the sheet and
// confirms -> confirm writes the day into the ERP (TA_EmpTimeSheet +
// TA_ReadData), the same two tables the Ittihad clock import posts to.
//
// All app-owned tables on sequelizeUtf8 (MySQL, IIT_Petra) -- nothing here
// exists in the ERP until HR confirms a sheet row.
import { DataTypes } from 'sequelize';
import { sequelizeUtf8 } from '../config/db.js';

// A place employees may punch from: a company site (HQ, factory, ...), a
// project site, or a personal location for specific employees.
export const MobAttLocation = sequelizeUtf8.define('MobAttLocation', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    name: { type: DataTypes.STRING(120), allowNull: false },
    kind: { type: DataTypes.ENUM('company', 'project', 'personal'), allowNull: false, defaultValue: 'company' },
    lat: { type: DataTypes.DECIMAL(10, 7), allowNull: false },
    lng: { type: DataTypes.DECIMAL(10, 7), allowNull: false },
    radiusM: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 150 },
    notes: { type: DataTypes.STRING(255), allowNull: true },
    isActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    createdByUserId: { type: DataTypes.INTEGER, allowNull: true },
}, {
    tableName: 'MobAttLocations',
    timestamps: true,
});

// An employee HR has turned mobile check-in on for. allCompanySites = may
// punch at any active company-site location; specific locations (project
// sites, personal ones, or a subset of company sites) come from
// MobAttEmployeeLocation.
export const MobAttEmployee = sequelizeUtf8.define('MobAttEmployee', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    empNo: { type: DataTypes.INTEGER, allowNull: false },
    isActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    allCompanySites: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    // HR lets this employee take the check-in photo with the back camera
    // (2026-12-16); off by default.
    allowBackCamera: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    notes: { type: DataTypes.STRING(255), allowNull: true },
    createdByUserId: { type: DataTypes.INTEGER, allowNull: true },
}, {
    tableName: 'MobAttEmployees',
    timestamps: true,
    indexes: [{ unique: true, fields: ['empNo'] }],
});

export const MobAttEmployeeLocation = sequelizeUtf8.define('MobAttEmployeeLocation', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    empNo: { type: DataTypes.INTEGER, allowNull: false },
    locationId: { type: DataTypes.INTEGER, allowNull: false },
}, {
    tableName: 'MobAttEmployeeLocations',
    timestamps: true,
    indexes: [{ unique: true, fields: ['empNo', 'locationId'] }, { fields: ['locationId'] }],
});

// Every punch attempt, accepted or rejected, kept as evidence. Time is the
// SERVER's clock (punchedAt, UTC) -- the phone's clock is never trusted;
// workDate/localTime are that instant in Amman time.
export const MobAttPunch = sequelizeUtf8.define('MobAttPunch', {
    id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
    empNo: { type: DataTypes.INTEGER, allowNull: false },
    compNo: { type: DataTypes.INTEGER, allowNull: true },
    punchType: { type: DataTypes.ENUM('IN', 'OUT'), allowNull: false },
    punchedAt: { type: DataTypes.DATE, allowNull: false },
    workDate: { type: DataTypes.DATEONLY, allowNull: false },
    localTime: { type: DataTypes.STRING(5), allowNull: false }, // "HH:MM" Amman, 24h
    lat: { type: DataTypes.DECIMAL(10, 7), allowNull: true },
    lng: { type: DataTypes.DECIMAL(10, 7), allowNull: true },
    accuracyM: { type: DataTypes.INTEGER, allowNull: true },
    mocked: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    locationId: { type: DataTypes.INTEGER, allowNull: true }, // nearest allowed location
    distanceM: { type: DataTypes.INTEGER, allowNull: true },
    status: { type: DataTypes.ENUM('accepted', 'rejected'), allowNull: false },
    // not_enabled | no_location | outside | low_accuracy | mocked |
    // no_selfie | too_soon | not_gps | stale_location | back_camera_off
    rejectReason: { type: DataTypes.STRING(30), allowNull: true },
    selfieFile: { type: DataTypes.STRING(120), allowNull: true },
    deviceInfo: { type: DataTypes.STRING(160), allowNull: true },
    // Which camera took the selfie: 'front' | 'back' (2026-12-16; null for
    // older punches and app versions before 1.0.15 -- those were front only).
    camera: { type: DataTypes.STRING(8), allowNull: true },
    // True when the day's sheet row was already confirmed into the ERP when
    // this punch came in -- it is stored but does not change the sheet.
    afterPosting: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
}, {
    tableName: 'MobAttPunches',
    timestamps: true,
    indexes: [{ fields: ['empNo', 'workDate'] }, { fields: ['workDate', 'status'] }],
});

// One row per employee per day, built from accepted punches; HR reviews,
// edits and confirms it into the ERP -- same shape and bookkeeping as
// IttihadClockImportRow.
export const MobAttSheetRow = sequelizeUtf8.define('MobAttSheetRow', {
    id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
    empNo: { type: DataTypes.INTEGER, allowNull: false },
    compNo: { type: DataTypes.INTEGER, allowNull: true },
    workDate: { type: DataTypes.DATEONLY, allowNull: false },
    inTime: { type: DataTypes.STRING(5), allowNull: true },  // "HH:MM" 24h
    outTime: { type: DataTypes.STRING(5), allowNull: true },
    inLocationId: { type: DataTypes.INTEGER, allowNull: true },
    outLocationId: { type: DataTypes.INTEGER, allowNull: true },
    isEdited: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    hrNote: { type: DataTypes.STRING(255), allowNull: true },
    postedAt: { type: DataTypes.DATE, allowNull: true },
    postedByUserId: { type: DataTypes.INTEGER, allowNull: true },
    postedAsNewRow: { type: DataTypes.BOOLEAN, allowNull: true },
    postedShiftFields: { type: DataTypes.BOOLEAN, allowNull: true },
    // The exact times written to TA_ReadData, so undo deletes exactly those.
    postedInTime: { type: DataTypes.STRING(5), allowNull: true },
    postedOutTime: { type: DataTypes.STRING(5), allowNull: true },
    // A day flagged by the face check / back camera must be confirmed by HR
    // (photos checked) before it can be posted to the ERP (2026-12-19).
    faceConfirmedAt: { type: DataTypes.DATE, allowNull: true },
    faceConfirmedByUserId: { type: DataTypes.INTEGER, allowNull: true },
}, {
    tableName: 'MobAttSheetRows',
    timestamps: true,
    indexes: [{ unique: true, fields: ['empNo', 'workDate'] }, { fields: ['workDate'] }],
});

// ---- Face match (silent mode from 2026-12-14, utils/faceMatch.js) --------
// Face code (SFace, 128 float32 = 512 bytes) and checks for one selfie.
// Computed in the background after the punch is stored; never blocks it.
// status: ok | no_face | dark | multi (more than one face; the largest is
// used) | error.
export const MobAttFaceScore = sequelizeUtf8.define('MobAttFaceScore', {
    punchId: { type: DataTypes.BIGINT, primaryKey: true },
    empNo: { type: DataTypes.INTEGER, allowNull: false },
    status: { type: DataTypes.STRING(12), allowNull: false },
    detScore: { type: DataTypes.FLOAT, allowNull: true },    // face detector confidence 0..1
    faceCount: { type: DataTypes.INTEGER, allowNull: true },
    faceSizePx: { type: DataTypes.INTEGER, allowNull: true }, // face box width in the photo
    brightness: { type: DataTypes.FLOAT, allowNull: true },   // mean 0..255
    embedding: { type: DataTypes.BLOB, allowNull: true },
    selfieHash: { type: DataTypes.STRING(64), allowNull: true },
    // Against the employee's own reference (MobAttFaceRefs).
    refScore: { type: DataTypes.FLOAT, allowNull: true },     // cosine similarity
    // Best match among every OTHER employee's reference: catches A's face
    // on B's punch even when B's reference is poor.
    bestOtherEmpNo: { type: DataTypes.INTEGER, allowNull: true },
    bestOtherScore: { type: DataTypes.FLOAT, allowNull: true },
    modelVersion: { type: DataTypes.STRING(40), allowNull: true },
}, {
    tableName: 'MobAttFaceScores',
    timestamps: true,
    indexes: [{ fields: ['empNo'] }, { fields: ['selfieHash'] }],
});

// One reference face per employee. source 'auto' = picked by the server
// (the selfie most like the employee's other selfies, for calibration);
// 'hr' = chosen by HR -- auto never replaces an HR choice.
export const MobAttFaceRef = sequelizeUtf8.define('MobAttFaceRef', {
    empNo: { type: DataTypes.INTEGER, primaryKey: true },
    punchId: { type: DataTypes.BIGINT, allowNull: true },
    embedding: { type: DataTypes.BLOB, allowNull: false },
    source: { type: DataTypes.STRING(8), allowNull: false, defaultValue: 'auto' },
    chosenByUserId: { type: DataTypes.INTEGER, allowNull: true },
    modelVersion: { type: DataTypes.STRING(40), allowNull: true },
}, {
    tableName: 'MobAttFaceRefs',
    timestamps: true,
});

// ---- Settings (2026-12-19) -------------------------------------------------
// One row. photoRetentionMonths: check-in selfies older than this are deleted
// every night (utils/mobAttRetention.js); admin picks 3, 6 or 12 months.
export const MobAttSetting = sequelizeUtf8.define('MobAttSetting', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    photoRetentionMonths: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 6 },
    updatedByUserId: { type: DataTypes.INTEGER, allowNull: true },
    lastCleanupAt: { type: DataTypes.DATE, allowNull: true },
    lastCleanupCount: { type: DataTypes.INTEGER, allowNull: true },
    // Employees already auto-added as new hires (JSON array), so one HR
    // removed is never added back (2026-12-19).
    autoAddedEmpNos: { type: DataTypes.TEXT, allowNull: true },
}, {
    tableName: 'MobAttSettings',
    timestamps: true,
});
