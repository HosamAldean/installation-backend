// backend/services/productionWorkforceDigest.js
// Daily morning push (07:00 Amman, not Fridays) to every active user whose
// role is granted PERMISSIONS.PRODUCTION_WORKFORCE: who is away today in
// the factory, by department. admin is NOT included (no daily noise).
// Sent once per day; the sent date is kept in memory, and the send window
// is 07:00-07:29 so a restart later in the day doesn't resend.
import { Op } from "sequelize";
import { User } from "../models/User.js";
import { PermissionGrant } from "../models/PermissionGrant.js";
import { PERMISSIONS } from "../constants/permissions.js";
import { sendPushToUser } from "./pushNotifications.js";
import { buildAvailability, todayAmman, addDays } from "../utils/factoryWorkforce.js";

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
let lastSentDay = null;

async function getRecipientUserIds() {
    const grants = await PermissionGrant.findAll({
        where: { permissionKey: PERMISSIONS.PRODUCTION_WORKFORCE },
        attributes: ["role"],
    });
    const roles = grants.map((g) => g.role).filter((r) => r !== "admin");
    if (!roles.length) return [];
    const users = await User.findAll({ where: { role: { [Op.in]: roles }, active: true }, attributes: ["userId"] });
    return users.map((u) => u.userId);
}

export async function buildDigestText(day) {
    const tomorrow = addDays(day, 1);
    const data = await buildAvailability(day, tomorrow);
    const names = new Map(data.departments.map((d) => [d.key, d.name]));
    const [t, n] = data.board;
    const awayToday = t.total.leaveApproved + t.total.leavePending;
    const parts = t.perDept
        .filter((c) => c.leaveApproved + c.leavePending > 0)
        .sort((a, b) => (b.leaveApproved + b.leavePending) - (a.leaveApproved + a.leavePending))
        .slice(0, 5)
        .map((c) => `${names.get(c.deptKey)} ${c.leaveApproved + c.leavePending}`);
    const lines = [
        `اليوم: ${awayToday} في إجازة (${t.total.leavePending} بانتظار الموافقة)، ${t.total.departureApproved + t.total.departurePending} مغادرة. متاح ${t.total.available} من ${t.total.working}.`,
    ];
    if (parts.length) lines.push(parts.join(" · "));
    if (n) lines.push(`غداً: ${n.total.leaveApproved + n.total.leavePending} في إجازة.`);
    return { title: "توفر العمالة - المصنع", body: lines.join("\n") };
}

export async function runProductionWorkforceDigest({ force = false } = {}) {
    const day = todayAmman();
    if (!force) {
        if (lastSentDay === day) return;
        const now = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Amman" }));
        if (now.getDay() === 5) return; // Friday
        if (now.getHours() !== 7 || now.getMinutes() >= 30) return;
    }
    const userIds = await getRecipientUserIds();
    lastSentDay = day;
    if (!userIds.length) return;
    const { title, body } = await buildDigestText(day);
    await Promise.all(userIds.map((userId) => sendPushToUser(userId, {
        title,
        body,
        data: { type: "production_workforce", day },
    })));
    console.log(`📋 Production workforce digest sent to ${userIds.length} user(s) for ${day}`);
}

export function startProductionWorkforceDigest() {
    const run = () => runProductionWorkforceDigest()
        .catch((err) => console.error("❌ Production workforce digest failed:", err));
    run();
    setInterval(run, CHECK_INTERVAL_MS).unref();
}
