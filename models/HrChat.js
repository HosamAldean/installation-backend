// backend/models/HrChat.js
// Employee <-> HR chat (shared HR inbox, 2026-12-01). One conversation per
// employee (HrChatThreads.empNo unique); any HR user whose scope covers the
// employee (same scope as the HR queue, utils/hrScope.js) can read/reply.
// Read state is per side: one HR user reading marks it read for HR.
// App-owned tables on sequelizeUtf8; the ERP is never written.
import { DataTypes } from 'sequelize';
import { sequelizeUtf8 } from '../config/db.js';

export const HrChatThread = sequelizeUtf8.define('HrChatThread', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    empNo: { type: DataTypes.INTEGER, allowNull: false, unique: true },
    lastMessageAt: { type: DataTypes.DATE, allowNull: true },
    lastMessagePreview: { type: DataTypes.STRING(200), allowNull: true },
    lastSenderSide: { type: DataTypes.STRING(10), allowNull: true }, // 'employee' | 'hr'
    // Last message id each side has read.
    employeeReadId: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    hrReadId: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    createdByUserId: { type: DataTypes.INTEGER, allowNull: true },
}, {
    tableName: 'HrChatThreads',
    timestamps: true,
});

export const HrChatMessage = sequelizeUtf8.define('HrChatMessage', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    threadId: { type: DataTypes.INTEGER, allowNull: false },
    senderSide: { type: DataTypes.STRING(10), allowNull: false }, // 'employee' | 'hr'
    senderUserId: { type: DataTypes.INTEGER, allowNull: true },
    senderName: { type: DataTypes.STRING(150), allowNull: true },
    body: { type: DataTypes.TEXT, allowNull: true },
    // Stored outside the public /uploads folder; served only through the
    // authenticated GET /api/hr-chat/attachments/:messageId.
    attachmentFile: { type: DataTypes.STRING(120), allowNull: true },
    attachmentName: { type: DataTypes.STRING(200), allowNull: true },
    attachmentMimeType: { type: DataTypes.STRING(100), allowNull: true },
}, {
    tableName: 'HrChatMessages',
    timestamps: true,
    indexes: [{ fields: ['threadId', 'id'] }],
});
