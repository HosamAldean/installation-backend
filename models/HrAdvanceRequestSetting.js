// backend/models/HrAdvanceRequestSetting.js
// Single global on/off switch for the employee salary advance request
// (web portal + mobile), HR-controlled, off by default -- same pattern as
// PayslipVisibility. One row only.
import { DataTypes } from 'sequelize';
import { sequelizeUtf8 } from '../config/db.js';

export const HrAdvanceRequestSetting = sequelizeUtf8.define('HrAdvanceRequestSetting', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    updatedByUserId: { type: DataTypes.INTEGER, allowNull: true },
}, {
    tableName: 'HrAdvanceRequestSettings',
    timestamps: true,
});
