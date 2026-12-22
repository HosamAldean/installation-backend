// backend/models/HrJobStructure.js
// Job Structure page (2026-12-21): Petra (company 1) org chart positions with
// the 2024 job codes, seeded from "Job Descriptions 2024-2009 Cross Reference
// List.xlsx" (data/job-structure-2024.json) with reporting lines read from the
// 2026-12-01 org chart. HR can move/rename/add positions and map ERP job codes
// (PayEmp.Job_code / Pay_Job) onto positions. The ERP is only read.
import { DataTypes } from 'sequelize';
import { sequelizeUtf8 } from '../config/db.js';

export const HrJobPosition = sequelizeUtf8.define('HrJobPosition', {
    code: { type: DataTypes.INTEGER, primaryKey: true },          // 2024 code, e.g. 4210
    deptCode: { type: DataTypes.INTEGER, allowNull: true },        // e.g. 4000
    titleAr: { type: DataTypes.STRING(200), allowNull: false },
    titleEn: { type: DataTypes.STRING(200), allowNull: true },
    parentCode: { type: DataTypes.INTEGER, allowNull: true },      // null = top (GM)
    oldCodes: { type: DataTypes.STRING(200), allowNull: true },    // 2009 codes, comma separated
    // Uploaded job description (private-uploads/job-descriptions/<file>);
    // when empty the 2009 PDFs named <oldCode>.pdf are used.
    descFile: { type: DataTypes.STRING(120), allowNull: true },
    descName: { type: DataTypes.STRING(200), allowNull: true },
    // الوصف العام للوظيفة -- the general description paragraph (page 1 of the PDF).
    generalDesc: { type: DataTypes.TEXT, allowNull: true },
    // 2009/current PDFs HR removed from this position (comma separated file
    // names). The files stay on disk: several positions can share one.
    hiddenFiles: { type: DataTypes.TEXT, allowNull: true },
    sortOrder: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    updatedByUserId: { type: DataTypes.INTEGER, allowNull: true },
}, {
    tableName: 'HrJobPositions',
    timestamps: true,
});

// ERP job code (company 1) -> position. Several ERP codes can share a position.
export const HrJobErpMap = sequelizeUtf8.define('HrJobErpMap', {
    erpJobCode: { type: DataTypes.INTEGER, primaryKey: true },
    positionCode: { type: DataTypes.INTEGER, allowNull: false },
    auto: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    mappedByUserId: { type: DataTypes.INTEGER, allowNull: true },
}, {
    tableName: 'HrJobErpMaps',
    timestamps: true,
});

// Employees hidden from the Job Structure page (2026-12-21) -- hidden for
// everyone; managed with hr.job_structure_exclude (admin + hr_manager).
export const HrJobExcludedEmp = sequelizeUtf8.define('HrJobExcludedEmp', {
    empNo: { type: DataTypes.INTEGER, primaryKey: true },
    reason: { type: DataTypes.STRING(200), allowNull: true },
    excludedByUserId: { type: DataTypes.INTEGER, allowNull: true },
}, {
    tableName: 'HrJobExcludedEmps',
    timestamps: true,
});

// Additional jobs (2026-12-22): an employee's main job comes from the ERP job
// code; HR can give them more chart jobs here (e.g. a safety monitor who is
// also in HR). Headcounts use the main job only; an additional holder keeps a
// job from showing as vacant. Managed with hr.job_structure_edit.
export const HrJobExtraRole = sequelizeUtf8.define('HrJobExtraRole', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    empNo: { type: DataTypes.INTEGER, allowNull: false },
    positionCode: { type: DataTypes.INTEGER, allowNull: false },
    note: { type: DataTypes.STRING(200), allowNull: true },
    createdByUserId: { type: DataTypes.INTEGER, allowNull: true },
}, {
    tableName: 'HrJobExtraRoles',
    timestamps: true,
    indexes: [{ unique: true, fields: ['empNo', 'positionCode'] }],
});
