// backend/models/Ims.js
// Ways of Working (2026-12-23): the Integrated Management System documents
// (نظم الإدارة المتكاملة). One row per system (code prefix: HR, HS, QC, ...),
// one row per document (policy / procedure / form / instruction / manual),
// and the replaced files of each document (version history). Files live in
// private-uploads/ims and are served only through routes/ims.js.
import { DataTypes } from 'sequelize';
import { sequelizeUtf8 } from '../config/db.js';

export const ImsSystem = sequelizeUtf8.define('ImsSystem', {
    code: { type: DataTypes.STRING(6), primaryKey: true },        // e.g. HR
    nameAr: { type: DataTypes.STRING(200), allowNull: false },
    nameEn: { type: DataTypes.STRING(200), allowNull: true },
    // Department that owns the system (HrJobPositions.deptCode) and the
    // departments it also applies to (comma separated deptCodes, or "all").
    ownerDeptCode: { type: DataTypes.INTEGER, allowNull: true },
    appliesTo: { type: DataTypes.TEXT, allowNull: true },
    sortOrder: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    updatedByUserId: { type: DataTypes.INTEGER, allowNull: true },
}, {
    tableName: 'ImsSystems',
    timestamps: true,
});

export const ImsDocument = sequelizeUtf8.define('ImsDocument', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    code: { type: DataTypes.STRING(20), allowNull: false, unique: true }, // e.g. "HR 10-01"
    systemCode: { type: DataTypes.STRING(6), allowNull: false },
    // policy | procedure | form | instruction | manual | scope | index | document
    type: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'document' },
    titleAr: { type: DataTypes.STRING(300), allowNull: true },
    titleEn: { type: DataTypes.STRING(300), allowNull: true },
    parentCode: { type: DataTypes.STRING(20), allowNull: true },  // a form's procedure, e.g. "HR 10"
    version: { type: DataTypes.STRING(10), allowNull: true },
    issueDate: { type: DataTypes.DATEONLY, allowNull: true },
    pdfFile: { type: DataTypes.STRING(120), allowNull: true },
    wordFile: { type: DataTypes.STRING(120), allowNull: true },
    // active | old (superseded [قديم]) | withdrawn (editors only)
    status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'active' },
    // Title imported from the PDF text and not yet checked by an editor.
    needsReview: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    updatedByUserId: { type: DataTypes.INTEGER, allowNull: true },
}, {
    tableName: 'ImsDocuments',
    timestamps: true,
    indexes: [{ fields: ['systemCode'] }],
});

// A file that was replaced by a newer upload.
export const ImsDocumentVersion = sequelizeUtf8.define('ImsDocumentVersion', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    documentId: { type: DataTypes.INTEGER, allowNull: false },
    kind: { type: DataTypes.STRING(6), allowNull: false },        // pdf | word
    version: { type: DataTypes.STRING(10), allowNull: true },
    issueDate: { type: DataTypes.DATEONLY, allowNull: true },
    file: { type: DataTypes.STRING(120), allowNull: false },
    replacedByUserId: { type: DataTypes.INTEGER, allowNull: true },
}, {
    tableName: 'ImsDocumentVersions',
    timestamps: true,
    updatedAt: false,
    indexes: [{ fields: ['documentId'] }],
});

// Job links (2026-12-23): which systems / documents a Job Structure position
// (HrJobPositions.code) works by. One row = one position + one system OR
// one document (procedure, form, ...). Edited from both pages.
export const ImsJobLink = sequelizeUtf8.define('ImsJobLink', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    positionCode: { type: DataTypes.INTEGER, allowNull: false },
    systemCode: { type: DataTypes.STRING(6), allowNull: true },
    documentId: { type: DataTypes.INTEGER, allowNull: true },
    createdByUserId: { type: DataTypes.INTEGER, allowNull: true },
}, {
    tableName: 'ImsJobLinks',
    timestamps: true,
    updatedAt: false,
    indexes: [{ fields: ['positionCode'] }, { fields: ['documentId'] }, { fields: ['systemCode'] }],
});
