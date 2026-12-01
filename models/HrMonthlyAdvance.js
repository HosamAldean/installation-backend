// backend/models/HrMonthlyAdvance.js
// One row per employee per month on the mid-month salary advance list
// ("كشف السلف"). Replaces HR's monthly Excel file (one sheet per group).
// groupName is a snapshot of the employee's group when the amount was saved,
// so a later group change does not move past months between sheets.
//
// Finance still enters the ERP deduction (code MD) by hand from this list;
// the ERP-check report compares the two. App-owned table on sequelizeUtf8.
import { DataTypes } from 'sequelize';
import { sequelizeUtf8 } from '../config/db.js';

export const HrMonthlyAdvance = sequelizeUtf8.define('HrMonthlyAdvance', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    // 'YYYY-MM'
    month: { type: DataTypes.STRING(7), allowNull: false },
    empNo: { type: DataTypes.INTEGER, allowNull: false },
    groupName: { type: DataTypes.STRING(50), allowNull: true },
    amount: { type: DataTypes.DECIMAL(10, 3), allowNull: false, defaultValue: 0 },
    note: { type: DataTypes.STRING(255), allowNull: true },
    updatedByUserId: { type: DataTypes.INTEGER, allowNull: true },
}, {
    tableName: 'HrMonthlyAdvances',
    timestamps: true,
    indexes: [{ unique: true, fields: ['month', 'empNo'] }],
});
