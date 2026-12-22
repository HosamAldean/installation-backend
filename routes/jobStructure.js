// backend/routes/jobStructure.js
// Job Structure page (2026-12-21): Petra (company 1) org chart by 2024 job
// code -> employees in each position -> one employee's details (photo, dates,
// and with the salary key the basic salary + salary changes). Job description
// files: the 2009 PDFs (<oldCode>.pdf) or a file HR uploaded for the position,
// all in private-uploads/job-descriptions, served only through this route.
// Keys: hr.job_structure (view), hr.job_structure_salary, hr.job_structure_edit.
// The ERP is only read; positions/mapping live in HrJobPositions/HrJobErpMaps.
import express from "express";
import fs from "fs";
import path from "path";
import multer from "multer";
import sharp from "sharp";
import { withSqlRetry } from "../config/db.js";
import { authenticateToken } from "../middleware/auth.js";
import { requirePermission, blockGmWrites, getPermissionsForRole } from "../middleware/permissions.js";
import { PERMISSIONS } from "../constants/permissions.js";
import { HrJobPosition, HrJobErpMap, HrJobExcludedEmp, HrJobExtraRole } from "../models/HrJobStructure.js";
import { resolveUserNames } from "../utils/userLookup.js";
import { decodeBmp } from "../utils/bmpDecode.js";

const router = express.Router();
const VIEW = requirePermission(PERMISSIONS.HR_JOB_STRUCTURE);
const EDIT = requirePermission(PERMISSIONS.HR_JOB_STRUCTURE_EDIT);
const EXCLUDE = requirePermission(PERMISSIONS.HR_JOB_STRUCTURE_EXCLUDE);

async function isExcluded(empNo) {
    return !!(await HrJobExcludedEmp.findByPk(empNo, { attributes: ["empNo"] }));
}
const COMP = 1;

const descDir = path.resolve(process.cwd(), "private-uploads/job-descriptions");
const photoCacheDir = path.resolve(process.cwd(), "private-uploads/emp-photo-cache");
fs.mkdirSync(descDir, { recursive: true });
fs.mkdirSync(photoCacheDir, { recursive: true });

async function hasKey(req, key) {
    if (req.user.role === "admin") return true;
    return (await getPermissionsForRole(req.user.role)).includes(key);
}

function parseIntParam(v) {
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 ? n : null;
}

const toDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);

// Second org level of WPlaceDesc (same rule as utils/employeeLookup.js).
function departmentOf(w) {
    if (!w) return null;
    const levels = String(w).split(/\s{2,}/).map((x) => x.trim()).filter(Boolean);
    return levels[1] ?? null;
}

// Description files available for a position: the uploaded one first, then
// the 2009 PDFs named by old code (and by its own code, e.g. 1004.pdf).
// Files HR removed from the position (hiddenFiles) are left out; pass
// withHidden to get only those instead.
function hiddenFilesOf(p) {
    return new Set(String(p.hiddenFiles || "").split(",").map((f) => f.trim()).filter(Boolean));
}

function descFilesFor(p, onDisk, withHidden = false) {
    const out = [];
    const hidden = hiddenFilesOf(p);
    if (p.descFile && onDisk.has(p.descFile)) out.push({ file: p.descFile, name: p.descName || p.descFile, kind: "uploaded" });
    const codes = [p.code, ...String(p.oldCodes || "").split(",").map((c) => c.trim()).filter(Boolean)];
    for (const c of codes) {
        const f = `${c}.pdf`;
        if (onDisk.has(f) && !out.some((x) => x.file === f)) out.push({ file: f, name: f, kind: String(c) === String(p.code) ? "current" : "2009" });
    }
    return out.filter((x) => (x.kind === "uploaded" ? !withHidden : hidden.has(x.file) === withHidden));
}

// ------------------------------------------------------------------
// GET /tree -- positions, every active company-1 employee with their
// position, and the ERP job codes in use (for mapping).
// ------------------------------------------------------------------
router.get("/tree", authenticateToken, VIEW, async (req, res) => {
    try {
        const [positions, maps, onDiskList, emps, canSalary, canEdit, canExclude, excludedRows, extraRows] = await Promise.all([
            HrJobPosition.findAll({ order: [["sortOrder", "ASC"], ["code", "ASC"]] }),
            HrJobErpMap.findAll(),
            fs.promises.readdir(descDir).catch(() => []),
            withSqlRetry("erp", (pool) => pool.request().input("c", COMP).query(`
                SELECT e.Emp_num AS empNo, e.EmpName AS name, e.EmpEngName AS nameEn, e.Job_code AS jobCode,
                       j.job_Desc AS jobTitle, e.WPlaceDesc, e.Apt_Date,
                       CASE WHEN e.EmpImg IS NOT NULL AND DATALENGTH(e.EmpImg) > 100 THEN 1 ELSE 0 END AS hasPhoto
                FROM [DB].dbo.PayEmp e
                LEFT JOIN [DB].dbo.Pay_Job j ON j.job_code = e.Job_code AND j.Comp_num = e.Comp_num
                WHERE e.Comp_num = @c AND e.Work_status = '1'
                ORDER BY e.Emp_num`)),
            hasKey(req, PERMISSIONS.HR_JOB_STRUCTURE_SALARY),
            hasKey(req, PERMISSIONS.HR_JOB_STRUCTURE_EDIT),
            hasKey(req, PERMISSIONS.HR_JOB_STRUCTURE_EXCLUDE),
            HrJobExcludedEmp.findAll({ order: [["createdAt", "DESC"]] }),
            HrJobExtraRole.findAll({ order: [["createdAt", "ASC"]] }),
        ]);
        const excludedSet = new Set(excludedRows.map((x) => x.empNo));
        const onDisk = new Set(onDiskList);
        const mapBy = new Map(maps.map((m) => [m.erpJobCode, m]));
        const allEmployees = emps.recordset.map((e) => ({
            empNo: e.empNo,
            name: e.name || e.nameEn || `#${e.empNo}`,
            nameEn: e.nameEn || null,
            jobCode: e.jobCode,
            jobTitle: e.jobTitle ? String(e.jobTitle).trim() : null,
            department: departmentOf(e.WPlaceDesc),
            hiredAt: toDate(e.Apt_Date),
            hasPhoto: !!e.hasPhoto,
            positionCode: mapBy.get(e.jobCode)?.positionCode ?? null,
        }));
        const employees = allEmployees.filter((e) => !excludedSet.has(e.empNo));
        let excluded = [];
        if (canExclude && excludedRows.length) {
            const byNo = new Map(allEmployees.map((e) => [e.empNo, e]));
            const users = await resolveUserNames(excludedRows.map((x) => x.excludedByUserId).filter(Boolean));
            excluded = excludedRows.map((x) => ({
                empNo: x.empNo,
                name: byNo.get(x.empNo)?.name ?? null,
                jobTitle: byNo.get(x.empNo)?.jobTitle ?? null,
                active: byNo.has(x.empNo),
                reason: x.reason,
                by: users[x.excludedByUserId]?.name ?? null,
                at: x.createdAt,
            }));
        }
        const jobs = new Map();
        for (const e of employees) {
            const j = jobs.get(e.jobCode) || { erpJobCode: e.jobCode, title: e.jobTitle, employees: 0, positionCode: mapBy.get(e.jobCode)?.positionCode ?? null, auto: !!mapBy.get(e.jobCode)?.auto };
            j.employees++;
            jobs.set(e.jobCode, j);
        }
        res.json({
            success: true,
            canSalary,
            canEdit,
            canExclude,
            excluded,
            positions: positions.map((p) => ({
                code: p.code,
                deptCode: p.deptCode,
                titleAr: p.titleAr,
                titleEn: p.titleEn,
                generalDesc: p.generalDesc || null,
                parentCode: p.parentCode,
                oldCodes: p.oldCodes ? p.oldCodes.split(",") : [],
                files: descFilesFor(p, onDisk),
                hiddenFiles: canEdit ? descFilesFor(p, onDisk, true) : [],
            })),
            employees,
            // additional jobs of active, not hidden employees
            extraRoles: (() => {
                const active = new Set(employees.map((e) => e.empNo));
                const posSet = new Set(positions.map((p) => p.code));
                return extraRows
                    .filter((x) => active.has(x.empNo) && posSet.has(x.positionCode))
                    .map((x) => ({ id: x.id, empNo: x.empNo, positionCode: x.positionCode, note: x.note }));
            })(),
            erpJobs: [...jobs.values()].sort((a, b) => b.employees - a.employees),
        });
    } catch (err) {
        console.error("❌ JOB STRUCTURE TREE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load the job structure" });
    }
});

// ------------------------------------------------------------------
// Salary changes from the monthly payroll history (Pay_HistSalary, from
// July 2014). BASIC there is the basic actually paid that month, so a short
// month or absence shows as a one-month dip: a change counts only when the
// new amount holds for 2+ months, or is the latest month.
// ------------------------------------------------------------------
function salaryChanges(months) {
    const changes = [];
    let current = null;
    for (let i = 0; i < months.length; i++) {
        const amt = Math.round(months[i].amt * 1000) / 1000;
        if (current !== null && Math.abs(amt - current) < 0.001) continue;
        const next = months[i + 1] ? Math.round(months[i + 1].amt * 1000) / 1000 : null;
        const holds = next === null || Math.abs(next - amt) < 0.001;
        if (!holds) continue;
        changes.push({ month: toDate(months[i].date).slice(0, 7), from: current, to: amt });
        current = amt;
    }
    return changes;
}

router.get("/employees/:empNo", authenticateToken, VIEW, async (req, res) => {
    const empNo = parseIntParam(req.params.empNo);
    if (!empNo) return res.status(400).json({ success: false, message: "Bad employee number" });
    try {
        if (await isExcluded(empNo)) return res.status(404).json({ success: false, message: "Employee not found" });
        const r = await withSqlRetry("erp", (pool) => pool.request().input("e", empNo).input("c", COMP).query(`
            SELECT e.Emp_num, e.EmpName, e.EmpEngName, e.Job_code, j.job_Desc, e.WPlaceDesc, e.Work_place,
                   e.Apt_Date, e.Start_work_date, e.Birth_date, e.Social_date, e.Work_status, e.Work_status_date,
                   e.MobileNo, e.Email, e.Basic_Salary, e.Supervisor_No,
                   CASE WHEN e.EmpImg IS NOT NULL AND DATALENGTH(e.EmpImg) > 100 THEN 1 ELSE 0 END AS hasPhoto,
                   s.EmpName AS supervisorName
            FROM [DB].dbo.PayEmp e
            LEFT JOIN [DB].dbo.Pay_Job j ON j.job_code = e.Job_code AND j.Comp_num = e.Comp_num
            LEFT JOIN [DB].dbo.PayEmp s ON s.Emp_num = e.Supervisor_No AND s.Comp_num = e.Comp_num
            WHERE e.Emp_num = @e AND e.Comp_num = @c`));
        const e = r.recordset[0];
        if (!e) return res.status(404).json({ success: false, message: "Employee not found" });
        const map = await HrJobErpMap.findByPk(e.Job_code);
        const employee = {
            empNo: e.Emp_num,
            name: e.EmpName,
            nameEn: e.EmpEngName,
            jobCode: e.Job_code,
            jobTitle: e.job_Desc ? String(e.job_Desc).trim() : null,
            positionCode: map?.positionCode ?? null,
            workPlace: e.WPlaceDesc ? String(e.WPlaceDesc).split(/\s{2,}/).map((x) => x.trim()).filter(Boolean).join(" › ") : null,
            hiredAt: toDate(e.Apt_Date),
            startedAt: toDate(e.Start_work_date),
            birthDate: toDate(e.Birth_date),
            socialSecurityFrom: toDate(e.Social_date),
            active: e.Work_status === true || String(e.Work_status) === "1",
            mobile: e.MobileNo ? String(e.MobileNo).trim() : null,
            email: e.Email ? String(e.Email).trim() : null,
            supervisor: e.Supervisor_No ? { empNo: e.Supervisor_No, name: e.supervisorName } : null,
            hasPhoto: !!e.hasPhoto,
        };
        let salary = null;
        if (await hasKey(req, PERMISSIONS.HR_JOB_STRUCTURE_SALARY)) {
            const h = await withSqlRetry("erp", (pool) => pool.request().input("e", empNo).input("c", COMP).query(`
                SELECT PayDate AS date, SUM(PayAmt) AS amt FROM [DB].dbo.Pay_HistSalary
                WHERE CompNo = @c AND EmpNo = @e AND PayCode = 'BASIC'
                GROUP BY PayDate ORDER BY PayDate`));
            salary = {
                basic: e.Basic_Salary,
                historyFrom: h.recordset[0] ? toDate(h.recordset[0].date).slice(0, 7) : null,
                changes: salaryChanges(h.recordset).reverse(),
            };
        }
        res.json({ success: true, employee, salary });
    } catch (err) {
        console.error("❌ JOB STRUCTURE EMPLOYEE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load the employee" });
    }
});

// ERP photo (BMP) -> JPEG, cached by employee + image size.
router.get("/employees/:empNo/photo", authenticateToken, VIEW, async (req, res) => {
    const empNo = parseIntParam(req.params.empNo);
    if (!empNo) return res.status(400).end();
    try {
        if (await isExcluded(empNo)) return res.status(404).end();
        const len = await withSqlRetry("erp", (pool) => pool.request().input("e", empNo).input("c", COMP).query(
            "SELECT DATALENGTH(EmpImg) AS len FROM [DB].dbo.PayEmp WHERE Emp_num = @e AND Comp_num = @c"));
        const n = len.recordset[0]?.len;
        if (!n || n < 100) return res.status(404).end();
        const cached = path.join(photoCacheDir, `${empNo}-${n}.jpg`);
        if (!fs.existsSync(cached)) {
            const r = await withSqlRetry("erp", (pool) => pool.request().input("e", empNo).input("c", COMP).query(
                "SELECT EmpImg FROM [DB].dbo.PayEmp WHERE Emp_num = @e AND Comp_num = @c"));
            const buf = r.recordset[0]?.EmpImg;
            if (!buf) return res.status(404).end();
            let img;
            if (buf[0] === 0x42 && buf[1] === 0x4d) {
                const raw = decodeBmp(buf);
                img = sharp(raw.data, { raw: { width: raw.width, height: raw.height, channels: 3 } });
            } else {
                img = sharp(buf);
            }
            const jpg = await img.resize(600, 600, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
            for (const f of await fs.promises.readdir(photoCacheDir)) if (f.startsWith(`${empNo}-`)) await fs.promises.unlink(path.join(photoCacheDir, f)).catch(() => {});
            await fs.promises.writeFile(cached, jpg);
        }
        res.setHeader("Content-Type", "image/jpeg");
        res.setHeader("Cache-Control", "private, max-age=3600");
        res.sendFile(cached);
    } catch (err) {
        console.error(`❌ JOB STRUCTURE PHOTO ERROR (${empNo}):`, err.message);
        res.status(500).end();
    }
});

// Job description file (only files in the job-descriptions folder).
router.get("/files/:file", authenticateToken, VIEW, async (req, res) => {
    const file = path.basename(String(req.params.file));
    const full = path.join(descDir, file);
    if (!/^[\w.-]+$/.test(file) || !fs.existsSync(full)) return res.status(404).json({ success: false, message: "File not found" });
    const ext = path.extname(file).toLowerCase();
    const type = ext === ".pdf" ? "application/pdf" : ext === ".docx" ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document" : "application/octet-stream";
    const pos = await HrJobPosition.findOne({ where: { descFile: file } });
    res.setHeader("Content-Type", type);
    res.setHeader("Content-Disposition", `${ext === ".pdf" ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(pos?.descName || file)}`);
    res.setHeader("Cache-Control", "private, no-store");
    res.sendFile(full);
});

// ------------------------------------------------------------------
// Editing (hr.job_structure_edit)
// ------------------------------------------------------------------
async function wouldCycle(code, parentCode) {
    let p = parentCode;
    const seen = new Set();
    while (p != null) {
        if (p === code || seen.has(p)) return true;
        seen.add(p);
        p = (await HrJobPosition.findByPk(p, { attributes: ["parentCode"] }))?.parentCode ?? null;
    }
    return false;
}

function cleanTitle(v) {
    return typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 200) : "";
}

router.post("/positions", authenticateToken, EDIT, blockGmWrites, async (req, res) => {
    const code = parseIntParam(req.body?.code);
    const parentCode = req.body?.parentCode == null || req.body.parentCode === "" ? null : parseIntParam(req.body.parentCode);
    const titleAr = cleanTitle(req.body?.titleAr);
    if (!code || !titleAr) return res.status(400).json({ success: false, message: "Code and Arabic title are required" });
    try {
        if (await HrJobPosition.findByPk(code)) return res.status(409).json({ success: false, message: "This code already exists" });
        const parent = parentCode != null ? await HrJobPosition.findByPk(parentCode) : null;
        if (parentCode != null && !parent) return res.status(400).json({ success: false, message: "Parent position not found" });
        const maxSort = (await HrJobPosition.max("sortOrder")) || 0;
        // A new job joins its parent's department (the code alone can be
        // anything, e.g. 10000 under 1600); top-level jobs fall back to the code.
        const deptCode = parent?.deptCode ?? Math.floor(code / 100) * 100;
        await HrJobPosition.create({ code, titleAr, titleEn: cleanTitle(req.body?.titleEn) || null, parentCode, deptCode, sortOrder: maxSort + 1, updatedByUserId: req.user.userId ?? null });
        res.json({ success: true });
    } catch (err) {
        console.error("❌ JOB STRUCTURE ADD ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to add the position" });
    }
});

router.put("/positions/:code", authenticateToken, EDIT, blockGmWrites, async (req, res) => {
    const code = parseIntParam(req.params.code);
    try {
        const p = code != null ? await HrJobPosition.findByPk(code) : null;
        if (!p) return res.status(404).json({ success: false, message: "Position not found" });
        const patch = { updatedByUserId: req.user.userId ?? null };
        if (req.body?.titleAr !== undefined) {
            const t = cleanTitle(req.body.titleAr);
            if (!t) return res.status(400).json({ success: false, message: "Arabic title is required" });
            patch.titleAr = t;
        }
        if (req.body?.titleEn !== undefined) patch.titleEn = cleanTitle(req.body.titleEn) || null;
        if (req.body?.generalDesc !== undefined) {
            const g = String(req.body.generalDesc ?? "").replace(/\r\n/g, "\n").trim();
            if (g.length > 4000) return res.status(400).json({ success: false, message: "General description is too long (max 4000 characters)" });
            patch.generalDesc = g || null;
        }
        if (req.body?.parentCode !== undefined) {
            const parentCode = req.body.parentCode === null || req.body.parentCode === "" ? null : parseIntParam(req.body.parentCode);
            if (parentCode != null && !(await HrJobPosition.findByPk(parentCode))) return res.status(400).json({ success: false, message: "Parent position not found" });
            if (parentCode != null && (await wouldCycle(code, parentCode))) return res.status(400).json({ success: false, message: "A position can't report to itself or to one of its own sub-positions" });
            patch.parentCode = parentCode;
        }
        await p.update(patch);
        res.json({ success: true });
    } catch (err) {
        console.error("❌ JOB STRUCTURE EDIT ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save" });
    }
});

router.delete("/positions/:code", authenticateToken, EDIT, blockGmWrites, async (req, res) => {
    const code = parseIntParam(req.params.code);
    try {
        const p = code != null ? await HrJobPosition.findByPk(code) : null;
        if (!p) return res.status(404).json({ success: false, message: "Position not found" });
        if (await HrJobPosition.count({ where: { parentCode: code } })) return res.status(400).json({ success: false, message: "Move or delete its sub-positions first" });
        if (await HrJobErpMap.count({ where: { positionCode: code } })) return res.status(400).json({ success: false, message: "ERP job codes are linked to this position -- move them first" });
        if (await HrJobExtraRole.count({ where: { positionCode: code } })) return res.status(400).json({ success: false, message: "Employees have this as an additional job -- remove them first" });
        await p.destroy();
        res.json({ success: true });
    } catch (err) {
        console.error("❌ JOB STRUCTURE DELETE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to delete" });
    }
});

// Link an ERP job code to a position (positionCode null = unlink).
router.put("/erp-map/:erpJobCode", authenticateToken, EDIT, blockGmWrites, async (req, res) => {
    const erpJobCode = parseIntParam(req.params.erpJobCode);
    if (erpJobCode == null) return res.status(400).json({ success: false, message: "Bad ERP job code" });
    try {
        const positionCode = req.body?.positionCode == null || req.body.positionCode === "" ? null : parseIntParam(req.body.positionCode);
        if (positionCode == null) {
            await HrJobErpMap.destroy({ where: { erpJobCode } });
            return res.json({ success: true });
        }
        if (!(await HrJobPosition.findByPk(positionCode))) return res.status(400).json({ success: false, message: "Position not found" });
        await HrJobErpMap.upsert({ erpJobCode, positionCode, auto: false, mappedByUserId: req.user.userId ?? null });
        res.json({ success: true });
    } catch (err) {
        console.error("❌ JOB STRUCTURE MAP ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save" });
    }
});

// ------------------------------------------------------------------
// Hidden employees (hr.job_structure_exclude)
// ------------------------------------------------------------------
// ------------------------------------------------------------------
// Additional jobs (hr.job_structure_edit)
// ------------------------------------------------------------------
router.post("/extra-roles", authenticateToken, EDIT, blockGmWrites, async (req, res) => {
    const empNo = parseIntParam(req.body?.empNo);
    const positionCode = parseIntParam(req.body?.positionCode);
    if (!empNo || !positionCode) return res.status(400).json({ success: false, message: "Choose the employee and the job" });
    try {
        if (!(await HrJobPosition.findByPk(positionCode))) return res.status(404).json({ success: false, message: "Position not found" });
        const r = await withSqlRetry("erp", (pool) => pool.request().input("e", empNo).input("c", COMP).query(
            "SELECT Job_code FROM [DB].dbo.PayEmp WHERE Emp_num = @e AND Comp_num = @c"));
        if (!r.recordset.length) return res.status(404).json({ success: false, message: "Employee not found" });
        const main = await HrJobErpMap.findByPk(r.recordset[0].Job_code);
        if (main?.positionCode === positionCode) return res.status(400).json({ success: false, message: "This is already the employee's main job" });
        if (await HrJobExtraRole.findOne({ where: { empNo, positionCode } })) return res.status(409).json({ success: false, message: "The employee already has this job" });
        const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 200) || null : null;
        await HrJobExtraRole.create({ empNo, positionCode, note, createdByUserId: req.user.userId ?? null });
        res.json({ success: true });
    } catch (err) {
        console.error("❌ JOB STRUCTURE EXTRA ROLE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save" });
    }
});

router.delete("/extra-roles/:id", authenticateToken, EDIT, blockGmWrites, async (req, res) => {
    const id = parseIntParam(req.params.id);
    try {
        const n = id ? await HrJobExtraRole.destroy({ where: { id } }) : 0;
        if (!n) return res.status(404).json({ success: false, message: "Not found" });
        res.json({ success: true });
    } catch (err) {
        console.error("❌ JOB STRUCTURE EXTRA ROLE DELETE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to remove" });
    }
});

router.post("/excluded", authenticateToken, EXCLUDE, blockGmWrites, async (req, res) => {
    const empNo = parseIntParam(req.body?.empNo);
    if (!empNo) return res.status(400).json({ success: false, message: "Bad employee number" });
    try {
        const r = await withSqlRetry("erp", (pool) => pool.request().input("e", empNo).input("c", COMP).query(
            "SELECT 1 AS x FROM [DB].dbo.PayEmp WHERE Emp_num = @e AND Comp_num = @c"));
        if (!r.recordset.length) return res.status(404).json({ success: false, message: "Employee not found" });
        const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 200) || null : null;
        await HrJobExcludedEmp.upsert({ empNo, reason, excludedByUserId: req.user.userId ?? null });
        res.json({ success: true });
    } catch (err) {
        console.error("❌ JOB STRUCTURE EXCLUDE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save" });
    }
});

router.delete("/excluded/:empNo", authenticateToken, EXCLUDE, blockGmWrites, async (req, res) => {
    const empNo = parseIntParam(req.params.empNo);
    if (!empNo) return res.status(400).json({ success: false, message: "Bad employee number" });
    try {
        await HrJobExcludedEmp.destroy({ where: { empNo } });
        res.json({ success: true });
    } catch (err) {
        console.error("❌ JOB STRUCTURE UNEXCLUDE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save" });
    }
});

// Upload/replace a position's job description (PDF or Word, 20 MB).
const descUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if ([".pdf", ".docx"].includes(ext)) return cb(null, true);
        return cb(new Error("Only PDF or Word (.docx) files are allowed"));
    },
});

router.post("/positions/:code/description", authenticateToken, EDIT, blockGmWrites, (req, res, next) => {
    descUpload.single("file")(req, res, (err) => {
        if (err) return res.status(400).json({ success: false, message: err.code === "LIMIT_FILE_SIZE" ? "The file is larger than 20 MB" : err.message });
        next();
    });
}, async (req, res) => {
    const code = parseIntParam(req.params.code);
    try {
        const p = code != null ? await HrJobPosition.findByPk(code) : null;
        if (!p) return res.status(404).json({ success: false, message: "Position not found" });
        if (!req.file) return res.status(400).json({ success: false, message: "Choose a file" });
        const ext = path.extname(req.file.originalname).toLowerCase();
        const file = `pos-${code}-${Date.now()}${ext}`;
        await fs.promises.writeFile(path.join(descDir, file), req.file.buffer);
        const old = p.descFile;
        await p.update({ descFile: file, descName: String(req.file.originalname).slice(0, 200), updatedByUserId: req.user.userId ?? null });
        if (old && old.startsWith("pos-")) fs.promises.unlink(path.join(descDir, old)).catch(() => {});
        res.json({ success: true });
    } catch (err) {
        console.error("❌ JOB STRUCTURE UPLOAD ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to upload" });
    }
});

// Remove a job description file from a position (?file=<name>; no file = the
// uploaded one). The uploaded file is moved to job-descriptions/removed (kept
// for restore by hand). A 2009/current PDF is only hidden for this position --
// the file stays on disk, other positions may share it -- and can be shown
// again with POST /positions/:code/description/restore.
router.delete("/positions/:code/description", authenticateToken, EDIT, blockGmWrites, async (req, res) => {
    const code = parseIntParam(req.params.code);
    try {
        const p = code != null ? await HrJobPosition.findByPk(code) : null;
        if (!p) return res.status(404).json({ success: false, message: "Position not found" });
        const file = req.query.file ? path.basename(String(req.query.file)) : p.descFile;
        if (!file) return res.status(400).json({ success: false, message: "This position has no uploaded file" });
        if (file === p.descFile) {
            await p.update({ descFile: null, descName: null, updatedByUserId: req.user.userId ?? null });
            if (file.startsWith("pos-") && /^[\w.-]+$/.test(file)) {
                const removedDir = path.join(descDir, "removed");
                await fs.promises.mkdir(removedDir, { recursive: true });
                await fs.promises.rename(path.join(descDir, file), path.join(removedDir, file)).catch(() => {});
            }
            return res.json({ success: true });
        }
        const onDisk = new Set(await fs.promises.readdir(descDir).catch(() => []));
        if (!descFilesFor(p, onDisk).some((x) => x.file === file)) return res.status(404).json({ success: false, message: "File not found for this position" });
        const hidden = hiddenFilesOf(p);
        hidden.add(file);
        await p.update({ hiddenFiles: [...hidden].join(","), updatedByUserId: req.user.userId ?? null });
        res.json({ success: true });
    } catch (err) {
        console.error("❌ JOB STRUCTURE REMOVE FILE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to remove the file" });
    }
});

router.post("/positions/:code/description/restore", authenticateToken, EDIT, blockGmWrites, async (req, res) => {
    const code = parseIntParam(req.params.code);
    try {
        const p = code != null ? await HrJobPosition.findByPk(code) : null;
        if (!p) return res.status(404).json({ success: false, message: "Position not found" });
        const file = path.basename(String(req.body?.file || ""));
        const hidden = hiddenFilesOf(p);
        if (!hidden.delete(file)) return res.status(400).json({ success: false, message: "This file is not hidden" });
        await p.update({ hiddenFiles: hidden.size ? [...hidden].join(",") : null, updatedByUserId: req.user.userId ?? null });
        res.json({ success: true });
    } catch (err) {
        console.error("❌ JOB STRUCTURE RESTORE FILE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to show the file again" });
    }
});

export default router;
