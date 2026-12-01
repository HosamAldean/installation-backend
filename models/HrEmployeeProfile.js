// backend/models/HrEmployeeProfile.js
// HR-maintained data per employee that the ERP does not hold: the advance
// group (one of the 7 "كشف السلف" groups), the monthly advance limit and the
// external bank-loan flag. Replaces HR's Excel sheets Employees_Master
// (group column) and Advances_Loan_Flags.
//
// Everything else about an employee (name, company, department, job, salary
// bank) is read live from the ERP PayEmp/Pay_BankTransfer tables and never
// copied here. The only exception is the handful of staff who are not on the
// ERP payroll at all (buses, security): inErp = false rows carry their own
// manualName/manualDepartment so the monthly list stays complete.
//
// App-owned table on sequelizeUtf8; the app never writes to the ERP.
import { DataTypes } from 'sequelize';
import { sequelizeUtf8 } from '../config/db.js';

export const HrEmployeeProfile = sequelizeUtf8.define('HrEmployeeProfile', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    empNo: { type: DataTypes.INTEGER, allowNull: false, unique: true },
    // false = not on the ERP payroll (manual employee).
    inErp: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    manualName: { type: DataTypes.STRING(150), allowNull: true },
    manualDepartment: { type: DataTypes.STRING(150), allowNull: true },
    // Manual employees only: ERP employees take their status from PayEmp.
    manualActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    // One of HR_ADVANCE_GROUPS (utils/hrAdvanceRules.js); null = not on the
    // monthly advance list yet.
    groupName: { type: DataTypes.STRING(50), allowNull: true },
    advanceLimit: { type: DataTypes.DECIMAL(10, 3), allowNull: false, defaultValue: 50 },
    // External bank loan (not in the ERP). The Safwa rule caps the advance
    // at SAFWA_LOAN_LIMIT when loanActive AND loanInAdvanceList AND the loan
    // bank is Safwa Islamic Bank.
    loanActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    loanBank: { type: DataTypes.STRING(100), allowNull: true },
    loanNote: { type: DataTypes.STRING(255), allowNull: true },
    loanInAdvanceList: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    notes: { type: DataTypes.TEXT, allowNull: true },
    updatedByUserId: { type: DataTypes.INTEGER, allowNull: true },
}, {
    tableName: 'HrEmployeeProfiles',
    timestamps: true,
});
