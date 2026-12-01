// backend/utils/hrAdvanceRules.js
// Shared rules for the employee profile + monthly advance list
// (routes/hrEmployees.js). Mirrors HR's Excel process as of Nov 2026.

// The 7 sheets of HR's monthly advance file, in HR's own order.
export const HR_ADVANCE_GROUPS = [
    'قسم الحديد',
    'المصنع',
    'الفنية',
    'التركيب',
    'الإدارة',
    'الباصات',
    'الأمن',
];

// HR rule: an employee with an active Safwa Islamic Bank loan can take at
// most 30 JOD. The rule follows the LOAN bank (kept in the app), not the
// salary bank in the ERP.
export const SAFWA_LOAN_LIMIT = 30;
export const DEFAULT_ADVANCE_LIMIT = 50;
export const MAX_ADVANCE_LIMIT = 1000;

const SAFWA_RE = /صفوة|safwa/i;

export function isSafwaBank(name) {
    return !!name && SAFWA_RE.test(String(name));
}

// Does the Safwa cap apply to this profile?
export function safwaCapApplies(profile) {
    return !!profile && !!profile.loanActive && profile.loanInAdvanceList !== false && isSafwaBank(profile.loanBank);
}

// The most this employee may take this month.
export function effectiveLimit(profile) {
    const base = profile ? Number(profile.advanceLimit) : DEFAULT_ADVANCE_LIMIT;
    const limit = Number.isFinite(base) ? base : DEFAULT_ADVANCE_LIMIT;
    return safwaCapApplies(profile) ? Math.min(limit, SAFWA_LOAN_LIMIT) : limit;
}

export function isValidMonth(month) {
    return typeof month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(month);
}

export function previousMonth(month) {
    const [y, m] = month.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 2, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// [first day, first day of next month) as 'YYYY-MM-DD' strings.
export function monthRange(month) {
    const [y, m] = month.split('-').map(Number);
    const next = new Date(Date.UTC(y, m, 1));
    return {
        from: `${month}-01`,
        to: `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-01`,
    };
}

export function roundMoney(n) {
    return Math.round(Number(n) * 1000) / 1000;
}
