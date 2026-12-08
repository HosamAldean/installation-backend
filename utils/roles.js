// backend/utils/roles.js
// Roles page (2026-12-08): role list from the AppRoles table (see
// scripts/create-app-roles-table.js). Built-in roles keep their special
// behaviour in code; custom roles (builtIn = 0) are permissions-only --
// everything they can do comes from PermissionGrants. If the table can't be
// read, everything falls back to the hardcoded lists (no custom roles).
import { sequelize2 } from "../config/db.js";
import { ASSIGNABLE_ROLES } from "../constants/permissions.js";

const CACHE_MS = 60 * 1000;
let cache = { at: 0, rows: null };

export const ROLE_KEY_RE = /^[a-z][a-z0-9_]{2,40}$/;

export async function getAppRoles({ fresh = false } = {}) {
    if (!fresh && cache.rows && Date.now() - cache.at < CACHE_MS) return cache.rows;
    try {
        const [rows] = await sequelize2.query("SELECT roleKey, labelEn, labelAr, homePath, builtIn, adminOnly, active, sortOrder, createdAt, updatedAt FROM AppRoles ORDER BY sortOrder, roleKey");
        cache = {
            at: Date.now(),
            rows: rows.map((r) => ({ ...r, builtIn: !!r.builtIn, adminOnly: !!r.adminOnly, active: !!r.active })),
        };
    } catch (err) {
        if (!cache.rows) console.error("⚠️ AppRoles not readable, using built-in role lists:", err.message);
        cache = { at: Date.now(), rows: cache.rows ?? [] };
    }
    return cache.rows;
}

export function invalidateRolesCache() {
    cache.at = 0;
}

export async function getCustomRoleKeys({ activeOnly = true } = {}) {
    return (await getAppRoles()).filter((r) => !r.builtIn && (!activeOnly || r.active)).map((r) => r.roleKey);
}

// Roles that can hold permission grants: the hardcoded list + active custom roles.
export async function getAssignableRoles() {
    return [...ASSIGNABLE_ROLES, ...(await getCustomRoleKeys()).filter((k) => !ASSIGNABLE_ROLES.includes(k))];
}

export async function isCustomAdminOnlyRole(role) {
    return (await getAppRoles()).some((r) => r.roleKey === role && !r.builtIn && r.adminOnly);
}

export async function getRoleInfo(role) {
    return (await getAppRoles()).find((r) => r.roleKey === role) || null;
}
