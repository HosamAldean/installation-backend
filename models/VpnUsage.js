// backend/models/VpnUsage.js
// IT VPN usage report (routes/vpnReport.js, services/vpnUsage.js), added
// 2026-12-16. Two tables on sequelize2 (IIT_Petra), next to the network page:
//
// - VpnSessions: one row per Cisco Secure Client (AnyConnect) VPN session,
//   built from the Meraki event log of every MX network (connect /
//   disconnect events + the session manager's "Session disconnected ...
//   Duration ... Bytes" line). connectedAt is null when only the end was
//   seen; disconnectedAt is null while the session is open (or its end was
//   never logged).
// - PcRdpEvents: Remote Desktop logon / logoff / disconnect / reconnect
//   events (TerminalServices-LocalSessionManager 21/23/24/25) sent by each
//   PC with its Petra PC Report. The report matches their source address
//   to a VPN session's VPN address to show which office PC was used.
import { DataTypes } from 'sequelize';
import { sequelize2 } from '../config/db.js';

export const VpnSession = sequelize2.define('VpnSession', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    // Meraki network id + name (HQ, Ittihad, Thuhaiba).
    networkId: { type: DataTypes.STRING(40), allowNull: false },
    networkName: { type: DataTypes.STRING(100), allowNull: true },
    // VPN login (Meraki user_id, usually an e-mail) + Meraki's client name
    // ("Adham-VPN" -> shown as "Adham").
    login: { type: DataTypes.STRING(150), allowNull: false },
    clientName: { type: DataTypes.STRING(150), allowNull: true },
    vpnIp: { type: DataTypes.STRING(45), allowNull: true },
    remoteIp: { type: DataTypes.STRING(45), allowNull: true },
    connectedAt: { type: DataTypes.DATE, allowNull: true },
    disconnectedAt: { type: DataTypes.DATE, allowNull: true },
    // From the session manager line (Meraki's own figure), when present.
    durationS: { type: DataTypes.INTEGER, allowNull: true },
    bytesSent: { type: DataTypes.BIGINT, allowNull: true },
    bytesReceived: { type: DataTypes.BIGINT, allowNull: true },
    reason: { type: DataTypes.STRING(100), allowNull: true },
    // SHA-1 of the event that created the row (network|time|type|login),
    // for dedup -- hashed to stay under MySQL's 767-byte index limit.
    eventKey: { type: DataTypes.STRING(40), allowNull: false, unique: true },
}, {
    tableName: 'VpnSessions',
    timestamps: true,
    indexes: [
        { fields: ['login'] },
        { fields: ['connectedAt'] },
        { fields: ['disconnectedAt'] },
        { fields: ['vpnIp'] },
    ],
});

// TLS tunnel up / down lines of the AnyConnect session manager ("Added TLS
// tunnel[10.1] to DB" / "Deleted TLS tunnel[10.1] from DB. Reason: DPD
// kill"). A session can stay parked on the MX for days while the laptop
// sleeps ("Port Suspended"); the time a TLS tunnel was up is the time the
// laptop was really connected.
export const VpnTunnelEvent = sequelize2.define('VpnTunnelEvent', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    networkId: { type: DataTypes.STRING(40), allowNull: false },
    login: { type: DataTypes.STRING(150), allowNull: false },
    sessId: { type: DataTypes.INTEGER, allowNull: true },
    tunnel: { type: DataTypes.STRING(20), allowNull: false },
    kind: { type: DataTypes.STRING(3), allowNull: false }, // 'add' | 'del'
    reason: { type: DataTypes.STRING(60), allowNull: true },
    at: { type: DataTypes.DATE, allowNull: false },
    eventKey: { type: DataTypes.STRING(40), allowNull: false, unique: true },
}, {
    tableName: 'VpnTunnelEvents',
    timestamps: false,
    indexes: [
        { fields: ['login', 'at'] },
        { fields: ['at'] },
    ],
});

// Who sees which VPN users on the report (2026-12-16). One row per viewer
// (InsUser.userId). mode 'all' = every VPN user, 'list' = only the logins in
// `logins` (JSON array). A viewer without a row sees everyone; admin always
// does. Edited by admin on the page's "Who sees what" tab.
export const VpnReportViewer = sequelize2.define('VpnReportViewer', {
    userId: { type: DataTypes.INTEGER, primaryKey: true },
    mode: { type: DataTypes.STRING(8), allowNull: false, defaultValue: 'all' },
    logins: { type: DataTypes.TEXT, allowNull: true },
    updatedByUserId: { type: DataTypes.INTEGER, allowNull: true },
}, {
    tableName: 'VpnReportViewers',
    timestamps: true,
});

export const PcRdpEvent = sequelize2.define('PcRdpEvent', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    pc: { type: DataTypes.STRING(40), allowNull: false },
    at: { type: DataTypes.DATE, allowNull: false },
    // 21 logon, 23 logoff, 24 disconnect, 25 reconnect.
    eventId: { type: DataTypes.SMALLINT, allowNull: false },
    sessionId: { type: DataTypes.INTEGER, allowNull: true },
    user: { type: DataTypes.STRING(150), allowNull: true },
    sourceIp: { type: DataTypes.STRING(45), allowNull: true },
    eventKey: { type: DataTypes.STRING(120), allowNull: false, unique: true },
}, {
    tableName: 'PcRdpEvents',
    timestamps: false,
    indexes: [
        { fields: ['pc', 'at'] },
        { fields: ['sourceIp'] },
        { fields: ['at'] },
    ],
});
