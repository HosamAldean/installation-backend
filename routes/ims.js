// backend/routes/ims.js
// Ways of Working (2026-12-23): Integrated Management System documents by
// system and department. Keys: ims.view (browse, open, download) and
// ims.edit (titles, systems' departments, new versions, withdraw, add).
// Files are in private-uploads/ims and only served through this route.
import express from "express";
import fs from "fs";
import path from "path";
import multer from "multer";
import { authenticateToken } from "../middleware/auth.js";
import { requirePermission, blockGmWrites, getPermissionsForRole } from "../middleware/permissions.js";
import { PERMISSIONS } from "../constants/permissions.js";
import { ImsSystem, ImsDocument, ImsDocumentVersion } from "../models/Ims.js";
import { HrJobPosition } from "../models/HrJobStructure.js";
import { resolveUserNames } from "../utils/userLookup.js";

const router = express.Router();
const VIEW = requirePermission(PERMISSIONS.IMS_VIEW);
const EDIT = requirePermission(PERMISSIONS.IMS_EDIT);

export const imsDir = path.resolve(process.cwd(), "private-uploads/ims");
fs.mkdirSync(imsDir, { recursive: true });

export const DOC_TYPES = ["policy", "procedure", "form", "instruction", "manual", "scope", "index", "document"];
const STATUSES = ["active", "old", "withdrawn"];

async function canEdit(req) {
    if (req.user.role === "admin") return true;
    if (req.user.role === "gm") return false;
    return (await getPermissionsForRole(req.user.role)).includes(PERMISSIONS.IMS_EDIT);
}

const clean = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const normCode = (v) => clean(v, 20).toUpperCase().replace(/\s*-\s*/g, "-").replace(/^([A-Z]+)\s*(\d)/, "$1 $2");
const validDate = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
// File name for a document code: "HR 10-01" -> "HR_10-01".
export const fileBase = (code) => String(code).replace(/[^\w-]+/g, "_");

// Departments = the Job Structure departments (deptCode), named by their top
// position (one whose parent is in another department or has no parent).
async function departments() {
    const pos = await HrJobPosition.findAll({ attributes: ["code", "deptCode", "titleAr", "parentCode"], order: [["code", "ASC"]] });
    const byCode = new Map(pos.map((p) => [p.code, p]));
    const out = new Map();
    for (const p of pos) {
        if (p.deptCode == null) continue;
        const parent = p.parentCode != null ? byCode.get(p.parentCode) : null;
        const isTop = !parent || parent.deptCode !== p.deptCode;
        if (!out.has(p.deptCode) || (isTop && !out.get(p.deptCode).top)) out.set(p.deptCode, { code: p.deptCode, name: p.titleAr, top: isTop });
    }
    return [...out.values()].sort((a, b) => a.code - b.code).map(({ code, name }) => ({ code, name }));
}

const appliesList = (s) => (s.appliesTo === "all" ? "all" : String(s.appliesTo || "").split(",").filter(Boolean).map(Number).filter((n) => Number.isInteger(n) && n > 0));

// ------------------------------------------------------------------
// Everything the page needs in one call (~600 rows).
// ------------------------------------------------------------------
router.get("/overview", authenticateToken, VIEW, async (req, res) => {
    try {
        const editor = await canEdit(req);
        const [systems, docs, depts] = await Promise.all([
            ImsSystem.findAll({ order: [["sortOrder", "ASC"], ["code", "ASC"]] }),
            ImsDocument.findAll({ where: editor ? {} : { status: ["active", "old"] } }),
            departments(),
        ]);
        docs.sort((a, b) => a.code.localeCompare(b.code, "en", { numeric: true }));
        res.json({
            success: true,
            canEdit: editor,
            departments: depts,
            systems: systems.map((s) => ({
                code: s.code, nameAr: s.nameAr, nameEn: s.nameEn,
                ownerDeptCode: s.ownerDeptCode, appliesTo: appliesList(s),
            })),
            documents: docs.map((d) => ({
                id: d.id, code: d.code, systemCode: d.systemCode, type: d.type,
                titleAr: d.titleAr, titleEn: d.titleEn, parentCode: d.parentCode,
                version: d.version, issueDate: d.issueDate,
                hasPdf: !!d.pdfFile, hasWord: !!d.wordFile,
                status: d.status, needsReview: editor ? d.needsReview : false,
                updatedAt: d.updatedAt,
            })),
        });
    } catch (err) {
        console.error("❌ IMS OVERVIEW ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load the documents" });
    }
});

function sendFile(res, file, downloadName, inline) {
    const full = path.join(imsDir, path.basename(file));
    if (!fs.existsSync(full)) return res.status(404).json({ success: false, message: "File not found" });
    const ext = path.extname(full).toLowerCase();
    const type = ext === ".pdf" ? "application/pdf"
        : ext === ".docx" ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : ext === ".doc" ? "application/msword"
        : ext === ".xlsx" ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        : ext === ".xls" ? "application/vnd.ms-excel" : "application/octet-stream";
    res.setHeader("Content-Type", type);
    res.setHeader("Content-Disposition", `${inline && ext === ".pdf" ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(downloadName + ext)}`);
    res.setHeader("Cache-Control", "private, no-store");
    res.sendFile(full);
}

// Current file: ?kind=pdf (default, opened in the browser) | word; &download=1 to save.
router.get("/documents/:id/file", authenticateToken, VIEW, async (req, res) => {
    try {
        const d = await ImsDocument.findByPk(Number(req.params.id));
        if (!d || (d.status === "withdrawn" && !(await canEdit(req)))) return res.status(404).json({ success: false, message: "Document not found" });
        const file = req.query.kind === "word" ? d.wordFile : d.pdfFile;
        if (!file) return res.status(404).json({ success: false, message: "No file" });
        sendFile(res, file, `${d.code} ${d.titleAr || ""}`.trim(), req.query.download !== "1");
    } catch (err) {
        console.error("❌ IMS FILE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to open the file" });
    }
});

// Version history (replaced files) of a document.
router.get("/documents/:id/versions", authenticateToken, VIEW, async (req, res) => {
    try {
        const rows = await ImsDocumentVersion.findAll({ where: { documentId: Number(req.params.id) }, order: [["createdAt", "DESC"]] });
        const users = await resolveUserNames(rows.map((r) => r.replacedByUserId).filter(Boolean));
        res.json({
            success: true,
            versions: rows.map((r) => ({
                id: r.id, kind: r.kind, version: r.version, issueDate: r.issueDate,
                replacedAt: r.createdAt, replacedBy: users[r.replacedByUserId]?.name ?? null,
            })),
        });
    } catch (err) {
        console.error("❌ IMS VERSIONS ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load the versions" });
    }
});

router.get("/versions/:vid/file", authenticateToken, VIEW, async (req, res) => {
    try {
        const v = await ImsDocumentVersion.findByPk(Number(req.params.vid));
        const d = v ? await ImsDocument.findByPk(v.documentId) : null;
        if (!v || !d) return res.status(404).json({ success: false, message: "Version not found" });
        sendFile(res, v.file, `${d.code} v${v.version || "old"}`, req.query.download !== "1");
    } catch (err) {
        console.error("❌ IMS VERSION FILE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to open the file" });
    }
});

// ------------------------------------------------------------------
// Editing (ims.edit; GM is view only)
// ------------------------------------------------------------------
router.post("/systems", authenticateToken, EDIT, blockGmWrites, async (req, res) => {
    try {
        const code = clean(req.body?.code, 6).toUpperCase();
        const nameAr = clean(req.body?.nameAr, 200);
        if (!/^[A-Z]{2,6}$/.test(code)) return res.status(400).json({ success: false, message: "The code must be 2-6 English letters, e.g. FN" });
        if (!nameAr) return res.status(400).json({ success: false, message: "Enter the Arabic name" });
        if (await ImsSystem.findByPk(code)) return res.status(400).json({ success: false, message: "This code already exists" });
        const max = (await ImsSystem.max("sortOrder")) ?? 0;
        await ImsSystem.create({ code, nameAr, nameEn: clean(req.body?.nameEn, 200) || null, sortOrder: max + 1, updatedByUserId: req.user.userId ?? null });
        res.json({ success: true });
    } catch (err) {
        console.error("❌ IMS ADD SYSTEM ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to add the system" });
    }
});

router.put("/systems/:code", authenticateToken, EDIT, blockGmWrites, async (req, res) => {
    try {
        const s = await ImsSystem.findByPk(String(req.params.code));
        if (!s) return res.status(404).json({ success: false, message: "System not found" });
        const b = req.body || {};
        const upd = { updatedByUserId: req.user.userId ?? null };
        if (b.nameAr !== undefined) { upd.nameAr = clean(b.nameAr, 200); if (!upd.nameAr) return res.status(400).json({ success: false, message: "Enter the Arabic name" }); }
        if (b.nameEn !== undefined) upd.nameEn = clean(b.nameEn, 200) || null;
        if (b.ownerDeptCode !== undefined) upd.ownerDeptCode = Number.isInteger(b.ownerDeptCode) ? b.ownerDeptCode : null;
        if (b.appliesTo !== undefined) {
            upd.appliesTo = b.appliesTo === "all" ? "all"
                : Array.isArray(b.appliesTo) ? [...new Set(b.appliesTo.filter((n) => Number.isInteger(n) && n > 0))].join(",") || null : null;
        }
        await s.update(upd);
        res.json({ success: true });
    } catch (err) {
        console.error("❌ IMS UPDATE SYSTEM ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save" });
    }
});

router.post("/documents", authenticateToken, EDIT, blockGmWrites, async (req, res) => {
    try {
        const b = req.body || {};
        const code = normCode(b.code);
        const sys = await ImsSystem.findByPk(clean(b.systemCode, 6));
        if (!sys) return res.status(400).json({ success: false, message: "Choose the system" });
        if (!/^[A-Z]{2,6} \d{2}(-\d{2})?$/.test(code)) return res.status(400).json({ success: false, message: "The code must look like HR 10 or HR 10-01" });
        if (await ImsDocument.findOne({ where: { code } })) return res.status(400).json({ success: false, message: "This code already exists" });
        const titleAr = clean(b.titleAr, 300);
        if (!titleAr) return res.status(400).json({ success: false, message: "Enter the title" });
        const type = DOC_TYPES.includes(b.type) ? b.type : (code.includes("-") ? "form" : "procedure");
        const d = await ImsDocument.create({
            code, systemCode: sys.code, type, titleAr, titleEn: clean(b.titleEn, 300) || null,
            parentCode: code.includes("-") ? code.split("-")[0] : null,
            version: clean(b.version, 10) || null, issueDate: validDate(b.issueDate),
            updatedByUserId: req.user.userId ?? null,
        });
        res.json({ success: true, id: d.id });
    } catch (err) {
        console.error("❌ IMS ADD DOCUMENT ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to add the document" });
    }
});

router.put("/documents/:id", authenticateToken, EDIT, blockGmWrites, async (req, res) => {
    try {
        const d = await ImsDocument.findByPk(Number(req.params.id));
        if (!d) return res.status(404).json({ success: false, message: "Document not found" });
        const b = req.body || {};
        const upd = { updatedByUserId: req.user.userId ?? null };
        if (b.titleAr !== undefined) { upd.titleAr = clean(b.titleAr, 300); if (!upd.titleAr) return res.status(400).json({ success: false, message: "Enter the title" }); upd.needsReview = false; }
        if (b.titleEn !== undefined) upd.titleEn = clean(b.titleEn, 300) || null;
        if (b.type !== undefined) { if (!DOC_TYPES.includes(b.type)) return res.status(400).json({ success: false, message: "Unknown type" }); upd.type = b.type; }
        if (b.version !== undefined) upd.version = clean(b.version, 10) || null;
        if (b.issueDate !== undefined) upd.issueDate = validDate(b.issueDate);
        if (b.status !== undefined) { if (!STATUSES.includes(b.status)) return res.status(400).json({ success: false, message: "Unknown status" }); upd.status = b.status; }
        if (b.needsReview === false) upd.needsReview = false;
        await d.update(upd);
        res.json({ success: true });
    } catch (err) {
        console.error("❌ IMS UPDATE DOCUMENT ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to save" });
    }
});

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 50 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if ([".pdf", ".docx", ".doc", ".xlsx", ".xls"].includes(ext)) return cb(null, true);
        return cb(new Error("Only PDF, Word or Excel files are allowed"));
    },
});

// Upload a new file (kind=pdf: the PDF; kind=word: the editable Word/Excel
// copy). The old file is kept in the version history.
router.post("/documents/:id/file", authenticateToken, EDIT, blockGmWrites, (req, res, next) => {
    upload.single("file")(req, res, (err) => {
        if (err) return res.status(400).json({ success: false, message: err.code === "LIMIT_FILE_SIZE" ? "The file is larger than 50 MB" : err.message });
        next();
    });
}, async (req, res) => {
    try {
        const d = await ImsDocument.findByPk(Number(req.params.id));
        if (!d) return res.status(404).json({ success: false, message: "Document not found" });
        if (!req.file) return res.status(400).json({ success: false, message: "Choose a file" });
        const kind = req.body.kind === "word" ? "word" : "pdf";
        const ext = path.extname(req.file.originalname).toLowerCase();
        if (kind === "pdf" && ext !== ".pdf") return res.status(400).json({ success: false, message: "Choose a PDF file" });
        if (kind === "word" && ext === ".pdf") return res.status(400).json({ success: false, message: "Choose a Word or Excel file" });
        const file = `${fileBase(d.code)}-${Date.now()}${ext}`;
        await fs.promises.writeFile(path.join(imsDir, file), req.file.buffer);
        const field = kind === "word" ? "wordFile" : "pdfFile";
        if (d[field]) {
            await ImsDocumentVersion.create({ documentId: d.id, kind, version: d.version, issueDate: d.issueDate, file: d[field], replacedByUserId: req.user.userId ?? null });
        }
        const upd = { [field]: file, updatedByUserId: req.user.userId ?? null };
        if (kind === "pdf") {
            const v = clean(req.body.version, 10);
            if (v) upd.version = v;
            const dt = validDate(req.body.issueDate);
            if (dt) upd.issueDate = dt;
        }
        await d.update(upd);
        res.json({ success: true });
    } catch (err) {
        console.error("❌ IMS UPLOAD ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to upload" });
    }
});

export default router;
