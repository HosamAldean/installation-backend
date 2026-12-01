// backend/models/HrAdvanceMonth.js
// Approval state of one month's salary advance list (كشف السلف).
// status 'approved' locks the month's amounts for everyone; 'open' (or no
// row at all) means HR can still edit. history keeps every approve/reopen
// as a JSON array [{ action, userId, username, at }].
// App-owned table on sequelizeUtf8.
import { DataTypes } from 'sequelize';
import { sequelizeUtf8 } from '../config/db.js';

export const HrAdvanceMonth = sequelizeUtf8.define('HrAdvanceMonth', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    // 'YYYY-MM'
    month: { type: DataTypes.STRING(7), allowNull: false, unique: true },
    status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'open' },
    approvedByUserId: { type: DataTypes.INTEGER, allowNull: true },
    approvedByName: { type: DataTypes.STRING(100), allowNull: true },
    approvedAt: { type: DataTypes.DATE, allowNull: true },
    // Snapshot at approval time, so the approved total is on record.
    approvedTotal: { type: DataTypes.DECIMAL(12, 3), allowNull: true },
    approvedCount: { type: DataTypes.INTEGER, allowNull: true },
    reopenedByUserId: { type: DataTypes.INTEGER, allowNull: true },
    reopenedByName: { type: DataTypes.STRING(100), allowNull: true },
    reopenedAt: { type: DataTypes.DATE, allowNull: true },
    history: { type: DataTypes.TEXT, allowNull: true },
}, {
    tableName: 'HrAdvanceMonths',
    timestamps: true,
});
