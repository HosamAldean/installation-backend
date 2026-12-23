// backend/scripts/create-ims.js
// 2026-12-23: Ways of Working. Creates ImsSystems / ImsDocuments /
// ImsDocumentVersions, seeds the 22 systems and 552 documents from
// data/ims-seed.json (only codes not there yet -- editors' changes are kept),
// copies the files from a folder (arg 1, e.g. private-uploads/ims-import,
// named like "HR 10-01.pdf") into private-uploads/ims for documents with no
// file yet, and grants ims.view to gm, hr_manager, hr, it_manager and
// ims.edit to hr_manager, hr, it_manager (admin always has both).
// Safe to re-run.
import fs from "fs";
import path from "path";
import { ImsSystem, ImsDocument, ImsDocumentVersion } from "../models/Ims.js";
import { PermissionGrant } from "../models/PermissionGrant.js";
import { PERMISSIONS } from "../constants/permissions.js";
import { imsDir, fileBase } from "../routes/ims.js";

const GRANTS = [
    ["gm", PERMISSIONS.IMS_VIEW],
    ["hr_manager", PERMISSIONS.IMS_VIEW],
    ["hr_manager", PERMISSIONS.IMS_EDIT],
    ["hr", PERMISSIONS.IMS_VIEW],
    ["hr", PERMISSIONS.IMS_EDIT],
    ["it_manager", PERMISSIONS.IMS_VIEW],
    ["it_manager", PERMISSIONS.IMS_EDIT],
];

const run = async () => {
    try {
        await ImsSystem.sync();
        await ImsDocument.sync();
        await ImsDocumentVersion.sync();
        const seed = JSON.parse(fs.readFileSync(path.resolve("data/ims-seed.json"), "utf8"));

        let sysAdded = 0;
        for (const s of seed.systems) {
            const [, created] = await ImsSystem.findOrCreate({ where: { code: s.code }, defaults: { nameAr: s.nameAr, nameEn: s.nameEn, sortOrder: s.sortOrder } });
            if (created) sysAdded++;
        }
        console.log(`systems: ${seed.systems.length} in file, ${sysAdded} added`);

        const have = new Set((await ImsDocument.findAll({ attributes: ["code"] })).map((d) => d.code));
        let docAdded = 0;
        for (const d of seed.documents) {
            if (have.has(d.code)) continue;
            await ImsDocument.create({
                code: d.code, systemCode: d.systemCode, type: d.type, titleAr: d.titleAr, parentCode: d.parentCode,
                version: d.version, issueDate: d.issueDate, status: d.status, needsReview: !!d.needsReview,
            });
            docAdded++;
        }
        console.log(`documents: ${seed.documents.length} in file, ${docAdded} added`);

        const src = process.argv[2] ? path.resolve(process.argv[2]) : null;
        if (src && fs.existsSync(src)) {
            const bySeed = new Map(seed.documents.map((d) => [d.code, d]));
            let pdf = 0, word = 0, missing = 0;
            for (const doc of await ImsDocument.findAll()) {
                const s = bySeed.get(doc.code);
                if (!s) continue;
                const upd = {};
                if (!doc.pdfFile && s.pdf) {
                    if (fs.existsSync(path.join(src, s.pdf))) { const f = `${fileBase(doc.code)}.pdf`; fs.copyFileSync(path.join(src, s.pdf), path.join(imsDir, f)); upd.pdfFile = f; pdf++; } else missing++;
                }
                if (!doc.wordFile && s.docx) {
                    if (fs.existsSync(path.join(src, s.docx))) { const f = `${fileBase(doc.code)}.docx`; fs.copyFileSync(path.join(src, s.docx), path.join(imsDir, f)); upd.wordFile = f; word++; } else missing++;
                }
                if (Object.keys(upd).length) await doc.update(upd);
            }
            console.log(`files copied: ${pdf} PDF, ${word} Word, ${missing} not found in ${src}`);
        } else if (src) {
            console.log(`file folder not found: ${src}`);
        }

        for (const [role, permissionKey] of GRANTS) {
            const [, created] = await PermissionGrant.findOrCreate({ where: { role, permissionKey }, defaults: { grantedByUserId: null } });
            console.log(created ? `+ ${role} -> ${permissionKey}` : `= ${role} -> ${permissionKey}`);
        }
        process.exit(0);
    } catch (err) {
        console.error("❌", err);
        process.exit(1);
    }
};
run();
