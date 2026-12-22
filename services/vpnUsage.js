// backend/services/vpnUsage.js
// IT VPN usage report (2026-12-16).
//
// 1. pollVpnEvents() -- every 10 min (index.js, background jobs only, and
//    only when MERAKI_API_KEY is set): reads the Cisco Secure Client
//    (AnyConnect) events of every MX network from the Meraki event log and
//    turns them into VpnSessions rows. Meraki keeps the log for a limited
//    time, so the report covers what was read while this job ran (the first
//    run reads back as far as Meraki still has).
// 2. buildVpnReport() -- the page's data: sessions in a date range, their
//    length, which office PC each one used over Remote Desktop (PcRdpEvents,
//    sent by the Petra PC Report script), totals per person and per day.
//
// Read-only towards Meraki (GETs only, see merakiClient.js).
import crypto from 'crypto';
import { Op } from 'sequelize';
import { NetworkSnapshot } from '../models/Network.js';
import { VpnSession, VpnTunnelEvent, PcRdpEvent } from '../models/VpnUsage.js';
import { merakiConfigured, merakiGet, getOrgId } from './merakiClient.js';

const POLL_INTERVAL_MS = 10 * 60 * 1000;
const PER_PAGE = 1000;
const MAX_PAGES_PER_NETWORK = 60;
// Meraki can log an event a little late -- each poll re-reads this much
// before the cursor (rows are deduplicated, so re-reading is harmless).
const OVERLAP_MS = 15 * 60 * 1000;
// The first run starts here; Meraki answers from its oldest kept event.
const FIRST_RUN_FROM = '2026-01-01T00:00:00Z';
// A disconnect / "Session disconnected" line is the same end as a row's
// disconnectedAt when they are this close.
const SAME_END_MS = 20 * 1000;
// An open session with no logged end is counted at most this long.
export const OPEN_SESSION_CAP_MS = 24 * 60 * 60 * 1000;
// Rows this far outside the range are read too, so a session that resumed
// across the range edge (or ran for days) is merged whole.
const MERGE_LOOKBACK_MS = 3 * 24 * 60 * 60 * 1000;
// Connect-only rows this close to an open session's last resume continue it.
const RESUME_GAP_MS = 4 * 60 * 60 * 1000;
// An open session with no logged end counts at most this long after its last
// resume (then "end unknown"), or until the person's next session.
const OPEN_UNKNOWN_CAP_MS = 4 * 60 * 60 * 1000;
// Jordan is UTC+3 all year (no DST since 2022).
const AMMAN_OFFSET_MS = 3 * 60 * 60 * 1000;

const EVENT_TYPES = [
    'anyconnect_vpn_connect',
    'anyconnect_vpn_disconnect',
    'anyconnect_vpn_session_manager',
];

let running = false;
let lastRun = { at: null, ok: null, error: null, added: 0 };

export function vpnPollStatus() {
    return { ...lastRun, configured: merakiConfigured(), intervalMin: POLL_INTERVAL_MS / 60000 };
}

// ---------------------------------------------------------------------------
// parsing
// ---------------------------------------------------------------------------

const lower = (v) => (v ? String(v).trim().toLowerCase() : null);

// "Sess-ID[48] Peer IP=176.29.150.54 User[x@y.com]: Session disconnected.
//  Session Type: SSL, Duration: 0d:00h:05m:27s, Bytes xmt: 0, Bytes rcv: 0,
//  Reason: User Requested"
export function parseSessionManager(msg) {
    const m = String(msg || '');
    if (!/Session disconnected/i.test(m)) return null;
    const user = m.match(/User\[([^\]]+)\]/i)?.[1];
    if (!user) return null;
    const d = m.match(/Duration:\s*(\d+)d:(\d+)h:(\d+)m:(\d+)s/i);
    const num = (re) => {
        const x = m.match(re)?.[1];
        return x === undefined ? null : Number(x);
    };
    return {
        login: lower(user),
        remoteIp: m.match(/Peer IP=([0-9a-fA-F.:]+)/)?.[1] ?? null,
        durationS: d ? ((Number(d[1]) * 24 + Number(d[2])) * 60 + Number(d[3])) * 60 + Number(d[4]) : null,
        bytesSent: num(/Bytes xmt:\s*(\d+)/i),
        bytesReceived: num(/Bytes rcv:\s*(\d+)/i),
        reason: (m.match(/Reason:\s*([^,]+?)\s*$/i)?.[1] ?? '').slice(0, 100) || null,
    };
}

// "Sess-ID[10] Peer IP=.. User[x]: conn_id[3619] Added TLS tunnel[10.1] to DB"
// "Sess-ID[48] Peer IP=.. User[x]: Deleted TLS tunnel[48.1] from DB. Reason: DPD kill"
// Only TLS (the control channel): DTLS is an optional fast path beside it.
export function parseTunnel(msg) {
    const m = String(msg || '');
    const t = m.match(/(Added|Deleted) TLS tunnel\[([\d.]+)\]/i);
    if (!t) return null;
    const user = m.match(/User\[([^\]]+)\]/i)?.[1];
    if (!user) return null;
    return {
        login: lower(user),
        sessId: Number(m.match(/Sess-ID\[(\d+)\]/i)?.[1]) || null,
        tunnel: t[2].slice(0, 20),
        kind: /added/i.test(t[1]) ? 'add' : 'del',
        reason: (m.match(/Reason:\s*(.+?)\s*$/i)?.[1] ?? '').slice(0, 60) || null,
    };
}

function eventKey(networkId, e, login) {
    return crypto.createHash('sha1').update(`${networkId}|${e.occurredAt}|${e.type}|${login ?? ''}`).digest('hex');
}

// ---------------------------------------------------------------------------
// applying events (idempotent: re-reading the same events changes nothing)
// ---------------------------------------------------------------------------

async function rowWithEndNear(networkId, login, at) {
    return VpnSession.findOne({
        where: {
            networkId,
            login,
            disconnectedAt: {
                [Op.between]: [new Date(at.getTime() - SAME_END_MS), new Date(at.getTime() + SAME_END_MS)],
            },
        },
    });
}

async function openRowFor(networkId, login, vpnIp, at) {
    const where = { networkId, login, disconnectedAt: null, connectedAt: { [Op.lte]: at } };
    if (vpnIp) where.vpnIp = vpnIp;
    return VpnSession.findOne({ where, order: [['connectedAt', 'DESC']] });
}

async function applyConnect(net, e) {
    const d = e.eventData || {};
    const login = lower(d.user_id);
    if (!login) return 0;
    const key = eventKey(net.id, e, login);
    if (await VpnSession.findOne({ where: { eventKey: key }, attributes: ['id'] })) return 0;
    await VpnSession.create({
        networkId: net.id,
        networkName: net.name,
        login,
        clientName: e.clientDescription ?? null,
        vpnIp: d.local_ip ?? null,
        remoteIp: d.remote_ip ?? null,
        connectedAt: new Date(e.occurredAt),
        eventKey: key,
    });
    return 1;
}

async function applyDisconnect(net, e) {
    const d = e.eventData || {};
    const login = lower(d.user_id);
    if (!login) return 0;
    const at = new Date(e.occurredAt);
    if (await rowWithEndNear(net.id, login, at)) return 0;
    const open = await openRowFor(net.id, login, d.local_ip ?? null, at);
    if (open) {
        await open.update({
            disconnectedAt: at,
            clientName: open.clientName ?? e.clientDescription ?? null,
            remoteIp: open.remoteIp ?? d.remote_ip ?? null,
        });
        return 0;
    }
    const key = eventKey(net.id, e, login);
    if (await VpnSession.findOne({ where: { eventKey: key }, attributes: ['id'] })) return 0;
    // The connect happened before the oldest event we could read.
    await VpnSession.create({
        networkId: net.id,
        networkName: net.name,
        login,
        clientName: e.clientDescription ?? null,
        vpnIp: d.local_ip ?? null,
        remoteIp: d.remote_ip ?? null,
        connectedAt: null,
        disconnectedAt: at,
        eventKey: key,
    });
    return 1;
}

async function applyTunnel(net, e, t) {
    await VpnTunnelEvent.bulkCreate([{
        networkId: net.id,
        login: t.login,
        sessId: t.sessId,
        tunnel: t.tunnel,
        kind: t.kind,
        reason: t.reason,
        at: new Date(e.occurredAt),
        eventKey: crypto.createHash('sha1').update(`${net.id}|${e.occurredAt}|${e.eventData?.msg ?? ''}`).digest('hex'),
    }], { ignoreDuplicates: true });
    return 0;
}

async function applySessionManager(net, e) {
    const tun = parseTunnel(e.eventData?.msg);
    if (tun) return applyTunnel(net, e, tun);
    const p = parseSessionManager(e.eventData?.msg);
    if (!p) return 0;
    const at = new Date(e.occurredAt);
    const extra = {
        durationS: p.durationS,
        bytesSent: p.bytesSent,
        bytesReceived: p.bytesReceived,
        reason: p.reason,
    };
    const fillStart = (row) => (!row.connectedAt && p.durationS != null
        ? { connectedAt: new Date(at.getTime() - p.durationS * 1000) }
        : {});
    let row = await rowWithEndNear(net.id, p.login, at);
    if (!row) {
        row = await openRowFor(net.id, p.login, null, at);
        if (row) {
            await row.update({ ...extra, disconnectedAt: at });
            return 0;
        }
    }
    if (row) {
        if (row.durationS == null) await row.update({ ...extra, ...fillStart(row) });
        return 0;
    }
    const key = eventKey(net.id, e, p.login);
    if (await VpnSession.findOne({ where: { eventKey: key }, attributes: ['id'] })) return 0;
    await VpnSession.create({
        networkId: net.id,
        networkName: net.name,
        login: p.login,
        remoteIp: p.remoteIp,
        connectedAt: p.durationS != null ? new Date(at.getTime() - p.durationS * 1000) : null,
        disconnectedAt: at,
        ...extra,
        eventKey: key,
    });
    return 1;
}

async function applyEvent(net, e) {
    if (e.type === 'anyconnect_vpn_connect') return applyConnect(net, e);
    if (e.type === 'anyconnect_vpn_disconnect') return applyDisconnect(net, e);
    if (e.type === 'anyconnect_vpn_session_manager') return applySessionManager(net, e);
    return 0;
}

// ---------------------------------------------------------------------------
// polling
// ---------------------------------------------------------------------------

const cursorKey = (networkId) => `vpnlog:${networkId}`.slice(0, 40);

async function readCursor(networkId) {
    const row = await NetworkSnapshot.findByPk(cursorKey(networkId));
    try {
        return row?.data ? JSON.parse(row.data).cursor : null;
    } catch {
        return null;
    }
}

async function saveCursor(networkId, cursor, error = null) {
    const now = new Date();
    await NetworkSnapshot.upsert({
        source: cursorKey(networkId),
        data: JSON.stringify({ cursor }),
        fetchedAt: now,
        error: error ? String(error).slice(0, 500) : null,
        errorAt: error ? now : null,
    });
}

function eventsPath(networkId, startingAfter) {
    const q = new URLSearchParams({ productType: 'appliance', perPage: String(PER_PAGE), startingAfter });
    for (const t of EVENT_TYPES) q.append('includedEventTypes[]', t);
    return `/networks/${networkId}/events?${q.toString()}`;
}

async function pollNetwork(net) {
    const saved = await readCursor(net.id);
    let cursor = saved
        ? new Date(new Date(saved).getTime() - OVERLAP_MS).toISOString()
        : FIRST_RUN_FROM;
    let newest = saved ?? null;
    let added = 0;
    for (let page = 0; page < MAX_PAGES_PER_NETWORK; page++) {
        // merakiGet follows Link pages for arrays only; the events endpoint
        // returns one object per call, so we page by hand.
        const body = await merakiGet(eventsPath(net.id, cursor), { maxPages: 1 });
        const events = Array.isArray(body?.events) ? body.events : [];
        events.sort((a, b) => String(a.occurredAt).localeCompare(String(b.occurredAt)));
        for (const e of events) {
            added += await applyEvent(net, e);
            if (!newest || e.occurredAt > newest) newest = e.occurredAt;
        }
        const end = body?.pageEndAt;
        if (!end || end <= cursor) break;
        // An empty page that ends in the past is an empty stretch of the
        // log -- skip ahead; one that reaches now means we're up to date.
        if (!events.length && new Date(end).getTime() >= Date.now() - 60 * 1000) break;
        cursor = end;
    }
    // No VPN event at all yet (a network without Client VPN): remember how
    // far the empty log was read so the next poll doesn't rescan it.
    const reached = cursor > FIRST_RUN_FROM && new Date(cursor) < new Date() ? cursor : null;
    const toSave = newest ?? reached;
    if (toSave) await saveCursor(net.id, toSave);
    return added;
}

// The event log carries the client name as it was when the event happened, so
// a name corrected later in Meraki ("Firas Abzakh-VPN" -> "Tariq Tayeh-VPN")
// never reaches rows already saved. Each poll reads the current "<name>-VPN"
// names of the network's VPN clients and writes them onto that login's rows,
// old ones too (2026-12-19: renames are corrections, same person).
async function syncClientNames(net) {
    const clients = await merakiGet(`/networks/${net.id}/clients?timespan=2592000&perPage=1000`);
    const latest = new Map();
    for (const c of Array.isArray(clients) ? clients : []) {
        const login = lower(c.user);
        const name = String(c.description || '').trim();
        if (!login || !isPersonName(name)) continue;
        const prev = latest.get(login);
        if (!prev || String(c.lastSeen || '') > prev.seen) latest.set(login, { name, seen: String(c.lastSeen || '') });
    }
    let changed = 0;
    for (const [login, { name }] of latest) {
        const [n] = await VpnSession.update(
            { clientName: name },
            { where: { networkId: net.id, login, [Op.or]: [{ clientName: null }, { clientName: { [Op.ne]: name } }] } },
        );
        changed += n;
    }
    return changed;
}

export async function pollVpnEvents() {
    if (!merakiConfigured()) return { ok: false, error: 'MERAKI_API_KEY is not set on the server' };
    if (running) return { ok: false, error: 'Already running' };
    running = true;
    const started = new Date();
    let added = 0;
    const errors = [];
    try {
        const orgId = await getOrgId();
        const networks = (await merakiGet(`/organizations/${orgId}/networks`))
            .filter((n) => (n.productTypes || []).includes('appliance'));
        for (const n of networks) {
            try {
                added += await pollNetwork({ id: n.id, name: n.name });
                await syncClientNames({ id: n.id, name: n.name }).catch((err) => {
                    console.warn(`VPN client names (${n.name}): ${err.message}`);
                });
            } catch (err) {
                errors.push(`${n.name}: ${err.message}`);
                await saveCursor(n.id, await readCursor(n.id), err.message).catch(() => {});
            }
        }
        lastRun = { at: started, ok: errors.length === 0, error: errors.join('; ') || null, added };
        return { ok: errors.length === 0, added, errors };
    } catch (err) {
        lastRun = { at: started, ok: false, error: err.message, added };
        console.error('❌ VPN usage poll failed:', err.message);
        return { ok: false, error: err.message };
    } finally {
        running = false;
    }
}

export function startVpnUsageMonitor() {
    if (!merakiConfigured()) {
        console.log('⏸ VPN usage report: off (no MERAKI_API_KEY)');
        return;
    }
    console.log(`📡 VPN usage report: reading the Meraki VPN log every ${POLL_INTERVAL_MS / 60000} min`);
    setTimeout(() => { pollVpnEvents().catch(() => {}); }, 30 * 1000);
    setInterval(() => { pollVpnEvents().catch(() => {}); }, POLL_INTERVAL_MS);
}

// ---------------------------------------------------------------------------
// PC Remote Desktop events (from routes/network.js POST /report)
// ---------------------------------------------------------------------------

const RDP_IDS = new Set([21, 23, 24, 25]);
const IP_RE = /^[0-9a-fA-F.:]{3,45}$/;

export async function saveRdpEvents(pc, list) {
    if (!Array.isArray(list) || !list.length) return 0;
    const rows = [];
    for (const x of list.slice(0, 500)) {
        const id = Number(x?.id);
        const at = new Date(x?.at);
        if (!RDP_IDS.has(id) || Number.isNaN(at.getTime())) continue;
        const src = String(x?.source ?? '').trim();
        const sourceIp = IP_RE.test(src) ? src : null;
        // Only Remote Desktop: console logons (source LOCAL) are skipped,
        // logoffs (no source) are kept to close sessions.
        if (id !== 23 && !sourceIp) continue;
        const sessionId = Number.isFinite(Number(x?.sessionId)) ? Number(x.sessionId) : null;
        rows.push({
            pc,
            at,
            eventId: id,
            sessionId,
            user: x?.user ? String(x.user).slice(0, 150) : null,
            sourceIp,
            eventKey: `${pc}|${at.toISOString()}|${id}|${sessionId ?? ''}`.slice(0, 120),
        });
    }
    if (!rows.length) return 0;
    await PcRdpEvent.bulkCreate(rows, { ignoreDuplicates: true });
    return rows.length;
}

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function ammanDay(date) {
    return new Date(date.getTime() + AMMAN_OFFSET_MS).toISOString().slice(0, 10);
}

function ammanDayStart(day) {
    return new Date(new Date(`${day}T00:00:00Z`).getTime() - AMMAN_OFFSET_MS);
}

// A name IT typed in Meraki: "<name>-VPN" or, since 2026-12-22, a plain name
// such as "Razan Aqel". Without one Meraki shows the device (a MAC address),
// which is no use as a person's name.
export function isPersonName(clientName) {
    const c = String(clientName || '').trim();
    return c !== '' && !/^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(c);
}

export function displayName(clientName, login) {
    const c = String(clientName || '').trim();
    if (!isPersonName(c)) return login;
    return c.replace(/[-_ ]?VPN$/i, '').trim() || login;
}

// Seconds of [a, b) that fall on each Amman day.
function splitByDay(a, b) {
    const out = {};
    let t = a.getTime();
    const end = b.getTime();
    while (t < end) {
        const day = ammanDay(new Date(t));
        const next = Math.min(end, ammanDayStart(day).getTime() + 24 * 60 * 60 * 1000);
        out[day] = (out[day] || 0) + Math.round((next - t) / 1000);
        t = next;
    }
    return out;
}

function pushIv(map, key, a, b) {
    if (!(b > a)) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push([a, b]);
}

// Seconds of the (sorted, non-overlapping) intervals inside [a, b).
function overlapSeconds(ivs, a, b) {
    let n = 0;
    for (const [x, y] of ivs) {
        const s = x > a ? x : a;
        const e = y < b ? y : b;
        if (e > s) n += (e - s) / 1000;
    }
    return Math.round(n);
}

// Merge overlapping [a, b) date intervals.
function unionIntervals(list) {
    const sorted = list.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
    const out = [];
    for (const [a, b] of sorted) {
        const last = out[out.length - 1];
        if (last && a <= last[1]) {
            if (b > last[1]) last[1] = b;
        } else {
            out.push([a, b]);
        }
    }
    return out;
}

// Remote Desktop intervals per PC from logon/reconnect -> disconnect/logoff.
function rdpIntervals(events, now) {
    const byPcSession = new Map();
    for (const e of events) {
        const k = `${e.pc}|${e.sessionId ?? ''}`;
        if (!byPcSession.has(k)) byPcSession.set(k, []);
        byPcSession.get(k).push(e);
    }
    const out = [];
    for (const list of byPcSession.values()) {
        list.sort((a, b) => a.at - b.at);
        let open = null;
        const close = (at) => {
            if (open) out.push({ ...open, end: at });
            open = null;
        };
        for (const e of list) {
            if ((e.eventId === 21 || e.eventId === 25) && e.sourceIp) {
                close(e.at);
                open = { pc: e.pc, user: e.user, ip: e.sourceIp, start: e.at };
            } else if (e.eventId === 24 || e.eventId === 23) {
                close(e.at);
            }
        }
        if (open) out.push({ ...open, end: null, endNow: now });
    }
    return out;
}

// allowedLogins: null = every VPN user; an array = only those (the viewer's
// list on the "Who sees what" tab).
export async function buildVpnReport({ from, to, login, allowedLogins = null }) {
    if (!DAY_RE.test(from) || !DAY_RE.test(to) || from > to) throw new Error('Bad date range');
    const rangeStart = ammanDayStart(from);
    const rangeEnd = new Date(ammanDayStart(to).getTime() + 24 * 60 * 60 * 1000);
    const now = new Date();
    const windowStart = new Date(rangeStart.getTime() - MERGE_LOOKBACK_MS);
    const windowEnd = new Date(rangeEnd.getTime() + MERGE_LOOKBACK_MS);

    const where = {
        [Op.or]: [
            { connectedAt: { [Op.between]: [windowStart, rangeEnd] } },
            { disconnectedAt: { [Op.between]: [rangeStart, windowEnd] } },
        ],
    };
    if (login) where.login = String(login).toLowerCase();
    if (allowedLogins) {
        const allowed = login ? allowedLogins.filter((l) => l === where.login) : allowedLogins;
        where.login = allowed.length ? allowed : '__none__';
    }
    const rows = await VpnSession.findAll({ where, raw: true });

    // Cisco Secure Client logs a new "connected" every time a session
    // resumes (Wi-Fi drop, laptop sleep) but only one "disconnected" at the
    // real end, with Meraki's own session duration. So a disconnect gives the
    // true span [end - duration, end], and connect-only rows of the same
    // login + network + VPN address inside a span are resumes of it.
    const items = rows.map((r) => {
        const conn = r.connectedAt ? new Date(r.connectedAt) : null;
        const disc = r.disconnectedAt ? new Date(r.disconnectedAt) : null;
        let start = conn;
        if (disc && r.durationS != null) {
            const byDuration = new Date(disc.getTime() - r.durationS * 1000);
            if (!start || byDuration < start) start = byDuration;
        }
        return { r, start, end: disc, startUnknown: !conn && r.durationS == null };
    }).filter((x) => x.start);
    const keyOf = (r) => `${r.login}|${r.networkId}|${r.vpnIp ?? ''}`;
    const closed = items.filter((x) => x.end).map((x) => ({ ...x, resumes: 0, rows: [x.r] }));
    const merged = [...closed];
    const openItems = items.filter((x) => !x.end).sort((x, y) => x.start - y.start);
    for (const it of openItems) {
        const span = closed.find((c) => keyOf(c.r) === keyOf(it.r)
            && it.start >= new Date(c.start.getTime() - 60 * 1000) && it.start <= c.end);
        if (span) {
            span.resumes += 1;
            span.rows.push(it.r);
            continue;
        }
        // Resumes of an open session: same key, after an earlier open row
        // that has no later closed span in between.
        const prevOpen = merged.find((m) => !m.end && keyOf(m.r) === keyOf(it.r)
            && it.start - m.lastStart <= RESUME_GAP_MS);
        if (prevOpen) {
            prevOpen.resumes += 1;
            prevOpen.lastStart = it.start;
            prevOpen.rows.push(it.r);
            continue;
        }
        merged.push({ ...it, resumes: 0, rows: [it.r], lastStart: it.start });
    }
    // A session whose end was never logged: until the same person's next
    // session, at most OPEN_UNKNOWN_CAP_MS after its last resume; "connected
    // now" while that reaches now.
    const byLogin = new Map();
    for (const m of merged) {
        if (!byLogin.has(m.r.login)) byLogin.set(m.r.login, []);
        byLogin.get(m.r.login).push(m);
    }
    for (const list of byLogin.values()) list.sort((x, y) => x.start - y.start);

    const sessions = [];
    for (const m of merged) {
        let end = m.end;
        let endUnknown = false;
        let open = false;
        if (!end) {
            const list = byLogin.get(m.r.login);
            const next = list.find((x) => x !== m && x.start > m.start);
            const cap = new Date((m.lastStart ?? m.start).getTime() + OPEN_UNKNOWN_CAP_MS);
            if (next && next.start < cap) {
                end = next.start;
                endUnknown = true;
            } else if (cap > now) {
                end = now;
                open = true;
            } else {
                end = cap;
                endUnknown = true;
            }
        }
        const start = m.start;
        if (end <= rangeStart || start >= rangeEnd) continue;
        const a = start < rangeStart ? rangeStart : start;
        const b = end > rangeEnd ? rangeEnd : end;
        const last = m.rows[m.rows.length - 1];
        const withStats = m.rows.find((x) => x.durationS != null) ?? last;
        sessions.push({
            id: m.r.id,
            network: m.r.networkName,
            login: m.r.login,
            name: displayName(m.rows.map((x) => x.clientName).find(Boolean), m.r.login),
            vpnIp: m.r.vpnIp,
            remoteIp: last.remoteIp ?? m.r.remoteIp,
            start: start.toISOString(),
            end: open ? null : end.toISOString(),
            open,
            endUnknown,
            startUnknown: m.startUnknown,
            resumes: m.resumes,
            seconds: Math.max(0, Math.round((end - start) / 1000)),
            secondsInRange: Math.max(0, Math.round((b - a) / 1000)),
            byDay: splitByDay(a, b),
            bytesSent: withStats.bytesSent != null ? Number(withStats.bytesSent) : null,
            bytesReceived: withStats.bytesReceived != null ? Number(withStats.bytesReceived) : null,
            reason: withStats.reason ?? null,
            pcs: [],
            pcSummary: [],
            _a: start,
            _b: end,
        });
    }

    // Really connected time: TLS tunnel up -> down, per login (union).
    const activeByLogin = new Map();
    const loginsInReport = [...new Set(sessions.map((x) => x.login))];
    if (loginsInReport.length) {
        const tev = await VpnTunnelEvent.findAll({
            where: {
                login: loginsInReport,
                at: { [Op.between]: [new Date(windowStart.getTime() - OPEN_SESSION_CAP_MS), windowEnd] },
            },
            order: [['at', 'ASC']],
            raw: true,
        });
        const byTunnel = new Map();
        for (const e of tev) {
            const k = `${e.networkId}|${e.login}|${e.tunnel}`;
            if (!byTunnel.has(k)) byTunnel.set(k, []);
            byTunnel.get(k).push(e);
        }
        const raw = new Map();
        for (const list of byTunnel.values()) {
            let up = null;
            for (const e of list) {
                const at = new Date(e.at);
                if (e.kind === 'add') {
                    if (up) pushIv(raw, e.login, up, at);
                    up = at;
                } else if (up) {
                    pushIv(raw, e.login, up, at);
                    up = null;
                }
            }
            if (up) {
                const cap = new Date(up.getTime() + OPEN_UNKNOWN_CAP_MS);
                pushIv(raw, list[0].login, up, cap < now ? cap : now);
            }
        }
        for (const [l, ivs] of raw) activeByLogin.set(l, unionIntervals(ivs));
    }
    for (const s of sessions) {
        const a = s._a < rangeStart ? rangeStart : s._a;
        const b = s._b > rangeEnd ? rangeEnd : s._b;
        s.activeSeconds = overlapSeconds(activeByLogin.get(s.login) ?? [], a, b);
    }

    // Remote Desktop into office PCs from these sessions' VPN addresses.
    const ips = [...new Set(sessions.map((x) => x.vpnIp).filter(Boolean))];
    if (ips.length) {
        const evWindow = [new Date(windowStart.getTime() - OPEN_SESSION_CAP_MS), new Date(Math.min(rangeEnd.getTime() + OPEN_SESSION_CAP_MS, now.getTime() + 60000))];
        const pcs = (await PcRdpEvent.findAll({
            attributes: ['pc'],
            where: { sourceIp: ips, at: { [Op.between]: evWindow } },
            group: ['pc'],
            raw: true,
        })).map((x) => x.pc);
        if (pcs.length) {
            const events = (await PcRdpEvent.findAll({
                where: { pc: pcs, at: { [Op.between]: evWindow } },
                raw: true,
            })).map((e) => ({ ...e, at: new Date(e.at) }));
            const intervals = rdpIntervals(events, now);
            for (const s of sessions) {
                for (const iv of intervals) {
                    if (iv.ip !== s.vpnIp) continue;
                    const ivEnd = iv.end ?? (s.open ? now : s._b);
                    const a = iv.start > s._a ? iv.start : s._a;
                    const b = ivEnd < s._b ? ivEnd : s._b;
                    if (b <= a) continue;
                    s.pcs.push({
                        pc: iv.pc,
                        user: iv.user,
                        start: a.toISOString(),
                        end: iv.end || !s.open ? b.toISOString() : null,
                        seconds: Math.round((b - a) / 1000),
                    });
                }
                s.pcs.sort((x, y) => x.start.localeCompare(y.start));
                // One line per PC for the table: total time, first/last.
                const byPc = new Map();
                for (const x of s.pcs) {
                    const cur = byPc.get(x.pc) ?? { pc: x.pc, user: x.user, seconds: 0, parts: 0, first: x.start, last: x.end };
                    cur.seconds += x.seconds;
                    cur.parts += 1;
                    if (!x.end || (cur.last && x.end > cur.last)) cur.last = x.end;
                    byPc.set(x.pc, cur);
                }
                s.pcSummary = [...byPc.values()];
            }
        }
    }

    // Totals per person and per day.
    const people = new Map();
    const days = [];
    for (let t = rangeStart.getTime(); t < rangeEnd.getTime(); t += 24 * 60 * 60 * 1000) days.push(ammanDay(new Date(t)));
    for (const s of sessions) {
        if (!people.has(s.login)) {
            people.set(s.login, {
                login: s.login,
                name: s.name,
                sessions: 0,
                seconds: 0,
                pcSeconds: 0,
                byDay: {},
                pcs: new Set(),
                open: false,
                lastSeen: null,
                activeSeconds: 0,
                activeByDay: {},
                _vpn: [],
                _pc: [],
            });
        }
        const p = people.get(s.login);
        p.sessions += 1;
        p._vpn.push([s._a < rangeStart ? rangeStart : s._a, s._b > rangeEnd ? rangeEnd : s._b]);
        for (const x of s.pcs) {
            p.pcs.add(x.pc);
            const xa = new Date(x.start);
            const xb = x.end ? new Date(x.end) : now;
            p._pc.push([xa < rangeStart ? rangeStart : xa, xb > rangeEnd ? rangeEnd : xb]);
        }
        if (s.open) p.open = true;
        const last = s.end ?? now.toISOString();
        if (!p.lastSeen || last > p.lastSeen) p.lastSeen = last;
        if (s.name !== s.login) p.name = s.name;
    }
    // Two devices / overlapping sessions of one person count once.
    for (const p of people.values()) {
        const vpn = unionIntervals(p._vpn);
        p.seconds = 0;
        for (const [a, b] of vpn) {
            p.seconds += Math.round((b - a) / 1000);
            for (const [d, sec] of Object.entries(splitByDay(a, b))) p.byDay[d] = (p.byDay[d] || 0) + sec;
        }
        p.pcSeconds = unionIntervals(p._pc).reduce((n, [a, b]) => n + Math.round((b - a) / 1000), 0);
        // Really connected: tunnel time inside this person's sessions.
        for (const [a, b] of vpn) {
            for (const [x, y] of activeByLogin.get(p.login) ?? []) {
                const s = x > a ? x : a;
                const e = y < b ? y : b;
                if (e <= s) continue;
                p.activeSeconds += Math.round((e - s) / 1000);
                for (const [d, sec] of Object.entries(splitByDay(s, e))) p.activeByDay[d] = (p.activeByDay[d] || 0) + sec;
            }
        }
        delete p._vpn;
        delete p._pc;
    }
    const perPerson = [...people.values()]
        .map((p) => ({ ...p, pcs: [...p.pcs].sort() }))
        .sort((a, b) => b.activeSeconds - a.activeSeconds || b.seconds - a.seconds);

    for (const s of sessions) {
        delete s._a;
        delete s._b;
    }
    sessions.sort((a, b) => b.start.localeCompare(a.start));

    const logins = await listVpnLogins(allowedLogins);
    const loginOptions = new Map();
    for (const l of logins) {
        if (!loginOptions.has(l.login) || l.clientName) loginOptions.set(l.login, displayName(l.clientName, l.login));
    }

    const oldest = await VpnSession.min('connectedAt', allowedLogins ? { where: { login: allowedLogins.length ? allowedLogins : '__none__' } } : {});
    return {
        from,
        to,
        days,
        perPerson,
        sessions,
        connectedNow: sessions.filter((x) => x.open).map((x) => ({
            login: x.login, name: x.name, start: x.start, vpnIp: x.vpnIp, network: x.network, pcs: [...new Set(x.pcs.map((p) => p.pc))],
        })),
        logins: [...loginOptions.entries()].map(([value, label]) => ({ value, label }))
            .sort((a, b) => a.label.localeCompare(b.label)),
        dataFrom: oldest ? new Date(oldest).toISOString() : null,
        poll: vpnPollStatus(),
    };
}

// Every VPN login seen (optionally only some), with Meraki's client names.
export async function listVpnLogins(allowedLogins = null) {
    const where = allowedLogins ? { login: allowedLogins.length ? allowedLogins : '__none__' } : {};
    return VpnSession.findAll({
        attributes: ['login', 'clientName'],
        where,
        group: ['login', 'clientName'],
        raw: true,
    });
}

// One entry per login: { login, name }, sorted by name.
export async function vpnLoginOptions() {
    const rows = await listVpnLogins();
    const m = new Map();
    for (const l of rows) {
        if (!m.has(l.login) || isPersonName(l.clientName)) m.set(l.login, displayName(l.clientName, l.login));
    }
    return [...m.entries()].map(([login, name]) => ({ login, name })).sort((a, b) => a.name.localeCompare(b.name));
}
