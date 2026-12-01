// backend/routes/hrChat.js
// Employee <-> HR chat (decisions 2026-12-01): a shared HR inbox -- one
// conversation per employee; every HR user whose scope covers that
// employee (same scope as the HR queue: hr / hr_factory / hr_ittihad by
// company + work place, hr_manager and admin unscoped) can read and reply.
// Either side can start. Text plus one photo/PDF per message.
//
// Employee side: any signed-in account linked to a payroll record
// (assignedEmpNo) -- same as the payslip / HR request forms.
// HR side: permission key hr.chat.
// Attachments live in private-uploads/hr-chat (NOT the public /uploads
// folder) and are streamed only through GET /attachments/:messageId after
// the same access check. The ERP is only read (names, scope).
import express from "express";
import { Op } from "sequelize";
import multer from "multer";
import path from "path";
import fs from "fs";
import { withSqlRetry } from "../config/db.js";
import { authenticateToken } from "../middleware/auth.js";
import { requirePermission, blockGmWrites, getPermissionsForRole } from "../middleware/permissions.js";
import { PERMISSIONS } from "../constants/permissions.js";
import { HrChatThread, HrChatMessage } from "../models/HrChat.js";
import { isHrScopedRole, getHrQueueEmpNos, isInHrQueueScope, getHrReviewerUserIds, getUserIdsForEmpNo, HR_ROLE_WHERE } from "../utils/hrScope.js";
import { resolveEmployeeNames } from "../utils/employeeLookup.js";
import { resolveUserNames } from "../utils/userLookup.js";
import { sendPushToUser } from "../services/pushNotifications.js";

const router = express.Router();
const HR = requirePermission(PERMISSIONS.HR_CHAT);
const MAX_BODY = 4000;
const PAGE = 50;

// ------------------------------------------------------------------
// Attachments
// ------------------------------------------------------------------
const chatDir = path.resolve(process.cwd(), "private-uploads/hr-chat");
fs.mkdirSync(chatDir, { recursive: true });
const allowedExts = new Set([".jpg", ".jpeg", ".png", ".webp", ".pdf"]);
const mimeRe = /^(image\/(jpeg|png|webp)|application\/pdf)$/;
const upload = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, chatDir),
        filename: (req, file, cb) => {
            const ext = path.extname(file.originalname).toLowerCase() || ".jpg";
            cb(null, `${Date.now()}-${Math.random().toString(36).slice(2, 10)}${ext}`);
        },
    }),
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (mimeRe.test(file.mimetype) && allowedExts.has(ext)) return cb(null, true);
        return cb(new Error("Only image (JPG/PNG/WebP) or PDF files are allowed"));
    },
    limits: { fileSize: 5 * 1024 * 1024 },
});

// multer errors (type/size) as a clean 400 instead of a 500.
function uploadOne(req, res, next) {
    upload.single("attachment")(req, res, (err) => {
        if (err) return res.status(400).json({ success: false, message: err.code === "LIMIT_FILE_SIZE" ? "The file is larger than 5 MB" : err.message });
        next();
    });
}

function removeUploaded(req) {
    if (req.file?.path) fs.promises.unlink(req.file.path).catch(() => {});
}

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------
function myEmpNo(req) {
    const n = Number(req.user.assignedEmpNo);
    return Number.isInteger(n) && n > 0 ? n : null;
}

function parseEmpNo(v) {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
}

// Can this HR caller see this employee's conversation?
async function hrCanSee(req, empNo) {
    if (!isHrScopedRole(req.user.role)) return true; // hr_manager, admin, other granted roles: unscoped
    return isInHrQueueScope(req.user.role, empNo);
}

// Scoped empNo set for list filtering; null = unscoped.
async function hrScopeSet(req) {
    if (!isHrScopedRole(req.user.role)) return null;
    return new Set((await getHrQueueEmpNos(req.user.role)).map(Number));
}

async function senderNameFor(req, side, empNo) {
    if (side === "employee") {
        const n = (await resolveEmployeeNames([empNo]))[empNo];
        return n?.name_ar || n?.name_en || `#${empNo}`;
    }
    const u = (await resolveUserNames([req.user.userId]))[req.user.userId];
    return u?.name || "HR";
}

function messageJson(m) {
    return {
        id: m.id,
        senderSide: m.senderSide,
        senderName: m.senderName,
        body: m.body,
        attachment: m.attachmentFile ? { name: m.attachmentName, mimeType: m.attachmentMimeType, url: `/api/hr-chat/attachments/${m.id}` } : null,
        createdAt: m.createdAt,
    };
}

async function loadMessages(threadId, { after, before }) {
    const where = { threadId };
    if (after) where.id = { [Op.gt]: after };
    else if (before) where.id = { [Op.lt]: before };
    const rows = await HrChatMessage.findAll({ where, order: [["id", after ? "ASC" : "DESC"]], limit: after ? 500 : PAGE });
    if (!after) rows.reverse();
    return rows.map(messageJson);
}

// Adds a message, updates the thread summary, marks it read for the sender's side.
async function addMessage(req, { empNo, side }) {
    const body = typeof req.body?.body === "string" ? req.body.body.trim().slice(0, MAX_BODY) : "";
    if (!body && !req.file) return { error: "Write a message or attach a file" };
    const senderName = await senderNameFor(req, side, empNo);
    let thread = await HrChatThread.findOne({ where: { empNo } });
    if (!thread) thread = await HrChatThread.create({ empNo, createdByUserId: req.user.userId ?? null });
    const msg = await HrChatMessage.create({
        threadId: thread.id,
        senderSide: side,
        senderUserId: req.user.userId ?? null,
        senderName,
        body: body || null,
        attachmentFile: req.file ? req.file.filename : null,
        attachmentName: req.file ? String(req.file.originalname).slice(0, 200) : null,
        attachmentMimeType: req.file ? req.file.mimetype : null,
    });
    const preview = body ? body.slice(0, 200) : `📎 ${req.file.originalname}`.slice(0, 200);
    await thread.update({
        lastMessageAt: msg.createdAt,
        lastMessagePreview: preview,
        lastSenderSide: side,
        ...(side === "employee" ? { employeeReadId: msg.id } : { hrReadId: msg.id }),
    });
    return { thread, msg, preview };
}

// Best-effort push; never blocks the message.
function notify(userIds, title, body, data) {
    for (const id of userIds) sendPushToUser(id, { title, body, data });
}

// ------------------------------------------------------------------
// Employee side
// ------------------------------------------------------------------
router.get("/mine", authenticateToken, async (req, res) => {
    const empNo = myEmpNo(req);
    if (!empNo) return res.status(400).json({ success: false, message: "Your account isn't linked to a payroll record." });
    try {
        const thread = await HrChatThread.findOne({ where: { empNo } });
        if (!thread) return res.json({ success: true, thread: null, messages: [], hasMore: false });
        const after = parseEmpNo(req.query.after);
        const before = parseEmpNo(req.query.before);
        const messages = await loadMessages(thread.id, { after, before });
        res.json({ success: true, thread: { id: thread.id, hrReadId: thread.hrReadId }, messages, hasMore: !after && messages.length === PAGE });
    } catch (err) {
        console.error("❌ HR CHAT MINE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load messages" });
    }
});

router.get("/mine/unread", authenticateToken, async (req, res) => {
    const empNo = myEmpNo(req);
    if (!empNo) return res.json({ success: true, unread: 0 });
    try {
        const thread = await HrChatThread.findOne({ where: { empNo } });
        const unread = thread ? await HrChatMessage.count({ where: { threadId: thread.id, senderSide: "hr", id: { [Op.gt]: thread.employeeReadId } } }) : 0;
        res.json({ success: true, unread });
    } catch (err) {
        console.error("❌ HR CHAT MINE UNREAD ERROR:", err);
        res.json({ success: true, unread: 0 });
    }
});

router.post("/mine", authenticateToken, uploadOne, async (req, res) => {
    const empNo = myEmpNo(req);
    if (!empNo) { removeUploaded(req); return res.status(400).json({ success: false, message: "Your account isn't linked to a payroll record." }); }
    try {
        const r = await addMessage(req, { empNo, side: "employee" });
        if (r.error) { removeUploaded(req); return res.status(400).json({ success: false, message: r.error }); }
        getHrReviewerUserIds(empNo)
            .then((ids) => notify(ids, `HR chat: ${r.msg.senderName}`, r.preview, { type: "hr_chat", empNo }))
            .catch(() => {});
        res.json({ success: true, message: messageJson(r.msg) });
    } catch (err) {
        removeUploaded(req);
        console.error("❌ HR CHAT SEND (EMPLOYEE) ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to send the message" });
    }
});

router.post("/mine/read", authenticateToken, async (req, res) => {
    const empNo = myEmpNo(req);
    if (!empNo) return res.json({ success: true });
    try {
        const thread = await HrChatThread.findOne({ where: { empNo } });
        if (thread) {
            const last = await HrChatMessage.max("id", { where: { threadId: thread.id } });
            if (last && last > thread.employeeReadId) await thread.update({ employeeReadId: last });
        }
        res.json({ success: true });
    } catch (err) {
        console.error("❌ HR CHAT MINE READ ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to update" });
    }
});

// ------------------------------------------------------------------
// HR side (hr.chat)
// ------------------------------------------------------------------
async function unreadCountsFor(threads) {
    if (threads.length === 0) return new Map();
    const rows = await HrChatMessage.findAll({
        attributes: ["threadId", [HrChatMessage.sequelize.fn("COUNT", HrChatMessage.sequelize.col("id")), "n"]],
        where: {
            senderSide: "employee",
            [Op.or]: threads.map((t) => ({ threadId: t.id, id: { [Op.gt]: t.hrReadId } })),
        },
        group: ["threadId"],
        raw: true,
    });
    return new Map(rows.map((r) => [r.threadId, Number(r.n)]));
}

router.get("/threads", authenticateToken, HR, async (req, res) => {
    try {
        const scope = await hrScopeSet(req);
        let threads = await HrChatThread.findAll({ where: { lastMessageAt: { [Op.ne]: null } }, order: [["lastMessageAt", "DESC"]] });
        if (scope) threads = threads.filter((t) => scope.has(t.empNo));
        const [names, unread] = await Promise.all([resolveEmployeeNames(threads.map((t) => t.empNo)), unreadCountsFor(threads)]);
        res.json({
            success: true,
            threads: threads.map((t) => ({
                empNo: t.empNo,
                name: names[t.empNo]?.name_ar || names[t.empNo]?.name_en || null,
                nameEn: names[t.empNo]?.name_en || null,
                department: names[t.empNo]?.department || null,
                lastMessageAt: t.lastMessageAt,
                lastMessagePreview: t.lastMessagePreview,
                lastSenderSide: t.lastSenderSide,
                unread: unread.get(t.id) || 0,
            })),
        });
    } catch (err) {
        console.error("❌ HR CHAT THREADS ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load conversations" });
    }
});

router.get("/unread", authenticateToken, HR, async (req, res) => {
    try {
        const scope = await hrScopeSet(req);
        let threads = await HrChatThread.findAll({ where: { lastSenderSide: "employee" } });
        if (scope) threads = threads.filter((t) => scope.has(t.empNo));
        const unread = await unreadCountsFor(threads);
        res.json({ success: true, conversations: [...unread.values()].filter((n) => n > 0).length });
    } catch (err) {
        console.error("❌ HR CHAT UNREAD ERROR:", err);
        res.json({ success: true, conversations: 0 });
    }
});

// Active employees this HR user can start a conversation with.
router.get("/employees", authenticateToken, HR, async (req, res) => {
    try {
        const where = isHrScopedRole(req.user.role) ? HR_ROLE_WHERE[req.user.role] : null;
        const r = await withSqlRetry("erp", (pool) => pool.request().query(`
            SELECT Emp_num AS empNo, EmpName AS name, EmpEngName AS nameEn
            FROM [DB].[dbo].[PayEmp] WHERE Work_status = 1 ${where ? `AND ${where}` : ""}
            ORDER BY Emp_num`));
        res.json({ success: true, employees: r.recordset.map((e) => ({ empNo: e.empNo, name: e.name || e.nameEn || `#${e.empNo}` })) });
    } catch (err) {
        console.error("❌ HR CHAT EMPLOYEES ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load employees" });
    }
});

router.get("/threads/:empNo", authenticateToken, HR, async (req, res) => {
    const empNo = parseEmpNo(req.params.empNo);
    if (!empNo) return res.status(400).json({ success: false, message: "Bad employee number" });
    try {
        if (!(await hrCanSee(req, empNo))) return res.status(403).json({ success: false, message: "This employee is outside your HR scope" });
        const names = await resolveEmployeeNames([empNo]);
        const employee = { empNo, name: names[empNo]?.name_ar || names[empNo]?.name_en || null, department: names[empNo]?.department || null, job: names[empNo]?.job_Desc || null };
        const thread = await HrChatThread.findOne({ where: { empNo } });
        if (!thread) return res.json({ success: true, employee, thread: null, messages: [], hasMore: false });
        const after = parseEmpNo(req.query.after);
        const before = parseEmpNo(req.query.before);
        const messages = await loadMessages(thread.id, { after, before });
        res.json({ success: true, employee, thread: { id: thread.id, employeeReadId: thread.employeeReadId }, messages, hasMore: !after && messages.length === PAGE });
    } catch (err) {
        console.error("❌ HR CHAT THREAD ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to load the conversation" });
    }
});

router.post("/threads/:empNo", authenticateToken, HR, blockGmWrites, uploadOne, async (req, res) => {
    const empNo = parseEmpNo(req.params.empNo);
    if (!empNo) { removeUploaded(req); return res.status(400).json({ success: false, message: "Bad employee number" }); }
    try {
        if (!(await hrCanSee(req, empNo))) { removeUploaded(req); return res.status(403).json({ success: false, message: "This employee is outside your HR scope" }); }
        const exists = await withSqlRetry("erp", (pool) => pool.request().input("e", empNo).query("SELECT 1 AS x FROM [DB].[dbo].[PayEmp] WHERE Emp_num = @e"));
        if (exists.recordset.length === 0) { removeUploaded(req); return res.status(404).json({ success: false, message: "Employee not found" }); }
        const r = await addMessage(req, { empNo, side: "hr" });
        if (r.error) { removeUploaded(req); return res.status(400).json({ success: false, message: r.error }); }
        getUserIdsForEmpNo(empNo)
            .then((ids) => notify(ids, "New message from HR", r.preview, { type: "hr_chat" }))
            .catch(() => {});
        res.json({ success: true, message: messageJson(r.msg) });
    } catch (err) {
        removeUploaded(req);
        console.error("❌ HR CHAT SEND (HR) ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to send the message" });
    }
});

router.post("/threads/:empNo/read", authenticateToken, HR, async (req, res) => {
    const empNo = parseEmpNo(req.params.empNo);
    if (!empNo) return res.status(400).json({ success: false, message: "Bad employee number" });
    try {
        if (!(await hrCanSee(req, empNo))) return res.status(403).json({ success: false, message: "This employee is outside your HR scope" });
        const thread = await HrChatThread.findOne({ where: { empNo } });
        if (thread) {
            const last = await HrChatMessage.max("id", { where: { threadId: thread.id } });
            if (last && last > thread.hrReadId) await thread.update({ hrReadId: last });
        }
        res.json({ success: true });
    } catch (err) {
        console.error("❌ HR CHAT READ ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to update" });
    }
});

// ------------------------------------------------------------------
// Attachment download: the employee of that conversation, or HR with
// hr.chat whose scope covers the employee.
// ------------------------------------------------------------------
router.get("/attachments/:messageId", authenticateToken, async (req, res) => {
    try {
        const msg = await HrChatMessage.findByPk(req.params.messageId);
        if (!msg?.attachmentFile) return res.status(404).json({ success: false, message: "File not found" });
        const thread = await HrChatThread.findByPk(msg.threadId);
        if (!thread) return res.status(404).json({ success: false, message: "File not found" });
        let allowed = myEmpNo(req) === thread.empNo;
        if (!allowed) {
            const granted = req.user.role === "admin" || (await getPermissionsForRole(req.user.role)).includes(PERMISSIONS.HR_CHAT);
            allowed = granted && (await hrCanSee(req, thread.empNo));
        }
        if (!allowed) return res.status(403).json({ success: false, message: "Forbidden" });
        const filePath = path.join(chatDir, path.basename(msg.attachmentFile));
        if (!fs.existsSync(filePath)) return res.status(404).json({ success: false, message: "File is missing on the server" });
        res.setHeader("Content-Type", msg.attachmentMimeType || "application/octet-stream");
        res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(msg.attachmentName || "file")}`);
        res.setHeader("Cache-Control", "private, no-store");
        res.sendFile(filePath);
    } catch (err) {
        console.error("❌ HR CHAT FILE ERROR:", err);
        res.status(500).json({ success: false, message: "Failed to open the file" });
    }
});

export default router;
